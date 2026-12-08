/**
 * 1Password references in config.toml: a secret written `op://vault/item/field` is read with `op read`
 * once per process, kept Redacted, written back as written; errors name the reference, never a value.
 * A session never runs `op`: the runner hands it the values in its environment. A fake `op` on PATH
 * logs each call.
 */
import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect, Fiber, Layer, Redacted, Result } from "effect"
import { TestClock } from "effect/testing"
import { type AgentsConfig, preflight, resolveAgent, run, SessionSpec } from "@agent-board/runner"
import { clearOpCache, readOpRef } from "../packages/cli/src/opRef.ts"
import { decodeBoardConfig, decodeSettings, platformLayer, readSettings, writeSettings } from "../packages/cli/src/settings.ts"
import { opReferences, sessionSecretEnv } from "../packages/cli/src/agentsConfig.ts"
import { encodeToml, parseToml } from "../packages/cli/src/toml.ts"
import { captureLogs, defaultAgents, FakeBoard, FakeHost, layers, makeTask } from "./support/runner/fakes.ts"
import { MAIN } from "./support/cli-board.ts"
import { BUN } from "./support/cli-world.ts"

const dir = mkdtempSync(join(tmpdir(), "ab-opref-"))
const TOKEN = "t".repeat(40)
const TOKEN_REF = "op://Personal/Agent Board/token"
const KEY_REF = "op://Personal/Agent Board/TYPESAFE_API_KEY"
const KEY = "typesafe-key-value"

/** A directory holding a fake `op`: answers the two references above, else "no field"; FAKE_OP=signedout signs it out. */
const fakeOp = (() => {
  const bin = join(dir, "bin")
  const log = join(dir, "op-calls.log")
  mkdirSync(bin, { recursive: true })
  writeFileSync(
    join(bin, "op"),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
[ "$FAKE_OP" = signedout ] && { echo '[ERROR] 2026/12/08 10:00:00 You are not currently signed in. Please run \`op signin --help\` for instructions' >&2; exit 1; }
[ "$1 $2" = "read --no-newline" ] || exit 2
ref="$3"
if [ "$3" = --account ]; then ref="$5"
elif [ "$FAKE_OP" = multi ]; then echo '[ERROR] 2026/12/08 10:00:00 could not read secret: error initializing client: multiple accounts found. Use the --account flag or set the OP_ACCOUNT environment variable to select an account.' >&2; exit 1
fi
case "$ref" in
  '${TOKEN_REF}') printf '%s' '${TOKEN}' ;;
  '${KEY_REF}') printf '%s' '${KEY}' ;;
  *) echo "[ERROR] 2026/12/08 10:00:00 could not read secret '$ref': item 'Agent Board' does not have a field 'missing'" >&2; exit 1 ;;
esac
`,
  )
  chmodSync(join(bin, "op"), 0o755)
  return { bin, log, PATH: `${bin}:/usr/bin:/bin` }
})()

const calls = (): Array<string> => (existsSync(fakeOp.log) ? readFileSync(fakeOp.log, "utf8").split("\n").filter((l) => l !== "") : [])

afterEach(() => {
  clearOpCache()
  writeFileSync(fakeOp.log, "")
})

const good = { url: "https://example.com/api/board", machine: "m1", serve: ["lead"], maxSessions: 2, defaultRoot: "/tmp/w" }
const decode = (raw: unknown, env: Record<string, string | undefined>) =>
  Effect.runPromise(Effect.result(decodeSettings(raw, "/x/config.toml", env)))

describe("op:// references", () => {
  test("the token is read with op read (a reference with a space), kept Redacted, and never printed", async () => {
    const r = await decode({ ...good, token: TOKEN_REF }, { PATH: fakeOp.PATH })
    expect(Result.isSuccess(r)).toBe(true)
    const settings = Result.getOrThrow(r)
    expect(Redacted.value(settings.token)).toBe(TOKEN)
    expect(String(settings.token)).not.toContain(TOKEN)
    expect(calls()).toEqual([`read --no-newline ${TOKEN_REF}`])
  })

  test("op runs once per reference per process", async () => {
    for (let i = 0; i < 3; i++) await decode({ ...good, token: TOKEN_REF }, { PATH: fakeOp.PATH })
    expect(Result.isSuccess(readOpRef(TOKEN_REF, { PATH: fakeOp.PATH }))).toBe(true)
    expect(calls()).toHaveLength(1)
  })

  test("a missing item or field is an error naming the reference", async () => {
    const ref = "op://Personal/Agent Board/missing"
    const r = await decode({ ...good, token: ref }, { PATH: fakeOp.PATH })
    expect(Result.isFailure(r) && r.failure.message).toBe(
      `settings file /x/config.toml: token: ${ref}: no such vault, item or field in 1Password`,
    )
  })

  test("signed out or locked is an error naming the reference and saying how to unlock", async () => {
    const r = await decode({ ...good, token: TOKEN_REF }, { PATH: fakeOp.PATH, FAKE_OP: "signedout" })
    expect(Result.isFailure(r) && r.failure.message).toBe(
      `settings file /x/config.toml: token: 1Password is signed out or locked, so ${TOKEN_REF} could not be read: unlock the 1Password app or run \`op signin\`, then try again`,
    )
    // A failure is not cached: the next read tries again.
    expect(Result.isSuccess(await decode({ ...good, token: TOKEN_REF }, { PATH: fakeOp.PATH }))).toBe(true)
  })

  test("with more than one account signed in, opAccount picks one; without it, an error saying to set it", async () => {
    const env = { PATH: fakeOp.PATH, FAKE_OP: "multi" }
    const without = await decode({ ...good, token: TOKEN_REF }, env)
    expect(Result.isFailure(without) && without.failure.message).toBe(
      `settings file /x/config.toml: token: op is signed in to more than one 1Password account, so ${TOKEN_REF} could not be read: set opAccount in config.toml (op's --account, e.g. my.1password.com)`,
    )
    const withAccount = await decode({ ...good, opAccount: "my.1password.com", token: TOKEN_REF }, env)
    expect(Result.isSuccess(withAccount)).toBe(true)
    expect(calls().at(-1)).toBe(`read --no-newline --account my.1password.com ${TOKEN_REF}`)
  })

  test("op not installed is an error naming the reference", async () => {
    const r = await decode({ ...good, token: TOKEN_REF }, { PATH: "/usr/bin:/bin" })
    expect(Result.isFailure(r) && r.failure.message).toBe(
      `settings file /x/config.toml: token: op (the 1Password CLI) is not installed or not on the PATH, so ${TOKEN_REF} could not be read`,
    )
  })

  test("a value too short to be a token is refused naming the reference, not the value", async () => {
    const short = "op://Personal/Agent Board/short"
    const original = readFileSync(join(fakeOp.bin, "op"), "utf8")
    writeFileSync(join(fakeOp.bin, "op"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${fakeOp.log}'\nprintf 'short-secret'\n`)
    try {
      const r = await decode({ ...good, token: short }, { PATH: fakeOp.PATH })
      expect(Result.isFailure(r) && r.failure.message).toContain(short)
      expect(Result.isFailure(r) && r.failure.message).not.toContain("short-secret")
    } finally {
      // Restore the fake for the other tests.
      writeFileSync(join(fakeOp.bin, "op"), original)
    }
  })

  test("inside a session, AGENT_BOARD_TOKEN is used and op never runs; without it, a refusal naming the reference", async () => {
    const session = { PATH: fakeOp.PATH, AGENT_BOARD_ROLE: "implementer", AGENT_BOARD_MACHINE: "m1" }
    const withToken = await decode({ ...good, token: TOKEN_REF }, { ...session, AGENT_BOARD_TOKEN: TOKEN })
    expect(Redacted.value(Result.getOrThrow(withToken).token)).toBe(TOKEN)
    const without = await decode({ ...good, token: TOKEN_REF }, session)
    expect(Result.isFailure(without) && without.failure.message).toBe(
      `settings file /x/config.toml: token: ${TOKEN_REF} is a 1Password reference, and a session never runs op: the runner hands sessions the value in their environment`,
    )
    expect(calls()).toEqual([])
  })

  test("the token is written back as the op:// reference; the file never holds the value", async () => {
    const path = join(dir, "rewrite.toml")
    writeFileSync(path, encodeToml({ ...good, token: TOKEN_REF }))
    // readSettings reads this process's environment: no session, no token there, the fake op on PATH.
    const names = ["PATH", "AGENT_BOARD_TOKEN", "AGENT_BOARD_ROLE", "AGENT_BOARD_TASK", "AGENT_BOARD_PROJECT"] as const
    const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]))
    for (const n of names) delete process.env[n]
    process.env.PATH = fakeOp.PATH
    try {
      const settings = await Effect.runPromise(readSettings(path).pipe(Effect.provide(platformLayer)))
      // Compared, never diffed: a failure must not print a token.
      expect(sessionSecretEnv(settings).AGENT_BOARD_TOKEN === TOKEN).toBe(true)
      await Effect.runPromise(writeSettings({ ...settings, machine: "m2" }, path).pipe(Effect.provide(platformLayer)))
      // Settings made fresh (not decoded) with the same token keep the file's reference too.
      await Effect.runPromise(writeSettings({ ...settings, machine: "m2", token: Redacted.make(TOKEN), maxSessions: 3 }, path).pipe(Effect.provide(platformLayer)))
    } finally {
      for (const n of names) {
        if (saved[n] === undefined) delete process.env[n]
        else process.env[n] = saved[n]
      }
    }
    const text = readFileSync(path, "utf8")
    expect(Result.getOrThrow(parseToml(text))).toMatchObject({ token: TOKEN_REF, machine: "m2", maxSessions: 3 })
    expect(text).not.toContain(TOKEN)
    expect(calls()).toHaveLength(1)
  })

  test("[board] databaseUrl may be op:// too", async () => {
    const raw = { url: "http://localhost:8788/api/board", board: { databaseUrl: KEY_REF } }
    const r = await Effect.runPromise(decodeBoardConfig(raw, "/x/config.toml", { PATH: fakeOp.PATH }))
    expect(r._tag === "Some" && Redacted.value(r.value.databaseUrl)).toBe(KEY)
  })
})

describe("op:// in the agents env", () => {
  const agents: AgentsConfig = {
    ...defaultAgents,
    file: { ...defaultAgents.file, env: { TYPESAFE_API_KEY: KEY_REF, PLAIN: "x" } },
  }

  test("the runner's resolver reads it: the session gets the value, hidden in the prompt, cut out of logs", () => {
    expect(opReferences(agents)).toEqual([KEY_REF])
    const r = Result.getOrThrow(resolveAgent(agents, "implementer", {}, {}, (ref) => readOpRef(ref, { PATH: fakeOp.PATH })))
    expect(r.env).toMatchObject({ TYPESAFE_API_KEY: KEY, PLAIN: "x" })
    expect(r.promptEnv).toMatchObject({ TYPESAFE_API_KEY: "[hidden]", PLAIN: "x" })
    expect(r.secrets).toEqual([KEY])
    expect(r.unresolved).toEqual([])
  })

  test("without a resolver it is left out and shown as written; nothing runs op", () => {
    const r = Result.getOrThrow(resolveAgent(agents, "implementer", {}, {}))
    expect(r.env.PLAIN).toBe("x")
    expect("TYPESAFE_API_KEY" in r.env).toBe(false)
    expect(r.promptEnv.TYPESAFE_API_KEY).toBe(KEY_REF)
    expect(calls()).toEqual([])
  })

  test("one the runner cannot read fails the task with the reason, and no session starts", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("413", "implementer", "suppco", "Add retry."))
    const broken: AgentsConfig = { ...agents, file: { ...agents.file, env: { TYPESAFE_API_KEY: "op://Personal/Agent Board/missing" } } }
    await Effect.gen(function*() {
      const runner = yield* Effect.forkChild(run)
      yield* TestClock.adjust("10 millis")
      yield* TestClock.adjust("30 seconds").pipe(Effect.ensuring(Fiber.interrupt(runner)))
    }).pipe(
      Effect.provide(Layer.mergeAll(
        layers(board, host, { agents: () => Effect.succeed(broken), resolveRef: (ref) => readOpRef(ref, { PATH: fakeOp.PATH }) }),
        captureLogs().layer,
        TestClock.layer(),
      )),
      Effect.runPromise,
    )
    expect(host.starts).toEqual([])
    expect(board.calls.fail).toEqual([{
      task: "413",
      reason:
        "could not start a session: env TYPESAFE_API_KEY: op://Personal/Agent Board/missing: no such vault, item or field in 1Password",
    }])
  })

  test("the runner hands each session the resolved token and agents env; neither is in its prompt", async () => {
    const board = new FakeBoard()
    const host = new FakeHost()
    board.add(makeTask("414", "implementer", "suppco", "Add retry."))
    await Effect.gen(function*() {
      const runner = yield* Effect.forkChild(run)
      yield* TestClock.adjust("10 millis")
      yield* Fiber.interrupt(runner)
    }).pipe(
      Effect.provide(Layer.mergeAll(
        layers(board, host, {
          agents: () => Effect.succeed(agents),
          resolveRef: (ref) => readOpRef(ref, { PATH: fakeOp.PATH }),
          secretEnv: { AGENT_BOARD_TOKEN: TOKEN },
        }),
        captureLogs().layer,
        TestClock.layer(),
      )),
      Effect.runPromise,
    )
    expect(host.starts).toHaveLength(1)
    const spec = host.starts[0]!
    expect(spec.env).toMatchObject({ AGENT_BOARD_TOKEN: TOKEN, TYPESAFE_API_KEY: KEY })
    expect(spec.prompt).not.toContain(TOKEN)
    expect(spec.prompt).not.toContain(KEY)
  })
})

describe("a session's agent-board never runs op", () => {
  const cfg = join(dir, "cfg")
  mkdirSync(join(cfg, "agent-board"), { recursive: true })
  writeFileSync(
    join(cfg, "agent-board", "config.toml"),
    encodeToml({ url: "http://127.0.0.1:1/api/board", machine: "m1", serve: ["implementer"], maxSessions: 1, defaultRoot: dir, token: TOKEN_REF }),
    { mode: 0o600 },
  )
  // The session's agent-board: this checkout's CLI, first on PATH, beside the fake op.
  const abBin = join(dir, "ab-bin")
  mkdirSync(abBin, { recursive: true })
  writeFileSync(join(abBin, "agent-board"), `#!/bin/sh\nexec '${BUN}' --no-env-file '${MAIN}' "$@"\n`)
  chmodSync(join(abBin, "agent-board"), 0o755)
  const sessionEnv = {
    PATH: `${abBin}:${fakeOp.PATH}`,
    HOME: dir,
    XDG_CONFIG_HOME: cfg,
    AGENT_BOARD_ROLE: "implementer",
    AGENT_BOARD_MACHINE: "m1",
    AGENT_BOARD_PROJECT: "p",
  }
  const spec = (env: Record<string, string>) =>
    new SessionSpec({ name: "p-1-implementer", cwd: dir, command: ["claude"], prompt: "x", env, role: "implementer" })

  test("with AGENT_BOARD_TOKEN from the runner, `context show` reads the settings without op", async () => {
    const proc = Bun.spawnSync([join(abBin, "agent-board"), "context", "show"], {
      env: { ...sessionEnv, AGENT_BOARD_TOKEN: TOKEN },
      stdout: "pipe",
      stderr: "pipe",
    })
    const said = proc.stdout.toString() + proc.stderr.toString()
    expect(said).not.toContain("1Password")
    expect(said).not.toContain(TOKEN)
    expect(calls()).toEqual([])
  }, 30_000)

  test("without it, the preflight fails the session with the reason, and op never runs", async () => {
    const r = await Effect.runPromise(Effect.result(preflight(spec(sessionEnv), { baseEnv: {} })))
    expect(Result.isFailure(r) && r.failure.reason).toContain(
      `token: ${TOKEN_REF} is a 1Password reference, and a session never runs op`,
    )
    expect(calls()).toEqual([])
  }, 30_000)
})
