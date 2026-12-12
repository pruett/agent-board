# Agent Board

Thin 5-phase SDLC protocol (`plan → build → verify → review → learn`), CLI, self-hosted server, and cloud gateway on top of [Vercel Board](https://github.com/vercel/board) (`@vercel/board`).

Test with `bun test`; typecheck with `bun run typecheck`; build binary with `bun run build:cli`.

| Workspace | What it is |
|---|---|
| `packages/protocol` | Thin 5-phase SDLC layer + shared wire schemas over VB; `src/Board.ts` is the only file in protocol/gateway/cli that speaks VB's HTTP routes |
| `packages/server` | Self-hosted Vercel Board (`postgres()` + folder `fsBlob` + bearer-token auth) and Postgres-backed bot tokens (`agent_board_bot_tokens`) |
| `packages/gateway` | Public cloud-bot gateway: single verb table → `POST /v1/<verb>` + streamable-HTTP `/mcp`, bot-token auth, token-bucket rate limits |
| `packages/cli` | The `agent-board` CLI (direct board or remote gateway mode, `board serve/backup/mint`, `gateway serve`, `token`, `--skill`) |

The comprehensive agent skill lives in `skill/SKILL.md` (embedded directly as `agent-board --skill`).

When writing Effect code, read `node_modules/effect/AGENTS.md` first, then `node_modules/effect/src` and `node_modules/effect/ai-docs` for idiomatic usage. Never edit `node_modules`.
