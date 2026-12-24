# Switch & limitations

## Switching an existing deployment from SQLite

Switching a live profile's persistence backend is an operator action in a maintenance window: running processes hold write claims and in-memory session state, so the switch happens in a stop-write window with a drained write path, and rollback restores the previous profile rows. Nothing in this package automates any part of it.

Condensed procedure — the full 12-step table, importer manual, and risk table live in the [switch plan](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/docs/switch-sqlite-to-postgres.md):

1. Prepare the PostgreSQL database and role; the `dsh_session` schema is migrated by the provider on first mount. Keep the password in `.pgpass` / `PGPASSWORD` / env, never in the profile file.
2. Install `@greatwhitesharklab/lucyos-session-persistence-postgres` into the profile (`~/.dsh/profiles/web`) or vendor it; `pg` comes with it, and the four `@deepseek-ai/*` peers are supplied by the host profile.
3. Rehearse: run the isolated install integration test against a rehearsal database with the same patch rows, and dry-run the out-of-band SQLite→PG importer.
4. Back up `~/.dsh/sessions/` (SQLite `.segments/` + legacy `.jsonl.zstd`).
5. Open the stop-write window: stop the web service and all headless/sdk processes (`pgrep dsh` confirms empty).
6. Run the full importer `--apply` (out-of-band tool, not shipped in this package) and check the exit code/report; the exclusion list must be empty or known.
7. Edit `cordis.patch.yml`: keep the original ids/config; set `session-persistence-sqlite` + `disabled: true`; insert the `session-persistence-postgres` row with `connectionString`/`schema`; for PG-native search also insert the `.../query` row with `inject: [sessions, sessionProjections]` and disable `session-query-sqlite`.
8. Restart web; verify a test session lands in `pgsp_session` / `pgsp_event` with contiguous seq and old sessions are visible and resumable in the UI; observe for one business day; roll back by restoring the previous SQLite rows if needed.

**Migration boundaries:** JSONL (`.jsonl.zstd`) import is not implemented — if a library is still in the JSONL era, run a first-open import through the SQLite provider first. When the source library has cold archived segments (`cold_segments` non-empty), the importer refuses the corresponding sessions. The import is one full pass inside the stop-write window, not incremental sync. Derived tables (FTS/projections) are not carried over; after the provider switch the seam rebuilds them automatically.

## Rollback

1. Restore the SQLite pair of entries in `cordis.patch.yml` (or revert the whole file from backup).
2. Restart web; SQLite data was never touched by the PG phase, so old sessions are visible as before.
3. Events produced in PG during observation are not migrated back (no importer); archive them with `pg_dump` if they must be kept.
4. Rollback itself needs no stop-write window.

## Risks to sign off

- **PG single point:** an unreachable database makes DSH refuse to start (fail-fast). Needs PG-side HA and scheduled `pg_dump` backups; the process does not retry or degrade to memory.
- **Missing schema upgrade chain:** `pgsp_meta.schema_version` refuses foreign versions but never migrates; if a DSH upgrade carries session-format migrations, this package must evolve in lockstep.
- **Single-writer semantics:** each provider holds one shared lock-keeper connection carrying the advisory locks of all write handles; after a crash the stale row is adopted by the next write-open; there is no TTL lease — **only one DSH deployment may write the same database at a time**.
- **Search index derivation cost:** `session-query-sqlite` rebuilds its index through the seam; the larger the history, the slower the first search.
- **No cold archive / compaction:** size only grows; there is no `VACUUM` equivalent and a manual maintenance window is needed.
- **Tombstone:** a crash after `create` before materialization leaves a row reserving the id until manually deleted.
- **Credentials:** connection strings never go in the profile file; use `.pgpass`/env, and surfaced errors are credential-free.
- **Concurrent multi-build:** the version gate refuses builds with differing schemas sharing one database; there is no coordination mechanism.

## Known limitations (package README)

- **Peer installation friction with npm** — installing this package standalone with a plain `npm install` fails with npm `ERESOLVE`: the 0.4 transitive peer ranges conflict during resolution. Ways past it: `npm install --force`, upgrading the devDependencies across the whole tree, or installing into an explicit curated closure where the host profile's `node_modules` already provides the `@deepseek-ai/*` peers — the intended deployment shape. `--legacy-peer-deps` is not a workaround: it skips peer installation, so a fresh clone followed by `npm test` fails with `ERR_MODULE_NOT_FOUND`.
- **Fork prefix wait is bounded, not indefinite** — the DSH 0.4 continuation fork waits at most 5 s for the parent to persist through `endSeq`; a parent that never reaches it fails the fork with `SESSION_FORK_PREFIX_NOT_PERSISTED` instead of blocking.
- **Deletion claims are cross-process by design** — `reserveDeletion` takes the same Postgres advisory claim as a write open, and an id with no stored history still yields a reservation: deleting an unknown id still holds that id's cross-process lock while the reservation is live.
- **Search derived tables are owned by the session row** — `pgsp_search_doc` / `pgsp_search_index` rows cascade from `pgsp_session` with `ON DELETE CASCADE`; deleting a session atomically removes its search documents and checkpoint, and there is no separate search-side retention.
- **SQLite history import is out-of-band** — no first-open import inside the provider; migrating an existing SQLite library is a separate operator step, and the migration tool itself is not part of this package. JSONL (`.jsonl.zstd`) import is not implemented; this backend starts empty.
- **No cold archival / compaction** — the SQLite provider's derived tables, archive maintenance, and `VACUUM` path have no counterpart; `list()` is a single unpaginated scan.
- **No schema upgrade chain** — `pgsp_meta.schema_version` refuses foreign versions but ships no migration path.
- **Concurrent multi-build access** — two harness builds sharing one database must agree on the schema; the version gate refuses silently-differing builds, but there is no coordination.
- **Lease semantics** — no renewal TTL: a live writer's claim is exact only while its connection lives; `SessionOwnershipLostError` fires on token mismatch, not on timed idleness.
- **Tombstone window** — a graceful close erases created-but-never-appended sessions; a holder dying between `create` and first materialization leaves an unmaterialized row that reserves the id until manually deleted. A close whose drain failed keeps the row on purpose so the residue stays inspectable.
- **Fork sharing** — only the copying backend exists; sharing a stored parent prefix between session rows is unimplemented.
- **Plugin reload under live sessions** — reload fails writers loudly per the seam contract; no re-adoption, no extra handling.
- **Search recall is capped per search** — matches in very old documents beyond `maxCandidateDocuments` (newest-first) are not surfaced until newer documents stop matching; the per-query in-memory FTS5 stage holds the candidate page in memory, bounded by the cap; the live-session change fingerprint assumes append-only logs — the guarantee the persistence seam already makes.

## Further reading

- [Switch plan: production session persistence SQLite → PostgreSQL](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/docs/switch-sqlite-to-postgres.md)
- [Package README — Known Limitations and Deferred Work](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/README.md#known-limitations-and-deferred-work)
