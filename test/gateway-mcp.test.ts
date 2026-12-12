/**
 * The gateway's MCP endpoint (`/mcp`, streamable HTTP, Effect's McpServer) with Effect's MCP client,
 * against a real VB board in memory: the tools are the verb table's verbs, a bot token signs in as over
 * `/v1/<verb>`, and the same scope checks, rate limits and log lines apply.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Context, Effect, Exit, Layer, Option, Redacted, Schema, Scope } from "effect"
import { McpClient, McpProtocol, type McpSchema } from "effect/ai"
import { FetchHttpClient, HttpClient } from "effect/http"
import { hashToken } from "@board/auth-token"
import { BotTokenStore, hashBotToken, issue } from "@agent-board/bot-tokens"
import { Claims, type Role, Talk, type TaskId } from "@agent-board/protocol"
import { type Gateway, GatewayApi, makeGateway, mcpInstructions, McpTools, verbList, verbs } from "@agent-board/gateway"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

const P = "alpha"
const OTHER = "beta"
const GATEWAY_TOKEN = "gateway-agent-token-".repeat(3)
const GATEWAY_CAN = { "p/": "all", "context/": ["read", "post", "react", "label"] }

let tb: TestBoard
let store: Context.Context<BotTokenStore>
let lines: Array<string> = []

const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(tb.as(role, { project: role === "owner" || role === "orchestrator" ? undefined : P, ...opts }))) as Effect.Effect<A, E>,
  )
const talk = <A, E>(role: Role, task: TaskId, f: (t: Talk["Service"]) => Effect.Effect<A, E>) => as(role, Talk.use(f), { task })

const token = async (role: string, project?: string) => {
  const issued = await Effect.runPromise(issue({ role, project, machine: "cloud-1" }).pipe(Effect.provide(store)))
  return { id: issued.token.id, plaintext: Redacted.value(issued.plaintext) }
}

type Limits = { perMinute?: number; burst?: number; postingPerMinute?: number; failedAuthPerMinute?: number; failedAuthBurst?: number }

const gateway = (limits?: Limits, board: Layer.Layer<HttpClient.HttpClient> = tb.httpClient): Gateway =>
  makeGateway(
    { board: { url: tb.url, token: Redacted.make(GATEWAY_TOKEN) }, ...(limits ? { limits } : {}), log: (line) => lines.push(line) },
    Layer.succeedContext(store),
    board,
  )

/** A connected MCP client, with what the tests use. */
interface Client {
  readonly instructions: string | undefined
  readonly listTools: () => Promise<ReadonlyArray<McpSchema.Tool>>
  readonly callTool: (name: string, args?: Record<string, unknown>) => Promise<McpSchema.CallToolResult>
  readonly close: () => Promise<void>
}

/** Effect's MCP client connected to the gateway's /mcp with this bearer token, over this protocol revision. */
const connect = async (
  gw: Gateway,
  bearer: string | undefined,
  opts: { peer?: string; protocol?: McpProtocol.ProtocolAdapter<McpClient.ProtocolVersion> } = {},
): Promise<Client> => {
  const scope = Effect.runSync(Scope.make())
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => gw.fetch(new Request(input, init), opts.peer)) as typeof globalThis.fetch
  const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient | Scope.Scope>) =>
    Effect.runPromise(effect.pipe(
      Scope.provide(scope),
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.Fetch, fetch),
    ))
  try {
    const client = await run(Effect.gen(function*() {
      const transport = yield* McpClient.http({
        url: "http://gateway.test/mcp",
        protocol: opts.protocol ?? McpProtocol.v2025_11_25,
        ...(bearer ? { headers: { authorization: `Bearer ${bearer}` } } : {}),
      })
      return yield* McpClient.make({ name: "test-bot", version: "0.0.0" }).pipe(Effect.provideService(McpClient.Transport, transport))
    }))
    return {
      instructions: client.instructions,
      listTools: () => Effect.runPromise(client.listTools()),
      // Called by name, without listing first (tools/list costs one from the token's bucket).
      callTool: (name, args = {}) =>
        Effect.runPromise(client.callTool({ tool: { name, inputSchema: { type: "object" } } as unknown as McpSchema.Tool, arguments: args })),
      close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    }
  } catch (e) {
    await Effect.runPromise(Scope.close(scope, Exit.void))
    throw e
  }
}

/** Call a tool; its JSON answer, and whether it is an error. */
const tool = async (client: Client, name: string, args: Record<string, unknown> = {}) => {
  const result = await client.callTool(name, args)
  const content = result.content as ReadonlyArray<{ type: string; text: string }>
  expect(content).toHaveLength(1)
  expect(content[0]!.type).toBe("text")
  const text = content[0]!.text
  let body: any
  try {
    body = JSON.parse(text)
  } catch {
    body = { text }
  }
  return { isError: result.isError === true, body }
}

/** An initialize request, as a client's first message. */
const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "0" } } }

/** One raw JSON-RPC POST to /mcp. */
const post = (gw: Gateway, bearer: string, body: unknown, peer?: string) =>
  gw.fetch(
    new Request("http://gateway.test/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    }),
    peer,
  )

/** Owner requests; the orchestrator triages it and assigns a lead in `project`. */
const leadTask = async (text: string, project = P) => {
  const request = await tb.request(text)
  const orch = await as("orchestrator", Claims.use((c) => c.next(["orchestrator"])))
  if (Option.isNone(orch)) throw new Error("no orchestrator task")
  await talk("orchestrator", request.id, (t) => t.triage({ intent: "work", summary: text, projects: [project] }))
  const lead = await talk("orchestrator", request.id, (t) => t.assign({ to: "lead", brief: `lead: ${text}`, project }))
  await talk("orchestrator", request.id, (t) => t.wait())
  return lead.id
}

const lastLine = () => JSON.parse(lines.at(-1)!)

beforeAll(async () => {
  const hash = await Effect.runPromise(hashToken(GATEWAY_TOKEN))
  tb = await startBoard([P, OTHER], {
    env: { BOARD_TOKENS: JSON.stringify({ [hash]: { id: "token:agent:gateway", handle: "gateway", can: GATEWAY_CAN } }) },
  })
  store = await Effect.runPromise(Layer.build(BotTokenStore.layerMemory).pipe(Effect.scoped))
})
afterAll(() => tb.close())

describe("gateway MCP: the tools are the verb table", () => {
  test("an MCP client lists one tool per verb: the table's names, descriptions and input schemas, and the HTTP API's endpoints", async () => {
    const gw = gateway()
    const client = await connect(gw, (await token("lead", P)).plaintext)
    const tools = await client.listTools()

    // The three views of the verbs: the table, the HTTP endpoints, the MCP tools. Any difference fails here.
    const table = Object.keys(verbs)
    const http = Object.keys((GatewayApi.groups as unknown as { verbs: { endpoints: Record<string, { path: string; method: string }> } }).verbs.endpoints)
    expect(tools.map((t) => t.name)).toEqual(table)
    expect(http).toEqual(table)
    expect(Object.keys(McpTools.tools)).toEqual(table)
    expect(table).toEqual(["inbox", "thread", "tree", "claim", "renew", "done", "fail", "ask", "wait", "assign", "answer", "cancel", "remember", "context", "prd_show", "prd_update", "prd_append", "rules_show", "rules_update", "request", "plan_list", "plan_show", "plan_approve", "plan_start", "get_skill"])

    // The tools that only read say so; every other one writes.
    const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name)
    expect(readOnly).toEqual(["inbox", "thread", "tree", "context", "prd_show", "rules_show", "plan_list", "plan_show", "get_skill"])

    for (const v of verbList) {
      const listed = tools.find((t) => t.name === v.name)!
      expect(listed.description).toBe(v.description)
      expect(listed.inputSchema.type).toBe("object")
      // The tool's input schema is the verb's payload schema: the same fields, required or not.
      const doc = Schema.toJsonSchemaDocument(v.payload).schema as { properties?: Record<string, unknown>; required?: Array<string> }
      expect(listed.inputSchema.properties ?? {}).toEqual(doc.properties ?? {})
      expect(listed.inputSchema.required ?? []).toEqual(doc.required ?? [])
      const endpoint = (GatewayApi.groups as unknown as { verbs: { endpoints: Record<string, { path: string; method: string }> } }).verbs.endpoints[v.name]!
      expect(endpoint).toMatchObject({ path: `/v1/${v.name}`, method: "POST" })
    }
    await client.close()
    await gw.dispose()
  })

  test("the descriptions tell a bot the order: inbox, claim (the board picks), then exactly one of done, fail or ask", async () => {
    const gw = gateway()
    const client = await connect(gw, (await token("implementer", P)).plaintext)
    expect(client.instructions).toBe(mcpInstructions)
    expect(mcpInstructions).toMatch(/inbox[\s\S]*claim[\s\S]*renew[\s\S]*done[\s\S]*fail[\s\S]*ask/)
    const tools = await client.listTools()
    const text = (name: string) => tools.find((t) => t.name === name)!.description!
    expect(text("inbox")).toContain("call claim")
    expect(text("claim")).toContain("exactly one of done, fail or ask")
    expect(text("claim")).toContain("renew")
    expect(text("done")).toContain("claim")
    expect(text("ask")).toContain("claim")
    await client.close()
    await gw.dispose()
  })
})

describe("gateway MCP: a bot signs in with its token and stays in its project", () => {
  test("a lead calls inbox, claims its task, assigns in its project; an implementer claims that and finishes it", async () => {
    const gw = gateway()
    const leadToken = await token("lead", P)
    const lead = await connect(gw, leadToken.plaintext)
    const impl = await connect(gw, (await token("implementer", P)).plaintext)
    const leadId = await leadTask("add retry over mcp")

    lines = []
    const inbox = await tool(lead, "inbox")
    expect(inbox.isError).toBe(false)
    expect(inbox.body.map((t: { id: string }) => t.id)).toContain(leadId)
    expect(lastLine()).toMatchObject({ token: leadToken.id, role: "lead", verb: "inbox", via: "mcp", status: 200 })
    expect(lastLine().error).toBeUndefined()

    // Acting before claiming is refused, as over HTTP.
    const early = await tool(lead, "assign", { task: leadId, to: "implementer", brief: "write the retry" })
    expect(early).toMatchObject({ isError: true, body: { _tag: "Refused", reason: "NotHeld" } })
    expect(lastLine()).toMatchObject({ verb: "assign", task: leadId, via: "mcp", error: "Refused" })

    const claimed = await tool(lead, "claim")
    expect(claimed.body.task.id).toBe(leadId)
    const assigned = await tool(lead, "assign", { task: leadId, to: "implementer", brief: "write the retry" })
    expect(assigned.isError).toBe(false)
    expect((await tool(lead, "wait", { task: leadId })).body).toEqual({ ok: true })

    const work = await tool(impl, "claim")
    expect(work.body.task.id).toBe(assigned.body.id)
    const thread = await tool(impl, "thread", { task: assigned.body.id })
    expect(JSON.stringify(thread.body)).toContain("write the retry")
    expect((await tool(impl, "done", { task: assigned.body.id, result: "retry added on branch x" })).body).toEqual({ ok: true })
    expect((await tool(impl, "claim")).body).toEqual({ task: null })

    await lead.close()
    await impl.close()
    await gw.dispose()
  })

  test("a lead is refused outside its project: another project's task, tree and assign are OutOfScope; another project's lead sees nothing", async () => {
    const gw = gateway()
    const lead = await connect(gw, (await token("lead", P)).plaintext)
    const outsider = await connect(gw, (await token("lead", OTHER)).plaintext)
    const mine = await leadTask("alpha work for mcp")
    const theirs = await leadTask("beta work for mcp", OTHER)

    const thread = await tool(lead, "thread", { task: theirs })
    expect(thread).toMatchObject({ isError: true, body: { _tag: "Refused", reason: "OutOfScope" } })
    expect(thread.body.message).toContain(`project ${P}`)
    expect(await tool(lead, "tree", { project: OTHER })).toMatchObject({ isError: true, body: { _tag: "Refused", reason: "OutOfScope" } })
    for (const name of ["renew", "wait"]) {
      expect(await tool(lead, name, { task: theirs })).toMatchObject({ isError: true, body: { _tag: "Refused", reason: "OutOfScope" } })
    }
    expect(await tool(lead, "done", { task: theirs, result: "not mine" })).toMatchObject({ isError: true, body: { reason: "OutOfScope" } })

    const ownInbox = (await tool(lead, "inbox")).body.map((t: { id: string }) => t.id)
    expect(ownInbox).toContain(mine)
    expect(ownInbox).not.toContain(theirs)
    const otherInbox = (await tool(outsider, "inbox")).body.map((t: { id: string }) => t.id)
    expect(otherInbox).toContain(theirs)
    expect(otherInbox).not.toContain(mine)
    // What the lead claims is its own project's task, never the other's.
    const claimed = await tool(lead, "claim")
    expect(claimed.body.task.id).not.toBe(theirs)

    await lead.close()
    await outsider.close()
    await gw.dispose()
  })

  test("no token, an unknown one or a malformed one can't connect: 401 with WWW-Authenticate, and the log names no token", async () => {
    const gw = gateway()
    lines = []
    const unknown = "abt_" + "x".repeat(43)
    await expect(connect(gw, unknown)).rejects.toThrow()
    await expect(connect(gw, "not-a-token")).rejects.toThrow()
    await expect(connect(gw, undefined)).rejects.toThrow()
    const raw = await gw.fetch(
      new Request("http://gateway.test/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${unknown}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    )
    expect(raw.status).toBe(401)
    expect(raw.headers.get("www-authenticate")).toContain("Bearer")
    expect((await raw.json())._tag).toBe("Unauthorized")
    expect(lastLine()).toMatchObject({ token: null, verb: "mcp", via: "mcp", status: 401, error: "Unauthorized" })
    expect(lines.join("\n")).not.toContain(unknown)
    await gw.dispose()
  })

  test("an orchestrator token already in the store is refused at sign-in on /mcp: 403 NotAllowed, naming the token id to revoke", async () => {
    const gw = gateway()
    const plaintext = "abt_" + "m".repeat(43)
    await Effect.runPromise(Context.get(store, BotTokenStore).insert({
      id: "bt_0000000000bb",
      hash: await Effect.runPromise(hashBotToken(plaintext)),
      label: "old orchestrator",
      role: "orchestrator",
      project: Option.none(),
      machine: "grok-1",
      created: new Date(),
      lastUsed: Option.none(),
      revoked: Option.none(),
    }))
    await expect(connect(gw, plaintext)).rejects.toThrow()
    lines = []
    for (const body of [initialize, { jsonrpc: "2.0", id: 2, method: "tools/list" }]) {
      const r = await post(gw, plaintext, body)
      expect(r.status).toBe(403)
      const refused = await r.json()
      expect(refused).toMatchObject({ _tag: "Refused", reason: "NotAllowed" })
      expect(refused.message).toContain("bt_0000000000bb")
      expect(lastLine()).toMatchObject({ token: "bt_0000000000bb", role: "orchestrator", via: "mcp", status: 403, error: "Refused" })
    }
    await gw.dispose()
  })
})

describe("gateway MCP: the same limits, caps and log as the HTTP API", () => {
  test("MCP and HTTP calls draw on one bucket per token: after the burst a tool call is RateLimited with retryAfterSeconds", async () => {
    const gw = gateway({ burst: 3, perMinute: 1 })
    const bot = await token("implementer", P)
    const client = await connect(gw, bot.plaintext) // initialize: 1
    const http = await gw.fetch(
      new Request("http://gateway.test/v1/inbox", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${bot.plaintext}` },
        body: "{}",
      }),
    ) // 2
    expect(http.status).toBe(200)
    expect((await tool(client, "inbox")).isError).toBe(false) // 3
    lines = []
    const limited = await tool(client, "inbox")
    expect(limited).toMatchObject({ isError: true, body: { _tag: "RateLimited" } })
    expect(limited.body.retryAfterSeconds).toBeGreaterThan(0)
    expect(lastLine()).toMatchObject({ token: bot.id, verb: "inbox", via: "mcp", error: "RateLimited" })
    await client.close()
    await gw.dispose()
  })

  test("initialize and tools/list cost one from the token's bucket each: past the burst they are 429 with Retry-After", async () => {
    const gw = gateway({ burst: 3, perMinute: 1 })
    const bot = await token("implementer", P)
    const client = await connect(gw, bot.plaintext) // initialize: 1
    expect(await client.listTools()).toHaveLength(verbList.length) // 2
    expect(await client.listTools()).toHaveLength(verbList.length) // 3
    lines = []
    await expect(client.listTools()).rejects.toThrow()
    expect(lastLine()).toMatchObject({ token: bot.id, verb: "mcp:tools/list", via: "mcp", status: 429, error: "RateLimited" })
    const again = await post(gw, bot.plaintext, initialize)
    expect(again.status).toBe(429)
    expect(Number(again.headers.get("retry-after"))).toBeGreaterThan(0)
    expect(await again.json()).toMatchObject({ _tag: "RateLimited" })
    expect(lastLine()).toMatchObject({ verb: "mcp:initialize", status: 429, error: "RateLimited" })
    // Another token's bucket is its own.
    const other = await connect(gw, (await token("implementer", P)).plaintext)
    expect(await other.listTools()).toHaveLength(verbList.length)
    await other.close()
    await client.close()
    await gw.dispose()
  })

  test("posting tools draw on the posting bucket too", async () => {
    const gw = gateway({ postingPerMinute: 1 })
    const client = await connect(gw, (await token("implementer", P)).plaintext)
    expect((await tool(client, "remember", { text: "first note" })).body).toEqual({ ok: true, project: P, role: "implementer" })
    expect(await tool(client, "remember", { text: "second note" })).toMatchObject({ isError: true, body: { _tag: "RateLimited" } })
    expect((await tool(client, "inbox")).isError).toBe(false)
    await client.close()
    await gw.dispose()
  })

  test("bad input is refused by the verb's schema before the board: too long, control characters, a missing field, an unknown tool", async () => {
    const gw = gateway()
    const bot = await token("implementer", P)
    const client = await connect(gw, bot.plaintext)
    lines = []
    // McpServer decodes a tool's input with the verb's schema; a refusal is a tool error the bot reads.
    for (const args of [{ text: "x".repeat(10_001) }, { text: "bell\u0007" }, { text: "" }, {}]) {
      const r = await tool(client, "remember", args)
      expect(r.isError).toBe(true)
      expect(r.body.text).toContain("Invalid parameters for tool 'remember'")
      expect(lastLine()).toMatchObject({ verb: "remember", via: "mcp", status: 200, error: "BadInput" })
    }
    const badId = await tool(client, "thread", { task: "../main" })
    expect(badId.isError).toBe(true)
    expect(badId.body.text).toContain("must be a task id")
    expect(lastLine()).toMatchObject({ verb: "thread", error: "BadInput" })
    await expect(client.callTool("relay", { text: "an owner's verb" })).rejects.toThrow()
    expect(lastLine()).toMatchObject({ verb: "mcp:tools/call", error: "UnknownTool" })
    // The log names the tool and the token id, never what the bot sent.
    expect(lines.join("\n")).not.toContain("bell")
    expect(lines.join("\n")).not.toContain("an owner's verb")
    expect(lines.join("\n")).not.toContain(bot.plaintext)
    await client.close()
    await gw.dispose()
  })

  test("only POST carries MCP: GET and DELETE /mcp are 405; a body over 64 KiB is 413", async () => {
    const gw = gateway()
    const bot = await token("implementer", P)
    const headers = { authorization: `Bearer ${bot.plaintext}`, accept: "application/json, text/event-stream", "content-type": "application/json" }
    for (const method of ["GET", "DELETE"]) {
      const r = await gw.fetch(new Request("http://gateway.test/mcp", { method, headers }))
      expect(r.status).toBe(405)
      expect(r.headers.get("allow")).toBe("POST")
    }
    const big = await gw.fetch(
      new Request("http://gateway.test/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "remember", arguments: { text: "x".repeat(70_000) } } }),
      }),
    )
    expect(big.status).toBe(413)
    await gw.dispose()
  })

  test("failed sign-ins on /mcp spend the address's bucket: then 429 before any token lookup, a good token too", async () => {
    const gw = gateway({ failedAuthBurst: 2, failedAuthPerMinute: 1 })
    const good = await token("implementer", P)
    const post = (bearer: string, peer: string) =>
      gw.fetch(
        new Request("http://gateway.test/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${bearer}` },
          body: JSON.stringify(initialize),
        }),
        peer,
      )
    expect((await post("abt_" + "y".repeat(43), "203.0.113.9")).status).toBe(401)
    expect((await post("abt_" + "z".repeat(43), "203.0.113.9")).status).toBe(401)
    const blocked = await post(good.plaintext, "203.0.113.9")
    expect(blocked.status).toBe(429)
    expect(blocked.headers.get("retry-after")).not.toBeNull()
    expect((await post(good.plaintext, "203.0.113.10")).status).toBe(200)
    await gw.dispose()
  })

  test("a defect never reaches the bot: the tool says 'internal error, logged as <id>', and the log has the detail under that id, without arguments or tokens", async () => {
    const secret = "SECRET-internal-detail postgres://u:p@db"
    const dying = Layer.succeed(HttpClient.HttpClient, HttpClient.make(() => Effect.die(new Error(`${secret} ${GATEWAY_TOKEN}`))))
    const gw = gateway(undefined, dying)
    const bot = await token("implementer", P)
    const client = await connect(gw, bot.plaintext)
    lines = []
    const r = await tool(client, "remember", { text: "PRIVATE-ARG note" })
    expect(r.isError).toBe(true)
    expect(r.body._tag).toBe("Unavailable")
    const id = /^internal error, logged as (inc_[0-9a-f]{12})$/.exec(r.body.message)?.[1]
    expect(id).toBeDefined()
    expect(JSON.stringify(r)).not.toContain("SECRET")

    const incident = lines.map((l) => JSON.parse(l)).find((l) => l.incident === id && l.defect !== undefined)
    expect(incident).toMatchObject({ token: bot.id, role: "implementer", verb: "remember" })
    expect(incident.defect).toContain("SECRET-internal-detail")
    expect(lastLine()).toMatchObject({ verb: "remember", via: "mcp", status: 200, error: "Unavailable", incident: id })
    const log = lines.join("\n")
    expect(log).not.toContain(GATEWAY_TOKEN)
    expect(log).not.toContain(bot.plaintext)
    expect(log).not.toContain("PRIVATE-ARG")
    await client.close()
    await gw.dispose()
  })

  test("a JSON-RPC batch is refused with 400 before any verb runs, so each log line is one message: one verb, one task", async () => {
    const gw = gateway()
    const bot = await token("implementer", P)
    const client = await connect(gw, bot.plaintext)
    lines = []
    const call = (id: number, name: string, args: Record<string, unknown> = {}) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } })
    const batch = await post(gw, bot.plaintext, [call(1, "inbox"), call(2, "done", { task: "t1", result: "x" }), call(3, "claim")])
    expect(batch.status).toBe(400)
    expect(await batch.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32600 } })
    expect(lines).toHaveLength(1)
    expect(lastLine()).toMatchObject({ token: bot.id, verb: "mcp", via: "mcp", status: 400, error: "Batch", task: null })
    // One message per request: each its own line, its own verb.
    lines = []
    await tool(client, "inbox")
    await tool(client, "claim")
    expect(lines.map((l) => JSON.parse(l).verb)).toEqual(["inbox", "claim"])
    await client.close()
    await gw.dispose()
  })

  test("a client on the 2026-07-28 revision (no sessions) lists the same tools and calls them", async () => {
    const gw = gateway()
    const client = await connect(gw, (await token("implementer", P)).plaintext, { protocol: McpProtocol.v2026_07_28 })
    expect((await client.listTools()).map((t) => t.name)).toEqual(Object.keys(verbs))
    expect((await tool(client, "inbox")).isError).toBe(false)
    await client.close()
    await gw.dispose()
  })
})
