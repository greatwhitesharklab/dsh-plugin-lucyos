# 概览

LucyOS 是一套 AI 原生组织操作系统：把公司作为一个有治理的 agent 组织来运行——账本是唯一真相，流程是数据，完成度的度量是它需要多少人介入。它不是聊天机器人框架，也不是 swarm。

## LucyOS 是什么

- **角色即配置。** 组织架构——编排者、builder、管家、worker——以数据声明；agent 持有角色，在角色边界内行动。
- **一个人也行，多个人也行。** 一人公司靠决策运转；加入的人各自带着身份：agent 根据「在和谁对话」解析权限、授权与业务答案。
- **它以服务形态运行，不是一个聊天窗口。** LucyOS 实例通过单一事件账本协同——组织的每一个事实都只存在于一处。

## 北极星：人的不参与为指标

LucyOS 的完成度只有一个度量：**这个系统还需要多少人介入**。今天它需要人合并 PR、批准设计、裁决歧义；每一个这样的闸门被数据化、被自动化，人就退出一步。判据必须可机判——一条迁移要不要放行、一张卡该在哪个泳道、一次对账算不算通过——全部由账本中的事实推导。

## 五条根原则

1. **Recursive Self-Improvement（RSI）**——系统能观测自己、修改自己、验证修改，且修改本身可审计、可回滚、可被叫停。RSI 的形态是积累知识——skill（能力知识）、流程数据（过程知识）、memory（事实与教训）——不训练、不微调模型。
2. **State over Action（SOA）**——别定义动作，定义状态，让 agent 读状态自己决定做什么。不写死流程、不造调度器：写 reconciler，对比实际状态与期望状态补差异。状态必须有唯一事实源，其他都是视图；UI 也绑状态不绑实例。
3. **Everything is Resource（EIR，一切皆资源）**——一切消耗——模型并发、构建槽、SIT 锁、发布窗口、worktree、时间、人的注意力——统一进租约账本。水位可查；拿不到时不阻塞、不抢占，返回 holder、位次或预计释放时间。
4. **Human in the Loop（HITL）**——人守闸门，机器管事实。闸门固定：G1 设计批准（人）、G2 实施验证（机器 + 验收）、G3 合并发布（人）、G4 线上观察（人）。自动化只做可逆步，每个自动决策进账本留痕，连续失败则挂起并上报给人。
5. **Value before Action（价值先于行动）**——能做 ≠ 该做，什么都不做也是合法决策。经营 / 交付这类确定性系统按 `J = E[ΔV] - C - R` 判断做不做（交付价值 − 成本 − 风险）；探索 / 研究类系统分开跑，允许无明确目的、试错和暂时无法解释价值的行动，失败也是信息。

## 状态

理念提出阶段。代码将自 beta 插件逐步迁入。

LucyOS 旗下首个开源子包是 [`@greatwhitesharklab/lucyos-session-persistence-postgres`](/zh/guide/packages/session-persistence-postgres/overview)：为 DeepSeek Harness 的 session-persistence seam（`ctx.sessionPersistence`）提供 PostgreSQL 后端，并在 `./query` 子路径提供 PG 原生 `ctx.sessionQuery` 全文检索后端。该包以 MIT 许可开源可用。

## 仓库与链接

- [greatwhitesharklab/dsh-plugin-lucyos](https://github.com/greatwhitesharklab/dsh-plugin-lucyos)——LucyOS 旗下一系列开源包的仓库；理念口径见根 README，MIT 许可条款见根 LICENSE。
- [会话持久化（PostgreSQL）——包 README](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/README.zh.md)（[English](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/README.md)）
- [切换方案：SQLite → PostgreSQL](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/docs/switch-sqlite-to-postgres.zh.md)（[English](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/docs/switch-sqlite-to-postgres.md)）
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)——上游 harness；参考其[持久化子系统](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md)与[会话检索子系统](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/session-query.md)文档。
- [许可证](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/LICENSE)——MIT。

## 接下来

- [会话持久化（PostgreSQL）——概览](/zh/guide/packages/session-persistence-postgres/overview)
- [安装与配置](/zh/guide/packages/session-persistence-postgres/install-config)
- [切库与限制](/zh/guide/packages/session-persistence-postgres/switch-limitations)
