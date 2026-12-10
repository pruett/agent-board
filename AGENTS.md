# Agent Board

Test with `bun test`; typecheck with `bun run typecheck`.

The board is Vercel Board on Postgres, served by `agent-board board serve` (README, "Start the board"). Cloudflare hosting (worker/, Durable Objects, R2, `/_ops`) was removed in #8409.

| Workspace | What it is |
|---|---|
| `packages/protocol` | Roles, channels and verbs over Board; `src/Board.ts` is the only file in protocol, runner, cli and hosts that imports `@vercel/board` |
| `packages/runner` | The claim loop and the `Host` interface |
| `packages/host-headless`, `host-herdr`, `host-rex` | Where a session runs |
| `packages/cli` | The `agent-board` command, including `board serve` and `board backup` |
| `packages/bot-tokens` | Per-bot tokens for the gateway: hashed records in the board's Postgres, `agent-board token`, bearer → `Caller` |
| `packages/gateway` | The public gateway for cloud bots: one verb table → `POST /v1/<verb>`, bot token → `Caller`, per-token rate limit; `agent-board gateway serve` (docs/gateway.md) |
| `packages/board-server` | Board + `postgres()` + auth-token + blob-fs in `Bun.serve`; loaded only by `board serve` |
| `adapters/auth-token` | Bearer tokens → `token:user:*` principals |
| `adapters/blob-fs` | Board's `BlobStore` in a folder |

When writing Effect code, read `node_modules/effect/AGENTS.md` first, then `node_modules/effect/src` and `node_modules/effect/ai-docs` for idiomatic usage: they are the installed version's own source and agent docs (search tools skip `node_modules`, so open the paths directly). Never edit them.
