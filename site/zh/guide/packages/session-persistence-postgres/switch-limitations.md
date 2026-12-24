# 切库与限制

## 把既有部署从 SQLite 切过来

切换运行中 profile 的持久化 backend 是维护窗口里的运维者动作：运行中的进程持有写认领与内存态会话，所以切换要在停写窗口、排空写路径后进行；回滚则恢复上一个 profile 行。本包不自动化其中任何一步。

精简流程——完整 12 步表、导入器操作手册与风险表见[切换方案](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/docs/switch-sqlite-to-postgres.zh.md)：

1. 准备 PostgreSQL 数据库与角色；`dsh_session` schema 由 provider 首次挂载自动迁移。密码走 `.pgpass` / `PGPASSWORD` / 环境变量，**不进 profile 文件**。
2. 把 `@greatwhitesharklab/lucyos-session-persistence-postgres` 装进 profile（`~/.dsh/profiles/web`）或 vendor 进去；`pg` 随包带上，四个 `@deepseek-ai/*` peer 由宿主 profile 提供。
3. 演练：在临时 DSH_HOME 里用同款 patch 对演练库跑隔离装包集成测试，并对带外的 SQLite→PG 导入器做 dry-run。
4. 备份 `~/.dsh/sessions/`（SQLite `.segments/` + 存量 `.jsonl.zstd`）。
5. 停写窗口开始：停 web 服务与所有 headless/sdk 进程（`pgrep dsh` 确认为空）。
6. 跑导入器全量 `--apply`（带外工具，不在本包内），核对退出码/报告；排除清单应为空或已知。
7. 改 `cordis.patch.yml`：保留原 id/config；`session-persistence-sqlite` + `disabled: true`；`insert` 带 `connectionString`/`schema` 的 `session-persistence-postgres` 行；要 PG 原生检索再插 `.../query` 行（`inject: [sessions, sessionProjections]`）并禁用 `session-query-sqlite`。
8. 重启 web；验证测试会话落入 `pgsp_session` / `pgsp_event` 且 seq 连续，UI 里旧会话可见、可 resume；上线观察期一个工作日；需要时恢复原 SQLite 行回滚。

**迁移边界：** JSONL（`.jsonl.zstd`）导入未实现——若某库还停在 JSONL 时代，先让 SQLite provider 做一次 first-open import。源库有冷归档段（`cold_segments` 非空）时导入器拒绝对应会话。导入不是增量同步，而是停写窗口内的一次全量。派生表（FTS/投影）不搬，换 provider 后由 seam 自动重建。

## 回滚

1. `cordis.patch.yml` 恢复 SQLite 那对条目（或整个文件回退到备份）。
2. 重启 web；SQLite 数据全程未被 PG 阶段触碰，旧会话原样可见。
3. PG 里观察期产生的事件不迁回（缺导入器）；需要留存则 `pg_dump` 归档。
4. 回滚本身不需要停写窗口。

## 拍板时逐条过的风险

- **PG 单点：** 数据库不可达 → DSH 拒绝启动（fail-fast）。需要 PG 侧 HA 与 `pg_dump` 定时备份；DSH 进程不重试、不降级到内存。
- **schema 升级链缺失：** `pgsp_meta.schema_version` 只拒绝陌生版本、不迁移；DSH 升级若带 session 格式迁移，本包必须同步演进。
- **单写者语义：** 每个 provider 一条共享 lock-keeper 连接承载所有写 handle 的 Postgres advisory 锁；崩溃后连接关闭、stale row 被下一个 write-open 收养；无 TTL 租约——**同一库同时只允许一个 DSH 部署写**。
- **搜索索引派生成本：** `session-query-sqlite` 经 seam 重建索引；历史越大，首查越慢。
- **冷归档 / compaction 缺失：** 体积只增，无 `VACUUM` 等价物；需要人工维护窗口。
- **Tombstone：** `create` 后未 materialize 即 crash 会留下占住 id 的行，需手工删除。
- **凭证管理：** 连接串不得进 profile 文件；走 `.pgpass`/env；浮出的错误已做免密脱敏。
- **多 build 并发：** 版本闸拒绝 schema 不一致的 build 共库；无协调机制。

## 已知限制（包 README）

- **npm 的 peer 安装摩擦**——把本包独立地用普通 `npm install` 安装会因 0.4 传递 peer 冲突报 `ERESOLVE`。绕过它的办法：`npm install --force`；把全树 devDependencies 升级；或装进一个「宿主 profile 的 `node_modules` 已提供 `@deepseek-ai/*` peer」的显式策划闭包——这是预期的部署形态。`--legacy-peer-deps` 不是可用的 workaround：它不装 peer，全新 clone 后跑 `npm test` 会报 `ERR_MODULE_NOT_FOUND`。
- **Fork 前缀等待有界，不是无限**——DSH 0.4 continuation fork 最多等 5 s 让父会话存到 `endSeq`；一直存不到则以 `SESSION_FORK_PREFIX_NOT_PERSISTED` 使 fork 失败，不阻塞。
- **删除认领按设计是跨进程的**——`reserveDeletion` 取得与写 open 同一个 Postgres advisory 认领，且没有已存历史的 id 同样能取得保留：删除未知 id 也会在该保留存续期间持住该 id 的跨进程锁。
- **检索派生表由会话行持有**——`pgsp_search_doc` / `pgsp_search_index` 行经 `ON DELETE CASCADE` 从 `pgsp_session` 级联，删除会话会原子地移除其检索文档与检查点；检索侧没有独立的保留机制。
- **SQLite 历史导入在带外**——provider 内没有首次打开导入；迁移既有 SQLite 库是独立的运维步骤，迁移工具本身不在本包内。JSONL（`.jsonl.zstd`）导入未实现；本 backend 从空开始。
- **无冷归档 / compaction**——SQLite provider 的派生表、归档维护与 `VACUUM` 路径没有对应物；`list()` 是单次不分页扫描。
- **无 schema 升级链**——`pgsp_meta.schema_version` 拒绝陌生版本但不带迁移路径。
- **多 build 并发访问**——两个 harness build 共用一库必须对 schema 达成一致；版本闸拒绝静默不一致的 build，但没有协调机制。
- **租约语义**——没有续租 TTL：活 writer 的认领只在其连接存活期间精确成立；`SessionOwnershipLostError` 在 token 不匹配时触发，不是在超时空闲时。
- **Tombstone 窗口**——优雅关闭会抹除创建后从未 append 的会话；持有者在 `create` 与首次物化之间死亡会留下一条未物化行占住 id，直到手工删除。drain 失败的 close 刻意保留该行，让残留保持可检查。
- **Fork 共享**——只有复制式 backend；会话行之间共享已存父前缀未实现。
- **live 会话下的插件重载**——按 seam 契约重载让 writer 高声失败；无再收养，无额外处理。
- **每次检索的召回有上限**——落在 `maxCandidateDocuments`（最新优先）之外的极旧文档里的匹配，在更新的文档不再命中之前不会浮出；逐查询的内存 FTS5 阶段把候选页放在内存里（受上限约束）；live 会话变更指纹假设日志只追加——这正是持久化 seam 已有的保证。

## 延伸阅读

- [切换方案：生产会话持久化 SQLite → PostgreSQL](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/docs/switch-sqlite-to-postgres.zh.md)
- [包 README——Known Limitations and Deferred Work](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/README.zh.md#known-limitations-and-deferred-work)
