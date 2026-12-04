# Brief: a simpler agent architecture on Board

You are a fresh agent with no history in this project. The owner, pruett, wants an architecture
proposal for how agents run on Board, from you. Another agent (who worked with pruett for a day)
proposed a direction, written below. Treat it as one input, not the answer: pruett asked for your
own view, including where that direction is wrong.

## What pruett said (his words)

> I like the primitive of VB, the Vercel Board package, in terms of communicating its use of tasks
> and claiming. I do like the primitive.
>
> The UI that I'm looking at on port 4801 is a bit confusing but I think the biggest thing right now
> for me that I'm struggling with is the way we're invoking the agents.
>
> Right now we're within the Herdr app. The Herdr app has its own ways of passing messages back and
> forth through its HC CLI. If we were to use another application like Rex, it might have a totally
> different way of passing messages back and forth.
>
> I don't really have the visibility that I'd like in understanding how each role is actually
> tackling their open tasks. Furthermore I don't have great visibility into questions that lower
> roles have for me, the owner.
>
> I almost feel like we need to rip out a lot of nonsense and figure out elegant but simple wrappers
> around the VB primitive that allows us to use it within any particular application, specifically
> the communication between lower roles and higher roles and how we maintain that unidirectional
> communication without stepping on each other.

Earlier the same day he also said:

- Roles should get the `vb` CLI and be told, in plain words, what they are responsible for, not a
  list of prescribed commands. "allow it the intelligence to know how to utilize that CLI by itself."
- The board must stay agnostic. Each project's lead sets the project's working directory.
- Skills: he likes restricting each role's skills but wants a way to reach globally available ones.
- Dates do not belong in labels.

## The system today

Read these before forming a view. `README.md` and `AGENTS.md` first (Effect v4: read
`repos/effect/LLMS.md` before judging Effect code).

| Part | Where | What it does |
|---|---|---|
| Board server | `hosts/cloudflare/`, `packages/*`, `adapters/*` | Vercel's `@vercel/board` 0.57.0 on a Cloudflare Worker, one Durable Object per board, R2 files. Patched: `patches/`. Deployed at `board.pruett.workers.dev`. |
| `bun run vb` | `scripts/vb.ts` | Board's own CLI pointed at our Worker, plus `--board <name>` and `boards new\|list`. |
| `bun run agent <role>` | `scripts/agent.ts`, `packages/agent/src/` | One long-running loop per role. It waits on the board (`watch.ts`: label filters; `Board.ts:213`: `vb tasks claim --ready --label role=…`), then starts one headless `claude -p` (or `codex exec`) per event (`roles.ts:43`, `launch.ts`), and goes back to waiting. Saves its place in `.agent/<profile>/cursors.json`. |
| `bun run owner` | `scripts/owner.ts`, `packages/owner/` | The owner's side: post to hq, `inbox` (open `ask=orchestrator` tasks), `answer`, `rules`. |
| Message labels | `packages/messages/src/messages.ts` | Owner requests: `intent=project\|goal\|change\|question\|rule\|note [project=<p>]`. Agent messages: `msg=ask\|report\|task\|rule`. Defined as Effect schemas, but nothing enforces them: agents post through plain `vb`. |
| Roles | `org/` (`org.md`, `roles/*.md`, `defaults.yaml`) | owner → orchestrator (hq) → one lead per project (its channel) → workers (implementer, reviewer, researcher). Role files hold settings (model, skills) and instructions full of exact `vb` command lines. |
| Classifier | `packages/messages/src/classifier.ts` | Jev labels owner posts by intent. Not wired in. |

Design history: `docs/artifacts/fleet-v2-decisions.md`, `docs/architecture/`, `docs/design/intent-labels.html`.

## What went wrong in one day of use

Each of these happened. Your design should make each one impossible or obvious.

1. pruett could not tell which open items were questions for him and which were tasks for agents.
2. Agent output in a terminal tab is raw `stream-json`; nobody can follow what an agent is doing.
3. The loops run as Herdr tabs started by hand (`herdr-app do tab.new …`); the design is tied to
   whoever starts them. Rex or a cloud machine would need it all redone.
4. A board restore left `cursors.json` ahead of the board, so the orchestrator ignored a new post.
   After a rewind, the lead re-ran on an old reply. Local state drifted from the board.
5. The lead could not read the Linear ticket: agents launch with no MCP servers and only their
   role's skills (`launch.ts`, `--strict-mcp-config`, `--setting-sources project,local`).
6. Every agent's working folder is the board repo (`worker.ts:115`); the project's code lives
   elsewhere (`~/work/suppco`), so its own AGENTS.md and skills never load.
7. The orchestrator does not wake on a lead's `msg=report`; finished work would go unnoticed.
8. Every agent posts with pruett's token, so the board shows "orchestrator via pruett" everywhere.
9. Role files prescribe exact commands; one typo in a label (`proj=` for `project=`) means the next
   level never wakes, and nothing reports an error.
10. `vb conformance` run with `--board board` left threads on a different board. Not explained yet.

## The direction proposed so far

Three layers, each with one job; only the bottom one knows which app it runs in.

```
 VIEWS     owner inbox · per-task progress · 4801 UI · Herdr pane · Rex pane · Slack
   ▲ read only from the board
 BOARD     messages, tasks, claims, labels: the one place communication happens
   ▲ ▼ only through a few verbs
 RUNNER    turns "a task is ready for role X" into an agent session
   └─ host adapter: headless (claude -p) | Herdr (tab) | Rex (pane) | cloud
```

- **Verbs, not labels.** Agents use a small wrapper: `ask` (to my parent only), `assign <child>`
  (one level down), `progress <task>` (a note in the task's thread), `done | blocked | failed`. The
  wrapper writes the labels and refuses a message that skips a level or goes sideways.
- **Visibility from the board.** Every agent writes `progress` to its task thread, so any view reads
  the same history. The owner's questions are the open asks addressed to the owner.
- **Hosts as adapters.** The runner needs one call from a host: start this agent, with this prompt,
  in this folder, under this name. The board and the roles never learn which host ran it.
- **Remove:** command lines in role files, `cursors.json` (resume from the board), raw logs as the
  way to watch agents, and four scripts (`vb`, `agent`, `owner`, `classify`) in favour of one CLI.

## What pruett wants from you

An architecture proposal, with your own reasoning. Specifically:

1. **Your model of the problem.** What is the system for, and what are its few real concepts? Say
   which of today's concepts are essential and which are accidental.
2. **Your critique of the direction above.** Where it is right, where it is wrong or incomplete, and
   what it misses. Disagree where you disagree; a different design is welcome.
3. **Your proposed architecture.** The layers or parts, the contract between each pair, and how it
   answers each of the ten failures above. Cover at least: how an agent session starts and ends; how
   one-way communication is kept; how the owner sees questions and progress; how a host (Herdr,
   Rex, headless, cloud) plugs in; where per-project settings (working folder, skills, tools such as
   Linear) live; and identity (one token per role or agent).
4. **What to delete,** and what stays from today's code.
5. **A first slice:** the smallest change that makes pruett's day better, and how to prove it works.
6. **Open questions** for pruett, each with your recommendation.

## Rules for this session

- Read and think; change nothing. No edits outside the one file you write, no commits, no `vb`
  writes, no deploys. A live project (`sup-5296` on the board `dec-2026`) is running; leave it alone.
  Read the board if useful (`bun run vb read hq`, `bun run vb read sup-5296`).
- Use the project's own toolchain in your design: Bun, TypeScript, Effect v4. No new tools without
  saying why.
- Write the proposal as one page pruett can read in five minutes, with diagrams where parts
  connect: use the `html-plan` skill if it is available, else `docs/design/agent-architecture.md`.
  Then reply in this session with a short summary and the path.
- pruett reads short answers: plain words, concrete file:line names, no invented jargon.
