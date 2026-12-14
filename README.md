# agent-board

A thin 5-phase SDLC layer (`plan → build → verify → review → learn`) on top of [Vercel Board](https://github.com/vercel/board): a protocol, a CLI, a self-hosted Postgres board server, a cloud-bot HTTP + MCP gateway, and a comprehensive skill for coding harnesses.

No bundled runner, no terminal-emulator hosts, no background secret daemons. Launch any coding harness (Claude Code, Codex, Devin, Antigravity, Rex/Herdr plugins) with [`skill/SKILL.md`](skill/SKILL.md) (or `agent-board --skill`) and steer or execute work directly through the CLI or `/mcp`.

## Architecture

| Package | Role |
|---|---|
| `packages/protocol` | Thin 5-phase SDLC operations (projects, versioned PRD/rules docs with OCC, plan parsing & approval gate, task claiming & phase chaining, reports) + shared wire schemas directly over Vercel Board |
| `packages/server` | Self-hosted `Bun.serve` mounting `@vercel/board` on Postgres (`postgres()`), folder attachments (`fsBlob`), scoped bearer-token auth, and Postgres bot tokens |
| `packages/gateway` | Public proxy for cloud bots: one verb table → `POST /v1/<verb>` and streamable-HTTP `/mcp`, per-bot tokens, scope enforcement, rate limiting |
| `packages/cli` | `agent-board` CLI working identically in direct mode (local board) and remote mode (gateway) |

## Quick Start

```bash
bun install          # installs deps and applies patches/@vercel%2Fboard@0.74.1.patch
bun test
bun run typecheck
bun run build:cli    # builds single binary dist/agent-board
```

### Configuration

`agent-board` reads `~/.config/agent-board/config.toml` (read-only; `$ENV_VAR` values expand from the environment) and standard environment variables:

```toml
# Direct mode (local board)
url = "http://localhost:8788/api/board"
token = "$BOARD_TOKEN"

[board]
databaseUrl = "$DATABASE_URL"               # default: postgres://<user>@localhost:5432/agent_board
files = "~/.local/state/agent-board/files"
# tokens = "$BOARD_AGENT_TOKENS"            # optional JSON map from `agent-board board mint`

[gateway]
boardToken = "$GATEWAY_BOARD_TOKEN"
ownerBoardToken = "$GATEWAY_OWNER_TOKEN"    # optional: enables owner tokens on gateway
port = 8790

[routes]
build.web = "devin-cloud"
build.backend = "claude"
verify = "claude"
review = "codex"
```

Or connect via environment variables alone:
- **Direct mode:** `BOARD_URL` + `BOARD_TOKEN` (optional `AGENT_BOARD_ROLE`, `AGENT_BOARD_PROJECT`, `AGENT_BOARD_PHASE`, `AGENT_BOARD_AGENT`, `AGENT_BOARD_TASK`)
- **Remote gateway mode (cloud bots or remote owner):** `AGENT_BOARD_URL=https://board-gw.example.com` + `AGENT_BOARD_TOKEN=abt_...`

### Serve & Use

```bash
agent-board board serve                      # run Vercel Board on Postgres
agent-board gateway serve                    # run HTTP + MCP gateway for cloud bots
agent-board token new --role implementer --project myapp --phase build --agent devin-cloud --machine devin-1

agent-board skill setup                      # install thin stubs (agent-board + phase-plan/build/verify/review/learn) for Claude Code, Codex, OpenCode, Pi, etc.
agent-board skill show                       # print the full skill (same as `agent-board --skill`)
agent-board skill show phase-build           # print one phase's guide (source: skill/phase-<name>/SKILL.md)
agent-board inbox                            # what needs attention
agent-board request "Add retry to exports" --project myapp
agent-board plan show myapp
agent-board approve myapp
agent-board report myapp
```

For Cloudflare Tunnel setup and gateway verb details, see [`docs/gateway.md`](docs/gateway.md).
