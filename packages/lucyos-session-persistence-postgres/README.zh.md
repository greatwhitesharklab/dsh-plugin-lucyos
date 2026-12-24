# @greatwhitesharklab/lucyos-session-persistence-postgres

[English](README.md) | 中文

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

> DeepSeek Harness 会话持久化 seam（`ctx.sessionPersistence`）的 PostgreSQL
> backend，以及 PG 原生的 `ctx.sessionQuery` 全文检索 backend（`./query`
> 子路径）——独立 npm 包，也可作为更大 harness bundle 的依赖挂载。

## Summary

本包把 DeepSeek Harness 的会话事件日志存进 PostgreSQL，并用同一个库服务会话
检索。它直接实现上游持久化服务契约：会话是 PostgreSQL schema 里的行，每次
append 事务性提交，`flush` 是持久性屏障，每会话单写者由 Postgres advisory
锁跨进程强制。`./query` 子路径在同一 `ctx.sessionQuery` API 之后提供 PG
原生的全文检索引擎，使部署可以把存储与检索一起迁到 PostgreSQL，而不修改、
不 fork 任何官方包。本包用自己的契约套件（116 个测试）对真实 PostgreSQL
验证，并可用隔离集成套件在真实 DSH 进程内做 opt-in 验证。

## Table of Contents

- [Use this package（使用本包）](#use-this-package)
- [Understand the implementation（理解实现）](#understand-the-implementation)
- [Further Exploration（延伸阅读）](#further-exploration)
- [Model Experience（模型体验）](#model-experience)
- [Known Limitations and Deferred Work（已知限制与未做事项）](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package（使用本包）

挂载 provider 让会话在 PostgreSQL 里持久化；挂载 query 入口让会话检索 PG
原生运行。两个入口都从插件 config 读取 PostgreSQL 连接；本包自身绝不触碰
运行中的 profile——挂载是运维者的显式动作。

### 何时选它

当会话存储需要真实数据库服务器时选本 provider：跨进程单写者强制、事务性
持久性、运维工具（`psql`、备份、监控），以及大到文件每会话存储不再舒服的
规模。当官方 SQLite 检索成为瓶颈（持久化迁移后的首次检索会全量串行重建语
料）或检索状态需要与会话同库时，配合选 `./query` backend。只挂 persistence
也完全成立：官方 SQLite query backend 经持久化 seam 派生索引，在本 provider
之上继续工作，代价是那次重建。

### Minimal configuration

在 profile patch 或 `--patch` overlay 里禁用默认持久化 provider，插入本包。
需要 PG 原生检索时，禁用官方检索行并插入 `./query` 入口：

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

query 行**必须**带 `inject: [sessions, sessionProjections]`——函数插件行不
继承类的 `static inject`，缺了它 loader 会拒绝引擎的内部语料访问。query 行
也必须与 provider 行挂在同一 composition：引擎经 `ctx.sessionPersistence`
取列表与冷读。

密码带外提供——`PGPASSWORD`、`.pgpass`，或 harness 环境变量
`DSH_PG_PROTO_CONNECTION_STRING`——绝不写进 profile 文件。密码永不回显：
浮出的错误只带 `user@host:port/database`。

### 配置

Provider 配置（`.` 入口）。设置 `connectionString` 时它是权威：每一部分都
从 URL 读取，离散字段被忽略（无密码 URL 会吞掉离散的 `password`）。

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

Query 配置（`./query` 入口）：与 provider 相同的连接字段，外加 `poolMax`
（默认 `4`）与检索旋钮 `defaultLimit` `20`、`maxLimit` `100`、`snippetChars`
`240`、`readWindowMax` `50`、`persistedReadConcurrency` `4`、
`preparedSessionCacheSize` `5`、`queryTimeoutMs` `15000`、
`maxCandidateDocuments` `2000`，以及 `indexer.{enabled, batchSessions,
scanIntervalMs, maxInlineSyncSessions, inlineSyncBudgetMs}`（默认：`true`、
`20`、`2000`、`0`、有预算）——`maxInlineSyncSessions: 0` 使内联同步默认关闭。

两个入口的 `Config` 导出都是 Standard Schema v1 对象；loader 在加载期经
`Config['~standard'].validate` 校验插件配置，数据库不可达时启动直接失败
（fail fast）。

### 兼容性

- **DeepSeek Harness：** 双轨。四个 `@deepseek-ai/*` session peer 以
  `peerDependencies` 声明，范围 `^0.3.0-rc.2 || ^0.4.0-alpha.1`（对
  0.3.0-rc.2 seam 与 DSH 0.4 的删除/continuation-fork seam 都做过验证）；
  `@deepseek-ai/cordis` 接受 `~4.2.0 || ~4.2.2-alpha.3`。peer 必须由宿主
  profile 提供——与 harness 同一模块实例——不能装成拷贝。
- **Node：** `>= 22.13.0`（`engines` 字段）。检索 token oracle 需要
  `node:sqlite` 的 FTS5 `fts5vocab`，22.13 起可用——常被引用的 22.5 下限
  对本用途是错的。

### 包导出

| 导出 | 入口 | 挂载 |
|---|---|---|
| `.` | `src/index.js` | `ctx.sessionPersistence` PostgreSQL provider。 |
| `./query` | `src/query/index.js` | PG 原生 `ctx.sessionQuery` 引擎。 |
| `./package.json` | manifest | — |

### 把既有部署从 SQLite 切过来

切换运行中 profile 的持久化 backend 是维护窗口里的运维者动作：运行中的进
程持有写认领与内存态会话，所以切换要在停写窗口、排空写路径后进行；回滚则
恢复上一个 profile 行。完整流程——前提、历史迁移、步骤表、风险表、回滚——
见
[`docs/switch-sqlite-to-postgres.md`](docs/switch-sqlite-to-postgres.md)
（[中文](docs/switch-sqlite-to-postgres.zh.md)）。本包不自动化其中任何一步。

### 运行测试

```bash
# 跑测试套件；没有可用 PostgreSQL 时依赖服务器的测试会带指引跳过而不是失败
npm --prefix packages/lucyos-session-persistence-postgres test

# 配一次性 PostgreSQL、对其跑套件、随后清理
npm --prefix packages/lucyos-session-persistence-postgres run provision:pg

# 可选：真实 DSH 隔离集成（需要 dsh CLI + docker）
npm --prefix packages/lucyos-session-persistence-postgres run test:integration
```

`scripts/provision-pg.sh` 按顺序解析测试库：已导出的
`DSH_PG_PROTO_TEST_CONNECTION` → 本机配置的测试服务器 env 文件（可达性探
测，临时库退出时删除）→ 一次性本地 `postgres:17-alpine` docker 容器（随机
密码、端口 `127.0.0.1:15499`、容器退出时移除）。凭证永不进 stdout，临时库
与容器事后均被删除。完全没有 PostgreSQL 时，依赖服务器的测试带指引跳过
——CI 里请把跳过按失败处理；不存在静默变绿。

-----

<a id="understand-the-implementation"></a>
## Understand the implementation（理解实现）

<details>
<summary>实现内部——点开展开</summary>

本包直接在 PostgreSQL 上实现上游 seam 契约；不修改、不 fork 任何官方包。
可观察契约见 [Use this package（使用本包）](#use-this-package)；上游服务语
义见[持久化子系统参考](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md)。

### Source map（源码地图）

| 文件 | 职责 |
|---|---|
| `src/index.js` | Provider 入口：`apply(ctx, options)` 挂载服务并等待 schema 就绪（数据库不可达时 fail fast）；其 `Config` 导出是包在 `resolveConfig` 之上的同步 Standard Schema v1 适配器。 |
| `src/config.js` | 配置解析/校验；每个浮出的错误都带免凭证的 `describeTarget`。 |
| `src/pool.js` | `PgStore`：node-pg 连接池、事务性迁移、advisory-lock 辅助、错误包装、服务端语句超时与 TCP keepalive。 |
| `src/schema.js` | `pgsp_session` / `pgsp_segment` / `pgsp_event` / `pgsp_ownership` / `pgsp_meta` 的 DDL（schema 名校验，`pgsp_` 前缀与 `storage.js` 共享）。 |
| `src/storage.js` | 全部 SQL：会话行、快照、fork 插入、事务性 `appendBatch`（行锁 → 所有权复核 → 连续性 → 插入）、materialize、所有权 claim/verify/release。 |
| `src/livewrite.js` | `LiveWriteWindow`：固定批量窗口、失败保留 + 暂停、显式 drain 高声重试。 |
| `src/handle.js` | `PostgresSessionHandle`：读（逐片 fail-closed 校验）、append（先 drain live）、flush 屏障、close（幂等 drain + 认领释放）、路由事件的 `receive`。 |
| `src/persistence.js` | `PostgresSessionPersistence extends SessionPersistence`：create/open/stat/list/flush/close、fork（复制式 + DSH 0.4 continuation）、删除保留、live 监听。 |
| `src/indexer.js` | 检索读模型的后台索引器：revision 差量扫描、有预算批次、检查点作为续跑点。 |
| `src/search-index.js` | 可丢弃全文读模型的 SQL（文档、检查点、状态）。 |
| `src/query/*` | 查询引擎：配置、GIN 候选拉取、内存 FTS5 验证阶段、分词 oracle、引擎接线。 |

### Live 写路径一瞥

agent loop 发出 `session/event` → 监听器按 `session.id` 路由到写 handle →
`receive` 把事件快照进有界窗口 → 窗口到期（或事件数达上限）时经事务性
`appendBatch` 持久化该批次 → `session/flush` 执行 handle flush（drain + 物
化屏障）→ `session/disposed` 关闭 handle 并释放认领。

### 存储模型

- `pgsp_session`：header JSON **text**（读时解析）、存储的 next-seq 闸、
  revision 计数器、`materialized` 标志；其主键全局占住会话 id。
- `pgsp_segment`：每个已提交批次（连续 seq 区间）一行。
- `pgsp_event`：完整 `SessionEvent` 记录存 JSON **text**，PK
  `(session_id, seq)`——用 text 不用 `jsonb`，因为 PostgreSQL 的 jsonb 解析
  器拒绝 `\u0000` 转义，而真实 agent 工具输出携带 NUL 字符。
- `pgsp_ownership`：当前 writer 的不透明 token；advisory 活性由 provider
  共享 lock-keeper 连接上的 Postgres advisory 锁承载（每个 provider 实例一
  条固定连接，不是每个写 handle 一条），持有者崩溃会留下 stale row，由下一
  个 write open 收养。
- 原子批次提交使物理断尾不可能存在——没有需要截断的东西，恢复只会看到已
  提交的批次。

### 已验证的契约行为

上游契约套件不随可安装的 npm 包发布，因此本包用自己的套件钉住 seam 契约
——对真实 PostgreSQL 共 116 个测试，含针对 DSH 0.4 seam 的
删除/continuation-fork 9 测试套件（`test/*.test.js`）：

- `create` → `append` → `flush` → `open read` → `stat` → `list`；`stat`/`list`
  保持只读 header 并报告 `formatStatus` 而不是拒绝。
- 连续性：首 `seq` ≠ 已存 next-seq 的批次被拒绝且日志不变。
- 单写者：进程内准入表 + 共享 lock-keeper 连接上的 Postgres advisory 认领；
  第二个写者（同一或不同服务实例）得到 `SessionAlreadyOwnedError`；close 后
  认领释放。写 handle 不独占池内连接，因此并发写会话数超过 `poolMax` 不会
  耗尽连接池。
- 拒绝行为：`SessionAlreadyExistsError`、`SessionReadOnlyError`、
  `SessionHandleClosedError`、`SessionOwnershipLostError`、
  `SessionFormatUnsupportedError`（未知词汇 fail-closed；`ignorable` 事件
  放行）、不可序列化批次的 lossless-JSON `TypeError`。
- 可见性：创建的会话进程内立即可见；其他进程（同一库上的第二个服务实例）
  在其首次 `append`/`flush` 物化之后才能看到。
- Fork，复制式 backend：完整写入调用方提供的全部历史；子会话携带
  `inheritedEventCount`；此后父会话追加永不改变子会话；复制式 fork 不需要
  父行存在。
- Fork，DSH 0.4 形态：`parentSource.continuation`（子会话自身从 `endSeq`
  起的事件）与 0.3 的 `events` 形态并存接受。backend 会先排空进程内的父写
  者，再（有界，5 s）等待父会话至少存到 `endSeq` 个事件——一直存不到则报
  `SESSION_FORK_PREFIX_NOT_PERSISTED`，父会话未知则报
  `SessionPersistenceNotFoundError`——并在子会话的插入事务内复制父前缀。
  预置 header 的 `inheritedEventCount` ≠ `endSeq` 时，在读父会话之前就以
  `SESSION_FORK_INHERITED_COUNT_MISMATCH` 拒绝。
- 删除（DSH 0.4 seam）：`capabilities()` 上报 `{ delete: true }`；
  `reserveDeletion(id)` 不等待地取得该会话的跨进程写认领（advisory key +
  持久所有权行；持有者崩溃留下的旧行按过期写 open 的同一规则收养），持有
  期间拒绝 `create`/写 `open`，而 `open(id, 'read')`/`stat`/`list` 继续可
  用。没有已存历史的 id 同样能取得保留。保留的 `delete()` 在一个事务里删
  除会话行——`pgsp_event`、`pgsp_segment`、`pgsp_ownership` 与派生的检索表
  随之级联删除——之后 `stat` 返回 `undefined`，`list` 不再列出该会话，
  `open` 抛 `SessionPersistenceNotFoundError`，id 恢复可写。`release()`/
  disposal 只结束认领而不删除；`delete()` 在 release 之后或已删除过之后抛
  错，事务失败后保持可重试。删除一个会话绝不波及其他会话：复制式 fork 子
  会话在父会话被删后历史完好。
- 持久性：每次 append 在 resolution 时事务性提交；`flush` 是物化 + revision
  递增屏障；服务级 `flush` 扫过所有 writer，扫到中途关闭的 handle 视为已
  flush。
- 抹除式关闭：关闭一个从未物化的会话的写 handle 时，在释放所有权同一事务
  里抹除该行——不留 tombstone，id 可复用。drain 失败的 close 保留该行，让
  未持久化的残留保持可检查；路由来的 live 事件经 close drain 物化。
- Live 写路径：`session/event` 路由进有界窗口，`session/flush` 持久 drain
  并返回 handle 的 flush promise，使失败能 reject 回 flush 调用方，
  `session/disposed` 关闭；未路由的会话不持久化任何内容；后台失败保留事
  件、暂停自动路径、记日志，下一次显式 flush 高声重试。

### 会话检索内部

一个包，两行 profile。`src/schema.js` 新增三张派生表（全部可丢弃、随时可
重建、从 `pgsp_session` 级联）：`pgsp_search_doc`（每个事件一条检索文档，
`tokens TSVECTOR` + GIN 索引）、`pgsp_search_index`（每会话检查点：revision、
header 元数据、文档数、fail-soft 的 `error` 槽位）、`pgsp_search_state`
（单例：`backfilling`→`ready` 状态、全局 generation、索引版本；不兼容版本
原地重置）。

- `src/indexer.js`——revision 差量扫描、每批 20 个整会话重算、在事务内
  revision 复核后把文档 + revision + generation 一次提交、检查点行作为续跑
  点（中断/重启绝不重读已完成会话）。不可读的会话落成 error 检查点（计入
  覆盖率；revision 变化时重试，无变化也重试，按会话指数退避 + 限流日志）。
  `runOnce` 接受 `AbortSignal` 与 `timeBudgetMs` 预算（到期提交已构建的批
  次）。活动 live 会话不进待办（其文档从内存出）。
- `src/query/token-oracle.js`——分词 oracle：不重新实现 unicode61，而是从
  `node:sqlite` 的 FTS5 + `fts5vocab(instance)` 推导真实 token 流，使索引
  侧与查询侧的 token 与官方 SQLite provider 逐字节一致（`abc123` 是一个
  token、`İ`→`i`、`ς`→`σ`、组合附加符切分、纯标点查询匹配零行——全部由真
  实引擎定义）。
- `src/query/engine.js`——`PgSessionQueryEngine extends SessionQueryEngine`
  只实现 `searchSessions` / `searchEvents`；读、trace、过滤继承官方的 live
  优先语义。一次检索 = PG GIN 候选（token 的 AND，召回超集，上限
  `maxCandidateDocuments`，确定性的最新优先）+ 逐查询的内存 FTS5 阶段验证
  （官方高亮标记计 match_count、排序一致、snippet 一致、cursor 一致）。该
  阶段分块插入并让出事件循环、支持取消。
- **语义**：整个查询是一个字面短语（查询是数据，不是 FTS 语法）；live 优
  先（live 会话的文档在内存派生、排除 PG 行，并经廉价的变更指纹跨检索复
  用）；会话/事件过滤、`availability`、cursor 分页绑定归一化请求指纹 +
  generation（语料移动 → `SESSION_QUERY_STALE_CURSOR`）。范围过滤原生比较
  ——不用 `CAST`——毫秒 epoch 时间戳两侧都可用。
- **Fail-closed 就绪**：首次全量 backfill 完成之前，检索抛
  `SESSION_QUERY_INDEX_FAILED` 并带 `N/M sessions indexed` 进度——绝不伪造
  空页。就绪之后，live 编辑立即可检索，已持久化会话由后台索引器补齐；对检
  查点尚未写入的已持久化会话执行 `searchEvents` 报索引滞后，绝不误报
  `SESSION_NOT_FOUND`。每次检索在 `queryTimeoutMs` 下运行；超时 reject 调
  用方、取消在途 PG 查询（`pg_cancel_backend`）、释放串行队列。
  `searchEvents` 的 live 目标不依赖索引。

### Real-DSH 集成（opt-in）

`test/integration/dsh-loader.test.js` 在临时 `HOME`/`DSH_HOME`/cwd 下、配一
次性 Postgres 启动真实 `dsh` CLI 与 loader，经文档化的 profile patch 挂载
本包，并跑三次真实 `dsh` 启动：**write**（探针插件经 `ctx.sessionPersistence`
创建会话、带种子的 fork 子会话并 flush）、**agent**（`dsh headless "<task>"`
且模型凭证被清掉——生产 live 写路径在 JSONL 禁用下持久化真实会话）、
**read**（一个全新的 loader 进程重开一切：完整事件日志、跨进程 write-open +
append + flush + 重读、`stat`/`list` 可见性，以及断言没有写入任何
`.jsonl.zstd` 文件的阴性对照）。全部一次性；绝不触碰真实 DSH home 或任何
live profile。近期运行：docker 路径连续五次以上绿，探针父会话、fork 子会
话与真实 agent 会话全部 materialized 且 seq 连续，零残留容器或临时目录。
旋钮：`DSH_PG_PROTO_INTEGRATION=0` 跳过该套件；
`DSH_PG_PROTO_INTEGRATION_KEEP=1` 保留 fixture 与容器以便检查。

</details>

-----

<a id="further-exploration"></a>
## Further Exploration（延伸阅读）

- [Session persistence 子系统](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md)——
  本包实现的上游服务契约、handle 语义、flush 检查点与崩溃恢复。
- [Session query 子系统](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/session-query.md)——
  `./query` 引擎实现的检索服务契约。
- [JSONL 持久化 backend](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md)与
  官方 SQLite backend——本包替换的默认持久化 provider。
- [`docs/switch-sqlite-to-postgres.md`](docs/switch-sqlite-to-postgres.md)
  （[中文](docs/switch-sqlite-to-postgres.zh.md)）——把既有部署从 SQLite
  迁到 PostgreSQL 的运维流程。

-----

<a id="model-experience"></a>
## Model Experience（模型体验）

### 恢复的会话历史

#### 模型看到什么

本包不加 prompt 或 schema。Resume 经标准持久化 seam 把存储的 surface 事件
还原为消息历史；被打断的最后一轮由 harness 的常规 resume 路径修复。

#### Token 影响

常规持久化零 token 开销。还原历史的成本与当前请求封装不因本 backend 改变。

#### KV Cache 影响

持久化不改写 live 请求前缀。重建的历史、封装与模型路由匹配时，resume 的
loop 可以复用 provider 缓存。

## Known Limitations and Deferred Work（已知限制与未做事项）

<a id="known-limitations-and-deferred-work"></a>

这些限制定义本包保证的边界。它们是当前的包约束，不是任务清单。

- **npm 的 peer 安装摩擦**——把本包独立地用普通 `npm install` 安装会因 0.4
  传递 peer 冲突报 `ERESOLVE`。绕过它的办法：`npm install --force`；把全树
  devDependencies 升级；或装进一个「宿主 profile 的 `node_modules` 已提供
  `@deepseek-ai/*` peer」的显式策划闭包——这是预期的部署形态，集成测试也
  是这么装的。`--legacy-peer-deps` 不是可用的 workaround：它不装 peer，
  全新 clone 后跑 `npm test` 会报 `ERR_MODULE_NOT_FOUND`。
- **Fork 前缀等待有界，不是无限**——DSH 0.4 continuation fork 最多等 5 s
  让父会话存到 `endSeq`；一直存不到则以
  `SESSION_FORK_PREFIX_NOT_PERSISTED` 使 fork 失败，不阻塞。
- **删除认领按设计是跨进程的**——`reserveDeletion` 取得与写 open 同一个
  Postgres advisory 认领，且没有已存历史的 id 同样能取得保留：删除未知 id
  也会在该保留存续期间持住该 id 的跨进程锁。
- **检索派生表由会话行持有**——`pgsp_search_doc`/`pgsp_search_index` 行经
  `ON DELETE CASCADE` 从 `pgsp_session` 级联，删除会话会原子地移除其检索文
  档与检查点；检索侧没有独立的保留机制。
- **SQLite 历史导入在带外**——provider 内没有首次打开导入；迁移既有
  SQLite 库是独立的运维步骤（见
  [`docs/switch-sqlite-to-postgres.md`](docs/switch-sqlite-to-postgres.md)）。
  迁移工具本身不在本包内。JSONL（`.jsonl.zstd`）导入未实现；本 backend 从
  空开始。
- **无冷归档 / compaction**——SQLite provider 的派生表、归档维护与
  `VACUUM` 路径没有对应物；`list()` 是单次不分页扫描。
- **无 schema 升级链**——`pgsp_meta.schema_version` 拒绝陌生版本但不带迁移
  路径。
- **多 build 并发访问**——两个 harness build 共用一库必须对 schema 达成一
  致；版本闸拒绝静默不一致的 build，但没有协调机制。
- **租约语义**——没有续租 TTL：活 writer 的认领只在其连接存活期间精确成
  立；`SessionOwnershipLostError` 在 token 不匹配时触发，不是在超时空闲时。
- **Tombstone 窗口**——优雅关闭会抹除创建后从未 append 的会话；持有者在
  `create` 与首次物化之间死亡会留下一条未物化行占住 id，直到手工删除。
  drain 失败的 close 刻意保留该行，让残留保持可检查。
- **Fork 共享**——只有复制式 backend；会话行之间共享已存父前缀未实现。
- **live 会话下的插件重载**——按 seam 契约重载让 writer 高声失败；无再收
  养，无额外处理。
- **每次检索的召回有上限**——落在 `maxCandidateDocuments`（最新优先）之外
  的极旧文档里的匹配，在更新的文档不再命中之前不会浮出；逐查询的内存 FTS5
  阶段把候选页放在内存里（受上限约束）；live 会话变更指纹假设日志只追加
  ——这正是持久化 seam 已有的保证。

<a id="dev-note"></a>
### Dev Note

<details>
<summary>维护者的工作上下文——点开展开</summary>

None.

</details>
