# The gateway for cloud bots

`agent-board gateway serve` (`packages/gateway`) lets a cloud bot (Devin, Grok, …) work on the board
while the board stays private. A bot calls `POST /v1/<verb>`, or the same verbs as MCP tools at
`/mcp`, with its bot token (`agent-board token new`); the gateway signs it in as the role, project and machine that token was
issued for (a lead or a contributor: never the orchestrator or the owner, whose work is in `main`,
which stays local), checks the call against the token's project and the chain's rules, and runs the verb
on the board with **its own** agent token. Only `/v1/*`, `/mcp` and `GET /healthz` are served: no
board route, no inspector.

```
bot ──Bearer abt_…──▶ gateway :8790 ──gateway's agent token──▶ board :8788 (loopback)
        POST /v1/<verb>     │ too many failed sign-ins from this address → 429 (no token lookup)
                            │ token → Caller (role, project, machine); orchestrator → 403
                            │ token bucket per token id → 429
                            │ in the token's project? holds the task? → 403
                            │ Talk / Read / Claims / Entries (chain.ts rules) → 403
                            └ one JSON log line per call
```

`POST /mcp` (a `tools/call`) goes through the same steps.

For a bot: install the CLI, connect and make a first call with docs/bots.md.

## Set it up (owner, on the board's machine)

Bot token records live in the board's Postgres, so the gateway runs where `[board]` is.

1. **Make the gateway's own board token.** Not the owner's: an agent token that reaches the project
   channels and context but not `main`:

   ```sh
   bun adapters/auth-token/src/mint.ts gateway '{"p/": "all", "context/": ["read","post","react","label"]}'
   ```

   It prints the token once and its `[board] tokens` entry. Put the token in 1Password (say
   `op://Agent Board/gateway/token`) and add the entry to `[board] tokens` (the JSON object of
   sha256 → `{id, handle, can}`), then restart `agent-board board serve`. `p/` needs `all` (claim,
   complete, block, cancel); without `main` in its `can`, the board itself refuses the gateway
   there, whatever a bot sends.

2. **Configure the gateway** in `~/.config/agent-board/config.toml`:

   ```toml
   [gateway]
   boardToken = "op://Agent Board/gateway/token"   # or "$NAME"; required
   # port = 8790                 # default
   # hostname = "127.0.0.1"      # default: loopback, so only a tunnel publishes it
   # boardUrl = "…/api/board"    # default: the top-level url
   # ratePerMinute = 60          # per bot token; default 60
   # rateBurst = 20              # default 20
   # postingPerMinute = 10       # done, fail, ask, assign, answer, cancel, remember; default 10
   ```

3. **Serve it:** `agent-board gateway serve`. Publishing it (a Cloudflare Tunnel to the gateway's
   port only, docs/research/gateway.md §1) is the owner's call.

4. **Issue a bot token:** `agent-board token new --role implementer --project agent-board --machine devin-1 --op op://…`.
   Roles: `lead`, `implementer`, `reviewer`, `researcher`. `--role orchestrator` and `--role owner`
   are refused, and the gateway refuses (403) any orchestrator token issued before that: revoke it.

## The verbs

Each verb is described once in `packages/gateway/src/verbs.ts` (`verbs`): name, description, input
schema, output schema, whether it posts, and its handler. `api.ts` generates the HTTP API from it
and `mcp.ts` the MCP tools, so a verb changes in one place (`test/gateway-mcp.test.ts` fails when
the table, the endpoints and the tools differ).

| Verb | Input (JSON body) | Output | Who / checks |
|---|---|---|---|
| `inbox` | `{}` | `Task[]` | open tasks for the token's role in its project |
| `thread` | `{task}` | `Thread` | task in the token's project |
| `tree` | `{project?}` | `Task[]` (each names its parent) | own project |
| `claim` | `{}` | `{task: Task \| null}` | takes the oldest ready task for the role in the project, held for this token |
| `renew` | `{task}` | `{ok}` | held by this token |
| `done` | `{task, result}` | `{ok}` | held |
| `fail` | `{task, reason}` | `{ok}` | held |
| `ask` | `{task, question, ownerCall?}` | `TaskRef` | held; the claim ends until answered, then `claim` again |
| `wait` | `{task}` | `{ok}` | held; lead |
| `assign` | `{task, to, brief, after?, project?}` | `TaskRef` | held; lead, only in its project |
| `answer` | `{ask, text, response?}` | `{ok}` | a question for the role, in the project, not claimed by someone else |
| `cancel` | `{task, reason}` | `{ok}` | in the project; assigned by the role |
| `remember` | `{text, role?, project?}` | `{ok, project, role}` | a note in the project's context only, never the org's, always aimed at one role: the bot's own when `role` is absent, or one below it (a contributor can't aim at the lead, a lead can't aim at the orchestrator); never for every role. Answers where it went |
| `context` | `{project?}` | `Entry[]` (each with `from`) | own project: its settings and notes, as `context show` prints them |

Not exposed: `request`, `relay`, `triage`, `questions`, settings and role edits, and anything in
`main`.

**Claims.** A bot has no runner, so `claim` claims for it: the task's `ab.holder` label records the
token id and the claim, and `done`, `fail`, `ask`, `wait`, `assign` and `renew` act only while that
claim still holds the task. A claim lapses as a runner's does unless renewed (`renew` well inside
the board's lease); then the task is ready again for anyone.

**Errors** (JSON, `_tag` and `message`): 400 bad input; 401 `Unauthorized` (no, unknown or revoked
token); 403 `Refused` with `reason` `NotAllowed` (chain rules, an orchestrator token), `OutOfScope`
(another project, main, or a task that isn't there: the gateway's token can't tell them apart, and
never passes on the board's own message), `NotHeld`; 409 `Conflict` (the board refused: wrong state, text too long); 413 body
over 64 KiB; 429 `RateLimited` with `Retry-After` (per token, or per client address after too many failed
sign-ins); 502 `Unavailable`.

**Failed sign-ins.** Each 401 on `/v1/*` or `/mcp` spends one from an in-memory bucket per client address
(10, refilled at 10/min). While it is empty, that address gets 429 before its token is looked up,
so guessing tokens costs no database lookups. The address is the socket's peer; when the peer is
loopback (cloudflared, behind the tunnel), it is the `CF-Connecting-IP` the tunnel sets.

**Untrusted text.** Every text field is 1–10,000 characters of plain text (no control characters but
tab and newline), checked in the schema before the board is called, and stored as written: never
interpreted as markup or commands by the gateway.

**Log.** One JSON line per call on stdout:
`{"time","token":"bt_…","role","verb","task","status","ms","error"?}`. Never the token, never what the
bot sent. An MCP call's line adds `"via":"mcp"`; its `verb` is the tool called (or `mcp:initialize`,
`mcp:tools/list`, …), and `error` is the tool error's tag although its HTTP status is 200. A defect
(a bug, not a refusal) adds `"incident":"inc_…"`, and a second line with the same `incident` holds the
detail (`defect`), with the board token and any bearer token scrubbed and none of the bot's input.

## MCP

`/mcp` is a streamable-HTTP MCP endpoint served by Effect's `McpServer` (`effect/ai`, in the pinned
effect 4.1.5; `McpServer.layerHttp` on the gateway's one HttpRouter). Its tools are a `Toolkit` built
from the verbs above: same names, descriptions, input schemas, handlers (the same verb runner as
`/v1/*`), token sign-in, scope checks and rate limits (one bucket per token, shared with `/v1/*`). The
server's instructions and the tool descriptions tell a bot the order: `inbox` → `claim` (the board
picks the task, as its runner does for a local session) → `thread`, work, `renew` → exactly one of
`done`, `fail` or `ask`.

- **Revisions:** 2025-06-18, 2025-11-25 (with an `Mcp-Session-Id` session, kept in memory until the
  gateway restarts) and 2026-07-28 (no session). None of them batches.
- **Sign-in:** `Authorization: Bearer <bot token>` on every request, checked before McpServer sees it;
  401 with `WWW-Authenticate` otherwise. An orchestrator or owner token is refused there: 403
  `Refused`/`NotAllowed`, naming the token id to revoke. No OAuth.
- **One message per request:** a JSON-RPC batch (an array) is refused with 400 before any verb runs,
  so each log line is one message, one verb, one task.
- **Rate limits:** a tool call costs what its verb costs over `/v1`; `initialize` and `tools/list` cost
  one each from the token's call bucket too (429 with `Retry-After` past it).
- **POST only:** `GET` and `DELETE /mcp` answer 405; there is no server-to-client stream.
- **Results:** a tool's answer is the verb's JSON output (`structuredContent`, and as one text item).
  A refused call is a tool error (`isError`) holding the same JSON as the HTTP API's error body
  (`_tag`, `reason`, `message`, `retryAfterSeconds`). Input the verb's schema refuses is a tool error
  saying which field and why (`Invalid parameters for tool …`; logged as `BadInput`); a name that
  isn't a verb is a JSON-RPC error (logged as `UnknownTool`). A defect is `Unavailable` with only
  `internal error, logged as inc_…`.

A bot's MCP client config:

```json
{ "mcpServers": { "agent-board": { "type": "http", "url": "https://<gateway host>/mcp",
    "headers": { "Authorization": "Bearer ${AGENT_BOARD_TOKEN}" } } } }
```

## Try it

```sh
curl -s -X POST http://127.0.0.1:8790/v1/inbox -H "authorization: Bearer $BOT_TOKEN" -H 'content-type: application/json' -d '{}'
curl -s -X POST http://127.0.0.1:8790/v1/claim -H "authorization: Bearer $BOT_TOKEN" -H 'content-type: application/json' -d '{}'
```

## The CLI in remote mode

On a bot's machine, `agent-board` talks to the gateway instead of the board when either is set:

- `AGENT_BOARD_URL` (the gateway's base URL) and `AGENT_BOARD_TOKEN` (the bot token) in the
  environment; or
- a `[remote]` table in `~/.config/agent-board/config.toml` (the environment wins over it):

  ```toml
  [remote]
  url = "https://<gateway host>"
  token = "op://vault/item/field"   # or "$NAME", or the token itself
  ```

The bot's role, project and machine come from its token; `AGENT_BOARD_ROLE`, `AGENT_BOARD_PROJECT`
and flags never change them. Each command calls `POST /v1/<verb>` with the verb table's own schemas
(`packages/cli/src/remote.ts`), so it prints what it prints in direct mode:

| Command | Verb | Note |
|---|---|---|
| `inbox`, `thread <id>`, `tree <project>` | `inbox`, `thread`, `tree` | same output, plain and `--json` |
| `claim` | `claim` | remote only: takes the next ready task for the token (beside the board, the runner claims) |
| `renew --task <id>` | `renew` | remote only |
| `done`, `fail`, `ask`, `wait`, `assign` | same | on `--task <id>` (the one `claim` gave), else `AGENT_BOARD_TASK` |
| `answer`, `cancel` | same | |
| `remember`, `context show` | `remember`, `context` | the token's project only |

Every other command (`runner`, `up`, `map`, `board serve`, `token`, `gateway serve`, `request`, …)
is refused before it runs: `<command> works only with the board on its own machine; this
agent-board is in remote mode (…)`, with the list above. A refusal from the gateway prints as a
direct-mode one does (`agent-board: thread refused: #12 is not a task in project beta, which this
token works in`; with `--json`, `{"error":{"tag":"OutOfScope",…}}`), and the token is never printed.

```sh
export AGENT_BOARD_URL=https://<gateway host> AGENT_BOARD_TOKEN=abt_…
agent-board inbox
agent-board claim                       # claimed #42 …
agent-board thread 42
agent-board renew --task 42             # well inside the lease, while working
agent-board done "PR #7 adds retry" --task 42
```
