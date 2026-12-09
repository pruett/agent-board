/**
 * The gateway's HTTP verb API against a real VB board in memory: bots sign in with bot tokens, the
 * gateway reaches the board with its own agent token (no main), and every call is checked against
 * the token's role and project before the protocol's own chain rules.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { type Context, Effect, Exit, Layer, Option, Redacted } from "effect"
import { hashToken } from "@board/auth-token"
import { BotTokenStore, issue, revoke } from "@agent-board/bot-tokens"
import { Board, BoardClaim, Claims, heldBy, type Role, Talk, type TaskId } from "@agent-board/protocol"
import { type Gateway, makeGateway } from "@agent-board/gateway"
import { decodeGatewayConfig, type GatewayConfig } from "../packages/cli/src/settings.ts"
import { configJsonSchema } from "../packages/cli/src/agentsConfig.ts"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

const P = "alpha"
const OTHER = "beta"
/** The gateway's own board token: an agent that can't post in main. */
const GATEWAY_TOKEN = "gateway-agent-token-".repeat(3)
const GATEWAY_CAN = { "p/": "all", "context/": ["read", "post", "react", "label"] }

let tb: TestBoard
let store: Context.Context<BotTokenStore>
let lines: Array<string> = []

const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(tb.as(role, { project: role === "owner" || role === "orchestrator" ? undefined : P, ...opts }))) as Effect.Effect<A, E>,
  )
const talk = <A, E>(role: Role, task: TaskId, f: (t: Talk["Service"]) => Effect.Effect<A, E>, project?: string) =>
  as(role, Talk.use(f), { task, ...(project ? { project } : {}) })

/** A bot token for this role and project, in the gateway's store. */
const token = async (role: string, project?: string) => {
  const issued = await Effect.runPromise(issue({ role, project, machine: "cloud-1" }).pipe(Effect.provide(store)))
  return { id: issued.token.id, plaintext: Redacted.value(issued.plaintext) }
}

const gateway = (limits?: { perMinute?: number; burst?: number; postingPerMinute?: number }): Gateway =>
  makeGateway(
    {
      board: { url: tb.url, token: Redacted.make(GATEWAY_TOKEN) },
      ...(limits ? { limits } : {}),
      log: (line) => lines.push(line),
    },
    Layer.succeedContext(store),
    tb.httpClient,
  )

const call = async (gw: Gateway, verb: string, bearer: string | undefined, body: unknown = {}) => {
  const response = await gw.fetch(
    new Request(`http://gateway.test/v1/${verb}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
      body: JSON.stringify(body),
    }),
  )
  const text = await response.text()
  return { status: response.status, headers: response.headers, body: text === "" ? undefined : JSON.parse(text) }
}

/** Owner requests; the orchestrator triages it and assigns a lead in `project`, as the runner's sessions would. */
const leadTask = async (text: string, project = P) => {
  const request = await tb.request(text)
  const orch = await as("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
  if (Option.isNone(orch)) throw new Error("no orchestrator task")
  await talk("orchestrator", request.id, (t) => t.triage({ intent: "work", summary: text, projects: [project] }))
  const lead = await talk("orchestrator", request.id, (t) => t.assign({ to: "lead", brief: `lead: ${text}`, project }))
  await talk("orchestrator", request.id, (t) => t.wait())
  return lead.id
}

const stateOf = (id: TaskId) => as("owner", Board.use((b) => b.task(id)))

beforeAll(async () => {
  const hash = await Effect.runPromise(hashToken(GATEWAY_TOKEN))
  tb = await startBoard([P, OTHER], {
    env: { BOARD_TOKENS: JSON.stringify({ [hash]: { id: "token:agent:gateway", handle: "gateway", can: GATEWAY_CAN } }) },
  })
  store = await Effect.runPromise(Layer.build(BotTokenStore.layerMemory).pipe(Effect.scoped))
})
afterAll(() => tb.close())

describe("gateway: who may call", () => {
  test("an unknown, a malformed, a missing or a revoked token is 401, and the log names no token", async () => {
    const gw = gateway()
    lines = []
    expect((await call(gw, "inbox", "abt_" + "x".repeat(43))).status).toBe(401)
    expect((await call(gw, "inbox", "not-a-token")).status).toBe(401)
    expect((await call(gw, "inbox", undefined)).status).toBe(401)
    const bot = await token("implementer", P)
    expect((await call(gw, "inbox", bot.plaintext)).status).toBe(200)
    await Effect.runPromise(revoke(bot.id).pipe(Effect.provide(store)))
    const refused = await call(gw, "inbox", bot.plaintext)
    expect(refused.status).toBe(401)
    expect(refused.body._tag).toBe("Unauthorized")
    const last = JSON.parse(lines.at(-1)!)
    expect(last).toMatchObject({ token: bot.id, verb: "inbox", status: 401, error: "Unauthorized" })
    expect(lines.join("\n")).not.toContain(bot.plaintext)
    await gw.dispose()
  })

  test("only /v1/<verb> and /healthz are served: no board route, no inspector, no GET on a verb", async () => {
    const gw = gateway()
    const bot = await token("lead", P)
    const auth = { authorization: `Bearer ${bot.plaintext}` }
    expect((await gw.fetch(new Request("http://gateway.test/healthz"))).status).toBe(200)
    for (const path of ["/api/board/channels", "/api/board/messages", "/inspector", "/", "/v1/request", "/v1/triage", "/v1/relay"]) {
      const r = await gw.fetch(new Request(`http://gateway.test${path}`, { headers: auth }))
      expect([404, 405]).toContain(r.status)
      const p = await gw.fetch(new Request(`http://gateway.test${path}`, { method: "POST", headers: auth, body: "{}" }))
      expect([404, 405]).toContain(p.status)
    }
    expect((await gw.fetch(new Request("http://gateway.test/v1/inbox", { headers: auth }))).status).toBe(404)
    await gw.dispose()
  })
})

describe("gateway: a bot works a task", () => {
  test("a lead claims its task, assigns in its project; an implementer claims that and finishes it", async () => {
    const gw = gateway()
    const lead = await token("lead", P)
    const impl = await token("implementer", P)
    const leadId = await leadTask("add retry")

    const inbox = await call(gw, "inbox", lead.plaintext)
    expect(inbox.status).toBe(200)
    expect(inbox.body.map((t: { id: string }) => t.id)).toContain(leadId)

    // Acting on a task before claiming it is refused.
    const early = await call(gw, "assign", lead.plaintext, { task: leadId, to: "implementer", brief: "x" })
    expect(early.status).toBe(403)
    expect(early.body.reason).toBe("NotHeld")

    const claimed = await call(gw, "claim", lead.plaintext)
    expect(claimed.status).toBe(200)
    expect(claimed.body.task.id).toBe(leadId)
    expect((await stateOf(leadId)).state).toBe("claimed")
    expect((await call(gw, "renew", lead.plaintext, { task: leadId })).status).toBe(200)

    const assigned = await call(gw, "assign", lead.plaintext, { task: leadId, to: "implementer", brief: "add retry to the client" })
    expect(assigned.status).toBe(200)
    expect(assigned.body.channel).toBe(`p/${P}/work`)

    // The implementer's bot takes it and finishes it.
    const got = await call(gw, "claim", impl.plaintext)
    expect(got.body.task.id).toBe(assigned.body.id)
    // Another bot with the same role can't finish what this one holds.
    const impl2 = await token("implementer", P)
    const stolen = await call(gw, "done", impl2.plaintext, { task: assigned.body.id, result: "mine" })
    expect(stolen.status).toBe(403)
    expect(stolen.body.reason).toBe("NotHeld")
    const done = await call(gw, "done", impl.plaintext, { task: assigned.body.id, result: "retry added in abc123" })
    expect(done.status).toBe(200)
    expect((await stateOf(assigned.body.id as TaskId)).state).toBe("completed")

    // The lead finishes too.
    expect((await call(gw, "done", lead.plaintext, { task: leadId, result: "retry shipped" })).status).toBe(200)
    expect((await stateOf(leadId)).state).toBe("completed")
    await gw.dispose()
  })

  test("a lead is refused in another project, and for a role it doesn't assign to", async () => {
    const gw = gateway()
    const lead = await token("lead", P)
    const leadId = await leadTask("scope check")
    const claimed = await call(gw, "claim", lead.plaintext)
    expect(claimed.body.task.id).toBe(leadId)

    const elsewhere = await call(gw, "assign", lead.plaintext, { task: leadId, to: "implementer", brief: "x", project: OTHER })
    expect(elsewhere.status).toBe(403)
    expect(elsewhere.body.reason).toBe("OutOfScope")

    for (const to of ["orchestrator", "lead", "owner"]) {
      const up = await call(gw, "assign", lead.plaintext, { task: leadId, to, brief: "x" })
      expect(up.status).toBe(403)
      expect(up.body.reason).toBe("NotAllowed")
    }

    // A lead token for another project neither sees nor touches this project's tasks.
    const otherLead = await token("lead", OTHER)
    expect((await call(gw, "thread", otherLead.plaintext, { task: leadId })).body.reason).toBe("OutOfScope")
    expect((await call(gw, "cancel", otherLead.plaintext, { task: leadId, reason: "x" })).body.reason).toBe("OutOfScope")
    expect((await call(gw, "tree", otherLead.plaintext, { project: P })).body.reason).toBe("OutOfScope")
    expect((await call(gw, "inbox", otherLead.plaintext)).body.map((t: { id: string }) => t.id)).not.toContain(leadId)
    expect((await call(gw, "claim", otherLead.plaintext)).body.task).toBeNull()

    expect((await call(gw, "thread", lead.plaintext, { task: leadId })).status).toBe(200)
    await gw.dispose()
  })

  test("a contributor can't assign, even from a task it holds", async () => {
    const gw = gateway()
    const lead = await token("lead", P)
    const impl = await token("implementer", P)
    await leadTask("contributor check")
    const leadId = (await call(gw, "claim", lead.plaintext)).body.task.id
    const child = (await call(gw, "assign", lead.plaintext, { task: leadId, to: "implementer", brief: "do it" })).body.id
    expect((await call(gw, "claim", impl.plaintext)).body.task.id).toBe(child)
    const refused = await call(gw, "assign", impl.plaintext, { task: child, to: "reviewer", brief: "review me" })
    expect(refused.status).toBe(403)
    expect(refused.body).toMatchObject({ _tag: "Refused", reason: "NotAllowed" })
    // It asks instead: the task waits, its claim ends, and the lead answers it.
    const asked = await call(gw, "ask", impl.plaintext, { task: child, question: "which client?" })
    expect(asked.status).toBe(200)
    expect((await stateOf(child)).state).toBe("blocked")
    expect((await call(gw, "done", impl.plaintext, { task: child, result: "x" })).body.reason).toBe("NotHeld")
    expect((await call(gw, "answer", lead.plaintext, { ask: asked.body.id, text: "the http one" })).status).toBe(200)
    expect((await stateOf(child)).state).toBe("ready")
    expect((await call(gw, "claim", impl.plaintext)).body.task.id).toBe(child)
    expect((await call(gw, "done", impl.plaintext, { task: child, result: "done" })).status).toBe(200)
    await gw.dispose()
  })

  test("a claim that lapses (not renewed) is no longer held: the bot is refused, and claims the task again", async () => {
    const gw = gateway()
    const lead = await token("lead", P)
    const leadId = await leadTask("lapse check")
    expect((await call(gw, "claim", lead.plaintext)).body.task.id).toBe(leadId)
    // VB's shortest lease is 30 s: end the claim as a lapse would, leaving the task ready with its claim label.
    const asGateway = Board.layer({ url: tb.url, token: GATEWAY_TOKEN, from: "lead" }).pipe(Layer.provide(tb.httpClient))
    await Effect.runPromise(Effect.gen(function*() {
      const held = Option.getOrThrow(yield* heldBy(leadId, lead.id))
      const board = yield* Board
      yield* board.release(new BoardClaim({ task: yield* board.task(leadId), lease: held.lease }))
    }).pipe(Effect.provide(asGateway)))
    const late = await call(gw, "done", lead.plaintext, { task: leadId, result: "too late" })
    expect(late.status).toBe(403)
    expect(late.body.reason).toBe("NotHeld")
    expect((await call(gw, "renew", lead.plaintext, { task: leadId })).body.reason).toBe("NotHeld")
    expect((await call(gw, "claim", lead.plaintext)).body.task.id).toBe(leadId)
    expect((await call(gw, "done", lead.plaintext, { task: leadId, result: "done after all" })).status).toBe(200)
    await gw.dispose()
  })

  test("what a bot posts is capped and plain: too long or with control characters is 400, before the board", async () => {
    const gw = gateway()
    const bot = await token("implementer", P)
    const long = await call(gw, "remember", bot.plaintext, { text: "x".repeat(10_001) })
    expect(long.status).toBe(400)
    const control = await call(gw, "remember", bot.plaintext, { text: "hi\u0007there" })
    expect(control.status).toBe(400)
    const extra = await call(gw, "inbox", bot.plaintext, { role: "owner" })
    expect(extra.status).toBe(200)
    const big = await gw.fetch(new Request("http://gateway.test/v1/remember", {
      method: "POST",
      headers: { authorization: `Bearer ${bot.plaintext}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "y".repeat(70_000) }),
    }))
    expect(big.status).toBe(413)
    expect((await call(gw, "remember", bot.plaintext, { text: "the tests need bun --no-env-file\n<b>not markup</b>" })).status).toBe(200)
    await gw.dispose()
  })
})

describe("gateway: rate limit and log", () => {
  test("past its burst a token gets 429 with Retry-After; another token is not held back", async () => {
    const gw = gateway({ perMinute: 60, burst: 3, postingPerMinute: 2 })
    const a = await token("researcher", P)
    const b = await token("researcher", P)
    for (let i = 0; i < 3; i++) expect((await call(gw, "inbox", a.plaintext)).status).toBe(200)
    const limited = await call(gw, "inbox", a.plaintext)
    expect(limited.status).toBe(429)
    expect(limited.body._tag).toBe("RateLimited")
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThanOrEqual(1)
    expect((await call(gw, "inbox", b.plaintext)).status).toBe(200)

    // Posting verbs have their own, smaller bucket.
    const c = await token("researcher", P)
    expect((await call(gw, "remember", c.plaintext, { text: "one" })).status).toBe(200)
    expect((await call(gw, "remember", c.plaintext, { text: "two" })).status).toBe(200)
    expect((await call(gw, "remember", c.plaintext, { text: "three" })).status).toBe(429)
    await gw.dispose()
  })

  test("one JSON line per call: time, token id, role, verb, task, status, ms; never the token or the text", async () => {
    const gw = gateway()
    const lead = await token("lead", P)
    await leadTask("log check")
    lines = []
    const id = (await call(gw, "claim", lead.plaintext)).body.task.id
    await call(gw, "thread", lead.plaintext, { task: id })
    await call(gw, "remember", lead.plaintext, { text: "secret-looking text abt_zzz" })
    expect(lines).toHaveLength(3)
    const parsed = lines.map((l) => JSON.parse(l))
    expect(parsed[0]).toMatchObject({ token: lead.id, role: "lead", verb: "claim", task: id, status: 200 })
    expect(parsed[1]).toMatchObject({ token: lead.id, role: "lead", verb: "thread", task: id, status: 200 })
    expect(parsed[2]).toMatchObject({ token: lead.id, verb: "remember", task: null, status: 200 })
    for (const p of parsed) {
      expect(typeof p.time).toBe("string")
      expect(typeof p.ms).toBe("number")
    }
    const all = lines.join("\n")
    expect(all).not.toContain(lead.plaintext)
    expect(all).not.toContain("secret-looking")
    await gw.dispose()
  })
})

describe("gateway: its own board token", () => {
  test("the gateway's token can't post in main, so an orchestrator bot's ask is refused before and at the board", async () => {
    const gw = gateway()
    const orch = await token("orchestrator")
    // Its main tasks are never claimed through the gateway.
    await tb.request("an owner request")
    const got = await call(gw, "claim", orch.plaintext)
    expect(got.status).toBe(200)
    expect(got.body.task === null || !String(got.body.task.channel).startsWith("main")).toBe(true)
    // And the board itself refuses the gateway's token in main.
    const posted = await Effect.runPromise(
      Board.use((b) => b.post("main", "from the gateway", {})).pipe(
        Effect.provide(Board.layer({ url: tb.url, token: GATEWAY_TOKEN, from: "orchestrator" }).pipe(Layer.provide(tb.httpClient))),
        Effect.exit,
      ),
    )
    expect(posted._tag).toBe("Failure")
    await gw.dispose()
  })
})

describe("[gateway] in config.toml", () => {
  const decode = (raw: Record<string, unknown>, env: Record<string, string> = {}) =>
    Effect.runSyncExit(decodeGatewayConfig(raw, "config.toml", env))
  const url = "http://127.0.0.1:8788/api/board"

  test("absent: none", () => {
    expect(decode({ url })).toEqual(Exit.succeed(Option.none()))
  })

  test("defaults: loopback on 8790, the top-level url, 60/min burst 20, posting 10/min; the token from $NAME", () => {
    const exit = decode({ url, gateway: { boardToken: "$GW_TOKEN" } }, { GW_TOKEN: "t".repeat(40) })
    expect(Exit.isSuccess(exit)).toBe(true)
    const config = Option.getOrThrow((exit as Exit.Success<Option.Option<GatewayConfig>>).value)
    expect({ ...config, boardToken: Redacted.value(config.boardToken) }).toEqual({
      port: 8790,
      hostname: "127.0.0.1",
      boardUrl: url,
      boardToken: "t".repeat(40),
      limits: { perMinute: 60, burst: 20, postingPerMinute: 10 },
    })
  })

  test("its own settings win; a missing boardToken or an unset $NAME is refused, naming the key, never a value", () => {
    const exit = decode({
      url,
      gateway: { boardToken: "plain-token", port: 9000, boardUrl: "http://10.0.0.2:8788/api/board", ratePerMinute: 30, rateBurst: 5, postingPerMinute: 3 },
    })
    const config = Option.getOrThrow((exit as Exit.Success<Option.Option<GatewayConfig>>).value)
    expect([config.port, config.boardUrl, config.limits]).toEqual([9000, "http://10.0.0.2:8788/api/board", { perMinute: 30, burst: 5, postingPerMinute: 3 }])
    const missing = decode({ url, gateway: {} })
    expect(JSON.stringify(Exit.isFailure(missing) ? missing.cause : "")).toContain("[gateway] boardToken is missing")
    const unset = decode({ url, gateway: { boardToken: "$NOPE" } })
    expect(JSON.stringify(Exit.isFailure(unset) ? unset.cause : "")).toContain("$NOPE, which is not set")
    const bad = decode({ url, gateway: { boardToken: "x", ratePerMinute: 0 } })
    expect(Exit.isFailure(bad)).toBe(true)
  })

  test("the config schema describes [gateway]", () => {
    const schema = configJsonSchema() as { properties: Record<string, unknown> }
    expect(Object.keys(schema.properties)).toContain("gateway")
  })
})
