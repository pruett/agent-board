import { describe, expect, test } from "bun:test"
import { join } from "node:path"
import { Effect, Redacted, Result } from "effect"
import {
  agentScope,
  BadBlobKey,
  BotTokenStore,
  describeDatabase,
  fsBlob,
  issueBotToken,
  listBotTokens,
  makeScrub,
  makeTokenAuth,
  resolveBotToken,
  revokeBotToken,
  rotateBotToken,
  sha256Hex,
} from "@agent-board/server"
import { startTestBoard, tempDir } from "./support/board.ts"

describe("bearer token auth and claim-principal patch", () => {
  test("validates owner and scoped agent tokens and rejects collisions or x-board-can smuggling", async () => {
    const ownerTok = "owner_0123456789abcdef0123456789abcdef"
    const agentTok = "agent_0123456789abcdef0123456789abcdef"
    const auth = await Effect.runPromise(
      makeTokenAuth({
        token: Redacted.make(ownerTok),
        ownerId: "token:user:alice",
        ownerHandle: "alice",
        agents: Redacted.make(JSON.stringify({
          [sha256Hex(agentTok)]: { id: "token:agent:bot", handle: "bot", can: { "p/": ["read", "post"] } },
        })),
      }),
    )

    expect(await auth({ credential: null })).toBeNull()
    expect(await auth({ credential: ownerTok })).toEqual({ id: "token:user:alice", kind: "person", handle: "alice" })

    const claims = { scope: null as string | null }
    expect(await auth({ credential: agentTok, claims })).toEqual({ id: "token:agent:bot", kind: "person", handle: "bot" })
    expect(claims.scope).toBe("p/=read,post")

    await expect(auth({ credential: agentTok, claims: { scope: "*=all" } })).rejects.toThrow(/x-board-can/)
    await expect(auth({ credential: "wrong_0123456789abcdef0123456789abcdef" })).rejects.toThrow()

    expect(Result.isFailure(agentScope({ "*": ["read,manage"] }))).toBe(true)
    const collision = await Effect.runPromise(
      Effect.result(
        makeTokenAuth({
          token: Redacted.make(ownerTok),
          ownerId: "token:user:alice",
          ownerHandle: "alice",
          agents: Redacted.make(JSON.stringify({ [sha256Hex(agentTok)]: { id: "token:agent:alice", handle: "bot" } })),
        }),
      ),
    )
    expect(collision._tag).toBe("Failure")
    if (collision._tag === "Failure") expect(collision.failure._tag).toBe("Server.TokenAuthError")
  })

  test("claim-principal patch blocks settling another principal's claim with a stolen proof", async () => {
    const tb = await startTestBoard()
    try {
      const makeRes = await fetch(`${tb.url}/tasks`, {
        method: "POST",
        headers: { authorization: `Bearer ${tb.ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ channel: "p/patch", text: "test claim fencing" }),
      })
      const { task } = (await makeRes.json()) as { task: { id: string } }

      const proofToken = "0123456789abcdef0123456789abcdef0123456789a"
      const claimRes = await fetch(`${tb.url}/tasks/${task.id}/claim`, {
        method: "POST",
        headers: { authorization: `Bearer ${tb.gatewayToken}`, "content-type": "application/json" },
        body: JSON.stringify({ token: proofToken }),
      })
      expect(claimRes.status).toBe(200)
      const { claim } = (await claimRes.json()) as { claim: { epoch: number } }

      const hijack = await fetch(`${tb.url}/tasks/${task.id}/complete`, {
        method: "POST",
        headers: { authorization: `Bearer ${tb.ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ epoch: claim.epoch, token: proofToken, result: "hijacked" }),
      })
      expect(hijack.status).toBe(409)
      const body = (await hijack.json()) as { error: { code: string } }
      expect(body.error.code).toBe("claim_not_held")
    } finally {
      await tb.close()
    }
  })
})

describe("fsBlob", () => {
  test("stores and retrieves blobs atomically and rejects traversal keys", async () => {
    const store = fsBlob(join(tempDir("ab-blob"), "files"))
    expect(await store.get("board/a.txt")).toBeNull()
    expect(await store.head("board/a.txt")).toBeNull()

    await store.put("board/a.txt", new TextEncoder().encode("hello"), "text/plain")
    expect(await store.head("board/a.txt")).toEqual({ size: 5 })
    const got = await store.get("board/a.txt")
    expect(new TextDecoder().decode(got!.data)).toBe("hello")
    expect(got!.contentType).toBe("text/plain")

    await expect(store.put("../escape", new Uint8Array(1), "text/plain")).rejects.toThrow(BadBlobKey)
    await expect(store.get(".types/secret")).rejects.toThrow(BadBlobKey)
  })
})

describe("bot tokens", () => {
  test("issue, list, resolve, rotate, revoke, and validate roles", async () => {
    const out = await Effect.runPromise(
      Effect.gen(function*() {
        const issued = yield* issueBotToken({ role: "builder", project: "myapp", machine: "devin-1" })
        const resolved = yield* resolveBotToken(issued.plaintext)
        expect(resolved.caller).toEqual({ role: "builder", project: "myapp", machine: "devin-1" })

        const rotated = yield* rotateBotToken(issued.token.id)
        const oldCheck = yield* Effect.result(resolveBotToken(issued.plaintext))
        expect(oldCheck._tag).toBe("Failure")
        if (oldCheck._tag === "Failure") {
          expect(oldCheck.failure._tag).toBe("Server.BotTokenRefused")
          if (oldCheck.failure._tag === "Server.BotTokenRefused") expect(oldCheck.failure.reason).toBe("unknown")
        }

        const newCheck = yield* resolveBotToken(rotated.plaintext)
        expect(newCheck.tokenId).toBe(issued.token.id)

        yield* revokeBotToken(issued.token.id)
        const revCheck = yield* Effect.result(resolveBotToken(rotated.plaintext))
        expect(revCheck._tag).toBe("Failure")
        if (revCheck._tag === "Failure") {
          expect(revCheck.failure._tag).toBe("Server.BotTokenRefused")
          if (revCheck.failure._tag === "Server.BotTokenRefused") expect(revCheck.failure.reason).toBe("revoked")
        }

        const badRole = yield* Effect.result(issueBotToken({ role: "orchestrator", machine: "x" }))
        expect(badRole._tag).toBe("Failure")
        if (badRole._tag === "Failure") expect(badRole.failure._tag).toBe("Server.InvalidBotToken")

        const scoped = yield* issueBotToken({ role: "reviewer", project: "myapp", phase: "review", agent: "codex", machine: "codex-1" })
        expect(scoped.token.label).toBe("reviewer myapp review @codex on codex-1")
        const resolvedScoped = yield* resolveBotToken(scoped.plaintext)
        expect(resolvedScoped.caller).toEqual({
          role: "reviewer",
          project: "myapp",
          phase: "review",
          agent: "codex",
          machine: "codex-1",
        })

        const verifier = yield* issueBotToken({ role: "verifier", project: "myapp", phase: "verify", agent: "claude", machine: "claude-1" })
        expect(verifier.token.label).toBe("verifier myapp verify @claude on claude-1")
        const resolvedVerifier = yield* resolveBotToken(verifier.plaintext)
        expect(resolvedVerifier.caller).toEqual({
          role: "verifier",
          project: "myapp",
          phase: "verify",
          agent: "claude",
          machine: "claude-1",
        })

        const mismatchedPhase = yield* Effect.result(
          issueBotToken({ role: "builder", project: "myapp", phase: "verify", machine: "x" }),
        )
        expect(mismatchedPhase._tag).toBe("Failure")
        if (mismatchedPhase._tag === "Failure") {
          expect(mismatchedPhase.failure._tag).toBe("Server.InvalidBotToken")
          expect(mismatchedPhase.failure.message).toContain("requires role verifier")
        }

        const reviewerVerifyMismatch = yield* Effect.result(
          issueBotToken({ role: "reviewer", project: "myapp", phase: "verify", machine: "x" }),
        )
        expect(reviewerVerifyMismatch._tag).toBe("Failure")
        if (reviewerVerifyMismatch._tag === "Failure") {
          expect(reviewerVerifyMismatch.failure._tag).toBe("Server.InvalidBotToken")
          expect(reviewerVerifyMismatch.failure.message).toContain("requires role verifier")
        }

        const ownerPhase = yield* Effect.result(issueBotToken({ role: "owner", phase: "plan", machine: "x" }))
        expect(ownerPhase._tag).toBe("Failure")
        if (ownerPhase._tag === "Failure") expect(ownerPhase.failure._tag).toBe("Server.InvalidBotToken")

        const ownerAgent = yield* Effect.result(issueBotToken({ role: "owner", agent: "claude", machine: "x" }))
        expect(ownerAgent._tag).toBe("Failure")
        if (ownerAgent._tag === "Failure") expect(ownerAgent.failure._tag).toBe("Server.InvalidBotToken")

        return yield* listBotTokens()
      }).pipe(Effect.provide(BotTokenStore.memoryLayer)),
    )
    expect(out.length).toBe(3)
    expect(out.find((t) => t.role === "builder")?.revoked).toBeInstanceOf(Date)
    const rev = out.find((t) => t.role === "reviewer")
    expect(rev?.phase).toBe("review")
    expect(rev?.agent).toBe("codex")
    const ver = out.find((t) => t.role === "verifier")
    expect(ver?.phase).toBe("verify")
    expect(ver?.agent).toBe("claude")
  })
})

describe("log scrubbing", () => {
  test("redacts database password, configured secrets, and Bearer tokens", () => {
    const dbUrl = "postgres://alice:supersecretpass@db.example.com:5432/agent_board"
    expect(describeDatabase(dbUrl)).toBe("postgres://alice@db.example.com:5432/agent_board")
    const scrub = makeScrub(Redacted.make(dbUrl), ["my_top_secret_token"])
    expect(scrub(`err ${dbUrl} my_top_secret_token Authorization: Bearer abcdef123`)).toBe(
      "err postgres://alice@db.example.com:5432/agent_board [redacted] Authorization: Bearer [redacted]",
    )
  })
})
