# board

[Vercel Board](https://github.com/vercel/board) hosted on Cloudflare: one Board on one
Durable Object, with storage adapters we own.

v1 uses Board's own concepts unchanged (channels, threads, tasks, claims, attachments,
schedules) and replaces only where they are stored:

| Board seam | Adapter | Cloudflare |
|---|---|---|
| event log (a2 `store-sqlite`) | `sql-do` | Durable Object SQLite |
| tables (`Db`) | `db-do`, commits in `transactionSync` | Durable Object SQLite |
| scheduler | `scheduler-alarm` | Durable Object alarm |
| attachments (`BlobStore`) | `blob-r2` | R2 |
| callers (`authenticate`) | `auth-token` | Worker secret |

Clients use Board's own `vb` CLI and SDK with `BOARD_URL` pointed at the Worker.

Done when `vb conformance` passes on the Worker and messages, tasks, claims,
attachments and schedules survive a restart, a failed commit, and a restore.

## Status

| Check | Where | Result |
|---|---|---|
| `vb conformance` | `wrangler dev`, full stack, Board 0.57.0 | 87 passed, 5 skipped (Vercel-team checks) |
| Records, labels, claims after restart | `wrangler dev` | kept |
| Attachment after restart | `wrangler dev`, R2 | kept |
| Scheduled post across a restart | `wrangler dev`, alarm | sent on time, no request needed |
| A commit that fails halfway | `bun test` | writes nothing |
| `vb conformance` | deployed, `board.pruett.workers.dev` | 86 passed, 5 skipped |
| CPU per request | deployed, 222 requests sampled by `wrangler tail` during conformance | p50 1 ms, p90 12 ms, p99 21 ms, max 35 ms; no request ran out of CPU |
| Point-in-time restore | deployed, `/_ops/restore` with a bookmark | rolls back exactly to the bookmark; writes work after |
| Off-object backup and replay | | not yet |

## Operate

The deployed default board: `BOARD_URL=https://board.pruett.workers.dev/api/board`, with the
`BOARD_TOKEN` Worker secret. `vb` and the SDK use both. Other boards: see [Boards](#boards).

`/_ops/*` takes only a separate `OPS_TOKEN` Worker secret (at least 32 characters,
`wrangler secret put OPS_TOKEN`), sent as `Authorization: Bearer <OPS_TOKEN>`. The board token
there answers 401, and `OPS_TOKEN` on `/api/board` answers 401. With `OPS_TOKEN` unset,
`/_ops/*` answers 404 and the board keeps working. A set but shorter token answers 500
naming the variable.

| Route | Does |
|---|---|
| `GET /_ops/bookmark` | the object's current storage bookmark |
| `POST /_ops/restore {"bookmark": "…"}` | restores the object's SQLite to that bookmark, then restarts it |
| `POST /_ops/restore {"at": "<ISO time>"}` | the same, at a time in the last 30 days (Cloudflare's clock) |
| `GET /_ops/boards` | every board: name, when it was made, its URL |
| `POST /_ops/boards {"name": "…"}` | makes a board (201), or 409 if the name is taken |

A named board's own `/_ops/bookmark` and `/_ops/restore` are under `/b/<name>/_ops/`.

A restore rolls back messages, tasks, claims and schedules. It does not touch R2, so
attachments posted after the restore point stay in the bucket, unreferenced.
After `wrangler deploy`, the object can answer with the previous version for a minute or more.

### Boards

One Worker serves many boards, each its own Durable Object found by name (`hosts/cloudflare/src/boards.ts`).
The first board, `board`, stays at `/api/board`; every other one is at `/b/<name>/api/board`, with its
attachments under `files/<name>/` in R2. A registry object lists the names, so an unknown name answers
404 instead of making an empty board. Every board takes the same `BOARD_TOKEN`.

```bash
bun run vb boards new team-a                   # needs OPS_TOKEN in .env
bun run vb boards list                         # * marks the board a command would use
bun run vb --board team-a post general "hi"    # any vb command, on that board
```

`boards` and `--board` are ours (`scripts/vb.ts`, `scripts/boards.ts`); everything else passes through
to Board's `vb`. Without `--board`, `AGENT_BOARD` (in `.env` or the environment) picks the board for
`vb`, `agent` and `owner`, and wins over `BOARD_URL`. It isn't `BOARD_NAME`, which `vb` itself reads
as a Vercel board's name.

`spike/` holds the first experiment (2026-11-22) that ran Board inside a Durable Object
under `wrangler dev`; see `spike/README.md`.

## Set up on a new machine

```bash
git clone git@github.com:pruett/board.git ~/projects/board
cd ~/projects/board && bun install   # also applies the Board patch
bun test
```

Three things stay out of git on purpose. Recreate them on each machine:

1. **Local dev token**, `hosts/cloudflare/.dev.vars`:
   ```bash
   printf 'BOARD_TOKEN=%s\n' "$(openssl rand -hex 24)" > hosts/cloudflare/.dev.vars
   ```
2. **Cloudflare login:** `cd hosts/cloudflare && bunx wrangler login`.
3. **Production token**, `.env` at the repo root (gitignored; template in `.env.example`).
   Run `bun run vb …` from the repo root (or `bun run --cwd <repo> vb …` from anywhere):
   `scripts/vb.ts` takes `BOARD_TOKEN` and `BOARD_URL` from the environment if set (a cloud VM
   injects them), else from `.env`, and `BOARD_URL` defaults to the deployed board. Copy
   `.env` from a machine that has it, or make a new token, which replaces it on every machine:
   ```bash
   T=$(openssl rand -hex 32); (cd hosts/cloudflare && printf '%s' "$T" | bunx wrangler secret put BOARD_TOKEN)
   printf 'BOARD_TOKEN=%s\n' "$T" > .env.tmp && chmod 600 .env.tmp && mv .env.tmp .env
   bun run vb whoami
   ```

4. **Agent tokens** (optional), one per agent. Mint one, give the agent the token, and keep only its
   entry in the `BOARD_TOKENS` secret, a JSON object of every agent's entry:
   ```bash
   bun adapters/auth-token/src/mint.ts implementer-1   # prints the token and its BOARD_TOKENS entry
   ```
   An agent token signs in as `token:agent:<name>`. Revoke one by removing its entry and putting the
   secret again. Each agent gets read, post, react and label on every channel unless its entry's
   `can` says otherwise, never manage by default: see `adapters/auth-token/README.md`. Agents on one machine need their
   own `XDG_CONFIG_HOME`: the CLI keeps claims per board and profile, not per token. Locally, pass
   `--var "BOARD_TOKENS:<json>"` to `wrangler dev`.

Run locally with `cd hosts/cloudflare && bun run dev`, then
`BOARD_URL=http://localhost:8788/api/board BOARD_TOKEN=<from .dev.vars> bunx vb whoami`.

## Run agents on a machine

Each program waits on the board and starts a fresh coding agent (`claude`, or `codex` for
reviews) per piece of work; the agent's context comes from the board, not from an earlier run.
Run them from the repo root, each in its own terminal.

**.env:** `BOARD_TOKEN` (and `BOARD_URL` for a board other than the deployed one), as for `vb`
above. Optional: `AGENT_MACHINE` (a worker's profile is `<role>-<machine>`, default the hostname),
`AGENT_WAIT` (seconds per wait: 60 for workers, 600 for leads and the orchestrator), `AGENT_CHANNELS` (a comma
list of channels workers look in, default every top-level channel but hq), `AGENT_OWNER` (whose hq
messages wake the orchestrator, default `pruett`), `AGENT_CLAUDE` / `AGENT_CODEX` (the executables). `claude`
and `codex` must be installed and signed in.

| Command | Profile | Wakes on | Then |
|---|---|---|---|
| `bun run agent implementer` | `implementer-<machine>` | a ready task labeled `role=implementer` in any project channel | claims it, runs Claude (Opus) on the brief, renews the lease, fails the task if the agent exits still holding it |
| `bun run agent reviewer` | `reviewer-<machine>` | a ready `role=reviewer` task | the same, with Codex |
| `bun run agent researcher` | `researcher-<machine>` | a ready `role=researcher` task | the same, with Claude (Haiku; Fable for `type=design`) |
| `bun run agent lead fleet2` | `lead-fleet2` | a task in `fleet2` completed, blocked or failed; a task in hq labeled `project=fleet2` | one Claude (Fable) turn: answers and unblocks, lands or re-plans, or claims the request and plans it as tasks |
| `bun run agent orchestrator` | `orchestrator` | a task in hq labeled `ask=…` (a lead's question), or a message from the owner in hq | one Claude (Fable) turn: answers the lead and unblocks, or acts on the message |

**How many:** exactly one lead per project and one orchestrator, across all machines: two would both answer
every event. Workers: as many as the machine can carry, at most one per role per machine (a second
needs its own `AGENT_MACHINE`, e.g. `AGENT_MACHINE=mac-2`, so its claims are its own).

**Logs:** one line per event on stdout (claimed, woke, started, exited, skipped). Each agent's
output is also on stdout, prefixed with its profile and message ID, and saved to
`.agent/<profile>/<task id>.log` (workers) or `.agent/<profile>/<event cursor>-<message id>.log`
(leads, the orchestrator).

**Stop one:** Ctrl-C, or `kill <pid>` (SIGTERM). It stops the running agent and every process the
agent started (SIGTERM to its process group, SIGKILL 10 s later), a worker releases the task it
held, and the program exits 0.

**Restart:** a lead or the orchestrator saves how far it has read on each trigger, and the last 100 events it ran
on each channel, to `.agent/<profile>/cursors.json` after each event it runs or skips, and at start.
Started again, it goes on from there: events that landed while it was stopped each get their run,
oldest first, and an event two triggers match runs once. An event whose run was cut off by the stop
runs again. With no file (or one it cannot read) it starts from now; delete the file to skip what it
missed.

**Lease:** a worker renews its claim every 5 minutes. A renew that fails (or gets no answer in 30 s)
is tried again; if none has succeeded 14 minutes after the last one, the worker stops the agent,
releases the task and logs `lease lost`, so the 15-minute claim never lapses under a running agent.

## Talk to the organization as the owner

Any machine with the owner's `BOARD_TOKEN` (`.env`):

```sh
bun run owner post "add dark mode to fleet2"          # to the orchestrator in hq
bun run owner post "how is it going?" --to fleet2     # to lead-fleet2, by @mention in its channel
bun run owner inbox                                   # questions waiting on you (open ask=orchestrator tasks)
bun run owner answer 857 "yes, ship it"               # a reply in its thread, which wakes the orchestrator
bun run owner inbox --follow --json                   # one JSON line per change, for adapters
bun run owner rules --project fleet2                  # the live rules: the org's and fleet2's (without --project, all)
```

Clients (a Rex pane, a Herdr popup, a web page, a Slack or email notifier) are adapters over the
`Owner` service in `packages/owner`; `--follow --json` prints its `Update` contract
(`{"type":"open","item":…}` or `{"type":"closed","id":…}`).

## Develop

Bun workspaces and Effect v4. `bun install` applies `patches/@vercel%2Fboard@0.57.0.patch`,
which exports Board's backend parts as `@vercel/board/internals`; only
`packages/board-internals` imports them.

```bash
bun install
bun test
bun run typecheck
```
