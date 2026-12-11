/**
 * The repo's layout rules, checked instead of written down: where VB may be imported, that the
 * protocol stays browser-safe, and that running from source never reads the repo's .env.
 */
import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join, relative } from "node:path"
import { opSocketPath } from "../packages/cli/src/opShare.ts"
import { cleanEnv } from "./support/cli-board.ts"

const root = join(import.meta.dir, "..")
const read = (p: string) => readFileSync(join(root, p), "utf8")

const sources = (dir: string): Array<string> => {
  const out: Array<string> = []
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name === "node_modules" || name.startsWith(".")) continue
      const p = join(d, name)
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.(ts|tsx|mts)$/.test(name)) out.push(relative(root, p))
    }
  }
  if (existsSync(join(root, dir))) walk(join(root, dir))
  return out
}

/** Every module specifier a file imports or re-exports. */
const imports = (file: string) =>
  [...read(file).matchAll(
    /(?:import|export)[^"'`;]*?from\s*["']([^"']+)["']|import\s*\(?\s*["']([^"']+)["']/g,
  )].map((m) => m[1] ?? m[2]!)

const agentPackages = readdirSync(join(root, "packages"))
  .filter((p) => p === "protocol" || p === "runner" || p === "cli" || p.startsWith("host-"))
  .map((p) => `packages/${p}/src`)

describe("VB seam", () => {
  test("in the protocol, runner, cli and hosts, only packages/protocol/src/Board.ts imports VB", () => {
    const offenders = agentPackages.flatMap(sources).filter((f) =>
      f !== "packages/protocol/src/Board.ts" &&
      imports(f).some((s) => s.startsWith("@vercel/board") || s.startsWith("experimental-a2"))
    )
    expect(offenders).toEqual([])
  })
})

describe("protocol is browser-safe", () => {
  test("packages/protocol/src imports no node: or bun modules and touches no process or Bun globals", () => {
    const offenders = sources("packages/protocol/src").filter((f) =>
      imports(f).some((s) => s.startsWith("node:") || s === "bun" || s.startsWith("bun:")) ||
      /\b(process|Bun)\.\w/.test(read(f).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""))
    )
    expect(offenders).toEqual([])
  })
})

describe("the Postgres major is pinned once", () => {
  test(".postgres-version, the CLI's formula and its local port agree", async () => {
    const { formula, localPort, major } = await import("../packages/cli/src/postgres.ts")
    expect(read(".postgres-version").trim()).toBe(String(major))
    expect(formula).toBe(`postgresql@${major}`)
    expect(localPort).toBe(5400 + major)
  })
})

describe("running from source", () => {
  test("`bun run agent-board` and the CLI build never read the repo's .env", () => {
    const scripts = JSON.parse(read("package.json")).scripts
    expect(scripts["agent-board"]).toContain("--no-env-file")
    expect(scripts["build:cli"]).toContain("--no-compile-autoload-dotenv")
  })
})

describe("tests never reach the live runner", () => {
  test("the op socket of the test process, and of the CLI processes it starts, is outside the real home", () => {
    const live = opSocketPath({ HOME: homedir() })!
    for (const env of [process.env, cleanEnv()]) {
      const path = opSocketPath(env)!
      expect(path).not.toBe(live)
      expect(path.startsWith(homedir() + "/.local/")).toBe(false)
    }
  })
})
