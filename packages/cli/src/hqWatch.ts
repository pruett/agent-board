/**
 * The runner's watch over HQ in Rex, so a question waiting on the owner always shows in "needs you":
 *
 * - Every few seconds it reads the owner's questions from the board. On a new one it nudges the map
 *   (a file the map checks twice a second, so it reads the board again at once), and opens the map
 *   beside the orchestrator when no map is running.
 * - After a CLI install (the agent-board binary on disk changed), it restarts a map still running
 *   the old binary: the map records, when it starts, its pid, its Rex block and its binary's stamp
 *   (`map.json`); a stamp that no longer matches the binary on disk is a stale map. The new map
 *   opens in the old one's place (split below it, then the old block closed), so the layout stays.
 * - A map in HQ (`ab-map`) that writes no record within `graceMs` runs an agent-board from before
 *   records (older than this runner), so it is restarted the same way. A new question while HQ has
 *   a map, recorded or not, never opens a second one.
 * - HQ is found by its label on the one Rex server, so a runner with its own state (a demo or test
 *   runner, another XDG_STATE_HOME) sees the live HQ too. It touches HQ only when HQ is its own:
 *   `up` records HQ's Rex session in its state dir (`hq.json`), and the runner opens or restarts
 *   an unrecorded map in HQ only when the HQ it sees is that session. A map that recorded itself in
 *   the runner's state dir is the runner's map wherever it is.
 * - The runner itself is stale then too: it says so once, in its log. It keeps running (its sessions
 *   and claims are its own, and the next `agent-board up` after it ends starts the new one); a stale
 *   runner hides no question, since the map reads the board itself. board serve is the Board
 *   library on Postgres and holds no needs-you logic; a new one takes over when its pane restarts.
 *
 * Only the binary's stamp is compared (inode, size, mtime): an install writes a new file, so all
 * three change. Run from source there is no binary to watch, and no map is ever stale.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Effect, Result } from "effect"
import { compiled } from "./sessionBin.ts"

type Env = Readonly<Record<string, string | undefined>>

/** What identifies a file's contents on disk cheaply: changes when the file is replaced or rewritten. */
export interface FileStat {
  readonly ino: number
  readonly size: number
  readonly mtimeMs: number
}

/** A binary's stamp: `<inode>:<size>:<mtime>`, or none when it cannot be read. */
export const stampOf = (stat: FileStat | undefined): string | undefined =>
  stat === undefined ? undefined : `${stat.ino}:${stat.size}:${Math.trunc(stat.mtimeMs)}`

/** The file's stat from disk, or none. */
export const diskStat = (path: string): FileStat | undefined => {
  try {
    const s = statSync(path)
    return { ino: s.ino, size: s.size, mtimeMs: s.mtimeMs }
  } catch {
    return undefined
  }
}

/** This process's binary, when it is a compiled agent-board: what an install replaces. */
export const ownBinary = (): string | undefined => (compiled() ? process.execPath : undefined)

/** Where HQ's processes leave notes for each other: `$XDG_STATE_HOME/agent-board/hq` (default `~/.local/state`). */
export const hqStateDir = (env: Env = process.env): string =>
  join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "agent-board", "hq")

/** The running map's record: who it is, where, and which binary it runs. */
export interface MapRecord {
  readonly pid: number
  /** Its Rex block (`REX_BLOCK`), when it runs in Rex. */
  readonly block?: string
  readonly cwd: string
  readonly argv: ReadonlyArray<string>
  /** The settings it was started with (`mapEnvKeys`), so a restarted map reads the same board and state. */
  readonly env?: Readonly<Record<string, string>>
  /** The binary it runs and that binary's stamp when the map started; none when run from source. */
  readonly binary?: string
  readonly stamp?: string
}

/** The environment a map passes on to the map that replaces it: where its config and state are, and its host. */
export const mapEnvKeys = ["XDG_CONFIG_HOME", "XDG_STATE_HOME", "AGENT_BOARD_HOST"] as const

/** Those of `mapEnvKeys` set in `env`. */
export const mapEnv = (env: Env = process.env): Record<string, string> =>
  Object.fromEntries(mapEnvKeys.flatMap((k) => (env[k] ? [[k, env[k]!]] : [])))

const mapRecordPath = (env: Env) => join(hqStateDir(env), "map.json")
const hqRecordPath = (env: Env) => join(hqStateDir(env), "hq.json")
const nudgePath = (env: Env) => join(hqStateDir(env), "map-nudge")

const writeAtomic = (path: string, text: string) => {
  mkdirSync(join(path, ".."), { recursive: true })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}

/** The map writes this when it starts. */
export const writeMapRecord = (record: MapRecord, env: Env = process.env) => writeAtomic(mapRecordPath(env), JSON.stringify(record))

export const readMapRecord = (env: Env = process.env): MapRecord | undefined => {
  try {
    const r = JSON.parse(readFileSync(mapRecordPath(env), "utf8")) as MapRecord
    return typeof r.pid === "number" && Array.isArray(r.argv) ? r : undefined
  } catch {
    return undefined
  }
}

/** `up` writes this: HQ's Rex session, so a runner with the same state dir knows that HQ is its own. */
export const writeHqRecord = (record: { readonly session: string }, env: Env = process.env) =>
  writeAtomic(hqRecordPath(env), JSON.stringify(record))

/** The Rex session `up` recorded as HQ in this state dir, if any. */
export const readHqSession = (env: Env = process.env): string | undefined => {
  try {
    const r = JSON.parse(readFileSync(hqRecordPath(env), "utf8")) as { session?: unknown }
    return typeof r.session === "string" && r.session !== "" ? r.session : undefined
  } catch {
    return undefined
  }
}

/** Nudge the map: it reads the board again within half a second. */
export const nudgeMap = (ids: ReadonlyArray<string>, env: Env = process.env) => writeAtomic(nudgePath(env), `${Date.now()} ${ids.join(",")}\n`)

/** The nudge's stamp, for the map to tell a new nudge from the last one it acted on. */
export const nudgeStamp = (env: Env = process.env): string | undefined =>
  existsSync(nudgePath(env)) ? stampOf(diskStat(nudgePath(env))) : undefined

/** Whether a process is alive. */
export const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as { code?: string }).code === "EPERM"
  }
}

// --- The watch ----------------------------------------------------------------------------------

/** What the watch needs from the world; tests give fakes (a fake file system and clock). */
export interface WatchDeps {
  /** The agent-board binary installs replace, or none (run from source). */
  readonly binary: string | undefined
  readonly stat: (path: string) => FileStat | undefined
  readonly now: () => number
  /** The ids of the questions waiting on the owner, or why the board could not be read. */
  readonly questions: Effect.Effect<Result.Result<ReadonlyArray<string>, string>>
  readonly mapRecord: () => MapRecord | undefined
  /** Whether the recorded map is still running (its process, and its block when it has one). */
  readonly mapAlive: (record: MapRecord) => Effect.Effect<boolean>
  /** Open a new map in the old one's place and close the old one. */
  readonly restartMap: (record: MapRecord) => Effect.Effect<void, string>
  /** HQ as Rex shows it (by its label): its session and its live map block (`ab-map`), if any. */
  readonly hq: Effect.Effect<HqSeen | undefined>
  /** The HQ session `up` recorded in this runner's state dir: the only HQ the runner may touch. */
  readonly ownHq: () => string | undefined
  /** The record to restart HQ's map from when it wrote none (it runs an agent-board from before records). */
  readonly unrecorded: (block: string) => MapRecord
  /** Open the map in HQ, beside the orchestrator. */
  readonly openMap: Effect.Effect<void, string>
  readonly nudge: (ids: ReadonlyArray<string>) => void
  readonly log: (level: "info" | "warn", message: string) => Effect.Effect<void>
}

/** HQ in Rex: its session, and its live map block, if any (a map that may predate records). */
export interface HqSeen {
  readonly session: string
  readonly map: string | undefined
}

export interface WatchState {
  /** The questions seen at the last good read. */
  readonly seen: ReadonlySet<string>
  /** The binary's stamp when this runner started. */
  readonly runnerStamp: string | undefined
  readonly warnedSelf: boolean
  /** When the map was last restarted or opened: no second try within `retryMs` of it. */
  readonly mapActionAt: number | undefined
  /** HQ's map block seen with no live record, and since when. */
  readonly unrecordedSince: { readonly block: string; readonly at: number } | undefined
  readonly lastError: string | undefined
  /** Said once that HQ is not this runner's, so it leaves HQ's map alone. */
  readonly warnedForeign: boolean
}

/** How long after restarting or opening the map before trying again (it may not have written its record yet). */
export const retryMs = 30_000

/**
 * How long HQ's map may run with no record before it is taken for one from before records (a
 * starting map writes its record within a second or two) and restarted.
 */
export const graceMs = 10_000

export const initialState = (deps: Pick<WatchDeps, "binary" | "stat">): WatchState => ({
  seen: new Set(),
  runnerStamp: deps.binary === undefined ? undefined : stampOf(deps.stat(deps.binary)),
  warnedSelf: false,
  mapActionAt: undefined,
  unrecordedSince: undefined,
  lastError: undefined,
  warnedForeign: false,
})

/**
 * Whether a map record is of a map running an older binary than the one now on disk: `current` is
 * the stamp of the map's own binary (`record.binary`), not the runner's, so a map run from another
 * path is compared with that path.
 */
export const staleMap = (record: MapRecord, current: string | undefined): boolean =>
  record.stamp !== undefined && current !== undefined && record.stamp !== current

/** The stamp on disk of the binary the map runs (its record's, else the runner's). */
export const mapBinaryStamp = (deps: Pick<WatchDeps, "binary" | "stat">, record: MapRecord): string | undefined => {
  const binary = record.binary ?? deps.binary
  return binary === undefined ? undefined : stampOf(deps.stat(binary))
}

/** One look: the runner's own binary, the map's, then the owner's questions. Never fails. */
export const tick = (deps: WatchDeps, state: WatchState): Effect.Effect<WatchState> =>
  Effect.gen(function*() {
    let next = state
    const now = deps.now()
    const current = deps.binary === undefined ? undefined : stampOf(deps.stat(deps.binary))
    if (!next.warnedSelf && current !== undefined && next.runnerStamp !== undefined && current !== next.runnerStamp) {
      yield* deps.log("warn", `agent-board changed on disk (${deps.binary}) since this runner started: it runs the old code until it is restarted`)
      next = { ...next, warnedSelf: true }
    }
    const waited = () => next.mapActionAt === undefined || now - next.mapActionAt >= retryMs
    const restart = (record: MapRecord, why: string) =>
      Effect.gen(function*() {
        const done = yield* Effect.result(deps.restartMap(record))
        yield* Result.isSuccess(done)
          ? deps.log("info", `restarted the HQ map (${record.block ?? `pid ${record.pid}`}): ${why}`)
          : deps.log("warn", `could not restart the HQ map: ${done.failure}`)
        next = { ...next, mapActionAt: now }
      })
    // A map that recorded itself: restart it when its binary is not the one on disk.
    const record = deps.mapRecord()
    let shown = record === undefined ? false : yield* deps.mapAlive(record)
    let own = false
    const foreign = (what: string) =>
      Effect.gen(function*() {
        if (next.warnedForeign) return
        yield* deps.log("info", `HQ is not this runner's (agent-board up did not record it in this state dir): ${what}`)
        next = { ...next, warnedForeign: true }
      })
    if (shown) {
      next = { ...next, unrecordedSince: undefined }
      if (waited() && staleMap(record!, mapBinaryStamp(deps, record!))) yield* restart(record!, "it ran an agent-board older than the one on disk")
    } else {
      // Else HQ's map, if any, and only in this runner's own HQ: one that never writes a record runs
      // an agent-board from before them.
      const hq = yield* deps.hq
      own = hq !== undefined && deps.ownHq() === hq.session
      const block = hq?.map
      if (block === undefined) next = { ...next, unrecordedSince: undefined }
      else if (!own) {
        shown = true
        next = { ...next, unrecordedSince: undefined }
        yield* foreign("leaving its map alone")
      } else {
        shown = true
        const at = next.unrecordedSince?.block === block ? next.unrecordedSince.at : now
        next = { ...next, unrecordedSince: { block, at } }
        if (now - at >= graceMs && waited()) {
          yield* restart(deps.unrecorded(block), "it wrote no record, so it runs an agent-board from before this one")
          next = { ...next, unrecordedSince: undefined }
        }
      }
    }

    const read = yield* deps.questions
    if (Result.isFailure(read)) {
      if (read.failure !== next.lastError) yield* deps.log("warn", `could not read the owner's questions: ${read.failure}`)
      return { ...next, lastError: read.failure }
    }
    if (next.lastError !== undefined) yield* deps.log("info", "the owner's questions can be read again")
    next = { ...next, lastError: undefined }
    const fresh = read.success.filter((id) => !next.seen.has(id))
    if (fresh.length > 0) {
      yield* deps.log("info", `new question${fresh.length === 1 ? "" : "s"} for the owner: ${fresh.map((id) => `#${id}`).join(" ")}`)
      deps.nudge(read.success)
      if (!shown && !own) yield* foreign("not opening a map there")
      else if (!shown && waited()) {
        const opened = yield* Effect.result(deps.openMap)
        yield* Result.isSuccess(opened)
          ? deps.log("info", "opened the HQ map, which was not running, to show it")
          : deps.log("warn", `no HQ map to show it, and it could not be opened: ${opened.failure}`)
        next = { ...next, mapActionAt: now }
      }
    }
    return { ...next, seen: new Set(read.success) }
  })

/** Watch HQ forever, one look every `every` milliseconds. */
export const watchHq = (deps: WatchDeps, every = 2_000): Effect.Effect<never> =>
  Effect.gen(function*() {
    let state = initialState(deps)
    for (;;) {
      state = yield* tick(deps, state)
      yield* Effect.sleep(every)
    }
  })

// --- In Rex -------------------------------------------------------------------------------------

/**
 * Restart a map in Rex in its own place: a new map split below the old block, under the old block's
 * label (`mapName` when Rex cannot say), the old block then closed so the new one fills its space.
 * The new map runs the recorded argv: the same path, so the binary now on disk.
 */
export const rexRestartMap = (
  run: (argv: ReadonlyArray<string>) => Effect.Effect<{ readonly exitCode: number; readonly stderr: string; readonly stdout: string }, unknown>,
  mapName: string,
) =>
(record: MapRecord): Effect.Effect<void, string> =>
  Effect.gen(function*() {
    if (record.block === undefined) return yield* Effect.fail("the map is not in Rex (it recorded no block)")
    const inspected = yield* run(["rex", "block", "inspect", "-s", record.block, record.block, "--json"]).pipe(Effect.option)
    let label = mapName
    if (inspected._tag === "Some" && inspected.value.exitCode === 0) {
      try {
        const found = (JSON.parse(inspected.value.stdout) as { block?: { label?: unknown } }).block?.label
        if (typeof found === "string" && found !== "") label = found
      } catch {
        // mapName, then.
      }
    }
    const opened = yield* run([
      "rex", "run", "-s", record.block, "-b", record.block, "--split", "below", "--ratio", "50",
      "--label", label, "--focus=false", "-c", record.cwd, "--json", "--",
      ...(record.env !== undefined && Object.keys(record.env).length > 0
        ? ["/usr/bin/env", ...Object.entries(record.env).map(([k, v]) => `${k}=${v}`)]
        : []),
      ...record.argv,
    ]).pipe(Effect.mapError((e) => String((e as { reason?: string }).reason ?? e)))
    if (opened.exitCode !== 0) return yield* Effect.fail(`rex could not open the new map: ${(opened.stderr || opened.stdout).trim().split("\n")[0]}`)
    yield* run(["rex", "block", "close", "-s", record.block, record.block]).pipe(Effect.ignore)
  })
