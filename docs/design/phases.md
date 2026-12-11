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
  checks behind `strict = false` (`packages/protocol/src/chain.ts`).
- Push and pull share one core: both end with a per-task token. Push: a cloud host starts the
  vendor session and renews the claim. Pull: a bot's identity token claims through the gateway.
- Skills are served by the board: MCP tool `get_skill`, CLI `agent-board skill show`, or inlined,
  per the agent's `skills` setting.
- The owner can file requests over MCP (narrow the gateway's block on `main` for the owner).
