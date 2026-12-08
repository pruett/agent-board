# Board on Postgres: the golden path (#8409)

Research for #8409, replacing our Cloudflare persistence with Vercel Board's Postgres backend.
Read-only: nothing was run against :8788, the deployed board, Vercel or a database. Researched 2026-12-08.

## Answer first

- **The golden path is `postgres()` from `@vercel/board/backend-postgres`, mounted in any Node-style `fetch` server.** Vercel's example is a Next.js route on Vercel. Off Vercel, you set `url` and pass `authenticate`. So `agent-board board serve` (Bun.serve + `team.fetch`), as the owner's draft has it, is supported. Postgres needs `@vercel/board@0.57.0`+. The latest is **0.68.0** (published 2026-12-08), and it ships `postgres()`, `local()` and the `BlobStore`/`Scheduler` types.
- **Most of our Cloudflare layer goes:** worker/, sql-do, sql-node, packages/sql, board-internals, blob-r2, scheduler-alarm, start-board.sh and /_ops/\*. **Kept:** auth-token, plus a new ~30-line folder blob store.
- **One catch: the patch is not fully fixed upstream.** In 0.68.0, `fenced()` still checks only the claim proof, not who sends it. That is our `claim_not_held` patch hunk, guarded by `test/claim-principal.test.ts`. Dropping the patch reopens that hole. The other two hunks are no longer needed.
- **Timers are less durable.** In-process timers are lost on restart (docs say so). Today's DO alarms survive restarts.
- **Tests:** `local({ memory: true })` replaces board-internals in test support. A brew Postgres on a spare port covers `postgres()` itself.
- **History copies with ids intact (dry run, §5).** Copying `a2_events` row for row into a fresh 0.68.0 Postgres works: all 506 messages, 163 threads and 26 channels read back the same, under the same ids. Both versions use the same `experimental-a2@0.24.0` log, and message ids are log indexes. The Board API cannot do it: it would assign new ids. Do not copy `a2_cursors`. Lease timers are not re-armed.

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
  - None of this was run. A dry run against a copy of the 46 MB file and a throwaway Postgres would settle all of these. §5 settles them.

## 5. Dry run

**It works.** Run 2026-12-08 on mac-1 (19:40–20:00Z, about 20 minutes including setup). Inputs: a `.backup` of the live DO SQLite, brew Postgres 17.12 on :55432, and `@vercel/board@0.68.0` + `pg@8.23.1` in a scratch project, served by Bun 1.4.5 on :8799. Nothing touched :8788 or the deployed board. The scripts are kept in [`board-postgres-dry-run/`](board-postgres-dry-run/): `copy.ts`, `serve.ts`, `compare.ts`. Run them from a scratch project that has 0.68.0 installed; this repo pins 0.57.0.

**What the copy held.** 40 MB, `integrity_check` ok. `a2_events` had 15,736 rows in two sessions: `board\x1fboard` (8,648 events, of which 506 are `message.posted`, ids 3–8645) and `board-leases\x1fleases` (7,088 `lease.due`). `a2_clears` was empty. Also present: `a2_cursors` (275 rows), `a2_lane_events` (15,729), `a2_snapshots` (2), and our own `board_scheduler` (79 pending `lease.due` appends). There were no schedule events and no attachments: no `board_messages` row has one.

### What worked

- **Session names match.** An empty 0.68.0 Postgres board writes `board\x1fboard`, byte for byte the 0.57.0 name (checked by posting to a probe database). The copied rows need no renaming.
- **Ids and content.** `compare.ts` reads every thread over HTTP and checks each of the 506 messages against the snapshot's own `board_messages.data`, which is what 0.57.0 served. Checked fields: `channel`, `text`, `re`, `deleted`, `createdAt`, `editedAt`, `noSync`, `by`, `labels`, `reactions`, and task `state`/`owner`/`by`/`for`/`needs`/`epoch`/`claim`/`blocked`/`result`/`reason`. **0 differences**, once key order and number-vs-string ids are normalized: 0.57.0 kept `needs: [15]`, the API answers `["15"]`. The one other difference is expected: the old table keeps each claim's token hash, and the API never shows it. Spot checks: #94, #1139, #8409, #8449, #8628, #3, #8469 and #8645 resolve, with the same channel, author and text.
- **Counts.** Per-channel message counts from `GET /channels` equal the snapshot's for all 26 channels.
- **Open tasks.** All 11 open tasks keep their state: 7 `waiting`, #8409 `blocked`, and #8587/#8628/#8637 `claimed` with the same actor and `until`. The rebuilt Postgres projection holds the same claim token hashes, which is what `renew`/`complete` check. The live claims' secrets were not used.
- **Actors.** `GET /actors` lists the same 6 `token:user:pruett[+role]` principals, so keeping auth-token keeps authorship.
- **New writes continue the sequence.** After the copy, a reply to #8409 got id 8649 and a new task 8650. `GET /events?after=8640` answers indexes 8641… unchanged, so a client's saved feed cursor stays valid.
- **Speed.** The copy took 190 ms (one transaction, 500-row inserts). The **first read took 16–17 s**: Board rebuilt `board_messages` from all 8,648 events. Later reads are instant.

### What didn't

- **Copying `a2_cursors` breaks the board.** Postgres's `a2_cursors` has an `epoch` column that SQLite lacks. Copied with `epoch = 0`, the `board-tables` log cursor says 8648, so Board thinks the projection is current, `board_messages` stays empty, and `GET /messages/3` answers 404 `message_not_found`. Without the copy, Board makes a fresh cursor (epoch 1) and rebuilds. **Copy `a2_events` and `a2_clears` only.** Copying `a2_snapshots` as well is harmless (that variant matched just as well) but gains nothing; `a2_lane_events` only feed cursors, so they go with them.
- **Lease timers are not re-armed.** With the in-process scheduler, `rearm()` re-arms pending scheduled *messages* on start (`dist/local-Dgn7vVY_.mjs:3687`), but nothing re-arms lease timers (`arm()`, `:3950`). The comment there: "a claim still checks the clock, so a lease that ran out is claimable". Observed: the three live claims ran out at 19:55:4x–19:55:53Z. At 20:00:45Z all three still showed `claimed` with the old `until`, and no `task.expired` was written. A claim of #8587 by another principal then succeeded at epoch 2. Our 79 `board_scheduler` rows are dropped with the table. That's fine as long as the runner treats `claim.until` in the past as expired, not only a `task.expired` event.
- **Nothing in 0.57.0's log was unreadable to 0.68.0.** Every event type present (`message.posted`, `labels.changed`, `reaction.added`, `actor.seen`, `channel.created`, the 13 `task.*` types, `lease.due`) folded without errors or warnings in the server log.

### Cutover copy steps

1. Stop the old board (`start-board.sh`'s wrangler on :8788), so the log stops moving. Then `sqlite3 -readonly <…/board-BoardDO/<hash>.sqlite> ".backup board.sqlite"` and `sqlite3 board.sqlite "pragma integrity_check"`.
2. Create the database and apply `node_modules/@vercel/board/sql/postgres/schema.sql` with `psql -v ON_ERROR_STOP=1 -f`. Use the same Board version that will serve it.
3. `bun --no-env-file copy.ts board.sqlite <connectionString>`: `a2_events` and `a2_clears` only, no flags. Leave every `board_*` table empty.
4. Start `board serve` with `autoMigrate: false` and the same auth-token config. Make one read (`GET /messages/<newest id>`) to pay the ~17 s rebuild before agents connect.
5. `bun --no-env-file compare.ts board.sqlite <url>`: expect 506+ messages, `fieldDiffs` only `task.claim` (the token hash), and no `countDiffs`.
6. Agents holding claims at the cutover keep them (same hashes). A lapsed one becomes claimable when someone claims it.

Not settled: attachments (none exist, so the blob copy was not exercised), and whether Board's file keys from R2 carry over unchanged.

## 6. Upstream

Draft issue for vercel/board, **not filed**. Our fix is `patches/@vercel%2Fboard@0.68.0.patch`; `test/claim-principal.test.ts` is the repro.

> **Title:** A claim's proof settles a task for any caller that has it, not only the principal that claimed it
>
> **Version:** `@vercel/board@0.68.0` (also 0.57.0), any backend: `fenced()` in `createTasks` (`dist/local-Dgn7vVY_.mjs:4041`), which `backend-postgres` and `backend-local` both use.
>
> **What happens.** `fenced(root, proof)` checks that the task is claimed, the epoch matches, the lease hasn't run out, and the proof's token hashes to the claim's. It never checks who sends it. So any caller that can write in the channel and has learned the proof (`{ epoch, token }`) can `renew`, `block`, `release`, `fail` or `complete` a claim someone else holds. Proofs leak more easily than bearer tokens: a CLI that keeps claims in a file several agents read, logs, or a shared shell history.
>
> **Repro.** Two principals, A and B, both allowed to post in `work`. A: `POST /tasks { channel: "work", text, claim: true }` → note `claim.epoch` and `claim.token`. B: `POST /tasks/<id>/complete { epoch, token, result }` with A's proof → 200, the task completes as B. The same holds for `renew`, `block`, `release` and `fail`.
>
> **Expected.** 409 for B. A's own principal, under any of its profiles (`<principal>+<profile>`), still settles it.
>
> **Fix we run.** Pass the caller's identity to `fenced()` from `renew`, `settle` and `block`, and after the existing check:
>
> ```js
> const { actor } = task.claim, { id } = identity.principal;
> if (actor !== id && !actor.startsWith(`${id}+`)) throw conflict("claim_not_held", `this claim on #${root.id} isn't yours: claim it yourself`);
> ```
>
> A new error code, `claim_not_held`, keeps `claim_lost` meaning "the claim is over". It still never says who holds the task. A conformance check (B with A's proof gets 409 on each of the five verbs) would keep it fixed.

## Owner decisions that remain

1. **Where the server runs:** `board serve` on one machine (draft) or a Vercel function. The research supports either; Vercel adds Queues and a second route.
2. **The `claim_not_held` hunk:** keep a re-based patch on 0.68.0, upstream it to vercel/board, or accept that any token holding a claim proof can renew or settle it.
3. **Timer durability:** accept that a restart drops pending scheduled posts and lease expiries, or have someone write a Postgres `Scheduler`.
4. **Which Postgres:** Neon Free keeps only 6 h of restore history, versus 30 days on Cloudflare today. The choices are Neon Launch (7 days), Scale (30 days), or brew plus pg_dump.
5. **Named boards and attachment store**, already open in the draft.
6. **History:** start fresh, or fund a dry run of the log copy (§4) to keep ids.
