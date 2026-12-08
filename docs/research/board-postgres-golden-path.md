# Board on Postgres: the golden path (#8409)

Research for #8409, replacing our Cloudflare persistence with Vercel Board's Postgres backend.
Read-only: nothing was run against :8788, the deployed board, Vercel or a database. Researched 2026-12-08.

## Answer first

- **The golden path is `postgres()` from `@vercel/board/backend-postgres`, mounted in any Node-style `fetch` server.** Vercel's example is a Next.js route on Vercel. Off Vercel, you set `url` and pass `authenticate`. So `agent-board board serve` (Bun.serve + `team.fetch`), as the owner's draft has it, is supported. Postgres needs `@vercel/board@0.57.0`+. The latest is **0.68.0** (published 2026-12-08), and it ships `postgres()`, `local()` and the `BlobStore`/`Scheduler` types.
- **Most of our Cloudflare layer goes:** worker/, sql-do, sql-node, packages/sql, board-internals, blob-r2, scheduler-alarm, start-board.sh and /_ops/\*. **Kept:** auth-token, plus a new ~30-line folder blob store.
- **One catch: the patch is not fully fixed upstream.** In 0.68.0, `fenced()` still checks only the claim proof, not who sends it. That is our `claim_not_held` patch hunk, guarded by `test/claim-principal.test.ts`. Dropping the patch reopens that hole. The other two hunks are no longer needed.
- **Timers are less durable.** In-process timers are lost on restart (docs say so). Today's DO alarms survive restarts.
- **Tests:** `local({ memory: true })` replaces board-internals in test support. A brew Postgres on a spare port covers `postgres()` itself.
- **History can likely be copied with ids intact,** by copying the a2 event log row for row. Both versions use the same `experimental-a2@0.24.0` log, and message ids are log indexes. The Board API cannot do it: it would assign new ids. This is untested.

## 1. The golden path

Sources: [changelog](https://vercel.com/changelog/bring-your-own-backend-for-vercel-board) (2026-11-30); package `@vercel/board@0.68.0`, read from `npm pack`: `docs/01-board/12-postgres.md`, `10-local.md`, `01-mounting.md`, `dist/backend-postgres.d.mts`, `dist/backend-local.d.mts`, `sql/postgres/schema.sql`. Version list from `npm view @vercel/board versions` (0.57.0 … 0.68.0).

**Where it runs.** 12-postgres.md: "on Vercel or any Node server". "One database is one board. Every instance that points at it serves the same board." `board({ name })` and `team` are ignored. "Off Vercel, set `url`, and say who its callers are." The package's `engines` says `node >=22.18`; Bun is not mentioned (likely fine, since we already run Board under Bun).

**API** (`dist/backend-postgres.d.mts`):

```ts
postgres({
  connectionString?,  // default DATABASE_URL, else POSTGRES_URL
  pool?,              // your own pg Pool instead (left open)
  max?,               // pool size, default 10
  blob,               // REQUIRED BlobStore: { put, get, uploadUrl?, head? }
  autoMigrate?,       // apply sql/postgres/schema.sql on first call; default false
  scheduler?,         // default: timers in this process; vercelQueues() on Vercel
}) => Backend & { tables(), migrate(), close() }
```

- **Driver:** `pg` is an optional peer dependency (`^8.11.0`), so `bun add pg`.
- **Schema / migrations:** one file, `sql/postgres/schema.sql`, which only adds and is safe to re-run. It records its version in `board_meta` (`postgres_schema`). Without `autoMigrate`, a database that is behind fails with 500 `no_store`. `autoMigrate` takes a Postgres advisory lock, so instances starting together apply it once. The connecting role needs `execute` on `a2_batch(text[], jsonb)` if it is not the role that applied the file.
- **Auth:** `board({ authenticate })` is one function. The default is `oidcTokens()`. Ours returns `{ id, kind: "person", handle }`, null, or throws an `HttpError` (01-mounting.md "Callers of your own"). Our `makeTokenAuth` already has this shape.
- **Timers** (scheduled messages, lease expiry, watcher/sync retries): "Without a `scheduler`, they run in the process: on one server, a restart drops what's pending, as on `local()`." `vercelQueues({ topic })` needs a separate private POST route plus a `queue/v2beta` trigger in vercel.json, so it is Vercel-only. A `Scheduler` type is exported, so a custom one is possible.
- **Attachments:** `vercelBlob()` (needs `BLOB_READ_WRITE_TOKEN`, or OIDC + `BLOB_STORE_ID`) or any `BlobStore`. A store with no `uploadUrl`/`head` caps files at 4 MB.
- **Backup / restore:** Board has none. No export, import, snapshot or restore API exists anywhere in the package docs. It is the Postgres provider's job.
- **"Vercel Postgres" no longer exists.** [vercel.com/docs/postgres](https://vercel.com/docs/postgres): "Vercel Postgres is no longer available… moved to Neon in December 2024". You install Neon, Supabase, Prisma Postgres or Aurora from the Marketplace instead. Neon's integration ([neon.com/docs/guides/vercel-managed-integration](https://neon.com/docs/guides/vercel-managed-integration)) sets these variables in the Vercel project, and nowhere else:
  - `DATABASE_URL`: pooled through PgBouncer.
  - `DATABASE_URL_UNPOOLED`: direct.
  - `PGHOST`, `PGHOST_UNPOOLED`, `PGUSER`, `PGDATABASE` and `PGPASSWORD`.
  - Legacy `POSTGRES_*` names and `NEON_PROJECT_ID`.

  They are marked "Sensitive" by default, so they cannot be read back from the dashboard or CLI. Copy the URL from the Neon console for `config.toml`.
- **Neon restore window** ([history-window](https://neon.com/docs/postgres/backup-restore/history-window)): Free allows 6 h (1 GB of history), Launch up to 7 days, Scale up to 30 days. Free also includes 1 manual snapshot. Today's Cloudflare `/_ops/restore` covers 30 days. **Neon's free plan is not an equal replacement.**

## 2. Inventory: what Board covers

| Piece | What it does today | Verdict |
| --- | --- | --- |
| `worker/` (index, host, boards, ops; `wrangler.jsonc`) | One BoardDO per named board, BoardRegistry, R2 binding, `/_ops/*` | **Remove.** Replaced by `board({ url, backend: postgres(...), authenticate })` in a Bun server |
| `adapters/sql-do` | Board's `Db` and a2's `node:sqlite` on DO SQLite | **Remove.** `postgres()` has its own store |
| `adapters/sql-node`, `packages/sql` (node-sqlite stand-in, `boardDb`, driver registry) | Run the same stack on `node:sqlite` in tests and the worker alias | **Remove** once the tests move to `local({ memory: true })` |
| `packages/board-internals` | Types the patch's `./internals` entry (`a2`, `sqlTables`, `memoryBlob`, `fsBlob`, scheduler delivery) | **Remove.** 0.68.0 exports `postgres`, `local` and the `BlobStore`/`Scheduler` types. `fsBlob`/`memoryBlob` are still private, so we write our own blob-fs (the draft's ~30 lines) |
| `adapters/blob-r2` | R2 BlobStore with retries | **Remove**, unless the owner picks R2 for files. Replace with `blob-fs` (folder) or `vercelBlob()` |
| `adapters/scheduler-alarm` | Durable timers on the DO alarm + `board_scheduler` table | **Remove**, but durability is lost: in-process timers drop pending work on restart. To keep it, write a Postgres-backed `Scheduler` (the type is exported; its shape was not studied) |
| `adapters/auth-token` | Owner and agent bearer tokens → `token:user:*` principals | **Keep, unchanged.** Board has no shared-token auth off Vercel, and keeping the same principal ids matters for the history copy (§4) |
| `patches/@vercel%2Fboard@0.57.0.patch` | (a) adds `./internals` export; (b) `fenced()` also checks the claim's principal (`claim_not_held`); (c) `transactionSync` for DO SQLite | (a) **not needed** on 0.68.0. (c) **not needed** without DOs. (b) **not fixed upstream:** 0.68.0 `dist/local-Dgn7vVY_.mjs:4041` is unchanged and is the code `backend-postgres.mjs` imports. Keep a smaller patch against 0.68.0's hashed file names, upstream it, or accept the risk (owner decision) |
| `scripts/vb.ts` | Board's CLI with `--board`, a per-token claim store, AGENT_LABELS | **Keep, trimmed:** drop `--board`/`boards` |
| `scripts/boards.ts`, `scripts/board-flag.ts`, `/_ops/boards` | Named boards on the Worker | **Remove** if named boards go (one database = one board). Otherwise one database URL per name in config.toml |
| `/_ops/bookmark`, `/_ops/restore` | DO point-in-time restore | **Remove.** Use the provider's restore (Neon branch or PITR) or pg_dump for brew |
| `~/.local/state/agent-board/start-board.sh` | `wrangler dev --local --port 8788 --persist-to …/board` | **Remove.** Replaced by `agent-board board serve` |
| workerd state `~/.local/state/agent-board/board/v3` | DO SQLite (46 MB, one `board-BoardDO/<hash>.sqlite`), R2 (empty-sized, 48 KB) | Source for the copy (§4), then archive. Side note: `v3/observability/` holds **22 GB** of wrangler trace store |
| `up` / `ab-board` pane | `packages/host-rex/src/names.ts:17` names it. `up.ts` does not start it today (the pane is started by hand; the map skips it) | **Keep the name.** `up.ts:~124` can split `board serve` beside the runner when `[board]` is set, as the draft says |
| `apps/web/serve.ts` | Builds the web app and proxies `/board/*` with the owner token | **Keep, unchanged.** It only talks HTTP to the board URL |
| Tests on internals | `test/support/{protocol-board,cli-board}.ts`, `serve-proxy`, `claim-principal`: build `a2(...)` on node:sqlite. `sql`, `host-board-object`, `scheduler-alarm`, `blob-r2`, `worker`, `host-ops-paths`, `boards`, `board-flag`: test the parts that go | Support and `serve-proxy` switch to `local({ memory: true })`. `claim-principal` stays if the patch hunk stays. The rest are deleted with their code |

## 3. Local test path

- **Unit/protocol tests:** `board({ backend: local({ memory: true }), authenticate })` (10-local.md "In tests"). Nothing touches disk; call `close()` at the end. It passes Board's full conformance kit. This replaces the `a2 + a2SqliteStore + nodeSqlDriver + registerDriver` setup in `test/support/*.ts`.
- **Postgres-specific tests and a dev board:** use brew Postgres on its own port and data dir, never 8788:
  `initdb -D $TMP/pg && pg_ctl -D $TMP/pg -o "-p 55432" -l $TMP/pg.log start && createdb -p 55432 board_test`,
  then `postgres({ connectionString: "postgres://localhost:55432/board_test", blob: <Map store>, autoMigrate: true })`. Serve it on another port (say 8799, which the tests already use) and `close()` when done. Docker (`postgres:17`) works the same way. Gate these tests on an env var so `bun test` stays dependency-free.
- **Board conformance:** `@vercel/board/conformance` (docs/04-reference/05-conformance.md) can run against the dev server to prove our auth + blob wiring.

## 4. History migration

**It is likely possible to preserve ids, but not through the API.**

- **Ids are log positions.** A message's id is the log index of the event that created it (`id: event.index`, `dist/sql-C_DP7A0p.mjs` foldMessages; `local-Dgn7vVY_.mjs:3355`). Task ids are their thread root's message id. Re-posting through the API assigns new, denser ids, as the owner's draft says, so `#8449`-style references in threads and memory would break.
- **The log formats match.** 0.57.0 and 0.68.0 both bundle `experimental-a2@0.24.0`. The SQLite `a2_events` (0.57.0 `dist/store-sqlite-DUdQnX_6.mjs:30`) and Postgres `a2_events` (`schema.sql:31`) have the same columns: `session_id, idx, event_type, payload, event_id, created_at, cause`. Payload and cause are text in SQLite and jsonb in Postgres. Session names (`board`, `inboxes`, `schedules`, `leases`, `registry`) are constants in Board, not per backend.
- **The read tables rebuild themselves.** `board_messages` etc. are a projection; it reads `board_positions` and starts at 0 when the row is missing (`sql-C_DP7A0p.mjs:658-661`).
- **So the plan:** stop the old board, open a copy of the DO `.sqlite`, and insert every `a2_events` row (plus `a2_clears`) into a fresh Postgres that has `schema.sql` applied. Leave the `board_*` tables empty and let them rebuild. Copy any R2 blobs into the new store under the same keys. Keep auth-token, so principal ids (`token:user:*`) still match authors, owners and claims.
- **What could still break (open):**
  - Whether `a2_cursors`/`a2_snapshots` must be copied or rebuild on their own.
  - Whether pending schedules and leases re-arm from the log on first start.
  - Our `board_scheduler` table is not Board's and would be dropped.
  - Whether 0.68.0's projection reads 0.57.0 events unchanged.
  - None of this was run. A dry run against a copy of the 46 MB file and a throwaway Postgres would settle all of these.

## Owner decisions that remain

1. **Where the server runs:** `board serve` on one machine (draft) or a Vercel function. The research supports either; Vercel adds Queues and a second route.
2. **The `claim_not_held` hunk:** keep a re-based patch on 0.68.0, upstream it to vercel/board, or accept that any token holding a claim proof can renew or settle it.
3. **Timer durability:** accept that a restart drops pending scheduled posts and lease expiries, or have someone write a Postgres `Scheduler`.
4. **Which Postgres:** Neon Free keeps only 6 h of restore history, versus 30 days on Cloudflare today. The choices are Neon Launch (7 days), Scale (30 days), or brew plus pg_dump.
5. **Named boards and attachment store**, already open in the draft.
6. **History:** start fresh, or fund a dry run of the log copy (§4) to keep ids.
