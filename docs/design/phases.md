# Agent-board phases: the agreed design

Source of truth for the phase build-out. Decided with the owner on 2026-12-10 (review page:
https://claude.ai/artifact/6JTmLg5Y9Vk35QrvNbsu4Y). Where today's code differs, this document wins.

## Phases

Six phases, in this default order (`pipeline.toml`):

    intake → build → verify → review → ship → learn

- Names carry no numbers. The order is a default; an agent may enter at any phase.
- There is no Delegate phase (folded into Intake) and no Watch phase (dropped for now).
- Each phase is a folder, shipped as defaults in the repo and overridable by files in
  `~/.config/agent-board/`:

      phases/
        intake/  phase.toml  prompt.md  prd.md  evals/
        build/   phase.toml  prompt.md
        verify/ review/ ship/ learn/   (same shape; prompts drafted later)
      pipeline.toml    order = ["intake", "build", "verify", "review", "ship", "learn"]
      intents.toml     global intents: meaning (Jev's criteria), goes_to, do

- `phase.toml`: `name`, `takes` (input record), `output`, `time_box`. No agent field: a phase
  never names its agent.
- Config files say how the platform runs; board documents (org rules doc, PRDs) hold what agents
  know. No separate rules repo.

## Intents and Jev

- Six global intents, one word each, defined in `intents.toml` (moved out of
  `packages/protocol/src/Intent.ts:12`): question, work, change, rule, close, unclear.

  | intent | goes to |
  |---|---|
  | question | Intake: research, answer, stop |
  | work | Intake: PRD with Tasks, then the owner's approval, then Build |
  | change | Intake: update the PRD (Tasks included); running tasks are told |
  | rule | the org rules doc (`rules update`) |
  | close | Ship: wrap up and close the project |
  | unclear | back to the owner with one question |

- Jev classifies every new request the owner starts, from any surface: a thread in `main`,
  `agent-board request`, or the gateway (MCP or `POST /v1/request`). Owner replies are not
  classified; the orchestrator reads them.
- Each Jev call lists every open project as `name: PRD goal · ticket id`
  (today `packages/cli/src/jev.ts:23` sends names only).
- `triage` stays: it records the confirmed intent and gates `assign`.

## Memory: PRD per project, org rules doc

- One PRD per project is the only project memory. Stored as a board context entry
  (`context/<project>`, key `prd`): a string in the agreed template, versioned by the existing
  context history. It replaces project notes made with `remember`.
- Commands: `prd show`, `prd update --reason --file`, `prd append <section> <text>`. Every
  write names the version it read; a stale write is refused (re-read and retry).
- A PRD write posts a notice to every running task in the project: "PRD v3 → v4: <reason>".
- PRD template (`phases/intake/prd.md`, sections marked * are required to move on): Source*,
  Goal*, Acceptance, Scope, Verify plan, Decisions*, Research notes, Unknowns, Tasks*, Log.
  Tasks is one row per build task: `id | what | files | after | agent`.
- One org rules doc (org context, key `rules`), same mechanics: `rules update`. Org-wide notes
  and standing rules move there. Sent with every phase prompt.

## Prompts

- The phase prompt (`phases/<name>/prompt.md`) is the whole head of the session prompt. Drop the
  template's separate intro, Environment and Commands sections
  (`packages/cli/config.defaults.toml:59`). The board appends only what the phase needs
  (owner's request, PRD, routes, org rules, open projects).
- Commands: point to `agent-board --skill`; never list every command.
- Nothing about time in any prompt. Skills needed on every run are written into the phase prompt
  itself; there is no per-task skills column.
- The owner's request is quoted inside `<owner_request>` tags; a PRD inside `<prd>`, a task
  inside `<task>`.
- The drafts for Intake and Build are in the review page; port them as written.

## Agents and routes

- `[agents]` and `[routes]` live in the existing config (`packages/cli/config.defaults.toml`,
  overridden by `~/.config/agent-board/config.toml`). No `agents.toml`.

      [agents.claude]       reach = "local"; skills = "cli"
      [agents.devin-cloud]  reach = "push";  skills = "mcp"
      [routes]
      build.web = "devin-cloud"   build.backend = "claude"   review = "codex"   verify = "claude"
      # no route: open for any bot to claim (pull)

- Intake fills each Tasks row's agent from the routes. The owner changes any of them at approval.
  Precedence: task override (`approve --agent T2=…`, or editing the row) > route > open (pull).

## The one human gate

- Intake writes the PRD with its Tasks, saves it, then asks once: `ask --owner-call --approval`.
- The owner approves with `agent-board approve <project> [--agent T2=grok-cloud]`, owner token
  only, from any surface (CLI, gateway MCP/HTTP). No agent can approve; `relay` does not count.
- Approve labels the project `approved` and the board starts one build task per Tasks row, with
  that row's agent. Nothing builds before.
- `agent-board release show <project>` prints the release request: PRD summary, open decisions
  with defaults, and a swarm table (task, files, build/verify/review agent) generated by the
  board from the PRD, not typed by an agent.
- The board moves each task build → verify → review per `pipeline.toml`.
- A builder's `ask`, or a task that keeps failing, starts a short Intake run with intent
  `change` that updates the PRD.

### As built (packages/protocol Release.ts, Approval.ts, ApprovalLive.ts, TalkLive.ts)

- `ask --approval` (an owner call) labels the owner's thread in main and its `❓` reply
  `ab.approval = <project>`; the project is the caller's, the task's, or the one its request was
  triaged for. The owner's `inbox` marks that task "awaiting approval".
- Tasks rows: a Markdown table whose header row names its columns, in any order (`id`, `what`,
  `files` required; `after`, `agent` optional). No header, or a row with an empty id, is a
  problem that refuses approval. An optional
  `repo` (or `area`) column picks `build.<repo>`, else a file's `<area>:` prefix, else its first
  folder when a `build.<folder>` route exists. The row's agent counts for build only; verify and
  review come from `[routes]` (`verify`, `review`, or `verify.<area>`); no route: open.
- Per row the board runs the phases from `build` up to (not including) `ship` in `pipeline.toml`'s
  order. Roles: build → implementer, verify and review → reviewer, intake → orchestrator. Every
  phase task is in `p/<project>/work`, kind `assign`.
- `approve` refuses any role but the owner (strict or not), a PRD with problems (no Goal, no Tasks
  rows, an unknown or circular `after`, a blocking decision without a default), and a second
  approval. It checks the PRD with any `--agent` edits before writing anything, so a refused
  approve writes no PRD version. One approve runs at a time per project: before reading the PRD
  it claims the project atomically (a message in `context/<project>`, `ab.approval = <project>
  claim`, posted under `ab:approve:<project>:<n>`, n the claims before it, `ab.approval.claim` =
  the call's nonce) and holds it through the `--agent` write and every build task, so of two
  approves at once, whatever PRD version each would write, one is refused and creates nothing. A
  failed approve retires its claim; one older than 10 minutes (a crash) is taken over. Each build task's message is
  posted under an id derived from project, version and row, so an approve that failed midway
  (its claim retired) can run again and makes only the missing rows. A build task's `needs` are
  the build tasks of the rows in its `after`. Once every row has its task, approve labels the
  project's note in `context/org` `ab.approved = <PRD version>` and replies as the owner in each
  waiting approval thread, naming the ask, so the intake's watch wakes the intake task.
- `done` on a phase task makes the next phase's task from `ab.next`, assigned from it. `ask` on a
  phase task (build, verify, review) makes a task for the orchestrator in `p/<project>`, kind
  `ask`, labelled `ab.phase = intake`, `ab.intent = change`, about the asking task; its answer
  wakes the task. `fail` on a phase task reopens it the first time (`ab.failures = 1`); the second
  time it stays failed and the same intake task is made, kind `failed`, whose answer reopens it.

Labels on every phase task, for the runner and gateway to read:

| label | value |
|---|---|
| `ab.phase` | `build`, `verify`, `review` (`intake` on the change task) |
| `ab.agent` | the resolved agent (an `[agents]` name); absent: open for any bot |
| `ab.row` | the PRD Tasks row id (`T2`) |
| `ab.next` | the phases still to come, `verify:claude review:codex` (`-`: open) |
| `ab.prd` | the PRD version approved |
| `ab.failures` | how many times it failed |
| `ab.ticket` | the PRD's ticket (Source), on build tasks; names the branch |
| `ab.branch`, `ab.workspace` | written by whoever makes the worktree or clone; copied to the next phase's task; fill `{{branch}}` and `{{workspace}}` |

The phase prompt fills `{{prd}}`, `{{prd_version}}`, `{{org_rules}}` (the rules doc, else the
notes) and `{{open_projects}}`: protocol `phaseDocs(project)` reads them from the board, for
`prompt show <phase> --task <id>` and for every phase session the runner starts.

### As built: the runner (packages/runner Runner.ts)

- A task labelled `ab.phase` gets that phase's prompt; one without gets `roles.<role>.phase`'s,
  else its role's prompt as before. Take-in labels each new thread of the owner's in main
  `ab.phase = intake`, so the orchestrator's session gets the intake prompt.
- Standing sessions (orchestrator, lead): the phase prompt ends with the standing text and the
  task's id, and it is also the follow-up a running standing session is sent; no time box (one
  session holds many tasks). A one-task session's time box runs per claim, so waiting on an
  answer after `ask` does not count.
- `approve` labels each build task `ab.ticket` with the PRD's ticket (its Source's `LIN-42` or
  `#123`); the branch is then `<ticket>-<slug>-<task id>`.
- A runner claims only tasks whose `ab.agent` has `reach = "local"` in `[agents]`, or that have no
  `ab.agent`; a cloud agent's task stays for its cloud host or a pull bot.
- Before a build session it makes the worktree and labels the task `ab.branch` and `ab.workspace`
  (with the session's start line); verify and review inherit them and run in that worktree when it
  is on the machine.
- The gateway serves `release_show` and `approve` to owner tokens (planned with the gateway
  machine's `[routes]` and pipeline), and `ask` takes `approval`; the CLI's remote mode has
  `release show` and `approve`.

## Code, not prompts

- Time: every phase has a `time_box`; the runner (local) or cloud host (push) enforces it, stops
  the session, and fails the task with label `timed-out`. Build is 45 minutes.
- Worktrees: before a build session the runner runs `git worktree add` (branch named by the org
  rule) and starts the session there; today every session starts in the main checkout
  (`packages/runner/src/Runner.ts:348`). Cloud agents get a branch name in their own clone.
  Ship removes the worktree after merge. The runner also makes sure the checkout exists.
- Build: test first for bug fixes only.

## Access, push and pull

- Light access while exploring: keep tokens, revoke and the call log; drop per-role action
  checks behind `strict = false` (`packages/protocol/src/chain.ts`). As built: `strict` in
  config.toml, false when absent, passed to the protocol as `Caller.strict`; a Caller without it
  (the gateway's, today) stays strict. Owner-only actions (`approve`, `rules update`) never relax;
  the rule intent's intake appends to the rules doc's Log with `remember` instead.
- Push and pull share one core: both end with a per-task token. Push: a cloud host starts the
  vendor session and renews the claim. Pull: a bot's identity token claims through the gateway.
- Skills are served by the board: MCP tool `get_skill`, CLI `agent-board skill show`, or inlined,
  per the agent's `skills` setting.
- The owner can file requests over MCP (narrow the gateway's block on `main` for the owner).
