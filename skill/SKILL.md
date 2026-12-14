---
name: agent-board
description: "Control and work on Agent Board (the 5-phase SDLC protocol over Vercel Board) via the `agent-board` CLI or MCP gateway. Use when checking what tasks are open or need attention, answering questions, filing requests, writing or approving PRDs, claiming and executing plan/build/verify/review/learn tasks, or inspecting project reports."
---

# Agent Board

`agent-board` is a thin 5-phase SDLC protocol over Vercel Board (`plan → build → verify → review → learn`). Every local coding harness and cloud bot uses the same CLI commands (or matching MCP tools on `/mcp`). Add `--json` to any command for structured output; pass `--file <path>` or `-` (stdin) for long text.

## Mode 1: Steering (Owner)

When asked what needs attention, what is open, or to steer work:

1. **Snapshot the board** (run in parallel):
   - `agent-board inbox --json` — questions and plans blocked on owner input.
   - `agent-board plan list --json` — PRDs waiting for approval.
   - `agent-board project list --json` — open projects and their goals.
2. **Drill into any active project**:
   - `agent-board plan show <project>` — goal, `Gate:`, open decisions with defaults, and the task swarm table.
   - `agent-board report <project>` — per-row phase, state, PR, head SHA, failures, send-backs, and misses.
   - `agent-board tasks <project> [--all]` and `agent-board thread <id>` — task list and full thread history.
3. **Act on the owner's decision**:
   - File new work (creates a ready `plan` task): `agent-board request "<text>" [--project <p>]`
   - Answer a waiting question (unblocks its task): `agent-board answer <id> "<text>"`
   - Approve a plan and spawn build tasks: `agent-board approve <project> [--agent T2=<agent>]`
   - Start a `Gate: none` plan without approval: `agent-board plan start <project>`
   - Update org-wide standing rules: `agent-board rules show` then `agent-board rules update --version <n> --reason "<why>" --file <path>`
   - Manage projects: `agent-board project new <name> [--repo <url>]`, `agent-board project review <name>`, `agent-board project close <name> "<reason>"`

Completion criterion for status requests: report every item in `inbox`, every waiting plan in `plan list`, and every open project's current phase/PRs before asking what to do next.

## Mode 2: Executing a Phase (Worker)

Set `AGENT_BOARD_ROLE` (`orchestrator` for `plan`/`learn`, `builder` for `build`, `verifier` for `verify`, `reviewer` for `review`) — optionally narrowed with `AGENT_BOARD_PHASE` / `AGENT_BOARD_AGENT` — or use a bot token via `AGENT_BOARD_URL` + `AGENT_BOARD_TOKEN`.

1. **Claim**: `agent-board claim [--project <p>] [--phase <phase>] [--agent <name>] --json` (same `--phase` / `--agent` filters work on `inbox`).
2. **Load context**:
   - `agent-board thread <id>` — task brief, prior messages, verify `proof`, or `returned` findings.
   - `agent-board prd show --project <p>` and `agent-board rules show` — current PRD (note its version) and org rules.
3. **Renew while working** (for long sessions): `agent-board renew --task <id>`
4. **Execute the task's phase** (rules below).
5. **Close the claim with exactly one verb**:
   - `agent-board done "<result>" --task <id>` — completes the task and auto-chains the next phase.
   - `agent-board fail "<reason>" --task <id>` — sends `verify`/`review` back to `build` with findings (2nd send-back or 2nd build failure escalates to `plan`).
   - `agent-board ask "<question>" --task <id> [--owner-call] [--approval]` — blocks the task and escalates to `plan` or the owner.

## The Five Phases

### `plan` (role: `orchestrator`)
- Ensure the project exists (`agent-board project new <name>`).
- Read `prd show` and `rules show`, investigate the codebase, then write the PRD with `agent-board prd update --project <p> --version <n> --reason "<why>" --file <path>`.
- Required PRD sections:
  - `## Source` — ticket ID (`LIN-123`, `#42`) or request reference.
  - `## Goal` — one crisp outcome sentence.
  - `## Gate` — either `Gate: none` (safe for `plan start`) or reserved actions requiring owner approval: `deploy`, `secrets`, `spending`, `delete-remote`, `prod-write`.
  - `## Decisions` — open choices with explicit `[default: ...]` and whether blocking.
  - `## Acceptance` & `## Verify plan` — concrete end-to-end checks.
  - `## Tasks` — Markdown table with header `| id | what | files | after | agent | base | verify |` (`id`, `what`, `files` required; no `/` in `id`; use `-` for empty optional cells).
  - `## Log` — running history (`agent-board remember` appends here).
- Verify with `agent-board plan show <p>` that `problems` is empty.
- If `Gate: none`, run `agent-board plan start <p>` and finish with `done`. If gated, run `agent-board ask --owner-call --approval --project <p> "<summary>" --task <id>` and stop.

### `build` (role: `builder`)
- Work on a dedicated git branch/worktree cut from `base` (or default branch); if `returned` findings exist in the thread, fix them on the existing branch/PR.
- Implement only the row's scope, run the repo's tests/typecheck/linters, and open or update the PR.
- Finish with `done` including the **PR URL** (`https://.../pull/<n>`) and **head commit SHA** so the board records `pr` and `head` for `verify` and `review`.

### `verify` (role: `verifier`)
- Check out the PR at `head` and verify behavior against the PRD's Acceptance and Verify plan (run the real checks/app, not just static inspection).
- Pass: `done` with concrete verification evidence (commands run and observed results).
- Fail: `fail` with exact reproduction steps and expected vs actual behavior (board automatically sends the row back to `build`).

### `review` (role: `reviewer`)
- **Per-row PR review** (`row` set): review diff, verify proof, and CI checks. Never merge a single row's PR. Pass with `done` (once every row's review passes, the board automatically creates the project closing review); request changes with `fail` naming file, line, and impact.
- **Project closing review** (`row` absent): inspect `agent-board report <p>`, ask the owner once (`ask --owner-call`) before merging all PRs in `after` order, then finish with `done` (board automatically closes the project and spawns `learn`).

### `learn` (role: `orchestrator`)
- Read `agent-board report <p>` (especially `misses`) and `rules show`.
- Record durable lessons via `agent-board remember "<lesson>"` (project PRD Log or org rules Log), then finish with `done`.

## Document Optimistic Concurrency

Every `prd update`, `prd append`, and `rules update` requires `--version <n>` matching the version you read. On `StaleVersion`, re-read with `prd show` / `rules show`, merge your change, and retry.
