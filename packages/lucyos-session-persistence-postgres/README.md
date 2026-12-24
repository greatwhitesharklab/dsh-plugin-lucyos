# @greatwhitesharklab/lucyos-session-persistence-postgres

English | [中文](README.zh.md)

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

> A PostgreSQL backend for the DeepSeek Harness session-persistence seam
> (`ctx.sessionPersistence`) and a PG-native `ctx.sessionQuery` full-text
> backend (`./query` subpath) — an independent npm package that can also be
> mounted as a dependency of a larger harness bundle.

## Summary

This package stores DeepSeek Harness session event logs in PostgreSQL and
serves session search from the same database. It implements the upstream
persistence service contract directly: sessions are rows in a PostgreSQL
schema, every append commits transactionally, `flush` is the durability
barrier, and one writer per session is enforced across processes with
Postgres advisory locks. The `./query` subpath adds a PG-native full-text
search engine behind the same `ctx.sessionQuery` API, so a deployment can
move both storage and search to PostgreSQL without modifying or forking any
official package. The package is verified against a live PostgreSQL by its
own contract suites (116 tests) and, optionally, inside a real DSH process by
an isolated integration suite.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount the provider to make sessions durable in PostgreSQL; mount the query
entry to run full-text session search PG-natively. Both entries read their
PostgreSQL connection from plugin config; nothing in the package ever touches
a running profile by itself — mounting is a deliberate operator step.

### When to choose it

Choose this provider when session storage should live in a real database
server: cross-process single-writer enforcement, transactional durability,
operational tooling (`psql`, backups, monitoring), and enough scale that
file-per-session storage stops being comfortable. Choose the `./query`
backend together with it when the official SQLite search becomes the
bottleneck (its first search after a persistence migration rebuilds the whole
corpus serially) or when search state should live next to the sessions. A
persistence-only mount is valid on its own; the official SQLite query backend
keeps working on top of this provider by deriving its index through the
persistence seam, at the cost of that rebuild.

### Minimal configuration

Disable the default persistence provider in your profile patch or `--patch`
overlay and insert this package. Disable the official search row and insert
the `./query` entry when you want PG-native search:

```yaml
- id: session-persistence-jsonl
  disabled: true
- id: session-persistence-sqlite      # only if a SQLite row is mounted
  disabled: true

- insert:
    - id: session-persistence-postgres
      name: '@greatwhitesharklab/lucyos-session-persistence-postgres'
      config:
        connectionString: 'postgres://app-user@db-host:5432/dsh_sessions'
        schema: dsh_session

    # optional: PG-native full-text session search
    - id: session-query-postgres
      name: '@greatwhitesharklab/lucyos-session-persistence-postgres/query'
      inject: [sessions, sessionProjections]
      config:
        connectionString: 'postgres://app-user@db-host:5432/dsh_sessions'
        schema: dsh_session
        poolMax: 4
```

The query row **must** carry `inject: [sessions, sessionProjections]` — a
function-plugin row does not inherit the class's `static inject`, and without
it the loader rejects the engine's internal corpus access. The query row must
also be mounted in the same composition as the provider row: the engine takes
its listing and cold reads through `ctx.sessionPersistence`.

Supply the password out-of-band — `PGPASSWORD`, `.pgpass`, or the harness
environment variable `DSH_PG_PROTO_CONNECTION_STRING` — never inside the
profile file. Passwords are never echoed: surfaced errors carry only
`user@host:port/database`.

### Configuration

Provider config (`.` entry). When `connectionString` is set it is
authoritative: every part is read from the URL and the discrete fields are
ignored (a passwordless URL swallows a discrete `password`).

| Field | Default | Meaning |
|---|---|---|
| `connectionString` | required* | PostgreSQL URL; authoritative over the discrete fields when set. Without it, the env var `DSH_PG_PROTO_CONNECTION_STRING` is consulted. |
| `host` / `port` / `user` / `password` / `database` | — | Discrete connection fields used when no URL is given (*one of the two forms is required). The password can also come from `PGPASSWORD`/`.pgpass`. |
| `schema` | `dsh_session` | PostgreSQL schema owning the provider tables; created by the transactional migration on first mount. |
| `ssl` | off | TLS for pooled connections. |
| `applicationName` | `dsh-pgsp` | Pool `application_name`, for monitoring. |
| `poolMax` | — | Pool size, must be ≥ 2: one connection serves the shared write-ownership lock keeper while write handles are open. |
| `liveBatchDelayMs` / `liveBatchMaxEvents` | `200` / `256` | Bounded live write batching window. |
| `statementTimeoutMs` | `15000` | Server-side `statement_timeout` for every statement; a stuck query fails fast instead of pinning a pool slot. |

Query config (`./query` entry): the same connection fields as the provider,
plus `poolMax` (default `4`) and the query knobs `defaultLimit` `20`,
`maxLimit` `100`, `snippetChars` `240`, `readWindowMax` `50`,
`persistedReadConcurrency` `4`, `preparedSessionCacheSize` `5`,
`queryTimeoutMs` `15000`, `maxCandidateDocuments` `2000`, and
`indexer.{enabled, batchSessions, scanIntervalMs, maxInlineSyncSessions,
inlineSyncBudgetMs}` (defaults: `true`, `20`, `2000`, `0`, budgeted) —
`maxInlineSyncSessions: 0` keeps inline sync off by default.

The `Config` export of both entries is a Standard Schema v1 object; the
loader validates plugin config through `Config['~standard'].validate` at
load time, and an unreachable database fails the boot (fail fast).

### Compatibility

- **DeepSeek Harness:** dual-track. The four `@deepseek-ai/*` session peers
  are declared as `peerDependencies` with ranges `^0.3.0-rc.2 ||
  ^0.4.0-alpha.1` (verified against both the 0.3.0-rc.2 seam and the DSH 0.4
  deletion/continuation-fork seam); `@deepseek-ai/cordis` accepts `~4.2.0 ||
  ~4.2.2-alpha.3`. The peers must be supplied by the host profile — same
  module instance as the harness — not installed as copies.
- **Node:** `>= 22.13.0` (`engines` field). The search token oracle needs
  `node:sqlite` with FTS5 `fts5vocab`, usable from 22.13 — the often-quoted
  22.5 floor is wrong for this usage.

### Package exports

| Export | Entry point | Mounts |
|---|---|---|
| `.` | `src/index.js` | The `ctx.sessionPersistence` PostgreSQL provider. |
| `./query` | `src/query/index.js` | The PG-native `ctx.sessionQuery` engine. |
| `./package.json` | manifest | — |

### Switching an existing deployment from SQLite

Switching a live profile's persistence backend is an operator action in a
maintenance window: running processes hold write claims and in-memory session
state, so the switch happens in a stop-write window with a drained write
path, and rollback restores the previous profile rows. The full procedure —
preconditions, history migration, step table, risk table, rollback — is
documented in
[`docs/switch-sqlite-to-postgres.md`](docs/switch-sqlite-to-postgres.md)
([中文](docs/switch-sqlite-to-postgres.zh.md)). Nothing in this package
automates any part of it.

### Running the tests

```bash
# run the suites; with no PostgreSQL available the server-backed tests skip
# with instructions instead of failing
npm --prefix packages/lucyos-session-persistence-postgres test

# provision a disposable PostgreSQL, run the suites against it, then clean up
npm --prefix packages/lucyos-session-persistence-postgres run provision:pg

# optional real-DSH isolated integration (needs the dsh CLI + docker)
npm --prefix packages/lucyos-session-persistence-postgres run test:integration
```

`scripts/provision-pg.sh` resolves a test database in order: an exported
`DSH_PG_PROTO_TEST_CONNECTION` → a locally configured test-server env file
(reachability probe, throwaway database dropped on exit) → a one-shot local
`postgres:17-alpine` docker container (random password, port
`127.0.0.1:15499`, container removed on exit). Credentials never reach
stdout, and the throwaway database and container are dropped afterwards. A
run without any PostgreSQL skips the server-backed tests with instructions —
treat skips as failures in CI; there is no silent green.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This package implements the upstream seam contract directly on PostgreSQL;
no official package is modified or forked. The observable contract is covered
in [Use this package](#use-this-package); the upstream service semantics are
documented in the [persistence subsystem reference](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md).

### Source map

| File | Responsibility |
|---|---|
| `src/index.js` | Provider entry: `apply(ctx, options)` mounts the service and awaits schema readiness (fails fast on unreachable databases); its `Config` export is a synchronous Standard Schema v1 adapter over `resolveConfig`. |
| `src/config.js` | Config resolution/validation; credential-free `describeTarget` for every surfaced error. |
| `src/pool.js` | `PgStore`: node-pg pool, transactional migration, advisory-lock helpers, error wrapping, server-side statement timeout and TCP keepalive. |
| `src/schema.js` | DDL for `pgsp_session` / `pgsp_segment` / `pgsp_event` / `pgsp_ownership` / `pgsp_meta` (schema names validated, `pgsp_` prefix shared with `storage.js`). |
| `src/storage.js` | All SQL: session rows, snapshots, fork insert, transactional `appendBatch` (row lock → ownership re-verify → contiguity → insert), materialize, ownership claim/verify/release. |
| `src/livewrite.js` | `LiveWriteWindow`: fixed batching window, retain-on-failure + pause, explicit drain retries loudly. |
| `src/handle.js` | `PostgresSessionHandle`: read (fail-closed validation per slice), append (drains live first), flush barrier, close (idempotent drain + claim release), `receive` for routed events. |
| `src/persistence.js` | `PostgresSessionPersistence extends SessionPersistence`: create/open/stat/list/flush/close, fork (copying + DSH 0.4 continuation), deletion reservation, live listeners. |
| `src/indexer.js` | Background indexer for the search read model: revision-difference scans, budgeted batches, checkpoints as the resume point. |
| `src/search-index.js` | SQL for the disposable full-text read model (documents, checkpoints, state). |
| `src/query/*` | The query engine: config, GIN candidate fetch, in-memory FTS5 verification stage, tokenization oracle, engine wiring. |

### The live write path at a glance

The agent loop emits `session/event` → a listener routes by `session.id` to
the writer handle → `receive` snapshots the event into the bounded window →
window deadline (or max events) persists the batch through a transactional
`appendBatch` → `session/flush` runs the handle flush (drain + materialize
barrier) → `session/disposed` closes the handle and releases the claim.

### Storage model

- `pgsp_session`: header JSON **text** (parsed on read), stored next-seq
  gate, revision counter, `materialized` flag; its primary key reserves the
  session id globally.
- `pgsp_segment`: one row per committed batch (contiguous seq range).
- `pgsp_event`: full `SessionEvent` records as JSON **text**, PK
  `(session_id, seq)` — text, not `jsonb`, because PostgreSQL's jsonb parser
  refuses the `\u0000` escape and real agent-tool output carries NUL
  characters.
- `pgsp_ownership`: current writer's opaque token; advisory liveness is
  carried by the Postgres advisory lock on the provider's shared lock-keeper
  connection (one fixed connection per provider instance, not one per write
  handle), so a crashed holder leaves a stale row that the next write open
  adopts.
- Atomic batch commits make a physical torn tail impossible — there is
  nothing to truncate, and recovery only ever sees committed batches.

### Verified contract behavior

The upstream contract suites are not shipped in installable npm packages, so
this package pins the seam contract with its own suites — 116 tests against
a live PostgreSQL, including the 9-test deletion/continuation-fork suite for
the DSH 0.4 seam (`test/*.test.js`):

- `create` → `append` → `flush` → `open read` → `stat` → `list`; `stat`/`list`
  stay header-only and report `formatStatus` instead of refusing.
- Contiguity: a batch whose first `seq` ≠ stored next-seq rejects and leaves
  the log unchanged.
- Single writer: in-process admission map + Postgres advisory claim on the
  shared lock-keeper connection; a second writer (same or different service
  instance) gets `SessionAlreadyOwnedError`; after close the claim is free.
  Write handles hold no pooled connection of their own, so more concurrent
  write sessions than `poolMax` do not exhaust the pool.
- Refusals: `SessionAlreadyExistsError`, `SessionReadOnlyError`,
  `SessionHandleClosedError`, `SessionOwnershipLostError`,
  `SessionFormatUnsupportedError` (fail-closed unknown vocabulary;
  `ignorable` events pass), lossless-JSON `TypeError` on non-serializable
  batches.
- Visibility: a created session is in-process-visible immediately; other
  processes (second service instance over the same database) see it only
  after its first `append`/`flush` materializes it.
- Fork, copying backend: the full caller-supplied history is written; the
  child carries `inheritedEventCount`; later parent appends never change the
  child; a copying fork needs no parent row.
- Fork, DSH 0.4 shape: `parentSource.continuation` (the child's own events
  from `endSeq`) is accepted alongside the 0.3 `events` form. The backend
  drains an in-process parent writer, waits (bounded, 5 s) for the parent to
  store at least `endSeq` events — `SESSION_FORK_PREFIX_NOT_PERSISTED` when
  it never does, `SessionPersistenceNotFoundError` for an unknown parent —
  and copies the prefix inside the child's insert transaction. A seeded
  header whose `inheritedEventCount` ≠ `endSeq` refuses with
  `SESSION_FORK_INHERITED_COUNT_MISMATCH` before the parent is read.
- Deletion (DSH 0.4 seam): `capabilities()` reports `{ delete: true }`;
  `reserveDeletion(id)` takes the session's cross-process write claim without
  waiting (advisory key + durable ownership row; a crashed holder's stale
  rows are adopted exactly like a stale write open) and refuses
  `create`/write `open` while held, while `open(id, 'read')`/`stat`/`list`
  keep working. An id with no stored history still yields a reservation. The
  reservation's `delete()` removes the session row in one transaction —
  `pgsp_event`, `pgsp_segment`, `pgsp_ownership` and the derived search
  tables cascade with it — after which `stat` returns `undefined`, `list`
  omits the session, `open` throws `SessionPersistenceNotFoundError`, and the
  id is writable again. `release()`/disposal end the claim without deleting;
  `delete()` throws after a release or a previous delete and stays retryable
  after a failed transaction. Deleting a session never touches another one:
  copied fork children keep their history after the parent is deleted.
- Durability: every append commits transactionally on resolution; `flush` is
  the materialize + revision-bump barrier; service-wide `flush` sweeps all
  writers and treats a handle closed mid-sweep as flushed.
- Erasing close: closing a write handle whose session was never materialized
  erases the row in the same transaction that releases ownership — no
  tombstone, the id is reusable. A close whose drain failed keeps the row so
  unpersisted residue stays inspectable; routed live events materialize
  through the close drain.
- Live write path: `session/event` routes into the bounded window,
  `session/flush` drains durably and returns the handle flush promise so a
  failure rejects back to the flush caller, `session/disposed` closes,
  unrouted sessions persist nothing, a background failure retains its events,
  pauses the automatic path, logs, and the next explicit flush retries
  loudly.

### Session search internals

One package, two profile rows. `src/schema.js` adds three derived tables (all
disposable, rebuildable at any time, cascading from `pgsp_session`):
`pgsp_search_doc` (one search document per event, `tokens TSVECTOR` + a GIN
index), `pgsp_search_index` (per-session checkpoint: revision, header
metadata, document count, fail-soft `error` slot), and `pgsp_search_state` (a
singleton: `backfilling`→`ready` status, global generation, index version;
incompatible versions reset in place).

- `src/indexer.js` — revision-difference scans, batches of 20 whole-session
  recomputes, documents + revision + generation committed in one transaction
  after an in-transaction revision recheck, checkpoint rows as the resume
  point (interrupts/restarts never re-read completed sessions). An unreadable
  session lands as an error checkpoint (counts toward coverage; retried on
  revision change and also without one, under a per-session exponential
  backoff with throttled logs). `runOnce` accepts an `AbortSignal` and a
  `timeBudgetMs` budget (expiry commits the batch built so far). Active live
  sessions are excluded from pending work (their documents are served from
  memory).
- `src/query/token-oracle.js` — the tokenization oracle: instead of
  reimplementing unicode61 it derives real token streams from `node:sqlite`'s
  FTS5 + `fts5vocab(instance)`, so tokens on the index and query sides are
  byte-identical to the official SQLite provider (`abc123` is one token,
  `İ`→`i`, `ς`→`σ`, combining-mark splits, punctuation-only queries matching
  zero rows — all defined by the real engine).
- `src/query/engine.js` — `PgSessionQueryEngine extends SessionQueryEngine`
  implements only `searchSessions` / `searchEvents`; reads, traces, and
  filters inherit the official live-preferred semantics. A search = PG GIN
  candidates (AND-of-tokens, a recall superset, capped at
  `maxCandidateDocuments`, deterministically newest-first) verified through a
  per-query in-memory FTS5 stage (official highlight markers count
  match_count, identical ordering, snippets, and cursors). The stage inserts
  chunk-by-chunk with event-loop yields and cancellation.
- **Semantics**: the whole query is one literal phrase (the query is data,
  not FTS syntax); live precedence (live sessions' documents are derived in
  memory, PG rows excluded, reused across searches via a cheap change
  fingerprint); session/event filters, `availability`, cursor pagination
  bound to the normalized request fingerprint + generation (a moving corpus →
  `SESSION_QUERY_STALE_CURSOR`). Range filters compare natively — no `CAST` —
  so millisecond epoch timestamps work on both sides.
- **Fail-closed readiness**: before the first full backfill completes,
  searches throw `SESSION_QUERY_INDEX_FAILED` with `N/M sessions indexed`
  progress — never a fabricated empty page. Once ready, live edits are
  searchable immediately and persisted sessions catch up in the background;
  `searchEvents` on a persisted session whose checkpoint has not been written
  yet reports index lag, never a misleading `SESSION_NOT_FOUND`. Each search
  runs under `queryTimeoutMs`; a timeout rejects the caller, cancels the
  in-flight PG query (`pg_cancel_backend`), and releases the serialized
  queue. A live target for `searchEvents` never depends on the index.

### Real-DSH integration (opt-in)

`test/integration/dsh-loader.test.js` boots the actual `dsh` CLI and loader
under temporary `HOME`/`DSH_HOME`/cwd with a disposable Postgres, mounts this
package through the documented profile patch, and runs three real `dsh`
boots: **write** (a probe plugin creates a session, a seeded fork child, and
flushes through `ctx.sessionPersistence`), **agent** (`dsh headless "<task>"`
with model credentials scrubbed — the production live write path persists a
real session with JSONL disabled), and **read** (a new loader process reopens
every session: full event logs, cross-process write-open + append + flush +
re-read, `stat`/`list` visibility, and a negative control asserting no
`.jsonl.zstd` file was written). Everything is disposable; a real DSH home or
live profile is never touched. Recent runs: five or more consecutive green
runs on the docker path, with the probe parent, fork child, and real agent
session all materialized and contiguous, and zero leftover containers or
temp dirs. Knobs: `DSH_PG_PROTO_INTEGRATION=0` skips the suite;
`DSH_PG_PROTO_INTEGRATION_KEEP=1` keeps fixtures and the container for
inspection.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Session persistence subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md) —
  the upstream service contract, handle semantics, flush checkpoint, and
  crash recovery this package implements.
- [Session query subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/session-query.md) —
  the query service contract the `./query` engine implements.
- [JSONL persistence backend](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md) and
  the shipped SQLite backend — the default persistence providers this
  package replaces.
- [`docs/switch-sqlite-to-postgres.md`](docs/switch-sqlite-to-postgres.md)
  ([中文](docs/switch-sqlite-to-postgres.zh.md)) — the operator procedure for
  moving an existing deployment from SQLite to PostgreSQL.

-----

<a id="model-experience"></a>
## Model Experience

### Restored conversation history

#### What the model sees

This package adds no prompt or schema. Resume restores stored surface events
as message history through the standard persistence seam; interrupted final
turns are repaired by the harness's ordinary resume path.

#### Token effect

Zero tokens during ordinary persistence. Restored history cost and the
current request envelope are unchanged by this backend.

#### KV Cache effect

Persistence does not mutate live request prefixes. Resumed loops can reuse
provider cache when reconstructed history, envelope, and model route match.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define where this package's guarantees stop. They are current
package constraints, not a task backlog.

- **Peer installation friction with npm** — installing this package
  standalone with a plain `npm install` fails with npm `ERESOLVE`: the 0.4
  transitive peer ranges conflict during resolution. The ways past it:
  `npm install --force`, upgrading the devDependencies across the whole tree,
  or installing into an explicit curated closure where the host profile's
  `node_modules` already provides the `@deepseek-ai/*` peers — the intended
  deployment shape, and how the integration test installs the package.
  `--legacy-peer-deps` is not a workaround: it skips peer installation, so a
  fresh clone followed by `npm test` fails with `ERR_MODULE_NOT_FOUND`.
- **Fork prefix wait is bounded, not indefinite** — the DSH 0.4 continuation
  fork waits at most 5 s for the parent to persist through `endSeq`; a parent
  that never reaches it fails the fork with `SESSION_FORK_PREFIX_NOT_PERSISTED`
  instead of blocking.
- **Deletion claims are cross-process by design** — `reserveDeletion` takes
  the same Postgres advisory claim as a write open, and an id with no stored
  history still yields a reservation: deleting an unknown id still holds that
  id's cross-process lock while the reservation is live.
- **Search derived tables are owned by the session row** —
  `pgsp_search_doc`/`pgsp_search_index` rows cascade from `pgsp_session` with
  `ON DELETE CASCADE`, so deleting a session atomically removes its search
  documents and checkpoint; there is no separate search-side retention.
- **SQLite history import is out-of-band** — no first-open import inside the
  provider; migrating an existing SQLite library is a separate operator step
  (see [`docs/switch-sqlite-to-postgres.md`](docs/switch-sqlite-to-postgres.md)).
  The migration tool itself is not part of this package. JSONL (`.jsonl.zstd`)
  import is not implemented; this backend starts empty.
- **No cold archival / compaction** — the SQLite provider's derived tables,
  archive maintenance, and `VACUUM` path have no counterpart; `list()` is a
  single unpaginated scan.
- **No schema upgrade chain** — `pgsp_meta.schema_version` refuses foreign
  versions but ships no migration path.
- **Concurrent multi-build access** — two harness builds sharing one database
  must agree on the schema; the version gate refuses silently-differing
  builds, but there is no coordination.
- **Lease semantics** — no renewal TTL: a live writer's claim is exact only
  while its connection lives; `SessionOwnershipLostError` fires on token
  mismatch, not on timed idleness.
- **Tombstone window** — a graceful close erases created-but-never-appended
  sessions; a holder dying between `create` and first materialization leaves
  an unmaterialized row that reserves the id until manually deleted. A close
  whose drain failed keeps the row on purpose so the residue stays
  inspectable.
- **Fork sharing** — only the copying backend exists; sharing a stored parent
  prefix between session rows is unimplemented.
- **Plugin reload under live sessions** — reload fails writers loudly per the
  seam contract; no re-adoption, no extra handling.
- **Search recall is capped per search** — matches in very old documents
  beyond `maxCandidateDocuments` (newest-first) are not surfaced until newer
  documents stop matching; the per-query in-memory FTS5 stage holds the
  candidate page in memory, bounded by the cap; the live-session change
  fingerprint assumes append-only logs — the guarantee the persistence seam
  already makes.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
