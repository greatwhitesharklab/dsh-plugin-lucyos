# 会话持久化（PostgreSQL）

`@greatwhitesharklab/lucyos-session-persistence-postgres` 为 DeepSeek Harness 的 session-persistence seam（`ctx.sessionPersistence`）提供 PostgreSQL 后端，并在 `./query` 子路径提供 PG 原生 `ctx.sessionQuery` 全文检索后端。它是一个独立的 npm 包，直接实现上游持久化服务契约——不修改也不 fork 任何官方包——也可以作为更大 harness bundle 的依赖挂载。

## 它做什么

- 把 DeepSeek Harness 的会话事件日志存进 PostgreSQL，并从同一个数据库提供会话检索。
- 会话是 PostgreSQL schema 里的行；每次 append 都事务性提交，`flush` 是持久性屏障。
- 通过 PostgreSQL advisory locks 跨进程强制每会话单写者。
- `./query` 子路径在同一个 `ctx.sessionQuery` API 后面加入 PG 原生全文检索引擎，于是部署可以把存储和检索一起迁到 PostgreSQL。
- 由自身契约测试套件（116 个测试）对真实 PostgreSQL 验证；可选地在真实 DSH 进程内由隔离集成套件验证。

## 何时选它

当会话存储需要真实数据库服务器时选本 provider：跨进程单写者强制、事务性持久性、运维工具（`psql`、备份、监控），以及大到文件每会话存储不再舒服的规模。

当官方 SQLite 检索成为瓶颈（持久化迁移后的首次检索会全量串行重建语料）或检索状态需要与会话同库时，配合选 `./query` backend。只挂 persistence 也完全成立：官方 SQLite query backend 经持久化 seam 派生索引，在本 provider 之上继续工作，代价是那次重建。

## 包导出

| 导出 | 入口 | 挂载 |
|---|---|---|
| `.` | `src/index.js` | `ctx.sessionPersistence` PostgreSQL provider。 |
| `./query` | `src/query/index.js` | PG 原生 `ctx.sessionQuery` 引擎。 |
| `./package.json` | manifest | — |

## 兼容性

- **DeepSeek Harness：** 双轨。三个 `@deepseek-ai/*` session peer（`@deepseek-ai/dsh-session`、`@deepseek-ai/dsh-session-persistence`、`@deepseek-ai/dsh-session-query`）以 `peerDependencies` 声明，范围 `^0.3.0-rc.2 || ^0.4.0-alpha.1`（对 0.3.0-rc.2 seam 与 DSH 0.4 的删除 / continuation-fork seam 都做过验证）；`@deepseek-ai/cordis` 是第四个 peer，接受 `~4.2.0 || ~4.2.2-alpha.3`。peer 必须由宿主 profile 提供——与 harness 同一模块实例——不能装成拷贝。
- **Node：** `>= 22.13.0`（`engines` 字段）。检索 token oracle 需要 `node:sqlite` 的 FTS5 `fts5vocab`，22.13 起可用——常被引用的 22.5 下限对本用途是错的。
- **PostgreSQL：** 真实的 PostgreSQL 服务器；provider 首次挂载时由事务性迁移创建 schema。

## 源码与延伸阅读

- [GitHub 上的包 README](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/README.zh.md)——完整实现内部、已验证的契约行为与检索内部。
- [切换方案：SQLite → PostgreSQL](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/docs/switch-sqlite-to-postgres.zh.md)——运维流程、风险表、回滚与导入器操作手册。
- [上游持久化子系统](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md)与[会话检索子系统](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/session-query.md)——本包实现的服务契约。

下一步：[安装与配置](/zh/guide/packages/session-persistence-postgres/install-config) · [切库与限制](/zh/guide/packages/session-persistence-postgres/switch-limitations)
