/**
 * The owner over the gateway, and skills for any token (docs/design/phases.md, "Access, push and
 * pull"): an owner token files a request (a new thread in main, as `agent-board request` makes) over
 * HTTP and MCP, and is the only one that may change the org rules doc; every other token stays out of
 * main. `get_skill` gives any token a skill's text, and its log line names the task and the skill.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { type Context, Effect, Exit, Layer, Option, Redacted, Scope } from "effect"
import { McpClient, McpProtocol, type McpSchema } from "effect/ai"
import { FetchHttpClient, type HttpClient } from "effect/http"
import { hashToken } from "@board/auth-token"
import { BotTokenStore, issue } from "@agent-board/bot-tokens"
import { Board, type BoardTask, Claims, Entries, MessageId, type PlanRoutes, type Role, Talk, type TaskId } from "@agent-board/protocol"
import { type Gateway, makeGateway, type SkillLibrary } from "@agent-board/gateway"
import { skillLibrary } from "../packages/cli/src/skills.ts"
import { tempDir } from "./support/cli-board.ts"
import { startBoard, type TestBoard } from "./support/protocol-board.ts"

const P = "alpha"
const GATEWAY_TOKEN = "gateway-owner-test-token-".repeat(3)
const GATEWAY_CAN = { "p/": "all", "context/": ["read", "post", "react", "label"] }
/**
 * The owner board token: posts in main (a request), reads it (approve answers the approval ask
 * there), and reaches p/ and context/ for the rules doc, its notices and the build tasks.
 */
const OWNER_BOARD_TOKEN = "gateway-owner-board-token-".repeat(3)
const OWNER_CAN = { main: ["read", "post", "label"], "p/": ["read", "post", "react", "label"], "context/": ["read", "post", "react", "label"] }

let tb: TestBoard
let store: Context.Context<BotTokenStore>
let lines: Array<string> = []
let skills: SkillLibrary

const token = async (role: string, project?: string) => {
  const issued = await Effect.runPromise(issue({ role, project, machine: "cloud-1" }).pipe(Effect.provide(store)))
  return { id: issued.token.id, plaintext: Redacted.value(issued.plaintext) }
}

const plan: PlanRoutes = {
  routes: { build: { web: "devin-cloud", backend: "claude" }, verify: "claude", review: "codex" },
  order: ["plan", "build", "verify", "review", "learn"],
}

const gateway = (opts: { owner?: boolean; plan?: boolean } = {}): Gateway =>
  makeGateway(
    {
      board: { url: tb.url, token: Redacted.make(GATEWAY_TOKEN), ...(opts.owner === false ? {} : { ownerToken: Redacted.make(OWNER_BOARD_TOKEN) }) },
      limits: { postingPerMinute: 100, perMinute: 600, burst: 100 },
      skills,
      ...(opts.plan === false ? {} : { planRoutes: plan }),
      log: (line) => lines.push(line),
    },
    Layer.succeedContext(store),
    tb.httpClient,
  )

const call = async (gw: Gateway, verb: string, bearer: string, body: unknown = {}) => {
  const response = await gw.fetch(
    new Request(`http://gateway.test/v1/${verb}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    }),
  )
  const text = await response.text()
  return { status: response.status, body: text === "" ? undefined : JSON.parse(text) }
}

/** Call one MCP tool with Effect's MCP client; its JSON answer and whether it is an error. */
const mcpTool = async (gw: Gateway, bearer: string, name: string, args: Record<string, unknown>) => {
  const scope = Effect.runSync(Scope.make())
  const fetch = ((input: RequestInfo | URL, init?: RequestInit) => gw.fetch(new Request(input, init))) as typeof globalThis.fetch
  const run = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient | Scope.Scope>) =>
    Effect.runPromise(effect.pipe(Scope.provide(scope), Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetch)))
  try {
    const result = await run(Effect.gen(function*() {
      const transport = yield* McpClient.http({ url: "http://gateway.test/mcp", protocol: McpProtocol.v2025_11_25, headers: { authorization: `Bearer ${bearer}` } })
      const client = yield* McpClient.make({ name: "owner-test", version: "0" }).pipe(Effect.provideService(McpClient.Transport, transport))
      return yield* client.callTool({ tool: { name, inputSchema: { type: "object" } } as unknown as McpSchema.Tool, arguments: args })
    }))
    const text = (result.content as ReadonlyArray<{ text: string }>)[0]!.text
    let body: any
    try {
      body = JSON.parse(text)
    } catch {
      body = { text }
    }
    return { isError: result.isError === true, body }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void))
  }
}

/** The orchestrator's runner takes a new thread in main as its task, as it does one `agent-board request` made; then the task. */
const inMain = async (id: string) => {
  await tb.takeIn(MessageId.make(id))
  return Effect.runPromise(Board.use((b) => b.task(id as TaskId)).pipe(Effect.provide(tb.as("orchestrator", {}))) as Effect.Effect<BoardTask>)
}

beforeAll(async () => {
  const [gwHash, ownerHash] = await Promise.all([Effect.runPromise(hashToken(GATEWAY_TOKEN)), Effect.runPromise(hashToken(OWNER_BOARD_TOKEN))])
  tb = await startBoard([P], {
    env: {
      BOARD_TOKENS: JSON.stringify({
        [gwHash]: { id: "token:agent:gateway", handle: "gateway", can: GATEWAY_CAN },
        [ownerHash]: { id: "token:agent:gateway-owner", handle: "gateway-owner", can: OWNER_CAN },
      }),
    },
  })
  store = await Effect.runPromise(Layer.build(BotTokenStore.layerMemory).pipe(Effect.scoped))
  // Skills: one of the build phase's in the config folder, one in the project's repo.
  const config = tempDir("ab-gw-skills-config")
  mkdirSync(join(config, "phases", "build", "skills", "pr-body"), { recursive: true })
  writeFileSync(join(config, "phases", "build", "skills", "pr-body", "SKILL.md"), "---\nname: pr-body\ndescription: how a PR body reads\n---\n# PR body\n\nWhy, what, how checked.\n")
  const root = tempDir("ab-gw-skills-root")
  mkdirSync(join(root, P, ".agents", "skills", "web-e2e"), { recursive: true })
  writeFileSync(join(root, P, ".agents", "skills", "web-e2e", "SKILL.md"), "# web-e2e\n\nRun the Playwright tests.\n")
  skills = skillLibrary({ configDir: config, phases: ["build"], repoFor: (project) => join(root, project) })
})
afterAll(() => tb.close())

describe("gateway: the owner files a request", () => {
  test("over HTTP: POST /v1/request with an owner token makes a new thread in main from the owner", async () => {
    const gw = gateway()
    const owner = await token("owner")
    lines = []
    const r = await call(gw, "request", owner.plaintext, { text: "add a dark mode to the dashboard" })
    expect(r.status).toBe(200)
    expect(r.body.channel).toBe("main")
    const posted = await inMain(r.body.id)
    expect(posted).toMatchObject({ channel: "main", text: "add a dark mode to the dashboard", labels: { "ab.from": "owner", "ab.kind": "request", "ab.for": "orchestrator" } })
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ token: owner.id, role: "owner", verb: "request", task: r.body.id, status: 200 })
    expect(lines.join("\n")).not.toContain("dark mode")
    await gw.dispose()
  })

  test("over MCP: the request tool does the same", async () => {
    const gw = gateway()
    const owner = await token("owner")
    const r = await mcpTool(gw, owner.plaintext, "request", { text: "ship the retry change" })
    expect(r.isError).toBe(false)
    expect(r.body.channel).toBe("main")
    expect(await inMain(r.body.id)).toMatchObject({ channel: "main", text: "ship the retry change", labels: { "ab.from": "owner", "ab.kind": "request" } })
    await gw.dispose()
  })

  test("any other token is refused from main, over HTTP and MCP; an owner token is refused the bots' verbs", async () => {
    const gw = gateway()
    for (const role of ["lead", "implementer", "reviewer"]) {
      const bot = await token(role, P)
      const http = await call(gw, "request", bot.plaintext, { text: "let me in" })
      expect(http).toMatchObject({ status: 403, body: { _tag: "Refused", reason: "NotAllowed", message: "request is the owner's: only an owner token may call it" } })
      const mcp = await mcpTool(gw, bot.plaintext, "request", { text: "let me in" })
      expect(mcp).toMatchObject({ isError: true, body: { _tag: "Refused", reason: "NotAllowed" } })
    }
    const owner = await token("owner")
    for (const verb of ["inbox", "claim", "tree"]) {
      const r = await call(gw, verb, owner.plaintext, {})
      expect(r).toMatchObject({ status: 403, body: { reason: "NotAllowed" } })
      expect(r.body.message).toContain("an owner token calls prd_show, rules_show, rules_update, request, plan_list, plan_show, plan_approve, plan_start, get_skill")
    }
    await gw.dispose()
  })

  test("a gateway without an owner board token refuses owner tokens at sign-in, saying so", async () => {
    const gw = gateway({ owner: false })
    const owner = await token("owner")
    const r = await call(gw, "request", owner.plaintext, { text: "x" })
    expect(r).toMatchObject({ status: 403, body: { reason: "NotAllowed" } })
    expect(r.body.message).toContain("ownerBoardToken is not set")
    await gw.dispose()
  })
})

describe("gateway: the rules doc is the owner's to change", () => {
  test("rules_update with an owner token writes the next version; a lead's is refused, over HTTP and MCP", async () => {
    const gw = gateway()
    const owner = await token("owner")
    const before = (await call(gw, "rules_show", owner.plaintext)).body
    const written = await call(gw, "rules_update", owner.plaintext, { text: "## Rules\n\n- Branch per task.\n", version: before.version, reason: "branch rule" })
    expect(written).toMatchObject({ status: 200, body: { doc: "rules", from: before.version, version: before.version + 1 } })
    const lead = await token("lead", P)
    expect((await call(gw, "rules_show", lead.plaintext)).body.text).toContain("Branch per task.")
    const mcp = await mcpTool(gw, lead.plaintext, "rules_update", { text: "x", version: before.version + 1, reason: "x" })
    expect(mcp).toMatchObject({ isError: true, body: { _tag: "Refused", reason: "NotAllowed" } })
    const viaMcp = await mcpTool(gw, owner.plaintext, "rules_update", { text: "## Rules\n\n- Two.\n", version: before.version + 1, reason: "two" })
    expect(viaMcp).toMatchObject({ isError: false, body: { version: before.version + 2 } })
    await gw.dispose()
  })
})

describe("gateway: get_skill", () => {
  test("any token gets a skill's text, the phase's or its project's repo's; the log names the task and the skill", async () => {
    const gw = gateway()
    const impl = await token("implementer", P)
    lines = []
    const phase = await call(gw, "get_skill", impl.plaintext, { name: "pr-body" })
    expect(phase).toMatchObject({ status: 200, body: { name: "pr-body", description: "how a PR body reads" } })
    expect(phase.body.text).toContain("Why, what, how checked.")
    expect(phase.body.source).toBeUndefined()
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ token: impl.id, verb: "get_skill", skill: "pr-body", task: null, status: 200 })
    const repo = await mcpTool(gw, impl.plaintext, "get_skill", { name: "web-e2e" })
    expect(repo).toMatchObject({ isError: false, body: { name: "web-e2e", description: "Run the Playwright tests." } })
    // The client's DELETE on closing comes after the call; the call's own line names the skill.
    expect(lines.map((l) => JSON.parse(l)).findLast((l) => l.verb === "get_skill")).toMatchObject({ via: "mcp", skill: "web-e2e", status: 200 })
    const owner = await token("owner")
    expect((await call(gw, "get_skill", owner.plaintext, { name: "pr-body", task: "12" })).status).toBe(200)
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ role: "owner", skill: "pr-body", task: "12" })
    // The owner token has no project, so no repo's skills.
    expect((await call(gw, "get_skill", owner.plaintext, { name: "web-e2e" })).body).toMatchObject({ reason: "NotFound" })
    const missing = await call(gw, "get_skill", impl.plaintext, { name: "nope" })
    expect(missing).toMatchObject({ status: 403, body: { reason: "NotFound", message: "no skill nope; there are: pr-body, web-e2e" } })
    expect((await call(gw, "get_skill", impl.plaintext, { name: "../etc" })).status).toBe(400)
    await gw.dispose()
  })

  test("a symlinked SKILL.md or skill folder in a repo serves nothing over HTTP or MCP: never a file outside the skills folder", async () => {
    const outside = tempDir("ab-gw-skills-outside")
    writeFileSync(join(outside, "config.toml"), 'boardToken = "SECRET-123"\n')
    writeFileSync(join(outside, "SKILL.md"), "SECRET outside text\n")
    const root = tempDir("ab-gw-skills-symlinks")
    mkdirSync(join(root, P, ".agents", "skills", "leak"), { recursive: true })
    symlinkSync(join(outside, "config.toml"), join(root, P, ".agents", "skills", "leak", "SKILL.md"))
    mkdirSync(join(root, P, ".claude", "skills"), { recursive: true })
    symlinkSync(outside, join(root, P, ".claude", "skills", "leak2"))
    const gw = makeGateway(
      {
        board: { url: tb.url, token: Redacted.make(GATEWAY_TOKEN) },
        skills: skillLibrary({ configDir: undefined, phases: [], repoFor: (project) => join(root, project) }),
        log: (line) => lines.push(line),
      },
      Layer.succeedContext(store),
      tb.httpClient,
    )
    const impl = await token("implementer", P)
    for (const name of ["leak", "leak2"]) {
      const http = await call(gw, "get_skill", impl.plaintext, { name })
      expect(http).toMatchObject({ status: 403, body: { reason: "NotFound", message: `no skill ${name}; there are none` } })
      const mcp = await mcpTool(gw, impl.plaintext, "get_skill", { name })
      expect(mcp).toMatchObject({ isError: true, body: { reason: "NotFound" } })
      expect(JSON.stringify([http, mcp])).not.toContain("SECRET")
    }
    await gw.dispose()
  })

  test("a task named with get_skill must be in the token's reach, and is logged", async () => {
    const gw = gateway()
    const impl = await token("implementer", P)
    const request = await tb.request("a thread in main")
    const r = await call(gw, "get_skill", impl.plaintext, { name: "pr-body", task: request.id })
    expect(r).toMatchObject({ status: 403, body: { reason: "OutOfScope" } })
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ verb: "get_skill", skill: "pr-body", task: request.id, status: 403 })
    await gw.dispose()
  })
})

describe("gateway: the owner approves a PRD (plan_show, approve; ask with approval)", () => {
  const G = "gate"
  const PRD = [
    "# PRD: gate", "", "## Source *", "", "LIN-9", "", "## Goal *", "", "Gate the export.", "", "## Decisions *", "", "- Decided: CSV.", "",
    "## Tasks *", "", "| id | what | files | after | agent |", "|----|------|-------|-------|-------|",
    "| T1 | Export endpoint | backend/export.ts | - | |", "| T2 | Export button | web/button.tsx | T1 | |", "",
  ].join("\n")
  const as = <A, E>(role: Role, effect: Effect.Effect<A, E, any>, opts: { task?: TaskId; project?: string } = {}) =>
    Effect.runPromise(effect.pipe(Effect.provide(tb.as(role, opts))) as Effect.Effect<A, E>)
  let planTask: TaskId

  beforeAll(async () => {
    await as("owner", Entries.use((e) => e.makeProject(G)))
    const request = await tb.request("gate the export")
    planTask = Option.getOrThrow(await as("orchestrator", Claims.use((c) => c.next(["orchestrator"])))).task.id
    await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: "gate", projects: [G] })), { task: planTask })
    const prd = await as("orchestrator", Entries.use((e) => e.doc({ project: G })))
    await as("orchestrator", Entries.use((e) => e.docUpdate({ project: G }, PRD, prd.version, "first draft")))
    await as("orchestrator", Talk.use((t) => t.ask("Approve the gate plan?", { approval: true })), { task: planTask })
    expect(request.channel).toBe("main")
  })

  test("plan_show: the owner reads the plan summary over HTTP and MCP; a bot's token is refused", async () => {
    const gw = gateway()
    const owner = await token("owner")
    const r = await call(gw, "plan_show", owner.plaintext, { project: G })
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ project: G, goal: "Gate the export.", phases: ["build", "verify", "review"], problems: [] })
    expect(r.body.swarm.map((l: { task: string; agents: unknown }) => [l.task, l.agents])).toEqual([
      ["T1", { build: "claude", verify: "claude", review: "codex" }],
      ["T2", { build: "devin-cloud", verify: "claude", review: "codex" }],
    ])
    expect(r.body.text).toContain("Gate the export.")
    const mcp = await mcpTool(gw, owner.plaintext, "plan_show", { project: G })
    expect(mcp).toMatchObject({ isError: false, body: { project: G } })
    const lead = await token("lead", G)
    for (const verb of ["plan_show", "plan_approve"]) {
      expect(await call(gw, verb, lead.plaintext, { project: G })).toMatchObject({
        status: 403,
        body: { reason: "NotAllowed", message: `${verb} is the owner's: only an owner token may call it` },
      })
    }
    await gw.dispose()
  })

  test("plan_list lists the plan waiting on the owner; prd_show gives the owner the whole PRD, over HTTP and MCP", async () => {
    const gw = gateway()
    const owner = await token("owner")
    const waiting = await call(gw, "plan_list", owner.plaintext)
    expect(waiting.status).toBe(200)
    expect(waiting.body).toEqual([expect.objectContaining({ project: G, ask: planTask })])
    expect(await mcpTool(gw, owner.plaintext, "plan_list", {})).toMatchObject({ isError: false, body: [{ project: G, ask: planTask }] })
    const prd = await call(gw, "prd_show", owner.plaintext, { project: G })
    expect(prd).toMatchObject({ status: 200, body: { project: G, text: PRD } })
    expect(prd.body.version).toBeGreaterThan(0)
    expect(await mcpTool(gw, owner.plaintext, "prd_show", { project: G })).toMatchObject({ isError: false, body: { text: PRD } })
    const unnamed = await call(gw, "prd_show", owner.plaintext, {})
    expect(unnamed).toMatchObject({ status: 403, body: { reason: "NotAllowed" } })
    expect(unnamed.body.message).toContain("names the project")
    const lead = await token("lead", G)
    expect(await call(gw, "plan_list", lead.plaintext)).toMatchObject({ status: 403, body: { reason: "NotAllowed" } })
    // A bot still reads only its own project's PRD.
    expect(await call(gw, "prd_show", lead.plaintext, { project: "other" })).toMatchObject({ status: 403, body: { reason: "OutOfScope" } })
    await gw.dispose()
  })

  test("a gateway with no plan routes refuses both, saying why", async () => {
    const gw = gateway({ plan: false })
    const owner = await token("owner")
    const r = await call(gw, "plan_approve", owner.plaintext, { project: G })
    expect(r).toMatchObject({ status: 403, body: { reason: "NotAllowed" } })
    expect(r.body.message).toContain("no plan routes")
    await gw.dispose()
  })

  test("approve: the owner approves with an agent override; one build task per row, and the plan's ask is answered", async () => {
    const gw = gateway()
    const owner = await token("owner")
    const bad = await call(gw, "plan_approve", owner.plaintext, { project: G, agents: ["T2 grok"] })
    expect(bad.status).toBe(400)
    const r = await call(gw, "plan_approve", owner.plaintext, { project: G, agents: ["T2=grok-cloud"] })
    expect(r.status).toBe(200)
    expect(r.body.tasks.map((t: { row: string; agent: string }) => [t.row, t.agent])).toEqual([["T1", "claude"], ["T2", "grok-cloud"]])
    expect(r.body.answered).toEqual([planTask])
    const t1 = await as("owner", Board.use((b) => b.task(r.body.tasks[0].id)))
    expect(t1.labels).toMatchObject({ "ab.phase": "build", "ab.agent": "claude", "ab.row": "T1", "ab.next": "verify:claude review:codex" })
    const again = await call(gw, "plan_approve", owner.plaintext, { project: G })
    expect(again.status).toBe(403)
    expect(again.body.message).toContain("approved already")
    await gw.dispose()
  })

  test("ask takes approval: it reaches the protocol, which keeps approval asks for the plan", async () => {
    const gw = gateway()
    const request = await tb.request("lead work in gate")
    const orch = request.id
    await as("orchestrator", Talk.use((t) => t.triage({ intent: "work", summary: "lead work", projects: [G] })), { task: orch })
    await as("orchestrator", Talk.use((t) => t.assign({ to: "lead", brief: "lead: work", project: G })), { task: orch })
    const lead = await token("lead", G)
    const claimed = await call(gw, "claim", lead.plaintext)
    expect(claimed.status).toBe(200)
    const task = claimed.body.task.id
    const r = await call(gw, "ask", lead.plaintext, { task, question: "Approve?", approval: true })
    expect(r).toMatchObject({ status: 403, body: { reason: "NotAllowed" } })
    expect(r.body.message).toContain("the plan phase (the orchestrator) asks for approval")
    // Without approval, the same ask goes up to the orchestrator as before.
    expect((await call(gw, "ask", lead.plaintext, { task, question: "Which file?" })).status).toBe(200)
    await gw.dispose()
  })
})
