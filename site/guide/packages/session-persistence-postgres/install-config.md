# Install & configuration

Mounting this provider is a deliberate operator step: nothing in the package touches a running profile by itself. Both entries read their PostgreSQL connection from plugin config.

## Minimal configuration

Disable the default persistence provider in your profile patch or `--patch` overlay and insert this package. Disable the official search row and insert the `./query` entry when you want PG-native search:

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

The query row **must** carry `inject: [sessions, sessionProjections]` — a function-plugin row does not inherit the class's `static inject`, and without it the loader rejects the engine's internal corpus access. The query row must also be mounted in the same composition as the provider row: the engine takes its listing and cold reads through `ctx.sessionPersistence`.

Supply the password out-of-band — `PGPASSWORD`, `.pgpass`, or the harness environment variable `DSH_PG_PROTO_CONNECTION_STRING` — never inside the profile file. Passwords are never echoed: surfaced errors carry only `user@host:port/database`.

## Configuration fields (provider `.` entry)

When `connectionString` is set it is authoritative: every part is read from the URL and the discrete fields are ignored (a passwordless URL swallows a discrete `password`).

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

Query config (`./query` entry): the same connection fields as the provider, plus `poolMax` (default `4`) and the query knobs `defaultLimit` `20`, `maxLimit` `100`, `snippetChars` `240`, `readWindowMax` `50`, `persistedReadConcurrency` `4`, `preparedSessionCacheSize` `5`, `queryTimeoutMs` `15000`, `maxCandidateDocuments` `2000`, and `indexer.{enabled, batchSessions, scanIntervalMs, maxInlineSyncSessions, inlineSyncBudgetMs}` (defaults: `true`, `20`, `2000`, `0`, budgeted) — `maxInlineSyncSessions: 0` keeps inline sync off by default.

The `Config` export of both entries is a Standard Schema v1 object; the loader validates plugin config through `Config['~standard'].validate` at load time, and an unreachable database fails the boot (fail fast).

## Requirements

- DeepSeek Harness `0.3.0-rc.2` or `0.4.0-alpha.1` compatible session peers supplied by the host profile (see [compatibility](/guide/packages/session-persistence-postgres/overview#compatibility)).
- Node `>= 22.13.0`.
- A PostgreSQL server and a database/role for the provider; the `dsh_session` schema is created on first mount.

## Running the tests

```bash
# run the suites; with no PostgreSQL available the server-backed tests skip
# with instructions instead of failing
npm --prefix packages/session-persistence-postgres test

# provision a disposable PostgreSQL, run the suites against it, then clean up
npm --prefix packages/session-persistence-postgres run provision:pg

# optional real-DSH isolated integration (needs the dsh CLI + docker)
npm --prefix packages/session-persistence-postgres run test:integration
```

`scripts/provision-pg.sh` resolves a test database in order: an exported `DSH_PG_PROTO_TEST_CONNECTION` → a locally configured test-server env file (reachability probe, throwaway database dropped on exit) → a one-shot local `postgres:17-alpine` docker container (random password, port `127.0.0.1:15499`, container removed on exit). Credentials never reach stdout, and the throwaway database and container are dropped afterwards. A run without any PostgreSQL skips the server-backed tests with instructions — treat skips as failures in CI; there is no silent green.

Next: [Switch & limitations](/guide/packages/session-persistence-postgres/switch-limitations)
