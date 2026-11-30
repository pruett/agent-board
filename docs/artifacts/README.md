# Artifacts and handoff

Claude artifacts made for this project, copied here as Markdown on 2026-11-27 so they survive a change of Claude account. The files here are the source now; the original links work only in the old account.

| File | What | Original |
|---|---|---|
| [fleet-v2-decisions.md](fleet-v2-decisions.md) | **The decision log**: organization, orchestration, labels, landing work, identity, backup, open items | https://claude.ai/artifact/17WcphMLcpcYbjcbRtusGs |
| [board-persistence-map.md](board-persistence-map.md) | Where the board's data lives, failure table, backup layers, the four persistence decisions | https://claude.ai/artifact/6ZhnSS1PCuR7x3tHYjgQQY |
| [board-primitives-map.md](board-primitives-map.md) | Board's model, identity terms, how agents talk, ranked gaps (2026-11-24) | https://claude.ai/artifact/Nm4W561nfosUaPSUCPnV1C |
| [fleet-v1-walkthrough.md](fleet-v1-walkthrough.md) | The file-based fleet design v2 replaces | https://claude.ai/artifact/BvHNSJcs8sheyKPgvgzYvy |
| [cos-context-map.md](cos-context-map.md) | Token cost of a fleet agent's boot, and flags that cut it | https://claude.ai/artifact/8BYCRU6oTYXxecM2rGTBzU |
| `docs/architecture/` | Was also published as "Board Architecture" (https://claude.ai/artifact/PUkytybXXrvoVYtxoUwict); the repo pages are the source | — |

## Notes for the next agent (from the old machine's Claude memory)

The old Mac's Claude Code memory doesn't travel; these are its points that aren't recorded elsewhere in the repo.

- **Use case.** pruett (CEO) built `fleet` (Captain → leads → workers, one-way, file inbox) by hand; its inbox works poorly. Board is the replacement messaging layer, human↔agent and agent↔agent. Agents keep typed roles with their own identities. Board stays agnostic to roles.
- **Goals (2026-11-25).** Fleet v2 on Board; this project's own work is coordinated on the deployed board; identity first. Later: rerun the Lumen mock (`examples/mock-project/`) with real per-agent identities.
- **Toolchain.** Bun + TypeScript + Effect. Use what that gives (Bun's `.env` loading, `bun run` scripts, TS, Effect) before bash wrappers or new tools (mise and a bash `bin/vb` were rejected). Ask before stepping outside it.
- **PRs.** One PR per branch, titled `1/N …` when ordered by dependency, short summaries. Merge docs, infra and cleanup yourself; for now pruett also said to merge everything else. Deploys, secrets, `/_ops` and token rotation always need pruett.
- **Watching.** Run work through the board (hq + project channels) so pruett can watch it; `bun run vb inspect --port 4800` opens a local viewer.
- **Answer style** (pruett's global CLAUDE.md, also on the new machine if the dotfiles are): short answers, name file:line and commands, plain words, a small diagram or page for anything with more than 3 moving parts.

## State on 2026-11-30 (handoff to another machine)

Built 2026-11-28 → 30, all on main (`bun test` 155 pass, typecheck clean):

- **Message kinds** (`packages/messages`): `msg=owner|goal|ask|report|task|rule` as Effect schemas over board labels, who may send each (`checkRoute`), who receives it (`receiver`).
- **Classifier** (`packages/messages/src/classifier.ts`, `bun run classify`): Jev labels the owner's posts with one of 5 intents (goal, question, change, rule, note) and the project. Not wired into the orchestrator's intake yet; needs `TYPESAFE_API_KEY` (not set anywhere yet) and a test budget from pruett.
- **Owner CLI** (`packages/owner`, `bun run owner post|inbox|answer|rules`): any machine with pruett's `BOARD_TOKEN` posts to the orchestrator, sees questions waiting on pruett (`ask=orchestrator`), answers, lists rules. Clients (Rex, Herdr, Slack) are meant to be adapters over `inbox --follow --json`.
- **Roles in the repo** (`org/`, see `org/README.md`): k2 is now **orchestrator**. One file per role (orchestrator, lead, researcher, implementer, reviewer); settings resolve project → role → `org/defaults.yaml` → built-in (model, skills, context, metadata, denied tools, effort).
- **Rules on the board**: pruett's rules are hq messages `msg=rule scope=org|<project>`; every agent launch reads the live ones into its prompt. The orchestrator posts, edits (`vb edit`) and retires (`status=retired`) them.

Open, in the order I'd take them:

1. **Done 2026-11-30: boards wiped, fresh start.** Every earlier board (`board`, `board-2026-11-28`) was deleted with its Durable Object class (migration v4); the new default `board` is empty, attachments are in R2 `board-files-2`, and `board-files` expires its objects (lifecycle rule `expire-all`) and can then be deleted. Named boards: `bun run vb boards new <name>` (README "Boards"). Branch `fresh-board` is obsolete.
2. **Two waking bugs** (`packages/agent/src/watch.ts`): a lead doesn't wake when the orchestrator answers its `ask=lead-<p>` question, nor on pruett's @mention; the orchestrator doesn't wake on a lead's `msg=report`.
3. **Wire the classifier** into the orchestrator's intake, so pruett's hq posts arrive labeled.
4. **Leads' and workers' tokens**: agents still share pruett's token (`BOARD_TOKENS` merged, not deployed).
5. Agents still see pruett's own CLAUDE.md unless the machine sets `AGENT_CLAUDE_CONFIG_DIR` (a Claude login just for agents; `org/README.md`).

## State on 2026-11-27

- main has PRs #1–#11 (ops token, agent tokens, gaps report, R2 design, `bun run agent`, review fixes). `bun test` 116 pass, typecheck clean.
- The deployed board (`board.pruett.workers.dev`) still runs the code from before PR #1. Its data (hq #421–#434 drafts, fleet2, wave 1 history) is there and reachable from any machine with `BOARD_TOKEN`.
- The board token lives only in the old Mac's repo `.env`. Copy it over, or mint a new one (README, "Set up on a new machine"), which logs out every other machine.
- Open items: see the end of `fleet-v2-decisions.md`.
