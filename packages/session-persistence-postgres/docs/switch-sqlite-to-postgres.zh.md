# 切换方案：生产会话持久化 SQLite → PostgreSQL

[English](switch-sqlite-to-postgres.md) | 中文

> 本文是把会话持久化从 SQLite 迁到 PostgreSQL 的切换方案与操作记录。**运行中
> DSH profile 的持久化切换由其运维者在维护窗口执行，任何代码变更都不会自动翻转
> 运行中的 profile**；重启与回滚同样需要人工拍板（自动执行者无重启权）。

## 0. 已验证的前提（集成测试实证，非假设）

- 挂载方式与生产同构：临时 DSH_HOME/profile 下，`cordis.patch.yml` 禁默认
  provider + `insert` 本包，真实 DSH loader 加载成功，会话/事件/继承标记全链路
  持久化并跨进程重开验证（见 README "Real-DSH integration" 与
  `test/integration/dsh-loader.test.js`）。
- 本包 `Config` 已按 loader 要求实现 Standard Schema（更早的普通函数导出会在
  加载期 TypeError）。
- `apply` 对不可达 PG fail-fast：连接不上 → 进程拒绝启动。这是挂载期的保护，
  也是切换时的回滚信号。
- `ctx.sessionQuery` 无需替换：`dsh-session-query-sqlite` 不直读持久层，而是经
  `ctx.sessionPersistence`（`list()` + `readColdSessionLog`）派生 FTS 索引；换
  PG 后它继续工作，代价是索引随历史增长（见风险 5）。
- 典型的既有 DSH web profile 接线（`~/.dsh/profiles/web/cordis.patch.yml`）：
  禁 `session-persistence-jsonl` + 插 `session-persistence-sqlite`（root =
  `dshHomePath('sessions')`）；SQLite 首次 open 自动导入存量 JSONL。

## 1. 历史迁移（SQLite→PG 导入器）

历史迁移用带外的 SQLite→PG 导入器（操作手册见 §7；工具本身不在本包内）：
切换窗口内跑一次 `--apply`，旧会话事实（sessions/segments/events，含 fork 继承前缀
物理复制）完整进入 PG，seq 连续性在导入前逐会话校验，缺口/坏头/冷归档会话
fail-closed 整会话排除并留清单。派生表（FTS/投影等）不搬，换 provider 后由 seam
自动重建。仍未实现的：

- JSONL 源（`.jsonl.zstd`）导入仍缺——若某库还停在 JSONL 时代，先让 SQLite provider
  做一次 first-open import 再走本流程；
- 源库有冷归档段（`cold_segments` 非空，codec 254）时导入器拒绝对应会话（§7 前置检查）；
- 导入不是增量同步：停写窗口内做一次全量，窗口后源端新事件不会再进 PG。

## 2. 切换步骤（顺序执行；§3 是停写窗口）

| # | 步骤 | 停写窗口外可做 |
|---|---|---|
| 1 | PG 侧准备：建库建角色（`dsh_session` schema 由 provider 首次挂载自动迁移）；密码走 `.pgpass`/`PGPASSWORD`，**不进 profile 文件** | ✅ |
| 2 | 安装本包：`npm install @greatwhitesharklab/lucyos-session-persistence-postgres` 装进 profile（`~/.dsh/profiles/web`）或 vendor 进 profile 的 `node_modules`；`pg` 随包带上，不需要手工 copy 子包或 symlink `pg`（四个 `@deepseek-ai/*` 为 peer，由宿主 profile 提供） | ✅ |
| 3 | 预检挂载：临时 DSH_HOME 里用同款 patch（行名 `@greatwhitesharklab/lucyos-session-persistence-postgres`、`.../query`）跑一次隔离装包集成测试（`test/integration/dsh-loader.test.js`，PG 指向生产库的**演练库**），确认 loader 加载 + schema 迁移成功 | ✅ |
| 4 | **导入器演练**（§7）：dry-run 看缺口/codec 报告 → 对演练库 `--apply --limit` 抽样 → provider 往返抽查 | ✅ |
| 5 | 备份：冷拷贝 `~/.dsh/sessions/`（SQLite `.segments/` + 存量 `.jsonl.zstd`） | 窗口内首步亦可 |
| 6 | **停写窗口开始**：停 web 服务与所有 headless/sdk 进程（`pgrep dsh` 确认为空）；正常退出即完成 `session/disposed` 最后一次 drain | ❌ |
| 7 | **正式导入**（§7）：`--apply` 全量 + 退出码/报告核对（排除清单应为空或已知） | ❌ |
| 8 | 改 `cordis.patch.yml`（成对出现，与上次切换同构）：保留原 id/config/SQLite 禁用状态，`- id: session-persistence-sqlite` + `disabled: true`；`- insert: session-persistence-postgres` 的 `name` 设为 `@greatwhitesharklab/lucyos-session-persistence-postgres`（`connectionString: !!js process.env...` 或免密 URL + `schema: dsh_session`）；要 PG 原生搜索再插 query 行 `name: @greatwhitesharklab/lucyos-session-persistence-postgres/query`（`inject: [sessions, sessionProjections]`）并禁用 `session-query-sqlite`。**live profile 的修改本身是运维动作**，在维护窗口内执行 | ❌ |
| 9 | 重启 web（loader 启动时装配；PG 不可达会在启动期直接失败 → 回到 §4 回滚） | ❌ |
| 10 | 验证：发一个测试会话 → PG `pgsp_session.pgsp_event` 有行且 seq 连续；UI 列表/搜索可见新会话与**导入的旧会话**（§7.5 抽查 resume） | 窗口尾 |
| 11 | **停写窗口结束**；上线观察期一个工作日（看 PG 背景错误日志与 `dsh-web.log`） | — |
| 12 | 回滚预案见 §4，观察期内随时可走 | — |

连接串建议：`postgres://user@host:5432/db`（不带密码）+ `.pgpass`/`PGPASSWORD`，
或 harness 环境变量 `DSH_PG_PROTO_CONNECTION_STRING`。

## 3. 停写窗口

- **范围**：本机所有会该 root 的 DSH 进程（web 服务 + headless/sdk 任务）。
- **长度**：patch 修改 + 一次重启 + §2.8 验证，量级分钟级；卡在验证不过就当场回滚。
- **为什么必须**：运行中的进程持有 SQLite 写租约与内存态会话；provider 在
  运行期被 HMR 替换会让旧 writer 失败 loudly（seam 契约行为，无再收养）。
  换 backend 必须在「没有任何进程持有会话」的状态下做。

## 4. 回滚

1. `cordis.patch.yml` 恢复 SQLite 那对条目（或整个文件回退到备份）；
2. 重启 web；SQLite 数据全程未被 PG 阶段触碰，旧会话原样可见；
3. PG 里观察期产生的事件不迁回（缺导入器），需要留存则 `pg_dump` 归档；
4. 回滚本身不需要停写窗口（PG 侧此时只有一个观察期的写入量）。

## 5. 风险表（拍板时逐条过）

| # | 风险 | 现状/缓解 |
|---|---|---|
| 1 | 历史不可见 | §1；唯一硬缺口，是否可接受必须由人拍板 |
| 2 | PG 单点：不可达 → DSH 拒绝启动（fail-fast） | 需要 PG 侧 HA 与 `pg_dump` 定时备份；DSH 进程不重试降级到内存 |
| 3 | schema 升级链缺失 | `pgsp_meta` 版本闸只拒绝不迁移；DSH 升级若带 session 格式迁移，本包必须同步演进（上游 SQLite 的 migrations 无对应物） |
| 4 | 单写者语义 | 每个 provider 一条共享 lock-keeper 连接承载所有写 handle 的 Postgres advisory 锁（不再每 handle 独占连接），崩溃后连接关闭、stale row 被下一个 write-open 收养；无 TTL 租约——**同一库同时只允许一个 DSH 部署写** |
| 5 | 搜索索引派生成本 | `session-query-sqlite` 经 seam 重建索引；生产已是落盘 + 首查建索引 + 120s 超时，历史越大首查越慢 |
| 6 | 冷归档/compaction 缺失 | 体积只增，无 VACUUM 等价物；需要人工维护窗口（另行安排） |
| 7 | tombstone（create 后未 materialize 即 crash） | 残留行占住 id，需手工 DELETE；概率低（单条 INSERT 事务）但无自动 GC |
| 8 | 凭证管理 | 连接串不得进 profile 文件；`.pgpass`/env；错误信息已做免密脱敏 |
| 9 | 多 build 并发 | 版本闸拒绝 schema 不一致的 build 共库；无协调机制 |

## 6. 明确不做

- 本文档只描述流程；执行它（改 live profile、重启）由运维者在维护窗口拍板，仓库不自动化其中任何一步；
- 不做冷归档 / 全文检索生产实现（另行安排）；
- 不改 DSH 上游。

## 7. 导入器操作手册（命令级）

工具：带外的 SQLite→PG 导入器（不在本包内；下文命令按其原始调用名
`scripts/migrate-sqlite-to-pg.mjs` 记录）。依赖 Node 内建 `node:sqlite` +
`pg` 包（随本包安装）。
退出码：0 干净；1 有排除/异常/失败（清单已打印）；2 用法或配置错误。

### 7.1 前置检查（源库健康闸，一次 dry-run 全给）

- header 版本必须全是 4（当前 DSH 0.3.0-rc.2 的 SESSION_FORMAT_VERSION）；
- `cold_segments` 必须为空、events 无 codec 254/255——dry-run 的 codec 行直接可读；
  cold > 0 时对应会话会在 apply 阶段被拒（fail-closed），先处理冷归档或接受丢弃；
- 排除清单（seq 缺口/重复、坏头、头段缺失）应为空；不为空时逐会话人工裁决——
  导入器整会话排除，**绝不带缺口写入**。

### 7.2 凭据（不进命令行历史、不进 profile 文件）

env 文件，键 `PGHOST PGPORT PGUSER PGPASSWORD PGDATABASE
PGSCHEMA`（`#` 注释、可带引号）。解析优先级：`--to` > env 文件 > 进程 `PG*` 环境变量。
所有输出只出现 `user@host:port/database` 脱敏形；密码与事件正文永不打印。

### 7.3 dry-run（缺省动作，只读）

```bash
node scripts/migrate-sqlite-to-pg.mjs
```

读的是一次性点时快照（`serialize` 出副本再读，源库照常服务也安全）；
`--no-snapshot` 跳过快照直连只读。实测样例（生产规模数据库）：

```
sqlite: sessions=1448 segments=1448 events=591820
codec: json=419351 zstd=172469 cold=0 unreadable=0 other=0
header 版本: 4x1448
目标: <app-user>@<pg-host>:5432/dsh_sessions schema=dsh_session env-file=…
会话: 1448；可导入事件: 591820
dry-run：未写入任何库。确认后加 --apply 执行。
```

### 7.4 apply（停写窗口内；幂等可重跑）

```bash
node scripts/migrate-sqlite-to-pg.mjs --apply
```

每会话一个 PG 事务（失败整会话回滚、继续下一个）；重跑按库内 `next_seq` 判定：
相等 → already（0 新增）、偏小 → 断点续跑剩余事件、偏大 / 墓碑 → 异常清单。
中断后**重跑同一条命令即续跑**——不存在部分提交的会话。演练旋钮：
`--limit N`（按 session_id 升序取前 N）、`--session <id>`（可重复）、`--verbose`。

**NUL（`\u0000`）语义（早期演练翻车后修正）**：真实工具输出携带 U+0000，
PostgreSQL jsonb 解析器拒绝该转义（那次演练 1460 会话挂 1425 的根因）。现 `pgsp_event.payload`
与 `pgsp_session.header` 存 **JSON text**（`JSON.stringify`，`\u0000` 作为转义文本无损落
库，读端 `JSON.parse` 还原），`schema_version` 升至 2。

**PG 里已有旧形状数据（schema_version=1，例如早期演练残留的 35 会话）时——清空重导（推荐，统一编码）**：

```bash
psql -h <pg-host> -U <app-user> -d dsh_sessions \
  -c 'DROP SCHEMA IF EXISTS dsh_session CASCADE;'
node scripts/migrate-sqlite-to-pg.mjs --apply        # 重建 schema(v2) + 全量导入
```

旧版本库不清空会被版本闸直接拒绝（fail-fast），不存在新旧形状混写。同版本库的中断续跑
不需要清空，重跑 `--apply` 即可。

### 7.5 导入后校验（对 PG 跑）

```sql
-- 行数对账（应分别等于源 sessions / events 总数；fork 前缀已物理复制）
SELECT count(*) FROM dsh_session.pgsp_session;
SELECT count(*) FROM dsh_session.pgsp_event;
-- 每会话 seq 连续性：有返回行 = 有缺口，人工裁决
SELECT e.session_id, e.seq FROM dsh_session.pgsp_event e
WHERE e.seq > 0
  AND NOT EXISTS (SELECT 1 FROM dsh_session.pgsp_event x
                  WHERE x.session_id = e.session_id AND x.seq = e.seq - 1);
```

最终裁决是 provider 往返：`PostgresSessionPersistence` 直接挂在导入后的库上
`list` / `stat` / `open read`（集成测试同款配方），
或对演练库发真实会话后 UI 抽查旧会话可见、可 resume。

### 7.6 与切换窗口的编排

见 §2 表：dry-run 与演练（§2.4）在窗口外反复做；`--apply` 全量在停写窗口内、改
patch 之前（§2.7）。导入不是增量同步——窗口后源端新事件不会再进 PG，所以 apply
是窗口内最后一个数据步，其后立刻切 patch + 重启。

### 7.7 边界

- 派生表（FTS/投影）不搬，换 provider 后由 seam 自动重建；`cold_segments` 归档文件不搬；
- 源库全程只读（快照在系统临时目录，跑完即删）；不写 live `dsh_sessions` 之外的任何库；
- live 切换由人拍板（上线/回滚），本文档只沉淀实现 + 演练流程。
