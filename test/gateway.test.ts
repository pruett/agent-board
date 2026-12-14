import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { Effect, Redacted } from "effect"
import { makeGateway, MAX_BODY_BYTES, verbNames } from "@agent-board/gateway"
import { approvePlan, newProject, writeDoc } from "@agent-board/protocol"
import { BotTokenStore, issueBotToken } from "@agent-board/server"
import { startTestBoard, type TestBoard } from "./support/board.ts"

const prd = `# App\n\n## Goal\nShip gateway tests.\n\n## Gate\nnone\n\n## Tasks\n| id | what | files | after | agent |\n|---|---|---|---|---|\n| T1 | Build it | src/a.ts | - | devin |\n`

describe("gateway HTTP /v1/* and /mcp", () => {
  let tb: TestBoard
  let gw: { fetch: (req: Request, peer?: string) => Promise<Response>; dispose: () => Promise<void> }
  let botTok: string
  let ownerTok: string
  const logs: Array<string> = []

  beforeAll(async () => {
    tb = await startTestBoard()
    await tb.runAs("owner", newProject("web"))
    await tb.runAs("owner", newProject("other"))
    await tb.runAs("owner", writeDoc({ project: "web" }, prd, 0, "seed"))
    await tb.runAs("owner", approvePlan("web"))

    const built = await Effect.runPromise(
      Effect.gen(function*() {
        const bot = yield* issueBotToken({ role: "implementer", project: "web", machine: "devin-1" })
        const owner = yield* issueBotToken({ role: "owner", machine: "phone" })
        const g = yield* makeGateway({
          boardUrl: tb.url,
          boardToken: Redacted.make(tb.gatewayToken),
          ownerBoardToken: Redacted.make(tb.gatewayOwnerToken),
          log: (line) => logs.push(line),
          ratePerMinute: 120,
          rateBurst: 60,
          postingPerMinute: 60,
        })
        return { bot: Redacted.value(bot.plaintext), owner: Redacted.value(owner.plaintext), g }
      }).pipe(Effect.provide(BotTokenStore.memoryLayer)),
    )
    botTok = built.bot
    ownerTok = built.owner
    gw = built.g
  })

  afterAll(async () => {
    await gw.dispose()
    await tb.close()
  })

  const post = (path: string, body: unknown, token?: string, headers: Record<string, string> = {}) =>
    gw.fetch(
      new Request(`http://gw.test${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...headers,
        },
        body: JSON.stringify(body),
      }),
      "127.0.0.1",
    )

  test("healthz, auth rejection, 400 BadInput, 413 cap, and scope isolation", async () => {
    expect((await gw.fetch(new Request("http://gw.test/healthz"))).status).toBe(200)

    const unauth = await post("/v1/inbox", {})
    expect(unauth.status).toBe(401)
    expect((await unauth.json() as { _tag: string })._tag).toBe("Gateway.Unauthorized")

    expect((await post("/v1/nope", {}, botTok)).status).toBe(404)

    const bad = await post("/v1/done", { task: "1" }, botTok)
    expect(bad.status).toBe(400)
    expect((await bad.json() as { _tag: string })._tag).toBe("Gateway.BadInput")

    const big = new Request("http://gw.test/v1/remember", {
      method: "POST",
      headers: { authorization: `Bearer ${botTok}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "x".repeat(MAX_BODY_BYTES + 100) }),
    })
    expect((await gw.fetch(big, "127.0.0.1")).status).toBe(413)

    const crossProject = await post("/v1/prd_show", { project: "other" }, botTok)
    expect(crossProject.status).toBe(403)
    expect(await crossProject.json()).toMatchObject({ _tag: "Gateway.Refused", reason: "OutOfScope" })

    const ownerOnly = await post("/v1/request", { text: "sneaky" }, botTok)
    expect(ownerOnly.status).toBe(403)
    expect(await ownerOnly.json()).toMatchObject({ _tag: "Gateway.Refused", reason: "NotAllowed" })
  })

  test("bot token lifecycle: inbox -> claim -> renew -> thread -> stale conflict -> done", async () => {
    const inboxRes = await post("/v1/inbox", {}, botTok)
    expect(inboxRes.status).toBe(200)
    const tasks = (await inboxRes.json()) as Array<{ id: string }>
    expect(tasks.length).toBe(1)

    const notHeld = await post("/v1/done", { task: tasks[0]!.id, result: "nope" }, botTok)
    expect(notHeld.status).toBe(403)
    expect(await notHeld.json()).toMatchObject({ _tag: "Gateway.Refused", reason: "NotHeld" })

    const claimed = (await (await post("/v1/claim", {}, botTok)).json()) as { task: { id: string } | null }
    expect(claimed.task?.id).toBe(tasks[0]!.id)

    expect((await post("/v1/renew", { task: claimed.task!.id }, botTok)).status).toBe(200)
    expect((await post("/v1/thread", { task: claimed.task!.id }, botTok)).status).toBe(200)

    const stalePrd = await post("/v1/prd_update", { text: "x", version: 0, reason: "stale" }, botTok)
    expect(stalePrd.status).toBe(409)
    expect(await stalePrd.json()).toMatchObject({ _tag: "Gateway.Conflict", code: "stale_version" })

    const doneRes = await post("/v1/done", { task: claimed.task!.id, result: "Opened https://github.com/acme/web/pull/1 at a1b2c3d4" }, botTok)
    expect(doneRes.status).toBe(200)
  })

  test("owner token lifecycle and refusal when ownerBoardToken is omitted", async () => {
    const botOnly = await post("/v1/claim", {}, ownerTok)
    expect(botOnly.status).toBe(403)
    expect(await botOnly.json()).toMatchObject({ _tag: "Gateway.Refused", reason: "NotAllowed" })

    const ref = (await (await post("/v1/request", { text: "New mobile task", project: "web" }, ownerTok)).json()) as { id: string; channel: string }
    expect(ref.channel).toBe("main")

    const plan = (await (await post("/v1/plan_show", { project: "web" }, ownerTok)).json()) as { project: string; version: number }
    expect(plan).toMatchObject({ project: "web", version: 1 })

    expect((await post("/v1/rules_update", { text: "# Rules\nAlways test.", version: 0, reason: "init" }, ownerTok)).status).toBe(200)

    const noOwner = await Effect.runPromise(
      Effect.gen(function*() {
        const o = yield* issueBotToken({ role: "owner", machine: "p" })
        const g = yield* makeGateway({ boardUrl: tb.url, boardToken: Redacted.make(tb.gatewayToken), log: () => {} })
        return { tok: Redacted.value(o.plaintext), g }
      }).pipe(Effect.provide(BotTokenStore.memoryLayer)),
    )
    try {
      const denied = await noOwner.g.fetch(
        new Request("http://gw.test/v1/project_list", {
          method: "POST",
          headers: { authorization: `Bearer ${noOwner.tok}`, "content-type": "application/json" },
          body: "{}",
        }),
        "127.0.0.1",
      )
      expect(denied.status).toBe(403)
      expect(await denied.json()).toMatchObject({ _tag: "Gateway.Refused", reason: "NotAllowed" })
    } finally {
      await noOwner.g.dispose()
    }
  })

  test("MCP /mcp serves every verb as a tool, returns tool errors, and rejects GET/batches", async () => {
    expect((await gw.fetch(new Request("http://gw.test/mcp", { method: "GET", headers: { authorization: `Bearer ${ownerTok}` } }))).status).toBe(405)
    expect((await post("/mcp", [{ jsonrpc: "2.0", id: 1, method: "ping" }], ownerTok)).status).toBe(400)

    const init = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "test", version: "1.0" } } },
      ownerTok,
      { accept: "application/json, text/event-stream" },
    )
    expect(init.status).toBe(200)
    const mcpHeaders = {
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": init.headers.get("mcp-protocol-version")!,
      ...(init.headers.get("mcp-session-id") ? { "mcp-session-id": init.headers.get("mcp-session-id")! } : {}),
    }

    const listed = await post("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, ownerTok, mcpHeaders)
    expect(listed.status).toBe(200)
    const listBody = (await listed.json()) as { result: { tools: Array<{ name: string }> } }
    expect(listBody.result.tools.map((t) => t.name)).toEqual([...verbNames])

    const call = await post("/mcp", { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "project_list", arguments: {} } }, ownerTok, mcpHeaders)
    expect(call.status).toBe(200)
    expect(((await call.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]?.text).toContain("web")

    const errCall = await post("/mcp", { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "claim", arguments: {} } }, ownerTok, mcpHeaders)
    expect(errCall.status).toBe(200)
    expect(((await errCall.json()) as { result: { isError?: boolean } }).result.isError).toBe(true)
  })

  test("per-token and failed-auth IP rate limiting return 429 with Retry-After", async () => {
    let lastStatus = 0
    for (let i = 0; i < 12; i++) {
      const res = await post("/v1/inbox", {}, "abt_wrong_0123456789abcdef0123456789abcdef01", { "cf-connecting-ip": "203.0.113.9" })
      lastStatus = res.status
      if (lastStatus === 429) {
        expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0)
        expect((await res.json() as { _tag: string })._tag).toBe("Gateway.RateLimited")
        break
      }
    }
    expect(lastStatus).toBe(429)

    let clock = 1_000_000
    const tight = await Effect.runPromise(
      Effect.gen(function*() {
        const b = yield* issueBotToken({ role: "implementer", project: "web", machine: "m1" })
        const g = yield* makeGateway({
          boardUrl: tb.url,
          boardToken: Redacted.make(tb.gatewayToken),
          ratePerMinute: 6,
          rateBurst: 2,
          now: () => clock,
          log: () => {},
        })
        return { tok: Redacted.value(b.plaintext), g }
      }).pipe(Effect.provide(BotTokenStore.memoryLayer)),
    )
    try {
      const hit = () =>
        tight.g.fetch(
          new Request("http://gw.test/v1/inbox", {
            method: "POST",
            headers: { authorization: `Bearer ${tight.tok}`, "content-type": "application/json" },
            body: "{}",
          }),
          "127.0.0.1",
        )
      expect((await hit()).status).toBe(200)
      expect((await hit()).status).toBe(200)
      const limited = await hit()
      expect(limited.status).toBe(429)
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0)
      clock += 60_000
      expect((await hit()).status).toBe(200)
    } finally {
      await tight.g.dispose()
    }
  })

  test("gateway enforces token phase and agent bounds on inbox and claim", async () => {
    await tb.runAs("owner", newProject("routed"))
    const routedPrd = [
      "# Routed",
      "",
      "## Goal",
      "Verify phase and agent isolation over gateway.",
      "",
      "## Gate",
      "none",
      "",
      "## Tasks",
      "| id | what | files | after | agent |",
      "|---|---|---|---|---|",
      "| T1 | Web UI | web/a.tsx | - | devin-cloud |",
      "| T2 | Backend | api/b.ts | - | claude |",
      "| T3 | Open chore | README.md | - | - |",
    ].join("\n")
    await tb.runAs("owner", writeDoc({ project: "routed" }, routedPrd, 0, "seed"))
    await tb.runAs("owner", approvePlan("routed", { routes: { verify: "claude", review: "codex" } }))

    const env = await Effect.runPromise(
      Effect.gen(function*() {
        const devin = yield* issueBotToken({ role: "implementer", project: "routed", phase: "build", agent: "devin-cloud", machine: "devin-1" })
        const claudeBuild = yield* issueBotToken({ role: "implementer", project: "routed", phase: "build", agent: "claude", machine: "claude-1" })
        const verifier = yield* issueBotToken({ role: "reviewer", project: "routed", phase: "verify", agent: "claude", machine: "verify-1" })
        const reviewer = yield* issueBotToken({ role: "reviewer", project: "routed", phase: "review", agent: "codex", machine: "codex-1" })
        const broadReviewer = yield* issueBotToken({ role: "reviewer", project: "routed", machine: "broad-1" })
        const g = yield* makeGateway({
          boardUrl: tb.url,
          boardToken: Redacted.make(tb.gatewayToken),
          log: () => {},
        })
        return {
          devin: Redacted.value(devin.plaintext),
          claudeBuild: Redacted.value(claudeBuild.plaintext),
          verifier: Redacted.value(verifier.plaintext),
          reviewer: Redacted.value(reviewer.plaintext),
          broadReviewer: Redacted.value(broadReviewer.plaintext),
          g,
        }
      }).pipe(Effect.provide(BotTokenStore.memoryLayer)),
    )

    const call = (verb: string, body: unknown, token: string) =>
      env.g.fetch(
        new Request(`http://gw.test/v1/${verb}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        "127.0.0.1",
      )

    try {
      // devin-cloud sees T1 (devin-cloud) and T3 (open), never T2 (claude)
      const devinInbox = (await (await call("inbox", {}, env.devin)).json()) as Array<{ row: string }>
      expect(devinInbox.map((t) => t.row)).toEqual(["T1", "T3"])

      // Trying to override token bounds is refused with OutOfScope
      const badAgent = await call("claim", { agent: "claude" }, env.devin)
      expect(badAgent.status).toBe(403)
      expect(await badAgent.json()).toMatchObject({ _tag: "Gateway.Refused", reason: "OutOfScope" })

      const badPhase = await call("inbox", { phase: "verify" }, env.devin)
      expect(badPhase.status).toBe(403)
      expect(await badPhase.json()).toMatchObject({ _tag: "Gateway.Refused", reason: "OutOfScope" })

      // Complete T1 (devin) and T2 (claude)
      const c1 = (await (await call("claim", {}, env.devin)).json()) as { task: { id: string; row: string } }
      expect(c1.task.row).toBe("T1")
      expect((await call("done", { task: c1.task.id, result: "PR https://github.com/acme/routed/pull/1 at 1111111aaaa" }, env.devin)).status).toBe(200)

      const c2 = (await (await call("claim", {}, env.claudeBuild)).json()) as { task: { id: string; row: string } }
      expect(c2.task.row).toBe("T2")
      expect((await call("done", { task: c2.task.id, result: "PR https://github.com/acme/routed/pull/2 at 2222222bbbb" }, env.claudeBuild)).status).toBe(200)

      // Both T1 and T2 are now in verify (claude). Codex review token sees nothing and claims nothing.
      expect(await (await call("inbox", {}, env.reviewer)).json()).toEqual([])
      expect(await (await call("claim", {}, env.reviewer)).json()).toEqual({ task: null })

      // Verifier claims and completes T1 -> spawns T1 review (codex) while T2 stays in verify (claude)
      const v1 = (await (await call("claim", {}, env.verifier)).json()) as { task: { id: string; row: string; phase: string } }
      expect(v1.task.row).toBe("T1")
      expect(v1.task.phase).toBe("verify")
      expect((await call("done", { task: v1.task.id, result: "Verified T1" }, env.verifier)).status).toBe(200)

      // Broad reviewer can narrow via request payload
      const broadReview = (await (await call("inbox", { phase: "review" }, env.broadReviewer)).json()) as Array<{ row: string; phase: string }>
      expect(broadReview.map((t) => [t.row, t.phase])).toEqual([["T1", "review"]])
      const broadVerify = (await (await call("inbox", { phase: "verify" }, env.broadReviewer)).json()) as Array<{ row: string; phase: string }>
      expect(broadVerify.map((t) => [t.row, t.phase])).toEqual([["T2", "verify"]])

      // Codex review token claims T1 review (not T2 verify), verifier claims T2 verify (not T1 review)
      const r1 = (await (await call("claim", {}, env.reviewer)).json()) as { task: { id: string; row: string; phase: string } }
      expect(r1.task.row).toBe("T1")
      expect(r1.task.phase).toBe("review")

      const v2 = (await (await call("claim", {}, env.verifier)).json()) as { task: { id: string; row: string; phase: string } }
      expect(v2.task.row).toBe("T2")
      expect(v2.task.phase).toBe("verify")
    } finally {
      await env.g.dispose()
    }
  })
})
