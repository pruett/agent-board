# Agent-board phases: the agreed design

How the phases are built. The code and `packages/cli/template/` are the source of truth;
where this document differs from them, the code wins.

## Phases

Five phases, in this default order (`[pipeline] order` in config.toml):

    plan → build → verify → review → learn

- Names carry no numbers. The order is a default; an agent may enter at any phase.
- Review is per PR, then the project (the owner's decision: "per PR + project close"): each row's
  review gives one verdict on its PR, and one review of the whole project merges every PR on the
  owner's yes. There is no separate merge phase.
- Everything lives in one folder, `~/.config/agent-board/` (decided 2026-12-11; on the owner's
  machine a link to `~/.dotfiles/home/.config/agent-board/`). agent-board reads only this folder at
  run time; nothing is built in. `agent-board config init` writes it from the template in the repo
  (`packages/cli/template/`: `config.toml` and `phases/`), and `config init --update` adds the keys
  and files a newer agent-board needs without changing any the owner has. A missing key or file
  fails naming it, with `run agent-board config init --update`.

      ~/.config/agent-board/
        config.toml          [board] [gateway] [harnesses] [models] [roles] [agents] [routes] [env] [prompt]
                             [pipeline] order = ["plan", "build", "verify", "review", "learn"]
                             [phases.<name>] takes, output, time_box
                             [intents.<name>] meaning (Jev's criteria), goes_to, do
        config.schema.json   written by config init, for editors
        phases/
          plan/prompt.md  plan/prd.md
          build/prompt.md
          verify/prompt.md
          review/prompt.md  review/project.md
          learn/prompt.md
          <name>/skills/<skill>/SKILL.md   (optional)

- `[phases.<name>]`: `takes` (input record), `output`, `time_box`; the name is the table's key.
  No agent field: a phase never names its agent.
- Two prompts in one phase: a folder with a `project.md` uses it, in place of `prompt.md`, for a
  task of that phase with no Tasks row (no `ab.row`). Review's `prompt.md` reviews one row's PR;
  its `project.md` is the project's review (`packages/cli/src/phases.ts`, runner
  `buildPhasePrompt`).
- Config files say how the platform runs; board documents (org rules doc, PRDs) hold what agents
  know. No separate rules repo.

## Intents and Jev

- Six global intents, one word each, defined in config.toml's `[intents.<name>]` (the kinds stay in
  `packages/protocol/src/Intent.ts`): question, work, change, rule, close, unclear.

  | intent | goes to |
  |---|---|
  | question | Plan: research, answer, stop |
  | work | Plan: PRD with Tasks, then the owner's approval, then Build |
  | change | Plan: update the PRD (Tasks included); running tasks are told |
  | rule | the org rules doc (`rules update`) |
  | close | Review, for the whole project (`project review <name>`): merge every PR, close |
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
- PRD template (`phases/plan/prd.md`, sections marked * are required to move on): Source*,
  Goal*, Kind*, Acceptance, Scope, Verify plan, Decisions*, Design, Research notes, Unknowns,
  Tasks*, Log. Tasks is one row per build task:
  `id | slice | what | files | after | agent | base | verify`. `parseTasks` reads columns by name;
  `slice` is not read yet (request #17270, verify once per slice).
- Verify means "it does work": the real app, with every row of a slice running. "It can work"
  (tests against the Design's contract, one repo at a time) is build's job.
- One org rules doc (org context, key `rules`), same mechanics: `rules update`. Org-wide notes
  and standing rules move there. Sent with every phase prompt.

## Prompts

- The phase prompt (`phases/<name>/prompt.md`) is the whole head of the session prompt. Drop the
  template's separate intro, Environment and Commands sections (`[prompt] template` in config.toml). The board appends only what the phase needs
  (owner's request, PRD, routes, org rules, open projects).
- Commands: point to `agent-board --skill`; never list every command.
- Nothing about time in any prompt. Skills needed on every run are written into the phase prompt
  itself; there is no per-task skills column.
- The owner's request is quoted inside `<owner_request>` tags; a PRD inside `<prd>`, a task
  inside `<task>`.
- The prompts in `packages/cli/template/phases/` are the source of truth (last revised
  2026-12-11 from the phase skills audit): review's `prompt.md` holds the per-PR verdict, its
  `project.md` the project's ask, merge and close.
- Placeholders a phase task fills from the board (runner `buildPhasePrompt`): `{{base}}` (`ab.base`),
  `{{pr}}` and `{{head_sha}}` (`ab.pr`, `ab.head`), `{{returned}}` (a section with the findings
  verify or review sent back), `{{proof}}` (verify's result, for review), `{{prs}}` and `{{misses}}`
  (protocol `Read.report`, for the project's review and learn). Each gets a line saying so when the
  board has no data.

## Agents and routes

- `[agents]` and `[routes]` live in `~/.config/agent-board/config.toml` (the template writes the
  ones below). No `agents.toml`.

      [agents.claude]       reach = "local"; skills = "cli"
      [agents.devin-cloud]  reach = "push";  skills = "mcp"
      [routes]
      build.web = "devin-cloud"   build.backend = "claude"   review = "codex"   verify = "claude"
      # no route: open for any bot to claim (pull)

- Plan fills each Tasks row's agent from the routes. The owner changes any of them at approval.
  Precedence: task override (`approve --agent T2=…`, or editing the row) > route > open (pull).

## The one human gate

- Plan writes the PRD with its Tasks, saves it, then asks once: `ask --owner-call --approval`.
- The owner approves with `agent-board approve <project> [--agent T2=grok-cloud]`, owner token
  only, from any surface (CLI, gateway MCP/HTTP). No agent can approve; `relay` does not count.
- Approve labels the project `approved` and the board starts one build task per Tasks row, with
  that row's agent. Nothing builds before.
- `agent-board plan show <project>` prints the plan summary: PRD summary, open decisions
  with defaults, and a swarm table (task, files, build/verify/review agent) generated by the
  board from the PRD, not typed by an agent.
- The board moves each task build → verify → review per `[pipeline]`, then reviews the
  project once (see "Review: per PR, then the project").
- A builder's `ask`, or a task that keeps failing, starts a short plan run with intent
  `change` that updates the PRD.

### As built (packages/protocol PlanSummary.ts, Approval.ts, ApprovalLive.ts, TalkLive.ts)

- `ask --approval` (an owner call) labels the owner's thread in main and its `❓` reply
  `ab.approval = <project>`; the project is the caller's, the task's, or the one its request was
  triaged for. The owner's `inbox` marks that task "awaiting approval".
- Tasks rows: a Markdown table whose header row names its columns, in any order (`id`, `what`,
  `files` required; `after`, `agent`, `base`, `verify` optional; `base` goes on the build task as
  `ab.base`, and `base` and `verify` follow the agent in its brief). No header, or a row with an empty id, is a
  problem that refuses approval. An optional
  `repo` (or `area`) column picks `build.<repo>`, else a file's `<area>:` prefix, else its first
  folder when a `build.<folder>` route exists. The row's agent counts for build only; verify and
  review come from `[routes]` (`verify`, `review`, or `verify.<area>`); no route: open.
- Per row the board runs the phases from `build` through `review` in `[pipeline]`'s order.
  Roles: build → implementer, verify and review → reviewer, plan and learn → orchestrator. Every
  row's phase task is in `p/<project>/work`, kind `assign`; learn is in `p/<project>`.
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
  waiting approval thread, naming the ask, so the take-in watch wakes the plan task.
- `done` on a phase task records the PR link and head SHA its result names (`ab.pr`, `ab.head`),
  then makes the next phase's task from `ab.next`, assigned from it. `ask` on a phase task (build,
  verify, review) makes a task for the orchestrator in `p/<project>`, kind `ask`, labelled
  `ab.phase = plan`, `ab.intent = change`, about the asking task; its answer wakes the task. `fail`
  on a build task reopens it the first time (`ab.failures = 1`); the second time it stays failed
  and the same plan task is made, kind `failed`, whose answer reopens it.
- `fail` on a row's verify or review task sends the row back to build: the task fails with the
  findings, and the board makes a new build task for the row (`ab.returned` = the failed task,
  `ab.returns` counted), assigned from it, with the first build's agent and `ab.next`, carrying the
  branch, worktree and PR. Its prompt shows the findings (`{{returned}}`); verify and review run
  again after it. The second send-back of a row goes to a plan `change` instead, like a second
  failure.

Labels on every phase task, for the runner and gateway to read:

| label | value |
|---|---|
| `ab.phase` | `build`, `verify`, `review` (no `ab.row`: the project's review), `learn` (`plan` on the change task) |
| `ab.agent` | the resolved agent (an `[agents]` name); absent: open for any bot |
| `ab.row` | the PRD Tasks row id (`T2`) |
| `ab.next` | the phases still to come, `verify:claude review:codex` (`-`: open) |
| `ab.prd` | the PRD version approved |
| `ab.failures` | how many times it failed |
| `ab.ticket` | the PRD's ticket (Source), on build tasks; names the branch |
| `ab.branch`, `ab.workspace` | written by whoever makes the worktree or clone; copied to the next phase's task; fill `{{branch}}` and `{{workspace}}` |
| `ab.base` | the row's `base` cell at approval, else the base the runner cut the branch from; copied along; fills `{{base}}` |
| `ab.pr`, `ab.head` | the PR link and head SHA a phase's `done` names (build's first); copied along; fill `{{pr}}`, `{{head_sha}}` |
| `ab.close` | the phases that close the project, with agents (`review:codex learn:-`), from approval; copied along |
| `ab.returned`, `ab.returns` | on a build task verify or review sent back: that task, and how many send-backs the row has had |

The phase prompt fills `{{prd}}`, `{{prd_version}}`, `{{org_rules}}` (the rules doc, else the
notes) and `{{open_projects}}`: protocol `phaseDocs(project)` reads them from the board, for
`prompt show <phase> --task <id>` and for every phase session the runner starts.

### As built: the runner (packages/runner Runner.ts)

- A task labelled `ab.phase` gets that phase's prompt; one without gets `roles.<role>.phase`'s,
  else its role's prompt as before. Take-in labels each new thread of the owner's in main
  `ab.phase = plan`, so the orchestrator's session gets the plan prompt.
- Standing sessions (orchestrator, lead): the phase prompt ends with the standing text and the
  task's id, and it is also the follow-up a running standing session is sent; no time box (one
  session holds many tasks). A one-task session's time box runs per claim, so waiting on an
  answer after `ask`, or on `wait`, does not count: the block stops the session and its clock, and
  the session that takes the task once it is ready again gets the whole box.
- A failed session start is tried 3 times (2 s, then 4 s apart), with the host's `repair` between
  attempts (Rex: drop an empty project session, close a stale block of the session's name); only
  then is the task failed, with each attempt's reason.
- `approve` labels each build task `ab.ticket` with the PRD's ticket (its Source's `LIN-42` or
  `#123`); the branch is then `<ticket>-<slug>-<task id>`.
- A runner claims only tasks whose `ab.agent` has `reach = "local"` in `[agents]`, or that have no
  `ab.agent`; a cloud agent's task stays for its cloud host or a pull bot.
- An `[agents.<name>]` entry may name a `harness` and `model`. A local session of a task whose
  `ab.agent` names that agent runs them over its role's (when they differ from the role's harness):
  built in, `claude` runs claude and `codex` runs codex, so a review routed to codex is a different
  model family from the builder.
- Before a build session it makes the worktree, cut from `ab.base` (else origin/HEAD, then recorded
  as `ab.base`), and labels the task `ab.branch` and `ab.workspace` (with the session's start line);
  verify and review inherit them and run in that worktree when it is on the machine. A build task
  sent back inherits them too and goes on in the same worktree.
- The gateway serves `plan_list`, `plan_show` and `plan_approve` to owner tokens (planned with the gateway
  machine's `[routes]` and pipeline), and `ask` takes `approval`; the CLI's remote mode has
  `plan show` and `approve`.

## Review: per PR, then the project

As built (packages/protocol Closing.ts, TalkLive.ts, TakeInLive.ts, ReadLive.ts `report`).

- Each row's review reviews its PR, triages its threads and red checks, and gives one verdict. It
  never merges, never merges the base and never rewrites the PR body (build writes it once). A
  conflict, a red check or a change to the code goes back to build with `fail`.
- When a row's review is `done` and every row's latest phase task is a completed review, the board
  starts one review of the whole project: a review task with no `ab.row` in `p/<project>/work`,
  routed per `ab.close` (`[routes] review` at approval), its `ab.next` the phases after it (learn).
  It is posted under the id `ab:review:<project>`, so two reviews finishing at once start one.
  A request approved from its own PRD (`ab.request` on its tasks) closes apart: once its rows are
  reviewed, its own review starts (`ab:review:<project>:<request>`, labelled `ab.request`), merging
  that request's PRs and closing the request; the project PRD's rows ignore request tasks.
- `agent-board project review <name>` (owner or orchestrator; what the close intent runs) starts
  it at once, whatever the rows' state; it gives the same task when one exists.
- Its prompt is review's `project.md`, with `{{prs}}`: one line per row's PR from the project's
  report. It asks the owner once with `ask --owner-call`: a project-level phase task has no thread
  of the owner's, so the ask is a new thread in main (`❓ <project>: <question>`, `ab.asking`), shown
  in the owner's `inbox` and `question`; the take-in watch passes the owner's reply on and wakes the
  task (it never takes an agent's thread in as a request). On the owner's yes it merges in the
  order of the Tasks' `after`, moves the ticket, removes the worktrees and branches, and posts
  `agent-board report --project <name>` as the closing report.
- Its `done` starts learn (orchestrator, `p/<project>`), whose `{{misses}}` are the report's misses:
  failures, time-outs, send-backs, and the questions and failures raised to the plan phase.
- `agent-board report --project <name>` (read only): per row its latest phase task and state, PR,
  head, worktree (present on this machine or removed), failures, time-outs and send-backs; the
  project-level tasks; the misses.

## Code, not prompts

- Time: every phase has a `time_box`; the runner (local) or cloud host (push) enforces it, stops
  the session, and fails the task with label `timed-out`. Build is 45 minutes.
- Worktrees: before a build session the runner runs `git worktree add` (branch named by the org
  rule) and starts the session there; today every session starts in the main checkout
  (`packages/runner/src/Runner.ts:348`). Cloud agents get a branch name in their own clone.
  The project's review removes the worktrees after merge (`agent-board worktree remove <task>`).
  The runner also makes sure the checkout exists.
- Build: test first for bug fixes only.

## Access, push and pull

- Light access while exploring: keep tokens, revoke and the call log; drop per-role action
  checks behind `strict = false` (`packages/protocol/src/chain.ts`). As built: `strict` in
  config.toml, false when absent, passed to the protocol as `Caller.strict`; a Caller without it
  (the gateway's, today) stays strict. Owner-only actions (`approve`, `rules update`) never relax;
  the rule intent's plan run appends to the rules doc's Log with `remember` instead.
- Push and pull share one core: both end with a per-task token. Push: a cloud host starts the
  vendor session and renews the claim. Pull: a bot's identity token claims through the gateway.
- Skills are served by the board: MCP tool `get_skill`, CLI `agent-board skill show`, or inlined,
  per the agent's `skills` setting. Phase skills are written into the phase prompts instead, so a
  phase needs no skill files; `{{skills}}` lists the task repo's own (such as `verify-<app>`).
- The owner can file requests over MCP (narrow the gateway's block on `main` for the owner).
