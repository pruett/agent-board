/**
 * A stable id for this machine, so its default name (`<host>-<6 hex>`, see `defaultMachine` in
 * settings.ts) is its own even when another machine shares its host name. Only a hash of the id
 * leaves this module: the raw id is never printed, logged or written to config.toml.
 *
 * Where it comes from, first found: macOS `IOPlatformUUID` (from `ioreg`); Linux `/etc/machine-id`,
 * else `/var/lib/dbus/machine-id`; else a random id made once in the machine's state directory,
 * `$XDG_STATE_HOME/agent-board/machine-id` (default `~/.local/state`), mode 600. Not config.toml:
 * that file is shared between machines through dotfiles.
 */
import { createHash, randomUUID } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

/** A machine id's hash and where the id came from. */
export interface MachineId {
  /** The first 6 hex of the id's sha256. */
  readonly hash: string
  /** Where the id came from, for people: "macOS IOPlatformUUID", "/etc/machine-id", or the state file's path. */
  readonly source: string
}

/** What reading the id touches, so tests can stand in for the machine. */
export interface MachineIdDeps {
  readonly platform: NodeJS.Platform
  /** A file's text, or undefined when it cannot be read. */
  readonly readFile: (path: string) => string | undefined
  /** Write a new file, mode 600, making its directory. */
  readonly writeFile: (path: string, text: string) => void
  /** `ioreg -rd1 -c IOPlatformExpertDevice`'s output, or undefined when it fails. */
  readonly ioreg: () => string | undefined
  /** Where the fallback id lives. */
  readonly stateFile: string
  readonly randomId: () => string
}

export const stateFile = (env: Readonly<Record<string, string | undefined>> = process.env): string =>
  join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "agent-board", "machine-id")

const realDeps = (): MachineIdDeps => ({
  platform: process.platform,
  readFile: (path) => {
    try {
      return existsSync(path) ? readFileSync(path, "utf8") : undefined
    } catch {
      return undefined
    }
  },
  writeFile: (path, text) => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, text, { mode: 0o600, flag: "wx" })
    chmodSync(path, 0o600)
  },
  ioreg: () => {
    try {
      const r = Bun.spawnSync(["ioreg", "-rd1", "-c", "IOPlatformExpertDevice"], { stdout: "pipe", stderr: "ignore" })
      return r.exitCode === 0 ? r.stdout.toString() : undefined
    } catch {
      return undefined
    }
  },
  stateFile: stateFile(),
  randomId: () => randomUUID(),
})

const hash6 = (id: string): string => createHash("sha256").update(id).digest("hex").slice(0, 6)

/** The id's text, trimmed; undefined when empty. */
const nonEmpty = (text: string | undefined): string | undefined => {
  const t = text?.trim()
  return t === undefined || t === "" ? undefined : t
}

/** This machine's id, hashed (see the module doc for where it comes from). */
export const readMachineId = (deps: MachineIdDeps = realDeps()): MachineId => {
  if (deps.platform === "darwin") {
    const uuid = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(deps.ioreg() ?? "")?.[1]
    if (uuid !== undefined) return { hash: hash6(uuid), source: "macOS IOPlatformUUID" }
  }
  if (deps.platform === "linux") {
    for (const path of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      const id = nonEmpty(deps.readFile(path))
      if (id !== undefined) return { hash: hash6(id), source: path }
    }
  }
  const kept = nonEmpty(deps.readFile(deps.stateFile))
  if (kept !== undefined) return { hash: hash6(kept), source: deps.stateFile }
  const made = deps.randomId()
  try {
    deps.writeFile(deps.stateFile, made + "\n")
  } catch {
    // Another process made it first: use theirs.
    const theirs = nonEmpty(deps.readFile(deps.stateFile))
    if (theirs !== undefined) return { hash: hash6(theirs), source: deps.stateFile }
  }
  return { hash: hash6(made), source: deps.stateFile }
}

let cached: MachineId | undefined

/** This process's machine id, read once. */
export const machineId = (): MachineId => (cached ??= readMachineId())
