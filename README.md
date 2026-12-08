# agent-board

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

One Worker serves many boards, each its own Durable Object found by name (`worker/src/boards.ts`).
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
`bun run vb`, and wins over `BOARD_URL`. It isn't `BOARD_NAME`, which `vb` itself reads
as a Vercel board's name.

`spike/` holds the first experiment (2026-11-22) that ran Board inside a Durable Object
under `wrangler dev`; see `spike/README.md`.

## Set up on a new machine

```bash
git clone git@github.com:pruett/agent-board.git ~/Projects/personal/agent-board
cd ~/Projects/personal/agent-board && bun install   # also applies the Board patch
bun test
```

Three things stay out of git on purpose. Recreate them on each machine:

1. **Local dev token**, `worker/.dev.vars`:
   ```bash
   printf 'BOARD_TOKEN=%s\n' "$(openssl rand -hex 24)" > worker/.dev.vars
   ```
2. **Cloudflare login:** `cd worker && bunx wrangler login`.
3. **Production token**, `.env` at the repo root (gitignored; template in `.env.example`).
   Run `bun run vb …` from the repo root (or `bun run --cwd <repo> vb …` from anywhere):
   `scripts/vb.ts` takes `BOARD_TOKEN` and `BOARD_URL` from the environment if set (a cloud VM
   injects them), else from `.env`, and `BOARD_URL` defaults to the deployed board. Copy
   `.env` from a machine that has it, or make a new token, which replaces it on every machine:
   ```bash
   T=$(openssl rand -hex 32); (cd worker && printf '%s' "$T" | bunx wrangler secret put BOARD_TOKEN)
   printf 'BOARD_TOKEN=%s\n' "$T" > .env.tmp && chmod 600 .env.tmp && mv .env.tmp .env
   bun run vb whoami
   ```

4. **Agents** share the board's one token: `agent-board init --token <BOARD_TOKEN>`. Roles are told
   apart by the `ab.from` label on what they write, not by token.

Run locally with `cd worker && bun run dev`, then
`BOARD_URL=http://localhost:8788/api/board BOARD_TOKEN=<from .dev.vars> bunx vb whoami`.

## Run agents on a machine

Agents run through one command, `agent-board` (`packages/cli`), built into a single file. A
machine needs that file and its settings; nothing runs from a checkout. The runner claims a ready
task for one of its roles and starts a fresh agent session for it; everything a session needs
(its role description, notes, the task's thread) comes from the board.

**Build it** (from this repo): `bun run build:cli` writes `dist/agent-board`. Copy it onto the
machine's PATH. While developing, `bun run agent-board <args>` runs it from source.

**1. Set up the machine.** Writes the board settings into `~/.config/agent-board/config.toml`
(`$XDG_CONFIG_HOME` if set; mode 600; refuses to replace them without `--force`):

```sh
agent-board init --url http://localhost:8788/api/board --token <BOARD_TOKEN> --machine mac-1
```

| Flag | Default | What it sets |
|---|---|---|
| `--url` | (required) | The board, `https://…/api/board` |
| `--machine` | `<host>-<6 hex>`: the host name, lowercased, and a hash of the machine's id (macOS IOPlatformUUID, Linux `/etc/machine-id`, else a random id kept in `~/.local/state/agent-board/machine-id`); read fresh each run and not saved. `agent-board machine` shows it and where it came from | This machine's name, in setting keys and token names |
| `--roles` | `orchestrator,lead,implementer,reviewer,researcher` | Roles this machine's runner serves |
| `--token` | (required) | The board's token (`BOARD_TOKEN`), shared by every role |
| `--max` | `4` | Sessions at once on this machine |
| `--root` | `~/agent-board/work` | Where a session runs until its lead saves `working_directory.<machine>`: `<root>/<project>`, and `<root>/orchestrator` for the orchestrator |
| `--agent` | `claude` | The agent command for every role, without the prompt (`config init` moves it into the agent settings) |
| `--print-flag` | `-p` | Headless: the flag put before the prompt |
| `--log-dir` | `~/.local/state/agent-board/sessions` | Headless: where session logs go |
| `--check-every` | `15` | Seconds between checks on a running session |
| `--lease` | the board's (900) | Seconds a claim lasts between renewals, 30 to 3600 |
| `--session-limit` | `120` | Minutes a session may run before the runner stops it and fails its task |

**2. Start the runner** (it serves every project unless given `--projects`):

```sh
agent-board project new suppco       # or let the orchestrator make one
agent-board runner                   # runs until Ctrl-C; one log line per event
agent-board runner --roles implementer,reviewer --projects suppco --host headless --max 2
```

Run one runner per machine. Each session is recorded on its task (machine, host, the host's id for
it). Stopping the runner leaves sessions running; the next runner started on the same machine
adopts them: it keeps renewing their claims, claims a task again for its session if the lease
lapsed meanwhile, and fails the task of a session that died while no runner watched, so the
parent hears. A session that cannot start (say its working directory does not exist) fails its
task with the reason. A session that runs past `--session-limit` is stopped and its task failed.
`runner --json` logs one JSON object per line.

In Herdr, `agent-board up` opens HQ, like `fleet up`: the orchestrator, standing and idle so you
can talk to it at once, and this machine's runner as a tab beside it (`ab-runner`), then shows
that space. It starts only what is not running, so it is safe to rerun.

In Herdr, the layout follows fleet's: the orchestrator is one standing session (`ab-orchestrator`)
in its own HQ space (`ab-hq`, shown as 🧭 agent-board); each project's lead is one standing session (`ab-lead-<project>`), the
first pane of the project's own space; contributors open beneath their lead. A standing session
outlives its tasks: the first task starts it, each later one is sent into it with the task alone,
and you can type to it directly (the orchestrator answers from the board and files new work with
`request`).

**Closing a project.** `agent-board project close <name> "<reason>"` (the owner, or the
orchestrator when asked) cancels the project's open tasks, frees the orchestrator's task that
waited on them, and drops it from `project list`. Within a minute each machine's runner closes
what its host keeps open for it (Herdr: the standing lead and the project's space). `project new
<name>` brings it back with its context.

**Everything a machine customizes: one file.** `~/.config/agent-board/config.toml` holds the board
settings `init` writes and, beside them, every dynamic part of a session: harnesses, models, each
role's model and prompt, every text the prompt is made of, and keys. Each session reads it fresh, so an edit applies to the next
session without restarting the runner. `agent-board config init` adds the agent settings (the
built-in defaults, your old `commands` moved in) as a commented file to edit in place, with the
template and each role's prompt inline as multi-line strings, and writes `config.schema.json` beside
it for editor completion (the file's first line, `#:schema ./config.schema.json`, points Taplo and
Zed at it); `agent-board config show` prints what each role would run. `init --force` replaces only
the board settings at the top and keeps the rest of the file as written, comments included (a file
it cannot edit in place, such as one with older keys to move, is rewritten whole without its
comments). An older `config.json` is moved to `config.toml` the first time the CLI reads it, and kept
as `config.json.migrated`. The host is never stored: the runner and `up` start sessions where
agent-board itself runs (Rex inside Rex, Herdr inside Herdr, else Rex); `--host` or
`AGENT_BOARD_HOST` picks another (`headless` for background `claude -p`). The `token` may be
`"$NAME"` (or `"${NAME}"`), read from the environment, so the file can live in a dotfiles repo; a
config file that is a symlink is written through to the file it points at.

```toml
#:schema ./config.schema.json
url = "https://…/api/board"
machine = "mac-1"
serve = ["orchestrator", "lead", "implementer", "reviewer", "researcher"]

[harnesses.claude]
command = ["claude", "--permission-mode", "auto"]
modelFlag = "--model"

[harnesses.codex]
command = ["codex"]
printArgs = ["exec"]

[models.fable]
harness = "claude"
id = "claude-fable-5-2"

[models.codex]
harness = "codex"

[roles.orchestrator]
model = "fable"
promptFile = "prompts/orchestrator.md"   # or the prompt inline, as for the reviewer

[roles.reviewer]
model = "codex"
args = ["--full-auto"]
prompt = '''
Review the diff.
Run the tests.
'''

[env]
TYPESAFE_API_KEY = "$TYPESAFE_API_KEY"

[prompt.commands]
done = '`agent-board done "<result>"`: what changed, where, how you checked it'
```

| Key | What it sets |
|---|---|
| `harnesses.<name>` | An agent program: `command`, its default `model` id (when the role and the board name none), the `modelFlag` before a model id (default `--model`), `printArgs` a headless run puts before the prompt (default `-p`), `promptArgs` an interactive run puts right before it (Devin: `["--"]`), `env` |
| `models.<name>` | A short model name: the `harness` that runs it and the `id` passed (none: the harness's default) |
| `roles.<role>` | `model` (a `models` name or a raw id; wins over the board's `<role>.model`), `harness`, `command` (replaces the harness's), `args`, `env`, `promptFile` or inline `prompt` (wins over the board's role description) |
| `env` | Variables every session gets. A value `"$NAME"` is read from the runner's environment: it reaches the session, shows as `[hidden]` in the prompt and is cut out of logs |
| `templateFile`, `defaultHarness` | The prompt template, a file (wins over `prompt.template`); the harness a role uses when nothing names one (`claude`) |
| `prompt` | Every text a prompt is made of, built in from the defaults; override any one: `template` (`{{role}}`, `{{env}}`, `{{commands}}`, `{{role_prompt}}`, `{{notes}}`, `{{task}}`, `{{manual}}`), `idle` (the idle orchestrator's text), `commands.<verb>` (one line per verb), `reading`, `finishing` (`{{finishing_verbs}}`), `standing`, `notes`, `task.*` (the task section's headings and lines), `roles.<role>` (the built-in role prompts, below the board's description). A text is a string (a `'''` multi-line string for several lines) or an array of lines |

`serve` lists the roles this machine's runner serves (older files call it `roles`, as a list, and
still work). The agent settings layer over the built-in defaults (`packages/cli/config.defaults.toml`): tables merge key by key,
arrays and values are replaced; a key can be replaced but not removed (TOML has no null). Roles themselves are fixed by the protocol
(who may assign, ask and answer whom); everything about how each one runs is here.
`agent-board prompt show <role> [--task <id>]` prints the command and prompt a session would get.

**3. Talk to it as the owner** (outside a session the caller is the owner). You talk in threads in
`main`; the orchestrator's runner reacts 👀 and makes the thread itself the orchestrator's task,
and results and questions come back as replies. Watch it in VB's inspector: `bunx vb inspect`.

```sh
agent-board request "Add retry to the export job in suppco"   # a new thread in main
agent-board inbox                    # tasks blocked on your answer
agent-board answer 415 "3 times, 2 s apart"                   # a reply in that task's thread in main
agent-board tree suppco              # the project's tasks and where each stands
agent-board thread 412               # one task's whole history
```

**Context and roles:** `setting set <key> <value> [--project p]`, `remember "<text>" [--project p]
[--role r]`, `context show | remove | history`, and `role show | edit --file | history | reset`.
Every command takes `--json` and `--help`; a refused command exits non-zero with the reason.
`agent-board --skill` prints the manual agents get; `skill/SKILL.md` points an agent at it.

## Develop

Bun workspaces and Effect v4. `bun install` applies `patches/@vercel%2Fboard@0.68.0.patch`,
which makes a claim's proof work only for the principal that claimed it (`claim_not_held`);
`test/claim-principal.test.ts` guards it. Tests run Board in memory with `local({ memory: true })`.

```bash
bun install
bun test
bun run typecheck
```
