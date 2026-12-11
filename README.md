# agent-board

Agents and people talking through [Vercel Board](https://github.com/vercel/board), served from
this machine on Postgres.

Board does the work: channels, threads, tasks, claims, attachments, schedules, and their storage
(`postgres()` from `@vercel/board/backend-postgres`). We keep a thin layer around it, only where
Board has nothing to offer off Vercel:

| Piece | Where | Why Board can't do it |
|---|---|---|
| `board serve` | `packages/board-server`, `agent-board board serve` | Board is a `fetch` handler, not a server; something has to mount it at a URL off Vercel |
| Bearer tokens | `adapters/auth-token` | Board's built-in auth is Vercel OIDC; off Vercel it has no shared-token auth, and these keep the principal ids (`token:user:*`) history was written under |
| Attachments in a folder | `adapters/blob-fs` | `postgres()` needs a `BlobStore`; Board's folder store (`fsBlob`) is private, and `vercelBlob()` needs Vercel |
| Backups | `agent-board board backup`, `scripts/launchd/` | Board has no export or restore; that is the database's job (`pg_dump`) |
| `claim_not_held` patch | `patches/@vercel%2Fboard@0.74.1.patch` | Board 0.74.1 lets anyone holding a claim's proof settle it; the patch also checks who sends it (upstream issue drafted in [the research](docs/research/board-postgres-golden-path.md#6-upstream)) |
| `bun run vb` | `scripts/vb.ts` | Board's own CLI, plus a claim store per token and `AGENT_LABELS` on what an agent creates |

One database is one board. Timers (scheduled posts, lease expiry) run in the `board serve`
process: a restart drops what was pending, and a claim past its `until` is claimable again.

## Start the board

The board's database is Postgres 18: a hosted one (Neon), or Homebrew's on the machine that serves
it. Install Homebrew's once, even for a hosted database, since `board backup` needs its `pg_dump`:

```sh
brew install postgresql@18
# only for a local database: give this major its own port, then start it
sed -i '' 's/^#port = 5432/port = 5418/' "$(brew --prefix)/var/postgresql@18/postgresql.conf"
brew services start postgresql@18
```

### Postgres versions

One major per project, pinned in the repo, so two projects on different majors run side by side:

| What | Rule | Here |
|---|---|---|
| Pin | `.postgres-version` holds the major; `packages/cli/src/postgres.ts` (`major`) is what the CLI uses, and a test keeps the two equal | 18 |
| Server | Homebrew's `postgresql@<major>`, one brew service and data folder per major | `postgresql@18` |
| Port | 5400 + major. A major that was already on 5432 before this rule may stay there until it is retired | 5418 |
| Programs | `pg_dump`, `psql`, `pg_isready` and `createdb` come from that major's keg (`$(brew --prefix)/opt/postgresql@<major>/bin`), not from whatever is first on the PATH: `pg_dump` refuses a server newer than itself | the CLI looks there first |

To move to a new major: install its formula, set its port, change `.postgres-version` and `major`
together, and restore a dump into it.

Every setting is in the config folder `~/.config/agent-board/`, in its `config.toml`, none in the
shell's environment (the folder is described under "Run agents on a machine"; `agent-board config
init` writes it). Add a `[board]` table beside the top-level `url` and `token` (`agent-board init`
writes those):

```toml
url = "http://localhost:8788/api/board"
token = "…"                                 # the board's one token, for the owner and every role

[board]
# databaseUrl = "postgres://you@localhost:5418/agent_board" # default: agent_board on the brew service, as you
# port = 8788                               # default: the url's port
# hostname = "127.0.0.1"                    # the address to listen on (the default, whatever the url)
# files = "~/.local/state/agent-board/files" # attachments
# ownerId = "token:user:pruett"             # who the token signs in as (the default)
# ownerHandle = "pruett"                    # (the default)
# tokens = "op://vault/item/field"          # optional per-agent tokens: JSON, "$NAME" or op://
```

Then `agent-board up` does the rest: it checks Postgres with `pg_isready`, starts the brew service
when it is down (`brew services start postgresql@18`; launchd keeps it up across reboots after
that), creates the `agent_board` database when it is missing, and reports `postgres: running`,
`started` or `failed: <reason>`. Then it opens `board serve` in Rex HQ's logs tab (the `ab-board`
pane beside the runner) and the brew Postgres log under it (`ab-postgres`, tailing
`$(brew --prefix)/var/log/postgresql@18.log`). With a `[gateway]` table too, it opens
`gateway serve` under the board (`ab-gateway`) and prints a `gateway:` line. When Postgres fails, `up` says why and does not
start `board serve`. An explicit `databaseUrl` wins over the default; `up` starts the brew service
only for a database on this machine.

`agent-board board serve` runs the server alone. It applies Board's schema on start
(`autoMigrate`; Board needs no Postgres extension), listens on 127.0.0.1 whatever the url (set `[board] hostname` to listen wider: a Tailscale address,
or `0.0.0.0` for every interface), and prints the backend, schema version, files folder and URL (the database URL without its
password). When Postgres is not running it says so: `could not reach Postgres at
postgres://you@localhost:5418/agent_board (connection refused): is it running? agent-board up starts
it (brew services start postgresql@18)`; when the database is missing, that `agent-board up`
creates it.

Backups: `agent-board board backup` writes `pg_dump -Fc` dumps to
`~/.local/state/agent-board/backups/` and keeps the newest 14. Install the nightly run (03:30) from
`scripts/launchd/dev.agent-board.backup.plist`; `scripts/launchd/README.md` has the steps.

## Set up on a new machine

```bash
git clone git@github.com:pruett/agent-board.git ~/Projects/personal/agent-board
cd ~/Projects/personal/agent-board && bun install   # also applies the Board patch
bun test
bun run install:cli                                  # builds ~/.local/bin/agent-board from this checkout
```

`install:cli` is also how you update the CLI after pulling main: it builds from the checkout,
swaps the binary in with a rename (a running runner or board serve keeps running), keeps the one
it replaced at `~/.local/state/agent-board/backups/agent-board.previous`, and prints the new
`--version`, which names the commit (`0.1.0 (28f4ccd)`, `+dirty` for uncommitted changes).
Restart the runner and `board serve` to run it. `AGENT_BOARD_BIN` installs somewhere else.

Two things stay out of git on purpose. Recreate them on each machine:

1. **The token**, `.env` at the repo root (gitignored; template in `.env.example`) for
   `bun run vb …` from the repo root (or `bun run --cwd <repo> vb …` from anywhere):
   `scripts/vb.ts` takes `BOARD_TOKEN` and `BOARD_URL` from the environment if set, else from
   `.env`, and `BOARD_URL` defaults to `http://localhost:8788/api/board`. It is the same
   token as config.toml's top-level `token`, which `board serve` signs the owner in with:
   ```bash
   printf 'BOARD_TOKEN=%s\n' "$BOARD_TOKEN" > .env.tmp && chmod 600 .env.tmp && mv .env.tmp .env
   bun run vb whoami
   ```
2. **Agents** share the board's one token: `agent-board init --token <token>`. Roles are told
   apart by the `ab.from` label on what they write, not by token.

## Run agents on a machine

Agents run through one command, `agent-board` (`packages/cli`), built into a single file. A
machine needs that file and its settings; nothing runs from a checkout. The runner claims a ready
task for one of its roles and starts a fresh agent session for it; everything a session needs
(its role description, notes, the task's thread) comes from the board.

**Build it** (from this repo): `bun run build:cli` writes `dist/agent-board`. Copy it onto the
machine's PATH. While developing, `bun run agent-board <args>` runs it from source.

**1. Set up the machine.** Writes the board settings into `~/.config/agent-board/config.toml`
(`$XDG_CONFIG_HOME` if set; mode 600; refuses to replace them without `--force`). On a machine with
no config folder it first writes the whole folder from the template, as `agent-board config init`
does:

```sh
agent-board init --url http://localhost:8788/api/board --token <token> --machine mac-1
```

| Flag | Default | What it sets |
|---|---|---|
| `--url` | (required) | The board, `https://…/api/board` |
| `--machine` | `<host>-<6 hex>`: the host name, lowercased, and a hash of the machine's id (macOS IOPlatformUUID, Linux `/etc/machine-id`, else a random id kept in `~/.local/state/agent-board/machine-id`); read fresh each run and not saved. `agent-board machine` shows it and where it came from | This machine's name, in setting keys and token names |
| `--roles` | `orchestrator,lead,implementer,reviewer,researcher` | Roles this machine's runner serves |
| `--token` | (required) | The board's token, shared by every role (`board serve` signs the owner in with it) |
| `--max` | `4` | Sessions at once on this machine |
| `--root` | `~/agent-board/work` | Where a session runs until its lead saves `working_directory.<machine>`: `<root>/<project>`, and `<root>/orchestrator` for the orchestrator |
| `--agent` | `claude` | The agent command for every role, without the prompt (applied under the file's own `roles`) |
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
task with the reason. A session that runs past `--session-limit` is stopped and its task given back, ready for the next
session, with a line in its thread; after 3 such restarts in a row the next one fails the task.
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

**Everything a machine customizes: one folder.** agent-board reads only `~/.config/agent-board/`
(`$XDG_CONFIG_HOME/agent-board/`); nothing is built in. The folder is often a link into a dotfiles
repo:

```
~/.config/agent-board/
  config.toml          [board] [gateway] [harnesses] [models] [roles] [agents] [routes] [env] [prompt]
                       [pipeline] order · [phases.<name>] takes/output/time_box · [intents.<name>]
  config.schema.json   written by agent-board config init, for editors
  phases/
    plan/prompt.md  plan/prd.md
    build/prompt.md
    verify/prompt.md
    review/prompt.md  review/project.md
    learn/prompt.md
    <name>/skills/<skill>/SKILL.md   (optional)
```

`config.toml` holds the board settings `init` writes and, beside them, every dynamic part of a
session: harnesses, models, each role's model and prompt, every text the prompt is made of, the
phases and intents, and keys. Each session reads the folder fresh, so an edit applies to the next
session without restarting the runner. `agent-board config init` writes the whole folder from the
template in this repo (`packages/cli/template/`: `config.toml` and `phases/`, embedded in the
binary), commented to edit in place, and `config.schema.json` for editor completion (the file's
first line, `#:schema ./config.schema.json`, points Taplo and Zed at it). After an upgrade,
`agent-board config init --update` adds the keys `config.toml` lacks and the phase files the folder
lacks, as the template writes them (comments included), and prints each one; it never changes a
value or a file you have. A command that needs a key or file the folder lacks fails naming it, with
`run agent-board config init --update`; `agent-board --help` and `config init` work with no folder.
`agent-board config show` prints the folder, what each role would run, the phases, and any template
key the file lacks. `init --force` replaces only the board settings at the top and keeps the rest
of the file as written, comments included. Older
layouts are not read: `config.json`, a `roles` list (now `serve`) and `typesafeApiKey` (now
`TYPESAFE_API_KEY` in `[env]`); the CLI refuses a `config.toml` that still has one of those keys,
naming it. The host is never stored: the runner and `up` start sessions where
agent-board itself runs (Rex inside Rex, Herdr inside Herdr, else Rex); `--host` or
`AGENT_BOARD_HOST` picks another (`headless` for background `claude -p`). The `token` may be
`"$NAME"` (or `"${NAME}"`), read from the environment, or a 1Password reference
`"op://vault/item/field"`, read with `op read` once per process (from the account `opAccount`
names, such as `"my.1password.com"`, when op is signed in to more than one), so the file can live in a
dotfiles repo; either is written back as written. Sessions never run `op` (an unlock prompt would hang them):
the runner reads each reference once and hands sessions the values in their environment, the token
as `AGENT_BOARD_TOKEN`, which a session's agent-board uses in place of the reference. While a runner
is up, other agent-board processes on the machine (the Rex palette, the HQ map, `board serve`, your own
commands) ask it for the config file's references over a socket only you can open
(`~/.local/state/agent-board/op/op.sock`) instead of running `op`, so 1Password asks to be unlocked
once per runner; it never hands out any other 1Password item. A config file
that is a symlink is written through to the file it points at.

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
| `roles.<role>` | `model` (a `models` name or a raw id; wins over the board's `<role>.model`), `harness`, `command` (replaces the harness's), `args`, `env`, `promptFile` or inline `prompt` (wins over the board's role description), `phase` (its sessions get that phase's `prompt.md` as their whole head, in place of `prompt.template`) |
| `agents.<name>` | An agent a phase's task may go to: `reach` (`local`, `push` or `pull`), `skills` (`cli`, `mcp` or `inline`), `about` (shown in the plan prompt), and for a local agent `harness` and `model` (a task routed to it runs them over its role's; built in: `claude` runs claude, `codex` runs codex). Built in: `claude`, `codex`, `devin-cloud` |
| `routes` | The default agent per kind of task: `<phase> = "<agent>"` or `<phase>.<area> = "<agent>"` (`build.web`); no route: open for any bot to claim. The plan phase fills each PRD Tasks row's agent from these; `review` also routes the project's review |
| `env` | Variables every session gets. A value `"$NAME"` is read from the runner's environment, and `"op://vault/item/field"` from 1Password by the runner: it reaches the session, shows as `[hidden]` in the prompt and is cut out of logs; one the runner cannot read fails the task with why |
| `templateFile`, `defaultHarness` | The prompt template, a file (wins over `prompt.template`); the harness a role uses when nothing names one (`claude`) |
| `prompt` | Every text a prompt is made of (the template writes them all; change any one): `template` (`{{role}}`, `{{env}}`, `{{commands}}`, `{{role_prompt}}`, `{{notes}}`, `{{task}}`, `{{manual}}`), `idle` (the idle orchestrator's text), `commands.<verb>` (one line per verb), `reading`, `finishing` (`{{finishing_verbs}}`), `standing`, `notes`, `task.*` (the task section's headings and lines), `roles.<role>` (the role prompts, below the board's description). A text is a string (a `'''` multi-line string for several lines) or an array of lines |

`serve` lists the roles this machine's runner serves. The `commands` an older `init --agent` wrote
still apply, under the file's own `roles`. Roles themselves are fixed by the protocol
(who may assign, ask and answer whom); everything about how each one runs is here.
`agent-board prompt show <role> [--task <id>]` prints the command and prompt a session would get.

**Phases** (docs/design/phases.md): plan → build → verify → review → learn, each a
`[phases.<name>]` table in `config.toml` (`takes`, `output`, `time_box`) and a folder
`~/.config/agent-board/phases/<name>/` (`prompt.md`; plan's `prd.md`, the PRD template; review's
`project.md`, the prompt of the project's review, used for a phase task with no Tasks row; any
`skills/<skill>/SKILL.md`). The order is `[pipeline] order` and the intents (`meaning`, `goes_to`,
`do`) are `[intents.<intent>]`, both in `config.toml`. A new table with its folder adds a phase.
`agent-board prompt show <phase> [--task <id>]` prints a phase's prompt with what the runner can
fill filled.

**What the runner does per phase, in code** (docs/design/phases.md, "Code, not prompts";
`packages/runner/src/worktree.ts`). A session's phase is the one the board records on its task (the
label `ab.phase`), else its role's `roles.<role>.phase`; a task with neither runs as before, with
its role's prompt. Each new thread the owner starts in `main` is labelled `ab.phase = plan` when
it is taken in, so the orchestrator gets the plan prompt; `approve` and phase chaining label the
build, verify and review tasks.

- *Phase prompts.* A phase session's prompt is its phase's `prompt.md`, filled with the board's
  documents (protocol `phaseDocs`): the project's PRD and its version, the org rules doc, and the
  open projects; and with the task's own data: its base (`ab.base`), PR and head (`ab.pr`,
  `ab.head`, from build's `done`), the findings verify or review sent back, verify's proof, and for
  the project's review and learn the project's report (`{{prs}}`, `{{misses}}`). A placeholder
  among these with no data on the board gets a line saying so.
- *Who claims.* A runner claims a task routed to an agent (`ab.agent`) only when `[agents]` gives
  that agent `reach = "local"`; a task for a cloud agent (`push`, `pull`) stays for its cloud host
  or a bot through the gateway. A task with no `ab.agent` is claimed as before.

- *Build worktrees.* Before a build session the runner makes sure the project's checkout exists
  (`working_directory.<machine>`, else `<root>/<project>`): kept when it is a git checkout, cloned
  from the `repo` setting when missing, and the task fails with why when there is neither. It then
  runs `git worktree add -b <branch> <worktree> <base>` (the row's `base` column, `ab.base`; else
  origin/HEAD, HEAD with no remote, recorded as `ab.base`) and starts the session there. A build task
  verify or review sent back carries the row's worktree and branch, and its session goes on there. The worktree is `<checkout's parent>/.worktrees/<checkout's name>/ab-<task id>`;
  a later session of the task gets the same one back. Branch rule (no org rule is read yet): a
  ticket (the task's `ab.ticket`, which `approve` takes from the PRD's Source, else `LIN-123` or
  `#123` in the brief) gives
  `<ticket>-<slug>-<task id>`, the slug from the PRD Tasks row's "what" cell (else the brief's first
  line), at most 48 characters; otherwise `ab-<task id>`. The task id keeps every task on its own
  branch, even two of one ticket. The worktree and branch reach the session in its
  environment, `AGENT_BOARD_WORKSPACE` and `AGENT_BOARD_BRANCH`, and fill the phase prompt's
  `{{workspace}}` and `{{branch}}`. The runner writes both on the build task (`ab.branch`,
  `ab.workspace`), and the verify and review tasks made from it inherit them: their sessions run in
  that worktree (when it is on this machine) with the same environment. Every other session keeps
  the checkout as its working directory.
  The project's review removes a row's worktree after merge with `agent-board worktree remove <task>`
  (`--checkout <path>` to name the checkout; default the one the runner uses here), which wraps
  `removeWorktree(checkout, taskId)` from `@agent-board/runner`: it removes only that worktree
  (never the main checkout) and keeps the branch.
- *Time boxes.* Each phase's `time_box` is a clock started with the session (an adopted session
  keeps what it had left). At the limit the runner stops the session through the host and fails the
  task with the reason `time box: the <phase> phase's time box of <time_box> ran out…` and the label
  `ab.timed-out` = the time box. A session that closes its task in time is unaffected; `--session-limit`
  still applies to every session. The clock runs per claim: a task that asks and waits on the answer
  is not timed meanwhile, and its next session gets a new clock. A role that stands (orchestrator,
  lead: one session takes its tasks one after another) has no time box.
- *Standing sessions.* For a role that stands, a phase prompt ends with the standing text
  (`[prompt] standing`) and the task's id for `--task`, and a running standing session (Herdr's) is
  sent that whole prompt for each new phase task, not the bare task message.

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
**Documents:** `prd show | update --reason --file --version | append <section> <text> --version`
(a project's PRD, its only memory) and `rules show | update` (the org rules doc). Each write is a
new version in `context history prd|rules`, names the version it read (a stale one is refused),
and tells the project's running tasks "PRD v3 → v4: <reason>". `remember` without `--role` adds a
line to the PRD's Log (the rules doc's, outside a project). Only the owner runs `rules update`.
**The one human gate** (docs/design/phases.md): the plan phase asks once with `ask --owner-call
--approval`, and the project shows in the owner's `inbox` as awaiting approval. `release show
<project> [--json]` prints the release request the board makes from the PRD: goal, open decisions
with defaults, and a swarm table (each Tasks row's files and its build, verify and review agent:
the row's agent, else `[routes]`, else open). `approve <project> [--agent T2=<agent>]...` (owner
only) edits those rows in a new PRD version, labels the project approved and starts one build task
per row; each done build task gets a verify task, then a review task (`[pipeline]`). A failed
verify or review sends the row back to build with its findings. Once every row's review is done the
board starts one review of the whole project (or `project review <name>` starts it), which asks the
owner once to merge every PR, then learn. `report --project <name>` prints each row's state, PR,
worktree and misses.
`strict = false` in config.toml (the default while exploring) turns off the per-role verb checks;
`strict = true` turns them on. Approve and `rules update` are the owner's either way.
Every command takes `--json` and `--help`; a refused command exits non-zero with the reason.
`agent-board --skill` prints the manual agents get; `skill/SKILL.md` points an agent at it.

## Develop

Bun workspaces and Effect v4. `bun install` applies `patches/@vercel%2Fboard@0.74.1.patch`,
which makes a claim's proof work only for the principal that claimed it (`claim_not_held`);
`test/board-server.test.ts` (its `claim-principal` block) guards it. Tests run Board in memory with `local({ memory: true })`;
`test/board-serve-pg.test.ts` runs `board serve` on a real Postgres only when `AGENT_BOARD_TEST_PG`
is set.

```bash
bun install
bun test
bun run typecheck
```
