/**
 * Per-bot tokens (#12027, #12052): issue, list, rotate, revoke; only the sha256 is stored; a bearer
 * token resolves to the Caller its record fixes; revoked and unknown tokens are refused. The store
 * contract runs on memory always, and on Postgres when AGENT_BOARD_TEST_PG names a throwaway
 * database (see test/board-serve-pg.test.ts for setting one up). The CLI bodies (`agent-board
 * token …`) run on memory with a fake op.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Cause, Effect, Exit, Layer, Logger, Option, Redacted, References } from "effect"
import {
  BotTokenStore,
  hashBotToken,
  issue,
  list,
  resolve,
  revoke,
  rotate,
  type StoredBotToken,
} from "@agent-board/bot-tokens"
import { layerPostgres, table } from "@agent-board/bot-tokens/postgres"
import { tokenList, tokenNew, tokenRevoke, tokenRotate } from "../packages/cli/src/commands/token.ts"
import type { OpRun } from "../packages/cli/src/opWrite.ts"

const PG = process.env.AGENT_BOARD_TEST_PG
const { default: pg } = (await import(Bun.resolveSync("pg", `${import.meta.dir}/../packages/bot-tokens`))) as typeof import("pg")

/** Every log line written while running `effect`, at every level. */
const logged: Array<string> = []
const capture = Layer.mergeAll(
  Logger.layer([Logger.make((o) => void logged.push(JSON.stringify(o.message)))]),
  Layer.succeed(References.MinimumLogLevel, "All"),
)

/** The failure's tag, or "ok". */
const tagOf = <A, E extends { _tag: string }>(exit: Exit.Exit<A, E>): string =>
  Exit.isSuccess(exit) ? "ok" : Option.match(Cause.findErrorOption(exit.cause), { onNone: () => "defect", onSome: (e) => e._tag })

const raw = (store: BotTokenStore["Service"]) => Effect.runPromise(store.list)

type StoreCase = { name: string; layer: () => Layer.Layer<BotTokenStore, unknown>; skip: boolean }

let pool: InstanceType<typeof pg.Pool> | undefined
const cases: ReadonlyArray<StoreCase> = [
  { name: "memory", layer: () => BotTokenStore.layerMemory, skip: false },
  { name: "postgres (AGENT_BOARD_TEST_PG)", layer: () => layerPostgres(pool!), skip: !PG },
]

if (PG) {
  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: PG, max: 2 })
    await pool.query(`drop table if exists ${table}`)
  })
  afterAll(async () => {
    await pool?.query(`drop table if exists ${table}`)
    await pool?.end()
  })
}

for (const c of cases) {
  describe.skipIf(c.skip)(`bot tokens on ${c.name}`, () => {
    /** Run with a fresh store (Postgres: an empty table), capturing logs. */
    const run = async <A, E>(body: (store: BotTokenStore["Service"]) => Effect.Effect<A, E, BotTokenStore>) => {
      if (c.name.startsWith("postgres")) await pool!.query(`drop table if exists ${table}`)
      return Effect.runPromise(
        Effect.gen(function*() {
          const store = yield* BotTokenStore
          return yield* body(store)
        }).pipe(Effect.provide(Layer.merge(c.layer(), capture))) as Effect.Effect<A, never, never>,
      )
    }

    test("new: abt_ token, record fixed to role, project and machine; the store keeps only its sha256", async () => {
      logged.length = 0
      const { issued, rows } = await run((store) =>
        Effect.gen(function*() {
          const issued = yield* issue({ role: "implementer", project: "agent-board", machine: "devin-1" })
          return { issued, rows: yield* store.list }
        })
      )
      const plaintext = Redacted.value(issued.plaintext)
      expect(plaintext).toMatch(/^abt_[A-Za-z0-9_-]{43}$/)
      expect(String(issued.plaintext)).not.toContain(plaintext)
      expect(issued.token.id).toMatch(/^bt_[0-9a-f]{12}$/)
      expect(issued.token).toMatchObject({ role: "implementer", machine: "devin-1", label: "implementer agent-board on devin-1" })
      expect(issued.token.project).toEqual(Option.some("agent-board"))
      expect(Option.isNone(issued.token.lastUsed) && Option.isNone(issued.token.revoked)).toBe(true)
      expect("hash" in issued.token).toBe(false)
      expect(rows).toHaveLength(1)
      const row = rows[0] as StoredBotToken
      expect(row.hash).toBe(await Effect.runPromise(hashBotToken(plaintext)))
      expect(JSON.stringify(row)).not.toContain(plaintext)
      if (c.name.startsWith("postgres")) {
        const dump = JSON.stringify((await pool!.query(`select * from ${table}`)).rows)
        expect(dump).not.toContain(plaintext)
      }
      expect(logged.join("\n")).not.toContain(plaintext)
    })

    test("list: every token, oldest first, without hashes; revoked ones stay", async () => {
      const tokens = await run(() =>
        Effect.gen(function*() {
          const a = yield* issue({ role: "lead", project: "suppco", machine: "grok-1", label: "grok lead" })
          yield* Effect.sleep("5 millis")
          yield* issue({ role: "reviewer", project: "suppco", machine: "devin-2" })
          yield* revoke(a.token.id)
          return yield* list
        })
      )
      expect(tokens.map((t) => [t.role, Option.getOrNull(t.project), t.machine, t.label, Option.isSome(t.revoked)])).toEqual([
        ["lead", "suppco", "grok-1", "grok lead", true],
        ["reviewer", "suppco", "devin-2", "reviewer suppco on devin-2", false],
      ])
      for (const t of tokens) expect("hash" in t).toBe(false)
    })

    test("resolve: the Caller comes from the record (no task), and the use is noted", async () => {
      logged.length = 0
      const { bot, issued, after } = await run(() =>
        Effect.gen(function*() {
          const issued = yield* issue({ role: "lead", project: "agent-board", machine: "devin-1" })
          const bot = yield* resolve(issued.plaintext)
          return { bot, issued, after: yield* list }
        })
      )
      expect(bot.tokenId).toBe(issued.token.id)
      expect(bot.caller).toEqual({ role: "lead", machine: "devin-1", project: Option.some("agent-board"), task: Option.none() })
      expect(Option.isSome(after[0]!.lastUsed)).toBe(true)
      expect(logged.join("\n")).not.toContain(Redacted.value(issued.plaintext))
    })

    test("resolve refuses an unknown token, a token of another shape, and a revoked one", async () => {
      const tags = await run(() =>
        Effect.gen(function*() {
          const issued = yield* issue({ role: "implementer", project: "agent-board", machine: "devin-1" })
          const plain = Redacted.value(issued.plaintext)
          const unknown = yield* Effect.exit(resolve(Redacted.make(`abt_${"A".repeat(43)}`)))
          const ownerLike = yield* Effect.exit(resolve(Redacted.make("owner-token-".repeat(4))))
          const empty = yield* Effect.exit(resolve(Redacted.make("")))
          yield* revoke(issued.token.id)
          const revoked = yield* Effect.exit(resolve(Redacted.make(plain)))
          return { unknown, ownerLike, empty, revoked, id: issued.token.id, plain }
        })
      )
      for (const e of [tags.unknown, tags.ownerLike, tags.empty]) {
        expect(tagOf(e)).toBe("BotTokenRefused")
        expect((Option.getOrThrow(Cause.findErrorOption((e as Exit.Failure<unknown, any>).cause)) as any).reason).toBe("unknown")
      }
      expect(tagOf(tags.revoked)).toBe("BotTokenRefused")
      const refusal = Option.getOrThrow(Cause.findErrorOption((tags.revoked as Exit.Failure<unknown, any>).cause)) as any
      expect(refusal.reason).toBe("revoked")
      expect(refusal.tokenId).toBe(tags.id)
      expect(refusal.message).not.toContain(tags.plain)
    })

    test("rotate: same id and scope, a new token; the old one is refused at once", async () => {
      const r = await run(() =>
        Effect.gen(function*() {
          const first = yield* issue({ role: "researcher", project: "agent-board", machine: "grok-2" })
          const second = yield* rotate(first.token.id)
          const old = yield* Effect.exit(resolve(first.plaintext))
          const now = yield* resolve(second.plaintext)
          return { first, second, old, now, all: yield* list }
        })
      )
      expect(r.second.token.id).toBe(r.first.token.id)
      expect(Redacted.value(r.second.plaintext)).not.toBe(Redacted.value(r.first.plaintext))
      expect(tagOf(r.old)).toBe("BotTokenRefused")
      expect(r.now.caller).toEqual({ role: "researcher", machine: "grok-2", project: Option.some("agent-board"), task: Option.none() })
      expect(r.all).toHaveLength(1)
    })

    test("rotate or revoke a revoked token is refused, and an unknown id is not found", async () => {
      const r = await run(() =>
        Effect.gen(function*() {
          const t = yield* issue({ role: "implementer", project: "x", machine: "m" })
          yield* revoke(t.token.id)
          return {
            rotate: yield* Effect.exit(rotate(t.token.id)),
            revoke: yield* Effect.exit(revoke(t.token.id)),
            missing: yield* Effect.exit(rotate("bt_000000000000")),
          }
        })
      )
      expect([tagOf(r.rotate), tagOf(r.revoke), tagOf(r.missing)]).toEqual(["BotTokenRevoked", "BotTokenRevoked", "BotTokenNotFound"])
    })
  })
}

describe("issue checks the scope", () => {
  const reason = (o: Parameters<typeof issue>[0]) =>
    Effect.runPromise(
      issue(o).pipe(
        Effect.as("ok"),
        Effect.catchTag("InvalidBotToken", (e) => Effect.succeed(e.message)),
        Effect.provide(BotTokenStore.layerMemory),
      ),
    )

  test("no orchestrator tokens (main stays local); a lead or contributor has a project, an owner token none; names are checked", async () => {
    expect(await reason({ role: "owner", machine: "m" })).toBe("ok")
    expect(await reason({ role: "owner", project: "p", machine: "m" })).toContain("an owner token works in no project")
    expect(await reason({ role: "orchestrator", machine: "m" })).toContain("can't be the orchestrator's")
    expect(await reason({ role: "orchestrator", project: "p", machine: "m" })).toContain("can't be the orchestrator's")
    expect(await reason({ role: "boss", project: "p", machine: "m" })).toContain("role must be one of lead, implementer, reviewer, researcher, owner")
    expect(await reason({ role: "implementer", machine: "m" })).toContain("give --project")
    expect(await reason({ role: "lead", project: "Bad Name", machine: "m" })).toContain("project must be")
    expect(await reason({ role: "lead", project: "p", machine: "Devin 1" })).toContain("machine must be")
    expect(await reason({ role: "lead", project: "p", machine: "m", label: "two\nlines" })).toContain("label must be")
    expect(await reason({ role: "lead", project: "p", machine: "m" })).toBe("ok")
  })
})

describe("agent-board token (CLI bodies, memory store, fake op)", () => {
  const owner = {} as Record<string, string | undefined>

  /** Run CLI bodies on one memory store, collecting what they print. */
  const cli = async (body: Effect.Effect<unknown, unknown, BotTokenStore>) => {
    const out: Array<string> = []
    const log = console.log
    console.log = (...args: Array<unknown>) => void out.push(args.join(" "))
    try {
      const exit = await Effect.runPromiseExit(body.pipe(Effect.provide(BotTokenStore.layerMemory)) as Effect.Effect<unknown, any>)
      return { out: out.join("\n"), exit }
    } finally {
      console.log = log
    }
  }

  /** A fake op: records argv and stdin; `item get` says there is no such item unless `existing` is given. */
  const fakeOp = (existing?: object, fail?: "create") => {
    const calls: Array<{ argv: ReadonlyArray<string>; stdin?: string }> = []
    const run: OpRun = (argv, stdin) =>
      Effect.sync(() => {
        calls.push({ argv, ...(stdin === undefined ? {} : { stdin }) })
        if (argv[1] === "get") {
          // After an edit, get shows the edited item, as op does.
          const edited = calls.findLast((c) => c.argv[1] === "edit")?.stdin
          return existing === undefined
            ? { exitCode: 1, stdout: "", stderr: `[ERROR] "Bots" isn't an item in the "Agent Board" vault` }
            : { exitCode: 0, stdout: edited ?? JSON.stringify(existing), stderr: "" }
        }
        if (fail === "create" && argv[1] === "create") return { exitCode: 1, stdout: "", stderr: "[ERROR] vault is read-only" }
        return { exitCode: 0, stdout: "{}", stderr: "" }
      })
    return { calls, run }
  }

  const newOpts = { role: "implementer", project: Option.some("agent-board"), machine: "devin-1", label: Option.none<string>(), op: Option.none<string>(), json: false }

  test("new prints the token once; list shows it without the token or its hash", async () => {
    let plaintext = ""
    const { out, exit } = await cli(Effect.gen(function*() {
      yield* tokenNew(newOpts, {}, owner)
      const store = yield* BotTokenStore
      const rows = yield* store.list
      yield* tokenList({ json: false }, owner)
      yield* tokenList({ json: true }, owner)
      return rows
    }))
    expect(Exit.isSuccess(exit)).toBe(true)
    const lines = out.split("\n")
    plaintext = lines.find((l) => l.startsWith("abt_"))!
    expect(plaintext).toMatch(/^abt_[A-Za-z0-9_-]{43}$/)
    expect(out.split(plaintext)).toHaveLength(2)
    expect(lines[0]).toMatch(/^issued bt_[0-9a-f]{12}: implementer in agent-board on devin-1/)
    expect(out).toContain("shown once")
    const hash = (Exit.isSuccess(exit) ? (exit.value as ReadonlyArray<StoredBotToken>) : [])[0]!.hash
    expect(out).not.toContain(hash)
    expect(out).toMatch(/bt_[0-9a-f]{12} {2}implementer in agent-board on devin-1 {2}"implementer agent-board on devin-1" {2}created .*, never used/)
    expect(out).toContain(`"project": "agent-board"`)
  })

  test("new --role orchestrator is refused, and stores nothing", async () => {
    for (const role of ["orchestrator"]) {
      const { exit } = await cli(Effect.gen(function*() {
        const tried = yield* Effect.exit(tokenNew({ ...newOpts, role, project: Option.none() }, {}, owner))
        return { tried, rows: yield* (yield* BotTokenStore).list }
      }))
      const { tried, rows } = (exit as Exit.Success<{ tried: Exit.Exit<unknown, unknown>; rows: ReadonlyArray<unknown> }>).value
      expect(Exit.isFailure(tried)).toBe(true)
      expect(JSON.stringify(tried)).toContain(`can't be the ${role}'s`)
      expect(rows).toHaveLength(0)
    }
  })

  test("new --op writes the token to 1Password on stdin, never in argv, and does not print it", async () => {
    const op = fakeOp()
    const { out, exit } = await cli(tokenNew({ ...newOpts, op: Option.some("op://Agent Board/Bots/devin-1"), json: true }, { run: op.run, account: "my.1password.com" }, owner))
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(op.calls.map((c) => c.argv.slice(0, 2).join(" "))).toEqual(["item get", "item create"])
    const create = op.calls[1]!
    expect(create.argv).toEqual(["item", "create", "--vault", "Agent Board", "--account", "my.1password.com", "-"])
    const template = JSON.parse(create.stdin!)
    expect(template.title).toBe("Bots")
    const value = template.fields.find((f: any) => f.label === "devin-1").value as string
    expect(value).toMatch(/^abt_/)
    for (const c of op.calls) expect(c.argv.join(" ")).not.toContain(value)
    expect(out).not.toContain(value)
    expect(JSON.parse(out)).toMatchObject({ op: "op://Agent Board/Bots/devin-1", token: { role: "implementer", project: "agent-board" } })
  })

  test("rotate --op edits the existing item's field; the old token is refused", async () => {
    const op = fakeOp({ id: "abc123", title: "Bots", fields: [{ id: "f1", label: "devin-1", type: "CONCEALED", value: "old" }, { id: "n", label: "notes", value: "keep" }] })
    let first = ""
    const { exit } = await cli(Effect.gen(function*() {
      yield* tokenNew(newOpts, {}, owner)
      const [t] = yield* list
      const store = yield* BotTokenStore
      const before = (yield* store.list)[0]!.hash
      yield* tokenRotate({ id: t!.id, op: Option.some("op://Agent Board/Bots/devin-1"), json: false }, { run: op.run }, owner)
      const after = (yield* store.list)[0]!.hash
      return { before, after }
    }))
    expect(Exit.isSuccess(exit)).toBe(true)
    const { before, after } = (exit as Exit.Success<{ before: string; after: string }, never>).value
    expect(after).not.toBe(before)
    const edit = op.calls.find((c) => c.argv[1] === "edit")!
    expect(edit.argv.slice(0, 5)).toEqual(["item", "edit", "abc123", "--vault", "Agent Board"])
    const fields = JSON.parse(edit.stdin!).fields
    expect(fields.find((f: any) => f.label === "notes").value).toBe("keep")
    first = fields.find((f: any) => f.label === "devin-1").value
    expect(first).toMatch(/^abt_/)
    expect(await Effect.runPromise(hashBotToken(first))).toBe(after)
  })

  test("an op item edit that exits 0 without the field is a failed write, and rotate keeps the old token", async () => {
    const existing = { id: "abc123", title: "Bots", fields: [{ id: "f1", label: "devin-1", type: "CONCEALED", value: "old" }] }
    const calls: Array<ReadonlyArray<string>> = []
    const run: OpRun = (argv) =>
      Effect.sync(() => {
        calls.push(argv)
        return argv[1] === "get" ? { exitCode: 0, stdout: JSON.stringify(existing), stderr: "" } : { exitCode: 0, stdout: "{}", stderr: "" }
      })
    const { exit } = await cli(Effect.gen(function*() {
      yield* tokenNew(newOpts, {}, owner)
      const [t] = yield* list
      const before = (yield* (yield* BotTokenStore).list)[0]!.hash
      const tried = yield* Effect.exit(tokenRotate({ id: t!.id, op: Option.some("op://Agent Board/Bots/devin-1"), json: false }, { run }, owner))
      return { tried, before, after: (yield* (yield* BotTokenStore).list)[0]!.hash }
    }))
    const { tried, before, after } = (exit as Exit.Success<{ tried: Exit.Exit<unknown, unknown>; before: string; after: string }, never>).value
    expect(Exit.isFailure(tried)).toBe(true)
    expect(JSON.stringify(tried)).toContain("does not hold the new value")
    expect(calls.map((c) => c[1])).toEqual(["get", "edit", "get"])
    expect(after).toBe(before)
  })

  test("a failed 1Password write stores nothing (new) and leaves the old token working (rotate)", async () => {
    const op = fakeOp(undefined, "create")
    const { exit } = await cli(Effect.gen(function*() {
      const failedNew = yield* Effect.exit(tokenNew({ ...newOpts, op: Option.some("op://V/Bots/devin-1") }, { run: op.run }, owner))
      const store = yield* BotTokenStore
      const afterNew = (yield* store.list).length
      const issued = yield* issue({ role: "implementer", project: "agent-board", machine: "devin-1" })
      const failedRotate = yield* Effect.exit(tokenRotate({ id: issued.token.id, op: Option.some("op://V/Bots/devin-1"), json: false }, { run: op.run }, owner))
      const still = yield* resolve(issued.plaintext)
      return { failedNew, afterNew, failedRotate, still }
    }))
    const v = (exit as Exit.Success<any, never>).value
    expect(tagOf(v.failedNew)).toBe("Refused")
    expect(v.afterNew).toBe(0)
    expect(tagOf(v.failedRotate)).toBe("Refused")
    expect(String(Cause.pretty(v.failedRotate.cause))).toContain("op://V/Bots/devin-1")
    expect(v.still.caller.role).toBe("implementer")
  })

  test("revoke, then rotate is refused; a bad id is a usage error", async () => {
    const { out, exit } = await cli(Effect.gen(function*() {
      const issued = yield* issue({ role: "reviewer", project: "agent-board", machine: "grok-1" })
      yield* tokenRevoke({ id: issued.token.id, json: false }, owner)
      return {
        again: yield* Effect.exit(tokenRotate({ id: issued.token.id, op: Option.none(), json: false }, {}, owner)),
        bad: yield* Effect.exit(tokenRevoke({ id: "nope", json: false }, owner)),
      }
    }))
    expect(out).toMatch(/^revoked bt_[0-9a-f]{12}: reviewer in agent-board on grok-1; the bot is refused from now on$/)
    const v = (exit as Exit.Success<any, never>).value
    expect(tagOf(v.again)).toBe("Refused")
    expect(tagOf(v.bad)).toBe("Usage")
  })

  test("only the owner: refused inside another role's session", async () => {
    const { exit } = await cli(Effect.gen(function*() {
      return {
        list: yield* Effect.exit(tokenList({ json: false }, { AGENT_BOARD_ROLE: "implementer" })),
        new: yield* Effect.exit(tokenNew(newOpts, {}, { AGENT_BOARD_ROLE: "lead" })),
        owner: yield* Effect.exit(tokenList({ json: false }, { AGENT_BOARD_ROLE: "owner" })),
      }
    }))
    const v = (exit as Exit.Success<any, never>).value
    expect(tagOf(v.list)).toBe("Refused")
    expect(tagOf(v.new)).toBe("Refused")
    expect(tagOf(v.owner)).toBe("ok")
  })
})
