/** Shared test harness: ephemeral in-memory Vercel Board + isolated temp dirs & clean env. */
import { afterAll } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { board } from "@vercel/board"
import { local } from "@vercel/board/backend-local"
import { Effect, Layer, Redacted } from "effect"
import { Board, Caller, type CallerInfo, type Role } from "@agent-board/protocol"
import { makeTokenAuth, sha256Hex } from "@agent-board/server"

const temps: Array<string> = []
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true })
})

export const tempDir = (prefix = "ab-test"): string => {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`))
  temps.push(dir)
  return dir
}

export const cleanEnv = (extra: Record<string, string> = {}): Record<string, string> => {
  const home = tempDir("ab-home")
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    ...extra,
  }
}

export interface TestBoard {
  readonly url: string
  readonly ownerToken: string
  readonly gatewayToken: string
  readonly gatewayOwnerToken: string
  readonly runAs: <A, E>(
    role: Role,
    effect: Effect.Effect<A, E, Board | Caller>,
    opts?: { readonly project?: string; readonly task?: CallerInfo["task"]; readonly token?: string },
  ) => Promise<A>
  readonly close: () => Promise<void>
}

export const startTestBoard = async (): Promise<TestBoard> => {
  const ownerToken = "owner_token_0123456789abcdef0123456789abcdef"
  const gatewayToken = "gw_bot_token_0123456789abcdef0123456789abcdef"
  const gatewayOwnerToken = "gw_own_token_0123456789abcdef0123456789abcdef"
  const agentsJson = JSON.stringify({
    [sha256Hex(gatewayToken)]: {
      id: "token:agent:gateway",
      handle: "gateway",
      can: { "p/": "all", "context/": ["read", "post", "react", "label"] },
    },
    [sha256Hex(gatewayOwnerToken)]: {
      id: "token:agent:gateway-owner",
      handle: "gateway-owner",
      can: { main: "all", "p/": "all", "context/": ["read", "post", "react", "label"] },
    },
  })
  const authenticate = await Effect.runPromise(
    makeTokenAuth({
      token: Redacted.make(ownerToken),
      ownerId: "token:user:owner",
      ownerHandle: "owner",
      agents: Redacted.make(agentsJson),
    }),
  )
  const backend = local({ memory: true })
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) => team.fetch(req),
  })
  const url = `http://127.0.0.1:${server.port}/api/board`
  const team = board({ url, basePath: "/api/board", backend, authenticate })

  return {
    url,
    ownerToken,
    gatewayToken,
    gatewayOwnerToken,
    runAs: (role, effect, opts) =>
      Effect.runPromise(
        effect.pipe(
          Effect.provide(
            Layer.merge(
              Board.layer({ url, token: opts?.token ?? ownerToken, from: role }),
              Caller.layer({ role, machine: "test-mac", ...(opts?.project ? { project: opts.project } : {}), ...(opts?.task ? { task: opts.task } : {}) }),
            ),
          ),
        ),
      ),
    close: async () => {
      await server.stop(true)
      await backend.close()
    },
  }
}
