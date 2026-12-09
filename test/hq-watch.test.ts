/**
 * The runner's watch over HQ (packages/cli/src/hqWatch.ts), on a fake file system and clock: a new
 * owner question nudges the map (and opens one when none runs); a CLI install (the binary's stamp
 * changes) restarts the map still running the old binary, once, and the runner says it is stale.
 */
import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Result } from "effect"
import {
  type FileStat,
  graceMs,
  initialState,
  mapEnv,
  type MapRecord,
  nudgeMap,
  nudgeStamp,
  readHqSession,
  readMapRecord,
  retryMs,
  rexRestartMap,
  stampOf,
  staleMap,
  tick,
  type WatchDeps,
  type WatchState,
  writeHqRecord,
  writeMapRecord,
} from "../packages/cli/src/hqWatch.ts"

const BIN = "/usr/local/bin/agent-board"

/** A fake world: one binary on a fake disk, a clock, a board's questions, a map; every action logged. */
const world = () => {
  const w = {
    disk: new Map<string, FileStat>([[BIN, { ino: 1, size: 100, mtimeMs: 1_000 }]]),
    clock: 0,
    questions: Result.succeed<ReadonlyArray<string>, string>([]) as Result.Result<ReadonlyArray<string>, string>,
    map: undefined as MapRecord | undefined,
    mapRunning: true,
    /** HQ's live ab-map block, as Rex shows it. */
    hqMap: undefined as string | undefined,
    /** HQ's Rex session, and the one `up` recorded in the runner's state dir (HQ is the runner's own). */
    hqSession: "hq:1" as string | undefined,
    ownHq: (() => "hq:1") as () => string | undefined,
    actions: [] as Array<string>,
    logs: [] as Array<string>,
  }
  const deps: WatchDeps = {
    binary: BIN,
    stat: (p) => w.disk.get(p),
    now: () => w.clock,
    questions: Effect.sync(() => w.questions),
    mapRecord: () => w.map,
    mapAlive: () => Effect.sync(() => w.mapRunning),
    restartMap: (r) =>
      Effect.sync(() => {
        w.actions.push(r.pid === 0 ? `restart ${r.block}` : `restart ${r.pid}`)
      }),
    hq: Effect.sync(() => (w.hqSession === undefined ? undefined : { session: w.hqSession, map: w.hqMap })),
    ownHq: () => w.ownHq(),
    unrecorded: (block) => ({ pid: 0, block, cwd: "/home", argv: [BIN, "map"] }),
    openMap: Effect.sync(() => {
      w.actions.push("open")
    }),
    nudge: (ids) => w.actions.push(`nudge ${ids.join(",")}`),
    log: (level, m) => Effect.sync(() => void w.logs.push(`${level}: ${m}`)),
  }
  /** A map started now, on the binary as it is on disk. */
  const startMap = (pid: number) => {
    w.map = { pid, block: "block:m", cwd: "/", argv: [BIN, "map"], binary: BIN, stamp: stampOf(w.disk.get(BIN))! }
    w.mapRunning = true
  }
  /** `bun run build:cli` over the installed binary: a new file. */
  const install = () => {
    const old = w.disk.get(BIN)!
    w.disk.set(BIN, { ino: old.ino + 1, size: old.size + 7, mtimeMs: w.clock + 5_000 })
  }
  let state: WatchState = initialState(deps)
  const step = async () => {
    state = await Effect.runPromise(tick(deps, state))
    return state
  }
  return { w, deps, startMap, install, step }
}

describe("the stale-binary detector", () => {
  test("a map is stale once the binary on disk changes, and not before", () => {
    const { w, startMap, install } = world()
    startMap(10)
    const current = () => stampOf(w.disk.get(BIN))
    expect(staleMap(w.map!, current())).toBe(false)
    install()
    expect(staleMap(w.map!, current())).toBe(true)
    // From source (no stamp recorded) or no binary to read: never stale.
    expect(staleMap({ ...w.map!, stamp: undefined } as MapRecord, current())).toBe(false)
    expect(staleMap(w.map!, undefined)).toBe(false)
  })

  test("after an install the watch restarts the stale map once, and warns once that the runner is stale too", async () => {
    const { w, startMap, install, step } = world()
    startMap(10)
    await step()
    expect(w.actions).toEqual([])
    w.clock += 2_000
    install()
    await step()
    expect(w.actions).toEqual(["restart 10"])
    expect(w.logs.filter((l) => l.startsWith("warn:"))).toEqual([
      `warn: agent-board changed on disk (${BIN}) since this runner started: it runs the old code until it is restarted`,
    ])
    // The new map has not written its record yet: no second restart before retryMs.
    w.clock += 2_000
    await step()
    expect(w.actions).toEqual(["restart 10"])
    // The new map starts on the new binary: nothing more to do, even after retryMs.
    startMap(11)
    w.clock += retryMs
    await step()
    expect(w.actions).toEqual(["restart 10"])
    expect(w.logs.filter((l) => l.startsWith("warn:"))).toHaveLength(1)
  })

  test("a map that never came back is restarted again after retryMs", async () => {
    const { w, startMap, install, step } = world()
    startMap(10)
    install()
    await step()
    w.clock += retryMs
    await step()
    expect(w.actions).toEqual(["restart 10", "restart 10"])
  })

  test("a map running another agent-board path is compared with that path: restarted once after its install, never forever (#12574 probe)", async () => {
    const { w, deps, step } = world()
    // The runner is /runner/agent-board; the map runs /other/agent-board. Nothing is installed.
    const OTHER = "/other/agent-board"
    w.disk.set(OTHER, { ino: 50, size: 300, mtimeMs: 7_000 })
    const runner = { ...deps, binary: "/runner/agent-board" }
    w.disk.set("/runner/agent-board", { ino: 9, size: 90, mtimeMs: 900 })
    w.map = { pid: 10, block: "block:m", cwd: "/", argv: [OTHER, "map"], binary: OTHER, stamp: stampOf(w.disk.get(OTHER))! }
    let state = initialState(runner)
    for (let i = 0; i < 4; i++) {
      state = await Effect.runPromise(tick(runner, state))
      w.clock += retryMs + 1_000
    }
    expect(w.actions).toEqual([])
    // An install over the map's own binary restarts it once; the new map records the new stamp.
    const old = w.disk.get(OTHER)!
    w.disk.set(OTHER, { ...old, ino: old.ino + 1 })
    state = await Effect.runPromise(tick(runner, state))
    expect(w.actions).toEqual(["restart 10"])
    w.map = { ...w.map, pid: 11, stamp: stampOf(w.disk.get(OTHER))! }
    for (let i = 0; i < 4; i++) {
      w.clock += retryMs + 1_000
      state = await Effect.runPromise(tick(runner, state))
    }
    expect(w.actions).toEqual(["restart 10"])
  })

  test("a map that is not running is not restarted, and a map from source is never stale", async () => {
    const { w, startMap, install, step } = world()
    startMap(10)
    w.mapRunning = false
    install()
    await step()
    startMap(12)
    w.map = { ...w.map!, stamp: undefined } as MapRecord
    install()
    w.clock += retryMs
    await step()
    expect(w.actions).toEqual([])
  })
})

describe("HQ's map from before records (the 2026-12-08 map that hid #12481)", () => {
  test("HQ's map with no record is restarted once it has gone graceMs without one", async () => {
    const { w, step } = world()
    w.hqMap = "block:old"
    await step()
    w.clock += graceMs - 2_000
    await step()
    expect(w.actions).toEqual([])
    w.clock += 2_000
    await step()
    expect(w.actions).toEqual(["restart block:old"])
    expect(w.logs).toContain("info: restarted the HQ map (block:old): it wrote no record, so it runs an agent-board from before this one")
  })

  test("a map that writes its record within the grace is left alone", async () => {
    const { w, startMap, step } = world()
    w.hqMap = "block:m"
    await step()
    w.clock += 2_000
    startMap(10)
    await step()
    w.clock += graceMs
    await step()
    expect(w.actions).toEqual([])
  })

  test("a runner with another XDG_STATE_HOME leaves HQ's map alone: no restart, no second map, said once", async () => {
    // `up` recorded HQ in its state dir; a demo runner has its own.
    const live = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "hq-live-")) }
    const demo = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "hq-demo-")) }
    writeHqRecord({ session: "hq:1" }, live)
    expect(readHqSession(live)).toBe("hq:1")
    expect(readHqSession(demo)).toBeUndefined()

    const { w, step } = world()
    w.ownHq = () => readHqSession(demo)
    w.hqMap = "block:live-map"
    for (let i = 0; i < 4; i++) {
      await step()
      w.clock += graceMs + retryMs
    }
    w.questions = Result.succeed(["412"])
    await step()
    expect(w.actions).toEqual(["nudge 412"])
    // No map in HQ at all: it opens none there either.
    w.hqMap = undefined
    w.questions = Result.succeed(["412", "415"])
    await step()
    expect(w.actions).toEqual(["nudge 412", "nudge 412,415"])
    expect(w.logs.filter((l) => l.includes("not this runner's"))).toEqual([
      "info: HQ is not this runner's (agent-board up did not record it in this state dir): leaving its map alone",
    ])

    // HQ's own runner (the state dir up recorded it in) does restart it.
    const own = world()
    own.w.ownHq = () => readHqSession(live)
    own.w.hqMap = "block:live-map"
    await own.step()
    own.w.clock += graceMs
    await own.step()
    expect(own.w.actions).toEqual(["restart block:live-map"])
  })

  test("an HQ that up recorded is no longer the one Rex shows (HQ reopened): left alone", async () => {
    const { w, step } = world()
    w.ownHq = () => "hq:old"
    w.hqMap = "block:m"
    await step()
    w.clock += graceMs + retryMs
    await step()
    expect(w.actions).toEqual([])
  })

  test("a new question with HQ's map running (no record yet) opens no second map", async () => {
    const { w, step } = world()
    w.hqMap = "block:m"
    w.questions = Result.succeed(["412"])
    await step()
    expect(w.actions).toEqual(["nudge 412"])
  })
})

describe("new owner questions", () => {
  test("a new question nudges the map with every question waiting; one already seen does not", async () => {
    const { w, startMap, step } = world()
    startMap(10)
    w.questions = Result.succeed(["412"])
    await step()
    expect(w.actions).toEqual(["nudge 412"])
    await step()
    w.questions = Result.succeed(["412", "415"])
    await step()
    expect(w.actions).toEqual(["nudge 412", "nudge 412,415"])
    expect(w.logs).toContain("info: new question for the owner: #415")
  })

  test("with no map running, a new question opens one", async () => {
    const { w, step } = world()
    w.questions = Result.succeed(["412"])
    await step()
    expect(w.actions).toEqual(["nudge 412", "open"])
  })

  test("a board read error is logged once, and is not taken for 'no questions'", async () => {
    const { w, startMap, step } = world()
    startMap(10)
    w.questions = Result.succeed(["412"])
    await step()
    w.questions = Result.fail("connect ECONNREFUSED")
    await step()
    await step()
    expect(w.logs.filter((l) => l.includes("ECONNREFUSED"))).toEqual(["warn: could not read the owner's questions: connect ECONNREFUSED"])
    // Back again with the same question: it was never forgotten, so no new nudge.
    w.questions = Result.succeed(["412"])
    await step()
    expect(w.actions).toEqual(["nudge 412"])
    expect(w.logs).toContain("info: the owner's questions can be read again")
  })
})

describe("the files HQ shares", () => {
  test("the map's record and the nudge, under XDG_STATE_HOME", () => {
    const env = { XDG_STATE_HOME: mkdtempSync(join(tmpdir(), "hq-watch-")) }
    expect(readMapRecord(env)).toBeUndefined()
    const record: MapRecord = { pid: 42, block: "block:m", cwd: "/tmp", argv: [BIN, "map"], binary: BIN, stamp: "1:2:3" }
    writeMapRecord(record, env)
    expect(readMapRecord(env)).toEqual(record)
    expect(nudgeStamp(env)).toBeUndefined()
    nudgeMap(["412"], env)
    const first = nudgeStamp(env)
    expect(first).toBeDefined()
    nudgeMap(["412", "415"], env)
    expect(nudgeStamp(env)).not.toBe(first)
  })

  test("a Rex restart opens the new map below the old block, under its label and with its config and state, then closes the old one", async () => {
    const calls: Array<ReadonlyArray<string>> = []
    let inspect = JSON.stringify({ block: { label: "demo-map" } })
    const run = (argv: ReadonlyArray<string>) =>
      Effect.sync(() => (calls.push(argv), { exitCode: 0, stdout: argv[2] === "inspect" ? inspect : "{}", stderr: "" }))
    await Effect.runPromise(rexRestartMap(run, "ab-map")({ pid: 1, block: "block:m", cwd: "/home", argv: [BIN, "map"] }))
    expect(calls).toEqual([
      ["rex", "block", "inspect", "-s", "block:m", "block:m", "--json"],
      ["rex", "run", "-s", "block:m", "-b", "block:m", "--split", "below", "--ratio", "50", "--label", "demo-map", "--focus=false", "-c", "/home", "--json", "--", BIN, "map"],
      ["rex", "block", "close", "-s", "block:m", "block:m"],
    ])
    // The map's config and state go with it to the new map.
    calls.length = 0
    await Effect.runPromise(rexRestartMap(run, "ab-map")({ pid: 1, block: "block:m", cwd: "/", argv: [BIN, "map"], env: { XDG_CONFIG_HOME: "/c", XDG_STATE_HOME: "/s" } }))
    expect(calls[1]!.slice(-5)).toEqual(["/usr/bin/env", "XDG_CONFIG_HOME=/c", "XDG_STATE_HOME=/s", BIN, "map"])
    expect(mapEnv({ XDG_CONFIG_HOME: "/c", HOME: "/h", AGENT_BOARD_HOST: "rex", XDG_STATE_HOME: "" })).toEqual({ XDG_CONFIG_HOME: "/c", AGENT_BOARD_HOST: "rex" })
    // Rex cannot say: HQ's map label.
    calls.length = 0
    inspect = "not json"
    await Effect.runPromise(rexRestartMap(run, "ab-map")({ pid: 1, block: "block:m", cwd: "/home", argv: [BIN, "map"] }))
    expect(calls[1]).toContain("ab-map")
    const failed = await Effect.runPromise(Effect.result(rexRestartMap(run, "ab-map")({ pid: 1, cwd: "/", argv: [] })))
    expect(Result.isFailure(failed)).toBe(true)
  })
})
