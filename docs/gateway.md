# The gateway for cloud bots

`agent-board gateway serve` (`packages/gateway`) lets a cloud bot (Devin, Grok, …) work on the board
while the board stays private. A bot calls `POST /v1/<verb>`, or the same verbs as MCP tools at
`/mcp`, with its bot token (`agent-board token new`); the gateway signs it in as the role, project and machine that token was
issued for (a lead or a contributor: never the orchestrator, whose work is in `main`, which stays
local), checks the call against the token's project and the chain's rules, and runs the verb
on the board with **its own** agent token. An **owner token** (`--role owner`, no project) may file
a request (a new thread in `main`), list the plans waiting for its approval, read a project's whole PRD
and its plan summary and approve it, change the org rules doc and read skills, and nothing else; its
calls go with a second board token that can post in `main` (see "Owner tokens"). Only `/v1/*`, `/mcp` and `GET /healthz` are served: no
board route, no inspector.

```
bot ──Bearer abt_…──▶ gateway :8790 ──gateway's agent token──▶ board :8788 (loopback)
        POST /v1/<verb>     │ too many failed sign-ins from this address → 429 (no token lookup)
                            │ token → Caller (role, project, machine); orchestrator → 403
                            │ the verb's `who`: owner-only verbs for an owner token, the rest for bots → 403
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
   agent-board board mint gateway --can '{"p/": "all", "context/": ["read","post","react","label"]}' \
     --op "op://Personal/Agent Board/gateway_token"
   ```

   It writes the token to 1Password (without `--op` it prints it once) and merges its entry into
   config.toml's `[board] tokens` (the JSON object of sha256 → `{id, handle, can}`), on that line
   only; then restart `agent-board board serve`. `p/` needs `all` (claim,
   complete, block, cancel); without `main` in its `can`, the board itself refuses the gateway
   there, whatever a bot sends.

2. **Configure the gateway** in `~/.config/agent-board/config.toml`:

   ```toml
   [gateway]
   boardToken = "op://Personal/Agent Board/gateway_token"   # or "$NAME"; required
   # port = 8790                 # default
   # hostname = "127.0.0.1"      # default: loopback, so only a tunnel publishes it
   # boardUrl = "…/api/board"    # default: the top-level url
   # ratePerMinute = 60          # per bot token; default 60
   # rateBurst = 20              # default 20
   # postingPerMinute = 10       # done, fail, ask, assign, answer, cancel, remember; default 10
   # ownerBoardToken = "op://Personal/Agent Board/gateway_owner_token"   # optional: owner tokens' calls
   ```

3. **Serve it:** `agent-board gateway serve`. To publish it, see "Publish it with a Cloudflare
   Tunnel" below (the gateway's port only; docs/research/gateway.md §1).

4. **Issue a bot token:** `agent-board token new --role implementer --project agent-board --machine devin-1 --op op://…`.
   Roles: `lead`, `implementer`, `reviewer`, `researcher`, and `owner` (no `--project`; see "Owner
   tokens"). `--role orchestrator` is refused, and the gateway refuses (403) any orchestrator token
   issued before that: revoke it.

### Owner tokens

The owner can file a request from anywhere (a phone, a cloud agent acting for them) over MCP or
`POST /v1/request`, with an owner token: it lands as a new thread in `main` from the owner, exactly
as `agent-board request` makes it, so Jev classifies it and the orchestrator takes it up. Every
other token stays out of `main`.

1. Mint a second board token for the gateway that may read and post in `main` (`plan_approve` answers
   the plan phase's approval ask there) and reach `p/` and `context/` (the rules doc, its notices to
   running tasks, and the build tasks `plan_approve` starts):

   ```sh
   agent-board board mint gateway-owner \
     --can '{"main": ["read","post","label"], "p/": ["read","post","react","label"], "context/": ["read","post","react","label"]}' \
     --op "op://Personal/Agent Board/gateway_owner_token"
   ```

   Then set
   `[gateway] ownerBoardToken` to that reference and restart `board serve` and `gateway serve`. The gateway uses it only for an owner token's calls; bots' calls
   keep the first token, which the board refuses in `main`. Without `ownerBoardToken` the gateway
   refuses owner tokens (403, saying so).
2. `agent-board token new --role owner --machine phone --op op://…`.

An owner token calls `request`, `plan_list`, `prd_show` (naming the project), `plan_show`,
`plan_approve`, `plan_start`, `rules_show`, `rules_update` and `get_skill`; any other verb is `403 NotAllowed`.
`plan_list`, `plan_approve`, `plan_show` and `rules_update` are the owner's alone: a lead's or contributor's is refused. `plan_show` and `plan_approve` plan with the
gateway machine's `[routes]` and `[pipeline]` in config.toml (`gateway serve` reads them at start).

### Publish it with a Cloudflare Tunnel

One hostname, `board-gw.<zone>`, reaches the gateway on `127.0.0.1:8790` and nothing else; every
other hostname and path gets 404 from cloudflared, so the board on `:8788` is never published. The
zone must be a domain on your Cloudflare account. Commands checked against cloudflared 2026.12.0
(`cloudflared <command> --help`) and Cloudflare's docs, read 2026-12-10:
[create a locally-managed tunnel][cf-create], [configuration file][cf-config],
[run as a service on macOS][cf-macos], [tunnel permissions][cf-perms], [DNS records][cf-dns],
[useful commands][cf-cmds].

```
bot ──https──▶ Cloudflare edge ──▶ cloudflared (LaunchAgent) ──▶ 127.0.0.1:8790 gateway ──▶ 127.0.0.1:8788 board
               board-gw.<zone>      any other host or path → 404              (never published)
```

1. **Install and sign in.** `login` opens a browser; pick the zone there. It writes
   `~/.cloudflared/cert.pem`, which can create, route and delete **every** tunnel on the account
   ([tunnel permissions][cf-perms]); it is needed only to manage tunnels, not to run one.

   ```sh
   brew install cloudflared
   cloudflared tunnel login
   ```

2. **Create the tunnel and its DNS record.** `create` writes the tunnel's credentials file,
   `~/.cloudflared/<tunnel id>.json`; `route dns` adds a CNAME `board-gw.<zone>` →
   `<tunnel id>.cfargotunnel.com`.

   ```sh
   ZONE=example.com            # the zone you picked at login
   cloudflared tunnel create agent-board-gw
   cloudflared tunnel route dns agent-board-gw "board-gw.$ZONE"
   TUNNEL_ID=$(cloudflared tunnel list -n agent-board-gw -o json | jq -r '.[0].id')
   echo "$TUNNEL_ID"
   ```

3. **Write `~/.cloudflared/config.yml`.** The LaunchAgent reads this file. The first rule takes
   only the gateway's paths on the gateway's hostname; the last rule must be a catch-all
   ([configuration file][cf-config]), and here it is `http_status:404`. Never add a rule for `:8788`.

   ```sh
   cat > ~/.cloudflared/config.yml <<EOF
   tunnel: $TUNNEL_ID
   credentials-file: $HOME/.cloudflared/$TUNNEL_ID.json

   ingress:
     - hostname: board-gw.$ZONE
       path: ^/(v1/.*|mcp|healthz)$
       service: http://127.0.0.1:8790
     - service: http_status:404
   EOF
   cloudflared tunnel ingress validate
   cloudflared tunnel ingress rule "https://board-gw.$ZONE/v1/inbox"    # Matched rule #0, http://127.0.0.1:8790
   cloudflared tunnel ingress rule "https://board-gw.$ZONE/api/board"   # Matched rule #1, http_status:404
   ```

   The port is `[gateway] port` (default 8790, `packages/cli/src/settings.ts` `defaultGatewayPort`);
   change both together.

4. **Keep the secrets in 1Password, not only on disk.** The credentials file runs this one tunnel and
   nothing else; `cert.pem` manages all of them. Attach both as files to the `Agent Board` item in the `Personal` vault (file names without dots: `op` reads a dot as a section);
   delete `cert.pem` from disk at the end of step 5, once `tunnel info` (which needs it) shows the
   connector (bring it back with `op read` when you next need to create, route or delete):

   ```sh
   op item edit "Agent Board" --vault Personal \
     "cloudflared tunnel credentials[file]=$HOME/.cloudflared/$TUNNEL_ID.json" \
     "cloudflared cert[file]=$HOME/.cloudflared/cert.pem"
   ```

   The credentials file stays on disk (`0600`): launchd starts cloudflared at login with no
   1Password session, so it can't resolve an `op://` reference at run time. 1Password is the copy
   you restore from. On a new Mac, or after a wipe, write it back at install time:

   ```sh
   (umask 077; op read --no-newline "op://Personal/Agent Board/cloudflared tunnel credentials" > ~/.cloudflared/$TUNNEL_ID.json)
   ```

   (`cloudflared tunnel token agent-board-gw` prints a tunnel token, an alternative to the file that
   `cloudflared service install <TOKEN>` writes to disk the same way; we use the file, so the
   config above stays the one place that says what the tunnel runs.)

5. **Run it as a user LaunchAgent** (`cloudflared service install`, no `sudo`). It starts at login
   and reads `~/.cloudflared/` ([macOS service][cf-macos]). We don't use `sudo cloudflared service
   install`: that LaunchDaemon starts at boot and reads `/etc/cloudflared`, but the gateway and the
   board run as you, in your login session, so a tunnel up before login would only answer 502. The
   agent keeps the config in one place, needs no root and no copy in `/etc`.

   ```sh
   agent-board up                       # starts gateway serve in HQ's logs tab (ab-gateway), if it isn't running
   cloudflared service install
   # cloudflared 2026.12.0 writes the agent with no arguments, so it only prints "use `cloudflared tunnel run`"
   # and exits 1; add them and reload (seen 2026-12-11):
   P=~/Library/LaunchAgents/com.cloudflare.cloudflared.plist
   plutil -insert ProgramArguments.1 -string tunnel "$P" && plutil -insert ProgramArguments.2 -string run "$P"
   launchctl bootout gui/$(id -u) "$P"; launchctl bootstrap gui/$(id -u) "$P"
   launchctl print gui/$(id -u)/com.cloudflare.cloudflared | grep -E 'state|pid'
   cloudflared tunnel info agent-board-gw                 # lists a connector once it is up; needs cert.pem
   rm ~/.cloudflared/cert.pem                             # the 1Password copy from step 4 is the one you keep
   ```

   After editing `config.yml` or `brew upgrade cloudflared`:
   `launchctl kickstart -k gui/$(id -u)/com.cloudflare.cloudflared`. Logs:
   `~/Library/Logs/com.cloudflare.cloudflared.err.log` (the agent's; the docs name only the daemon's,
   `/Library/Logs/…`).

**Check it.** From any machine (a phone off Wi-Fi is a fair test), with a bot token from step 4 of
"Set it up":

```sh
curl -s "https://board-gw.$ZONE/healthz"                                             # 200
curl -s -X POST "https://board-gw.$ZONE/v1/inbox" -H "authorization: Bearer $BOT_TOKEN" \
  -H 'content-type: application/json' -d '{}'                                         # 200, the bot's open tasks
curl -s -o /dev/null -w '%{http_code}\n' -X POST "https://board-gw.$ZONE/v1/inbox" -d '{}'   # 401, no token
curl -s -o /dev/null -w '%{http_code}\n' "https://board-gw.$ZONE/api/board"          # 404, cloudflared's catch-all
curl -s -o /dev/null -w '%{http_code}\n' "https://board-gw.$ZONE:8788/api/board"     # 000, no such port at the edge
lsof -nP -iTCP:8788 -iTCP:8790 -sTCP:LISTEN                                          # both on 127.0.0.1 only
```

The gateway's log line for the inbox call shows the bot's token id. Its failed-sign-in limit keys
on `CF-Connecting-IP` because cloudflared's peer is loopback (see "Failed sign-ins" under "The verbs").

**Undo.**

```sh
cloudflared service uninstall                          # stop publishing; the tunnel stays, reinstall to resume
(umask 077; op read --no-newline "op://Personal/Agent Board/cloudflared cert" > ~/.cloudflared/cert.pem)
cloudflared tunnel cleanup agent-board-gw              # drop stale connections, if delete refuses
cloudflared tunnel delete agent-board-gw
rm ~/.cloudflared/config.yml ~/.cloudflared/$TUNNEL_ID.json ~/.cloudflared/cert.pem
```

Then delete the `board-gw` CNAME in the Cloudflare dashboard (DNS → Records): the record and the
tunnel are independent, and the docs don't say `delete` removes it (a stale one answers error 1016,
[DNS records][cf-dns]). To retire `cert.pem` for good, delete its "Cloudflare Tunnel API Token" under
My Profile → API Tokens ([tunnel permissions][cf-perms]), and archive the two 1Password documents.

[cf-create]: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/create-local-tunnel/
[cf-config]: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/configuration-file/
[cf-macos]: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/as-a-service/macos/
[cf-perms]: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/tunnel-permissions/
[cf-dns]: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/dns/
[cf-cmds]: https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/tunnel-useful-commands/

### Tailscale?

Not needed for the gateway: the tunnel already publishes it, and bots aren't on your tailnet. It
helps only for one other thing: reaching the board itself (`:8788`) from your own other devices
(laptop, phone) without publishing it. `tailscale serve --bg --https=443 8788` on this Mac makes
`https://<mac>.<tailnet>.ts.net` reach the board from tailnet devices only; `serve` is never public
(that is `tailscale funnel`, which must stay off), and `tailscale serve reset` undoes it
([Serve][ts-serve], [CLI][ts-cli]). The Personal plan is free for up to 6 users
([pricing][ts-price]). The board still wants its bearer token, and `[board].url` stays localhost.
**Recommendation: skip it for now.** Today everything that talks to the board runs on this Mac;
add Serve the day you want the board from another device, not as part of the gateway.

[ts-serve]: https://tailscale.com/kb/1312/serve
[ts-cli]: https://tailscale.com/docs/reference/tailscale-cli/serve
[ts-price]: https://tailscale.com/pricing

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
| `ask` | `{task, question, ownerCall?, approval?, default?}` | `TaskRef` | held; the claim ends until answered, then `claim` again. `approval` (an owner call) asks the owner to approve the project's PRD; only the plan phase (the orchestrator) may. `default`: the answer a question waiting on the owner takes 2 hours after asking inside the owner's working day (`[owner] workday`, 09:00-18:00 local when unset), else at the next workday start; not with `approval` |
| `wait` | `{task}` | `{ok}` | held; lead |
| `assign` | `{task, to, brief, after?, project?}` | `TaskRef` | held; lead, only in its project |
| `answer` | `{ask, text, response?}` | `{ok}` | a question for the role, in the project, not claimed by someone else |
| `cancel` | `{task, reason}` | `{ok}` | in the project; assigned by the role |
| `remember` | `{text, role?, project?}` | `{ok, project, role}` | a note in the project's context only, never the org's, always aimed at one role: the bot's own when `role` is absent, or one below it (a contributor can't aim at the lead, a lead can't aim at the orchestrator); never for every role. Answers where it went |
| `context` | `{project?}` | `Entry[]` (each with `from`) | own project: its settings and notes, as `context show` prints them |
| `prd_show` | `{project?}` | `{doc, version, text, at, by}` | own project's PRD; version 0 before the first write. An owner token names any project (required) |
| `prd_update` | `{text, version, reason, project?}` | `{doc, from, version, notified}` | own project; not a contributor. `version` is the one read: a stale one is `409 Conflict` with `code: stale_version` (read again, retry). Running tasks in the project get "PRD v3 → v4: <reason>" |
| `prd_append` | `{section, text, version, project?}` | `{doc, from, version, notified}` | own project, any role; adds to the end of one section (made if missing); stale as for `prd_update` |
| `rules_show` | `{}` | `{doc, version, text, at, by}` | the org rules doc; any token |
| `rules_update` | `{text, version, reason}` | `{doc, from, version, notified}` | **owner token only**; stale as for `prd_update`; running tasks in every project are told |
| `request` | `{text}` | `TaskRef` (`{id, channel: "main"}`) | **owner token only**: a new thread in `main` from the owner, as `agent-board request` |
| `plan_list` | `{}` | `[{project, ask, thread}]` | **owner token only**: the projects whose PRD waits for the owner's approval, oldest first; poll it to learn a plan is ready |
| `plan_show` | `{project}` | `{project, version, goal, decisions, phases, swarm, problems, gate, gateProblems, text}` | **owner token only**: the plan summary the board makes from the PRD, as `plan show`; `gateProblems` (a missing or unknown `Gate:` line) keep `plan_start` from starting it, not `plan_approve` |
| `plan_approve` | `{project, agents?}` (`agents`: `["T2=grok-cloud"]`) | `{project, version, tasks, answered}` | **owner token only**: as `agent-board plan approve`; one build task per Tasks row, the approval ask answered. A PRD with problems, or one approved already, is `403` |
| `plan_start` | `{project, request?}` | `{project, request?, version, tasks, notice}` | an orchestrator or owner token: as `agent-board plan start`; when the PRD's `Gate:` line is `none`, its build tasks as `plan_approve` makes them (labelled `ab.started-by`) without approval, and a notice in the request's thread in main naming them and `agent-board cancel <task>`. A Gate naming deploy, secrets, spending, delete-remote or prod-write, a missing or unknown Gate, a lead's or contributor's call, or an approved PRD is `403` ("ask the owner: agent-board ask --approval") |
| `get_skill` | `{name, task?}` | `{name, description, text}` | any token: the skill's SKILL.md, from the phases' skills, then the token's project's repo (`<defaultRoot>/<project>` on the gateway's machine, when there); unknown is `403 NotFound` naming the ones there. `task`, when given, must be in the token's reach; the log line names it and the skill |

Not exposed: `relay`, `triage`, `questions`, settings and role edits, and any read of `main`. The
table's `who` says which tokens may call a verb: `bots` (the default), `owner`, or `any`.

**Claims.** A bot has no runner, so `claim` claims for it: the task's `ab.holder` label records the
token id and the claim, and `done`, `fail`, `ask`, `wait`, `assign` and `renew` act only while that
claim still holds the task. A claim lapses as a runner's does unless renewed (`renew` well inside
the board's lease); then the task is ready again for anyone.

**Errors** (JSON, `_tag` and `message`): 400 `BadInput` (the body doesn't fit the verb's input; the
message names each field and why, and any field the verb doesn't have: `bad input for assign (its
fields: task, to, brief, after, project): to: Missing key; role: not a field of assign`); 401 `Unauthorized` (no, unknown or revoked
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
`{"time","token":"bt_…","role","verb","task","skill"?,"status","ms","error"?}`. Never the token, never what the
bot sent; `skill` is the skill a `get_skill` call fetched. An MCP call's line adds `"via":"mcp"`; its `verb` is the tool called (or `mcp:initialize`,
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
  401 with `WWW-Authenticate` otherwise. An orchestrator token is refused there (403
  `Refused`/`NotAllowed`, naming the token id to revoke), and so is an owner token when the gateway
  has no `ownerBoardToken`. No OAuth.
- **Read-only tools:** `inbox`, `thread`, `tree`, `context`, `prd_show`, `rules_show`, `plan_list`,
  `plan_show` and `get_skill` carry `readOnlyHint`; the rest write.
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
| `prd show`, `prd update`, `prd append` | `prd_show`, `prd_update`, `prd_append` | the token's project; a stale `--version` is refused (`StaleVersion`) as in direct mode |
| `rules show`, `rules update` | `rules_show`, `rules_update` | `rules update` needs an owner token |
| `skill show <name>` | `get_skill` | `--task` (else `AGENT_BOARD_TASK`) is logged with the skill |
| `plan list`, `plan show <project>`, `plan approve <project> [--agent T2=…]` (or `approve`) | `plan_list`, `plan_show`, `plan_approve` | need an owner token; the gateway's routes and pipeline plan them |
| `plan start <project> [--request <id>]` | `plan_start` | an orchestrator or owner token; the gateway's routes and pipeline plan it |

The gateway's `remember` still makes a note aimed at one role.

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
