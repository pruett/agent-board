# A public gateway for cloud bots (#12027)

Research for #12027 (task #12048). Read-only: nothing touched :8788, the runner or the live database.
Researched 2026-12-09. Sources are linked per claim. **(inference)** marks a conclusion of ours that
no source states.

## Answer first

| # | Question | Recommendation | Owner call |
|---|---|---|---|
| 1 | Hosting + private link | **Gateway on the Mac, published by a Cloudflare Tunnel** that maps one hostname to the gateway's port only. $0/month plus a domain on Cloudflare. Fallback without a domain: Tailscale Funnel. | Domain to use; turning the URL on |
| 2 | Neon | **Launch plan, direct (non-pooler) URL, ~$20/month.** The free plan runs out: the runner's polling keeps the compute on, ~183 CU-h/month vs 100 free. Each query gets 10–80 ms slower than local. Move with `pg_dump -Fc` / `pg_restore -O`, a few minutes down. | Free vs Launch vs stay local; cutover time |
| 3 | MCP | **Effect's own `McpServer` (`effect/ai`, in effect 4.1.5, already a dependency)**, over streamable HTTP, auth by middleware that maps the bearer token to `Caller`. One verb table generates the MCP `Toolkit` and an `HttpApi` group. Not the TypeScript SDK (1.32.2): it would bring zod and Express and a second schema language. | none |
| 4 | Packaging | **Compiled bun binaries on GitHub Releases** (the repo is public), 4 targets, plus a one-line install script. Not npm: `bin` is a `.ts` file that needs Bun, and workspace deps would have to be published or bundled. | Publishing publicly |
| 5 | Rate limit + log | **In the gateway, keyed by token id:** Effect's `RateLimiter` (token bucket, memory store), one JSON log line per call (`token`, `verb`, `task`, status, ms), reusing `board-server/src/log.ts`. | Limits (suggested: 60/min, burst 20) |

## 1. Hosting the gateway, and the private link to the board

The board already binds to loopback: `board-server/src/index.ts:59` `defaultHostname` gives `127.0.0.1`
when `[board].url` is localhost. So "private" means: publish only the gateway's port, never 8788.

| | A. CF Tunnel → gateway on the Mac | B. CF Worker gateway + Workers VPC | C. Tailscale Funnel | D. fly.io VM + tailnet | E. Vercel function + tunnel |
|---|---|---|---|---|---|
| Cost/month | $0 ([tunnel](https://developers.cloudflare.com/tunnel/get-started/)) + a domain on Cloudflare | $0 Free (100k req/day, 10 ms CPU), $5 Paid ([pricing](https://developers.cloudflare.com/workers/platform/pricing/)) | $0, beta ([funnel](https://tailscale.com/kb/1223/funnel), [pricing](https://tailscale.com/pricing)) | ~$2.19 shared-cpu-1x 256 MB + $0.02/GB out ([pricing](https://docs.fly.io/about/pricing)) | $0 Hobby |
| Public | `gw.<domain>` → gateway port only | the Worker's route | `<mac>.<tailnet>.ts.net` on 443/8443/10000 | `<app>.fly.dev` | `*.vercel.app` |
| Hops | bot → CF edge → cloudflared → gateway → 127.0.0.1 board | bot → Worker → tunnel → board | bot → relay → gateway → board | bot → fly → VM → tailnet → board | bot → fn → tunnel → board |
| Long responses | 125 s proxy read timeout, 900 s idle ([limits](https://developers.cloudflare.com/fundamentals/reference/connection-limits/)) | no wall-clock limit while the client stays ([limits](https://developers.cloudflare.com/workers/platform/limits/)) | not documented | none found | **300 s max** on Hobby ([limits](https://vercel.com/docs/functions/limitations)) |
| Secrets | Mac: tunnel token, token hashes, board token. Bot: its token | Worker: token hashes. Mac: tunnel token | Mac: all | VM: tailnet key + token hashes | fn + tunnel |
| Main cost | needs a domain on Cloudflare | gateway rewritten for workerd; VPC is beta | unpublished bandwidth caps, `ts.net` names only | another host holding a key into the tailnet | 5-min cap and still needs a tunnel |

- **A** keeps the gateway a Bun process beside `board serve`, like the runner. cloudflared's ingress
  rules name one hostname → `http://127.0.0.1:<gateway port>` and end in `http_status:404`, so no path
  reaches 8788 ([routing](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/)).
  Quick tunnels (trycloudflare) are out: no SSE, 200 requests in flight
  ([trycloudflare](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/)).
- **B** gives the board no public hostname at all: a Workers VPC service binding reaches one host:port
  through cloudflared ([Workers VPC](https://developers.cloudflare.com/workers-vpc/), beta). It costs a
  workerd port of the gateway and MCP sessions can't live in memory (use `layerHttpRequestScoped`, §3).
  Worth it only once the board leaves the Mac.
- **C** is the fastest to try (`tailscale funnel <gateway port>`), but caps are unpublished and test a
  several-minute response first.
- **D/E** add a host without removing the tunnel. Skip.
- **Latency (inference):** A and C add one edge hop (~10–40 ms from a US cloud bot). Each verb is a few
  board calls on loopback, so the gateway adds little beyond that hop.
- **Long responses:** MCP tool calls here are short request/response; only a `watch`-style tool would
  stream. Under A, send an SSE comment every ~30 s to stay under the 125 s read timeout (inference).

**Recommend A**, with C as the no-domain fallback. **Owner call:** which domain (it must be a zone on
Cloudflare, or a CNAME at its DNS host), and when to turn the hostname on.

## 2. Neon for the board

`board serve` uses node-postgres (`pg.Pool`, max 10, `board-server/src/index.ts:193`), not postgres.js.

- **Latency per call.** Neon measures ~5–10 ms within a region
  ([regional latency](https://neon.com/demos/regional-latency)); from a home Mac expect 10–80 ms per
  query by distance (inference). Brew is <1 ms. A verb that makes several sequential queries pays each
  one. A new TLS + SCRAM connection costs ~6–8 round trips
  ([quicker serverless](https://neon.com/blog/quicker-serverless-postgres),
  [connection latency](https://neon.com/docs/connect/connection-latency)); the long-lived pool pays it once.
- **Pooled vs direct: use direct.** Neon's pooled URL is PgBouncer in transaction mode, meant for many
  short-lived clients. It breaks `SET`, `LISTEN/NOTIFY`, session advisory locks, temp tables and SQL
  `PREPARE` ([pooling](https://neon.com/docs/connect/connection-pooling)). Board's `autoMigrate` takes
  an advisory lock (golden-path doc §1), so one long-running process with a 10-connection pool should
  use the direct URL. Set a max connection lifetime and idle timeout on the pool (same page).
- **SSL.** TLS is required; `sslmode=require` minimum, `verify-full` recommended; `channel_binding` optional
  ([connect securely](https://neon.com/docs/connect/connect-securely)). Keep the full Neon hostname (its
  proxy routes by it).
- **Compute hours.** Free: 100 CU-h/project/month, 1 GB, suspend fixed at 5 min and can't be turned
  off ([pricing](https://neon.com/pricing), [scale to zero](https://neon.com/docs/guides/scale-to-zero-guide)).
  The runner polls every few seconds, so the compute never suspends: 0.25 CU × 730 h = **182.5 CU-h,
  1.8× the free allowance**, gone around day 16. What happens then is not documented on the pages read
  (likely suspended until the month resets).
- **Paid (Launch):** $0.106/CU-h, $0.35/GB-month, no minimum. Always on at 0.25 CU = **$19.35 + ~$0.35
  ≈ $20/month**; autoscaling 0.25–1 CU is $19–77, likely ~$20–25 at our load (inference).
- **Migration from brew (PG17).** Create the Neon project on Postgres 17
  ([migrate from Postgres](https://neon.com/docs/import/migrate-from-postgres)). The Import Data
  Assistant pulls over the network and can't reach a home Mac
  ([assistant](https://neon.com/docs/import/import-data-assistant)). Steps:
  1. stop the runner and `agent-board board serve`;
  2. `pg_dump -Fc -v -d postgres://localhost:5432/agent_board -f board.dump` (`board backup` already does a pg_dump);
  3. `pg_restore -v -O --no-acl --no-tablespaces -d "<Neon DIRECT url>" board.dump`;
  4. compare row counts of `a2_events` (and `board_meta`);
  5. set `[board].databaseUrl = "op://…"`, start `board serve` (autoMigrate no-ops), then the runner;
  6. keep the brew database until it runs clean.
  Downtime for a <1 GB database: a few minutes (inference).
- **Backups.** Free keeps 6 h of history, Launch up to 7 days
  ([history window](https://neon.com/docs/postgres/backup-restore/history-window)). Keep the nightly
  `board backup` either way.

**Recommend Launch** (~$20/month) when the board must outlive the Mac, with the direct URL. The gateway
does not need Neon: with option A the board and the gateway both stay on the Mac. **Owner calls:**
plan (Free will stop mid-month), the op:// path, and the cutover time.

## 3. MCP: one description, two front ends

**Two ways to serve MCP:**

| | Effect `McpServer` (effect 4.1.5, `effect/ai`) | `@modelcontextprotocol/sdk` 1.32.2 |
|---|---|---|
| In the repo | yes (`node_modules/effect/dist/ai/McpServer.d.ts`) | no: adds zod, express, hono, ajv… (`npm view … dependencies`) |
| Transport | `McpServer.layerHttp`: single-endpoint streamable HTTP; protocols up to 2025-11-25 and 2026-07-28 (`McpProtocol.d.ts:21`). `layerHttpRequestScoped` for serverless | `StreamableHTTPServerTransport` |
| Auth | `McpServer.middleware<{ provides: S }>()` reads request headers and provides a service per request (`McpServer.d.ts:197-260`); a failure is a JSON-RPC error (-32001) | `requireBearerAuth` (Express middleware) |
| Tools | `Tool.make(name, { parameters, success, failure, dependencies })` + `Toolkit` (Effect Schema) | zod schemas |
| Stability | marked `@stability unstable` | stable, 1.x |

**Recommend Effect's.** The protocol services are Effect services with Schema types already
(`Read.ts` `Task`, `Thread`, `TaskRef`), so tools reuse them unchanged. Pin effect exactly (it is,
4.1.5) because the module is unstable.

**Auth → Caller.** One middleware does it for both front ends:

```ts
// Bearer token → hash → token row { id, role, project, machine, revoked } → Caller
const Auth = McpServer.middleware<{ provides: Caller }>()((effect, { headers }) =>
  lookup(headers["authorization"]).pipe(            // fails Unauthorized (-32001) when unknown/revoked
    Effect.flatMap((t) => Effect.provideService(effect, Caller, {
      role: t.role, project: Option.some(t.project), machine: t.machine, task: taskFrom(headers),
    }))))
```

The bot never sends its role; `task` is the only thing it names (a header or a tool argument), and
TalkLive's own chain checks (`chain.ts`) decide what that role may do with it. The gateway then builds
`protocolLayer(boardConfig, caller)` (`packages/protocol/src/layer.ts:24`) per call.

**One verb table → MCP tools + HTTP API.** Write each verb once:

```ts
const verbs = {
  inbox:  { params: Schema.Struct({}),                    success: Schema.Array(Task), run: () => Read.use((r) => r.inbox()) },
  thread: { params: Schema.Struct({ id: TaskId }),        success: Thread,             run: ({ id }) => Read.use((r) => r.thread(id)) },
  ask:    { params: Schema.Struct({ question: Schema.String, ownerCall: Schema.optional(Schema.Boolean) }),
            success: TaskRef, run: ({ question, ownerCall }) => Talk.use((t) => t.ask(question, { ownerCall })) },
  done:   { params: Schema.Struct({ result: Schema.String }), success: Schema.Void, run: ({ result }) => Talk.use((t) => t.done(result)) },
  // fail, answer, assign, wait, cancel, tree, remember (Entries.remember on the token's project)…
}
// MCP:  Toolkit.make(...Object.entries(verbs).map(([n, v]) => Tool.make(n, { parameters: v.params, success: v.success, dependencies: [Caller] })))
// HTTP: HttpApiGroup.make("verbs").add(...each as HttpApiEndpoint.post(n, `/v1/${n}`, { payload: v.params, success: v.success }))
```

Both are served from one `HttpRouter` (`layerHttp` registers onto it, as `HttpApi` does), so one Bun
process serves `POST /mcp` and `POST /v1/<verb>`, and the CLI's remote mode can call `/v1/*` with an
`HttpApiClient` derived from the same group. Exposed: the contributor and lead verbs, and the reads
scoped to the token's project. Not exposed: `request`, `relay`, `triage`, `roleEdit`, `set`,
`closeProject`, `questions` (owner/orchestrator only), and anything touching `main`.

**Open (not settled here):**
- A runner session's task is claimed by the runner; a cloud bot has none. Someone must claim the task
  for the bot (a `claim` tool, or the gateway as its runner) before `done` passes the claim fence.
- The board token the gateway uses: the CLI shares one token across roles (`Board.ts:17`), so the
  gateway is the trust boundary. Give it its own agent token whose `can` excludes `main` and `manage`
  (`auth-token` `DEFAULT_AGENT_CAN`), not the owner token.

## 4. Packaging the CLI for bots

- **Measured today** (bun 1.4.5, `bun build --compile --minify`, `packages/cli/src/main.ts`, scratch
  output only): linux-x64 **111 MB** (52 MB gzipped), darwin-arm64 **91 MB**. Cross-compiling worked
  from the Mac in under a second per target after a one-time download, and `--help` ran. The repo
  already has `build:cli` (`package.json`).
- **Binaries on GitHub Releases (recommended).** The repo `pruett/agent-board` is public, so release
  assets download without auth. One workflow builds 4 targets (`bun-linux-x64`, `bun-linux-arm64`,
  `bun-darwin-arm64`, `bun-darwin-x64`) on tag push; `install.sh` picks one by `uname`, checks a
  SHA-256 sum and puts it on PATH. A bot needs nothing installed. Size is the cost, and it carries
  board-server, runner and hosts it won't use (a `remote` entry point would trim it).
- **npm package (not recommended).** `bin` is `src/main.ts` and deps are `workspace:*` (`packages/cli/package.json`),
  so publishing means bundling to JS first, and the bot then needs Node ≥22 or Bun. Devin's VMs have
  Node (likely), but version drift and `npm i -g` permissions are a bot-side failure we can't see.

**Owner call:** publishing release assets publicly (the code is already public).

## 5. Rate limiting and logging

- **Where:** in the gateway, after auth, keyed by token id, so one bot can't starve another and an
  unknown token is refused before it costs a board call. Under option A, a Cloudflare rate limiting rule could
  add an IP-level cap in front as a second layer (inference; plan limits not checked).
- **How:** `effect/persistence/RateLimiter` (fixed window or token bucket, `layerStoreMemory`;
  `RateLimiter.d.ts:4-120`). Memory is fine for one process; a restart resets the windows. Suggested:
  token bucket, 60 calls/min, burst 20, plus a smaller bucket for posting verbs (`ask`, `done`, `fail`,
  `remember`: 10/min). Over the limit → HTTP 429 with `Retry-After`, or MCP error -32002.
- **Log:** one JSON line per call: time, token id (never the token), role, project, verb, task id,
  status, ms, and the error tag on failure. `board-server/src/log.ts` already has `makeLog`, `stamp`,
  `safePath` and token scrubbing; reuse them. Never log tool arguments (bot text is untrusted and may
  hold secrets); log their length.
- **Untrusted text:** bot posts go onto the board as text that later lands in other agents' prompts.
  Cap sizes (e.g. 16 KB per field) in the verb schemas, so both front ends enforce it.

## Not settled

- Cloudflare Zero Trust free seat counts, Funnel's bandwidth figure and timeouts, and what Neon does
  when free hours run out: not stated on the pages read.
- Real Neon latency from this Mac: not measured (no database touched).
- Side note: `wt new` setup for this repo still runs the removed `worker/.dev.vars` step and fails;
  the `~/.config/wt/config` entry needs updating after #8409.
