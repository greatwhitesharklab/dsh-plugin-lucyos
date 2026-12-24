# 安装与配置

挂载本 provider 是运维者的显式动作：本包自身绝不触碰运行中的 profile。两个入口都从插件 config 读取 PostgreSQL 连接。

## Minimal configuration

在 profile patch 或 `--patch` overlay 里禁用默认持久化 provider，插入本包。需要 PG 原生检索时，禁用官方检索行并插入 `./query` 入口：

```yaml
- id: session-persistence-jsonl
  disabled: true
- id: session-persistence-sqlite      # 仅在挂了 SQLite 行时需要
  disabled: true

- insert:
    - id: session-persistence-postgres
      name: '@greatwhitesharklab/lucyos-session-persistence-postgres'
      config:
        connectionString: 'postgres://app-user@db-host:5432/dsh_sessions'
        schema: dsh_session

    # 可选：PG 原生全文会话检索
    - id: session-query-postgres
      name: '@greatwhitesharklab/lucyos-session-persistence-postgres/query'
      inject: [sessions, sessionProjections]
      config:
        connectionString: 'postgres://app-user@db-host:5432/dsh_sessions'
        schema: dsh_session
        poolMax: 4
```

query 行**必须**带 `inject: [sessions, sessionProjections]`——函数插件行不继承类的 `static inject`，缺了它 loader 会拒绝引擎的内部语料访问。query 行也必须与 provider 行挂在同一 composition：引擎经 `ctx.sessionPersistence` 取列表与冷读。

密码带外提供——`PGPASSWORD`、`.pgpass`，或 harness 环境变量 `DSH_PG_PROTO_CONNECTION_STRING`——绝不写进 profile 文件。密码永不回显：浮出的错误只带 `user@host:port/database`。

## 配置字段（provider `.` 入口）

设置 `connectionString` 时它是权威：每一部分都从 URL 读取，离散字段被忽略（无密码 URL 会吞掉离散的 `password`）。

| 字段 | 默认 | 含义 |
|---|---|---|
| `connectionString` | 必填* | PostgreSQL URL；设置时权威于离散字段。未设置时读环境变量 `DSH_PG_PROTO_CONNECTION_STRING`。 |
| `host` / `port` / `user` / `password` / `database` | — | 无 URL 时使用的离散连接字段（*两种形式必须给其一）。密码也可来自 `PGPASSWORD`/`.pgpass`。 |
| `schema` | `dsh_session` | 持有 provider 表的 PostgreSQL schema；首次挂载由事务性迁移创建。 |
| `ssl` | 关 | 池内连接的 TLS。 |
| `applicationName` | `dsh-pgsp` | 连接池 `application_name`，用于监控。 |
| `poolMax` | — | 池大小，必须 ≥ 2：写 handle 打开期间需有一条连接服务共享的写所有权 lock keeper。 |
| `liveBatchDelayMs` / `liveBatchMaxEvents` | `200` / `256` | 有界 live 写批量窗口。 |
| `statementTimeoutMs` | `15000` | 每条语句的服务端 `statement_timeout`；卡住的查询 fail fast 而不是永远占住池位。 |

Query 配置（`./query` 入口）：与 provider 相同的连接字段，外加 `poolMax`（默认 `4`）与检索旋钮 `defaultLimit` `20`、`maxLimit` `100`、`snippetChars` `240`、`readWindowMax` `50`、`persistedReadConcurrency` `4`、`preparedSessionCacheSize` `5`、`queryTimeoutMs` `15000`、`maxCandidateDocuments` `2000`，以及 `indexer.{enabled, batchSessions, scanIntervalMs, maxInlineSyncSessions, inlineSyncBudgetMs}`（默认：`true`、`20`、`2000`、`0`、有预算）——`maxInlineSyncSessions: 0` 使内联同步默认关闭。

两个入口的 `Config` 导出都是 Standard Schema v1 对象；loader 在加载期经 `Config['~standard'].validate` 校验插件配置，数据库不可达时启动直接失败（fail fast）。

## 前置条件

- 由宿主 profile 提供 DeepSeek Harness `0.3.0-rc.2` 或 `0.4.0-alpha.1` 兼容的 session peer（见[兼容性](/zh/guide/packages/session-persistence-postgres/overview#兼容性)）。
- Node `>= 22.13.0`。
- PostgreSQL 服务器，以及给 provider 用的数据库/角色；`dsh_session` schema 在首次挂载时创建。

## 运行测试

```bash
# 跑测试套件；没有可用 PostgreSQL 时依赖服务器的测试会带指引跳过而不是失败
npm --prefix packages/session-persistence-postgres test

# 配一次性 PostgreSQL、对其跑套件、随后清理
npm --prefix packages/session-persistence-postgres run provision:pg

# 可选：真实 DSH 隔离集成（需要 dsh CLI + docker）
npm --prefix packages/session-persistence-postgres run test:integration
```

`scripts/provision-pg.sh` 按顺序解析测试库：已导出的 `DSH_PG_PROTO_TEST_CONNECTION` → 本机配置的测试服务器 env 文件（可达性探测，临时库退出时删除）→ 一次性本地 `postgres:17-alpine` docker 容器（随机密码、端口 `127.0.0.1:15499`、容器退出时移除）。凭证永不进 stdout，临时库与容器事后均被删除。完全没有 PostgreSQL 时，依赖服务器的测试带指引跳过——CI 里请把跳过按失败处理；不存在静默变绿。

下一步：[切库与限制](/zh/guide/packages/session-persistence-postgres/switch-limitations)
