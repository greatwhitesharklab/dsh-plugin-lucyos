---
layout: home

hero:
  name: LucyOS
  text: 运行在 DeepSeek Harness 之上的 AI 原生组织操作系统
  tagline: 角色即配置，账本是唯一事实源，人的介入是完成度的度量。当前处于理念提出阶段——首个开箱子包已开源可用。
  actions:
    - theme: brand
      text: 开始使用
      link: /zh/guide/overview
    - theme: alt
      text: GitHub
      link: https://github.com/greatwhitesharklab/dsh-plugin-lucyos

features:
  - title: AI 原生组织操作系统
    details: 不是聊天机器人框架，也不是 swarm。把公司作为一个有治理的 agent 组织来运行，以服务形态而非聊天窗口存在。
  - title: 角色即配置
    details: 组织架构——编排者、builder、管家、worker——以数据声明；agent 持有角色，在角色边界内行动。一个人也行，多个人也行：加入的人各自带着身份，agent 根据「在和谁对话」解析权限、授权与业务答案。
  - title: 账本是唯一事实源
    details: LucyOS 实例通过单一事件账本协同；组织的每一个事实都只存在于一处。State over Action——用 reconciler 对比实际与期望状态补差异，而不是写死流程。
  - title: 人守闸门
    details: Human in the Loop。人守设计、合并发布与线上观察的闸门；机器管事实，只做可逆步骤。每个自动决策都在账本里留痕。
  - title: 开源 PostgreSQL 持久化
    details: LucyOS 旗下首个开源包——@greatwhitesharklab/lucyos-session-persistence-postgres——为 DeepSeek Harness 提供 PostgreSQL 会话持久化与 PG 原生全文会话检索。
  - title: 理念提出阶段
    details: LucyOS 当前处于理念提出阶段，代码将自 beta 插件逐步迁入。首个子包 @greatwhitesharklab/lucyos-session-persistence-postgres 已在本仓库以 MIT 许可开源可用。
---
