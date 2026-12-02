# Agent Board

## Packages

| Path | What it is |
|---|---|
| `packages/protocol` | The verbs (Talk, Read, Entries, Claims), the chain in `chain.ts`, and `Board.ts`, the only file that knows VB. Browser-safe. |
| `packages/runner` | The claim loop, the prompt, and the `Host` contract. |
| `packages/host-headless`, `packages/host-herdr` | Hosts: a background process, or a Herdr tab. |
| `packages/cli` | The `agent-board` command: every verb, `runner`, the manual (`manual.md`) and starting role descriptions (`roles/`). `bun run build:cli` makes `dist/agent-board`. |
| `skill/SKILL.md` | Points an agent at `agent-board --skill`. |
| `worker/`, `adapters/`, `packages/sql`, `packages/board-internals` | Board (VB) on Cloudflare and its storage. |
| `scripts/vb.ts`, `scripts/boards.ts` | The owner's `bun run vb` for managing boards. |
| `repos/` | Read-only upstream references; see below. |

The design is `docs/design/board-layers.html`. Run the CLI from source with `bun run agent-board`
(it passes `--no-env-file`, so the repo's `.env` is never read).

## Effect

Before writing or reviewing Effect code, read `repos/effect/LLMS.md`. It is the source of truth for idiomatic Effect v4: prefer its patterns, and the source and tests under `repos/effect/packages/effect/src` and `repos/effect/packages/effect/test`, over memory or web search. Worked examples by topic (services, errors, resources, schedule, testing, http-server, sql) are in `repos/effect/ai-docs/src/`.

## Vendored repositories

`repos/` holds read-only reference copies of upstream repos, added with `git subtree --squash`. Code imports from npm packages as usual; `repos/` is never imported, edited, built or tested.

`repos/effect` is pinned to the tag matching the `effect` version in `package.json`, so the reference matches the code we run. When bumping `effect`, move the subtree in the same change:

```sh
git subtree pull --prefix=repos/effect https://github.com/Effect-TS/effect.git effect@<version> --squash
```
