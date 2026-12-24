# Session persistence (PostgreSQL)

`@greatwhitesharklab/lucyos-session-persistence-postgres` is a PostgreSQL backend for the DeepSeek Harness session-persistence seam (`ctx.sessionPersistence`) and a PG-native `ctx.sessionQuery` full-text backend on the `./query` subpath. It is an independent npm package that implements the upstream persistence service contract directly — no official package is modified or forked — and can also be mounted as a dependency of a larger harness bundle.

## What it does

- Stores DeepSeek Harness session event logs in PostgreSQL and serves session search from the same database.
- Sessions are rows in a PostgreSQL schema; every append commits transactionally, and `flush` is the durability barrier.
- One writer per session is enforced across processes with PostgreSQL advisory locks.
- The `./query` subpath adds a PG-native full-text search engine behind the same `ctx.sessionQuery` API, so a deployment can move both storage and search to PostgreSQL.
- Verified against a live PostgreSQL by its own contract suites (116 tests) and, optionally, inside a real DSH process by an isolated integration suite.

## When to choose it

Choose this provider when session storage should live in a real database server: cross-process single-writer enforcement, transactional durability, operational tooling (`psql`, backups, monitoring), and enough scale that file-per-session storage stops being comfortable.

Choose the `./query` backend together with it when the official SQLite search becomes the bottleneck (its first search after a persistence migration rebuilds the whole corpus serially) or when search state should live next to the sessions. A persistence-only mount is valid on its own: the official SQLite query backend keeps working on top of this provider by deriving its index through the persistence seam, at the cost of that rebuild.

## Package exports

| Export | Entry point | Mounts |
|---|---|---|
| `.` | `src/index.js` | The `ctx.sessionPersistence` PostgreSQL provider. |
| `./query` | `src/query/index.js` | The PG-native `ctx.sessionQuery` engine. |
| `./package.json` | manifest | — |

## Compatibility

- **DeepSeek Harness:** dual-track. The three `@deepseek-ai/*` session peers (`@deepseek-ai/dsh-session`, `@deepseek-ai/dsh-session-persistence`, `@deepseek-ai/dsh-session-query`) are declared as `peerDependencies` with ranges `^0.3.0-rc.2 || ^0.4.0-alpha.1` (verified against both the 0.3.0-rc.2 seam and the DSH 0.4 deletion/continuation-fork seam); `@deepseek-ai/cordis` is the fourth peer and accepts `~4.2.0 || ~4.2.2-alpha.3`. The peers must be supplied by the host profile — the same module instance as the harness — not installed as copies.
- **Node:** `>= 22.13.0` (`engines` field). The search token oracle needs `node:sqlite` with FTS5 `fts5vocab`, usable from 22.13 — the often-quoted 22.5 floor is wrong for this usage.
- **PostgreSQL:** a real PostgreSQL server; the provider creates its schema with a transactional migration on first mount.

## Source and further reading

- [Package README on GitHub](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/README.md) — full implementation internals, verified contract behavior, and search internals.
- [Switch plan: SQLite → PostgreSQL](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/docs/switch-sqlite-to-postgres.md) — operator procedure, risk table, rollback, and importer manual.
- [Upstream persistence subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md) and [session query subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/session-query.md) — the service contracts this package implements.

Next: [Install & configuration](/guide/packages/session-persistence-postgres/install-config) · [Switch & limitations](/guide/packages/session-persistence-postgres/switch-limitations)
