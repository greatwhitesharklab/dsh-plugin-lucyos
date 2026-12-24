# Switch plan: production session persistence SQLite → PostgreSQL

English | [中文](switch-sqlite-to-postgres.zh.md)

> This document is the switch plan and operations record for moving session
> persistence from SQLite to PostgreSQL. **The persistence switch on a live
> DSH profile is executed by its operator in a maintenance window; no code
> change flips a running profile by itself.** Restart and rollback likewise
> require a human sign-off (automated executors hold no restart permission).

## 0. Verified preconditions (proven by the integration test, not assumptions)

- Mounting is isomorphic to production: under a temporary DSH_HOME/profile,
  `cordis.patch.yml` disables the default provider and `insert`s this package;
  a real DSH loader loads successfully and sessions/events/inheritance markers
  persist end to end and reopen across processes (see README "Real-DSH
  integration" and `test/integration/dsh-loader.test.js`).
- This package's `Config` implements Standard Schema as the loader requires
  (an earlier plain-function export threw a TypeError at load time).
- `apply` fails fast on an unreachable PG: if the connection fails, the process
  refuses to start. This is mount-time protection and also the rollback signal
  during the switch.
- `ctx.sessionQuery` needs no replacement: `dsh-session-query-sqlite` does not
  read the persistence layer directly; it derives its FTS index through
  `ctx.sessionPersistence` (`list()` + `readColdSessionLog`); after the PG
  switch it keeps working, at the cost of an index that grows with history
  (see risk 5).
- A typical existing DSH web profile wiring
  (`~/.dsh/profiles/web/cordis.patch.yml`): disable
  `session-persistence-jsonl` + insert `session-persistence-sqlite`
  (root = `dshHomePath('sessions')`); SQLite first-open auto-imports legacy
  JSONL.

## 1. History migration (the SQLite→PG importer)

History migration uses an out-of-band SQLite→PG importer (operations manual
in §7; the tool itself is not part of this package): run `--apply` once
inside the switch window; the
legacy session facts (sessions/segments/events, fork inherited prefixes
physically copied) enter PG completely; seq continuity is verified per session
before import; sessions with gaps / bad headers / cold archives are excluded
whole-session fail-closed and left on a list. Derived tables (FTS/projections
etc.) are not carried over; after the provider switch the seam rebuilds them
automatically. Still unimplemented:

- JSONL sources (`.jsonl.zstd`) cannot be imported yet — if a library is still
  in the JSONL era, run a first-open import through the SQLite provider first,
  then follow this procedure;
- when the source library has cold archived segments (`cold_segments` non-empty,
  codec 254), the importer refuses the corresponding sessions (§7 precheck);
- the import is not an incremental sync: one full pass inside the stop-write
  window; source events arriving after the window never reach PG.

## 2. Switch steps (execute in order; §3 is the stop-write window)

| # | Step | Can be done outside the stop-write window |
|---|---|---|
| 1 | PG-side preparation: create the database and role (the `dsh_session` schema is migrated automatically by the provider on first mount); password via `.pgpass`/`PGPASSWORD`, **never in the profile file** | ✅ |
| 2 | Install the package: `npm install @greatwhitesharklab/lucyos-session-persistence-postgres` into the profile (`~/.dsh/profiles/web`) or vendor it into the profile's `node_modules`; `pg` comes with it and no manual subpackage copy or `pg` symlink is needed (the four `@deepseek-ai/*` are peers supplied by the host profile) | ✅ |
| 3 | Mount precheck: in a temporary DSH_HOME run the isolated install integration test once (`test/integration/dsh-loader.test.js`) with the same patch rows (`@greatwhitesharklab/lucyos-session-persistence-postgres`, `.../query`), PG pointed at the production server's **rehearsal database**, confirming loader load + schema migration succeed | ✅ |
| 4 | **Importer rehearsal** (§7): dry-run to see the gap/codec report → `--apply --limit` sampling against the rehearsal database → provider round-trip spot checks | ✅ |
| 5 | Backup: cold copy `~/.dsh/sessions/` (SQLite `.segments/` + legacy `.jsonl.zstd`) | can also be the first step inside the window |
| 6 | **Stop-write window opens**: stop the web service and all headless/sdk processes (`pgrep dsh` confirms empty); a normal exit completes the final `session/disposed` drain | ❌ |
| 7 | **Formal import** (§7): full `--apply` + exit-code/report check (the exclusion list must be empty or known) | ❌ |
| 8 | Edit `cordis.patch.yml` (rows appear in pairs, isomorphic to the previous switch): keep the original ids/config/SQLite-disable state, `- id: session-persistence-sqlite` + `disabled: true`; `- insert: session-persistence-postgres` with `name` set to `@greatwhitesharklab/lucyos-session-persistence-postgres` (`connectionString: !!js process.env...` or a passwordless URL + `schema: dsh_session`); for PG-native search also insert the query row `name: @greatwhitesharklab/lucyos-session-persistence-postgres/query` (`inject: [sessions, sessionProjections]`) and disable `session-query-sqlite`. **The live profile edit itself is an operator action**, performed inside the maintenance window | ❌ |
| 9 | Restart web (the loader assembles at startup; an unreachable PG fails directly at startup → go to §4 rollback) | ❌ |
| 10 | Verify: send a test session → PG `pgsp_session.pgsp_event` has rows with contiguous seq; the UI list/search shows the new session and the **imported old sessions** (§7.5 spot-check resume) | end of window |
| 11 | **Stop-write window closes**; one business day of production observation (watch the PG background error logs and `dsh-web.log`) | — |
| 12 | Rollback plan in §4, available any time during observation | — |

Connection string recommendation: `postgres://user@host:5432/db` (no password) + `.pgpass`/`PGPASSWORD`, or the harness environment variable
`DSH_PG_PROTO_CONNECTION_STRING`.

## 3. The stop-write window

- **Scope**: every DSH process on this machine rooted at this root (web service + headless/sdk tasks).
- **Length**: patch edit + one restart + §2.8 verification, on the order of
  minutes; if verification fails, roll back on the spot.
- **Why it is required**: running processes hold the SQLite write lease and
  in-memory session state; replacing the provider via HMR at runtime makes the
  old writers fail loudly (seam-contract behavior, no re-adoption). The backend
  switch must happen in a state where no process holds any session.

## 4. Rollback

1. Restore the SQLite pair of entries in `cordis.patch.yml` (or revert the
   whole file from backup);
2. Restart web; SQLite data was never touched by the PG phase, old sessions
   visible as before;
3. Events produced in PG during observation are not migrated back (no
   importer); archive them with `pg_dump` if they must be kept;
4. The rollback itself needs no stop-write window (the PG side holds only an
   observation period of writes at that point).

## 5. Risk table (walk through item by item at sign-off)

| # | Risk | Status / mitigation |
|---|---|---|
| 1 | History invisible | §1; the only hard gap; whether it is acceptable must be decided by a human |
| 2 | PG single point: unreachable → DSH refuses to start (fail-fast) | Requires PG-side HA and scheduled `pg_dump` backups; the DSH process does not retry or degrade to memory |
| 3 | Missing schema upgrade chain | The `pgsp_meta` version gate only refuses, never migrates; if a DSH upgrade carries session-format migrations, this package must evolve in lockstep (the upstream SQLite migrations have no counterpart here) |
| 4 | Single-writer semantics | Each provider holds one shared lock-keeper connection carrying the Postgres advisory locks of all write handles (no longer one exclusive connection per handle); after a crash the connection closes and the stale row is adopted by the next write-open; no TTL lease — **only one DSH deployment may write the same database at a time** |
| 5 | Search index derivation cost | `session-query-sqlite` rebuilds its index through the seam; production already runs disk-backed storage + index built on first search + the 120 s timeout, and the larger the history the slower the first search |
| 6 | Cold archive/compaction missing | Size only grows, no `VACUUM` equivalent; a manual maintenance window is needed (separate card) |
| 7 | Tombstone (crash after create before materialize) | The leftover row reserves the id and needs a manual DELETE; low probability (single INSERT transaction) but no automatic GC |
| 8 | Credential handling | Connection strings never in the profile file; `.pgpass`/env; error messages are already credential-free sanitized |
| 9 | Concurrent multi-build | The version gate refuses builds with differing schemas sharing one database; no coordination mechanism |

## 6. Explicitly out of scope

- This document describes the procedure only; executing it (editing a live
  profile, restarts) is the operator's call in the maintenance window, and the
  repository automates none of it;
- no production cold-archive / full-text-search implementation (tracked as
  separate work);
- no upstream DSH changes.

## 7. Importer operations manual (machine-level commands)

Tool: an out-of-band SQLite→PG importer (not shipped in this package; the
commands below record its original invocation name
`scripts/migrate-sqlite-to-pg.mjs`). It depends on the Node built-in
`node:sqlite` + the `pg` package (installed with this package).
Exit codes: 0 clean; 1 exclusions/anomalies/failures (list printed); 2 usage or
configuration error.

### 7.1 Precheck (source-library health gate; one dry-run reports all)

- header versions must all be 4 (the SESSION_FORMAT_VERSION of the current
  DSH 0.3.0-rc.2);
- `cold_segments` must be empty and events free of codec 254/255 — the dry-run
  codec line reads directly; when cold > 0 the corresponding sessions are
  refused at the apply stage (fail-closed); handle cold archives first or
  accept the loss;
- the exclusion list (seq gaps/duplicates, bad headers, missing header
  segments) must be empty; if not, adjudicate session by session by hand — the
  importer excludes whole sessions, **never writes with gaps**.

### 7.2 Credentials (never in command-line history, never in profile files)

an env file with keys `PGHOST PGPORT PGUSER PGPASSWORD
PGDATABASE PGSCHEMA` (`#` comments, quotes allowed). Resolution priority:
`--to` > env file > process `PG*` environment variables. All output shows only
the sanitized `user@host:port/database` form; passwords and event bodies are
never printed.

### 7.3 dry-run (the default action, read-only)

```bash
node scripts/migrate-sqlite-to-pg.mjs
```

Reads a one-shot point-in-time snapshot (reads a `serialize`d copy, safe even
while the source database keeps serving); `--no-snapshot` skips the snapshot and
connects read-only. Measured sample (a production-size database):

```
sqlite: sessions=1448 segments=1448 events=591820
codec: json=419351 zstd=172469 cold=0 unreadable=0 other=0
header 版本: 4x1448
目标: <app-user>@<pg-host>:5432/dsh_sessions schema=dsh_session env-file=…
会话: 1448；可导入事件: 591820
dry-run：未写入任何库。确认后加 --apply 执行。
```

### 7.4 apply (inside the stop-write window; idempotent, rerunnable)

```bash
node scripts/migrate-sqlite-to-pg.mjs --apply
```

One PG transaction per session (failure rolls back the whole session, continues
with the next); reruns decide from the in-database `next_seq`: equal → already
(0 new), smaller → resume the remaining events from the breakpoint, larger /
tombstone → anomaly list. After an interruption **rerunning the same command
resumes** — no partially committed sessions exist. Rehearsal knobs:
`--limit N` (first N by ascending session_id), `--session <id>` (repeatable),
`--verbose`.

**NUL (`\u0000`) semantics (corrected after an early rehearsal failure)**:
real tool output carries U+0000, and PostgreSQL's jsonb parser refuses that
escape (the root cause of 1425 of 1460 sessions failing in that rehearsal).
`pgsp_event.payload` and `pgsp_session.header` now store
**JSON text** (`JSON.stringify`; `\u0000` lands losslessly as escaped text,
restored by `JSON.parse` on read); `schema_version` is bumped to 2.

**When PG already holds old-shape data (schema_version=1, e.g. 35 sessions
left over from an earlier rehearsal) — wipe and reimport (recommended, one
uniform encoding)**:

```bash
psql -h <pg-host> -U <app-user> -d dsh_sessions \
  -c 'DROP SCHEMA IF EXISTS dsh_session CASCADE;'
node scripts/migrate-sqlite-to-pg.mjs --apply        # rebuild schema(v2) + full import
```

An old-version database that is not wiped is refused outright by the version
gate (fail-fast); mixed old/new shapes cannot happen. Resuming an interrupted
run against a same-version database needs no wipe — rerun `--apply`.

### 7.5 Post-import verification (run against PG)

```sql
-- Row-count reconciliation (should equal the source sessions / events totals; fork prefixes physically copied)
SELECT count(*) FROM dsh_session.pgsp_session;
SELECT count(*) FROM dsh_session.pgsp_event;
-- Per-session seq continuity: a returned row = a gap, adjudicate by hand
SELECT e.session_id, e.seq FROM dsh_session.pgsp_event e
WHERE e.seq > 0
  AND NOT EXISTS (SELECT 1 FROM dsh_session.pgsp_event x
                  WHERE x.session_id = e.session_id AND x.seq = e.seq - 1);
```

The final adjudication is a provider round-trip: mount
`PostgresSessionPersistence` directly on the imported database for `list` /
`stat` / `open read` (the same recipe the integration test uses), or send a
real session against the rehearsal database and spot-check in the UI that old
sessions are visible and resumable.

### 7.6 Orchestration with the switch window

See the §2 table: dry-run and rehearsal (§2.4) repeat outside the window; the
full `--apply` runs inside the stop-write window, before the patch edit
(§2.7). The import is not an incremental sync — source events arriving after
the window never reach PG, so apply is the last data step inside the window,
immediately followed by the patch switch + restart.

### 7.7 Boundary

- Derived tables (FTS/projections) are not carried over; after the provider
  switch the seam rebuilds them automatically; `cold_segments` archive files
  are not carried over;
- the source database stays read-only throughout (snapshot in the system temp
  directory, deleted after the run); nothing outside the live `dsh_sessions`
  database is written;
- the live switch is decided by humans (deploy/rollback); this document only
  captures the implementation and rehearsal procedure.
