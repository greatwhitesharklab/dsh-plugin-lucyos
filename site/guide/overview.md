# Overview

LucyOS is an AI-native organization OS: run your company as a governed agent organization — the ledger is the only truth, process is data, and the measure of completeness is how few human interventions it needs. It is not a chatbot framework, and it is not a swarm.

## What LucyOS is

- **Roles are configuration.** An org chart — orchestrator, builder, steward, workers — is declared as data; agents hold the roles and act within them.
- **One person or many.** A one-person company runs on decisions alone. Add people, and each brings an identity: agents resolve authority, permissions, and business answers from who they are talking to.
- **It runs as a service, not a chat window.** LucyOS instances coordinate through a single event ledger — every fact about the organization lives in one place.

## The North Star: human non-participation as the metric

LucyOS has exactly one measure of completeness: **how few human interventions it still needs**. Today it needs humans to merge PRs, approve designs, and adjudicate ambiguity; every such gate that gets datafied and automated is one step back for the human. Criteria must be machine-decidable — whether a transition passes, which lane a card belongs to, whether a reconciliation counts as passed — all derived from facts in the ledger.

## The five principles

1. **Recursive Self-Improvement (RSI)** — The system observes itself, modifies itself, and verifies the change; the change itself is auditable, rollbackable, and stoppable. RSI takes the form of accumulating knowledge — skills (capability knowledge), process data (procedural knowledge), and memory (facts and lessons) — not training or fine-tuning.
2. **State over Action (SOA)** — Don't define actions, define state and let agents read it. No hardcoded flows and no schedulers: write reconcilers that compare actual vs expected state. State has exactly one source of truth; everything else is a view, and UI binds to state, not instances.
3. **Everything is Resource (EIR)** — Every consumable — model concurrency, build slots, SIT locks, release windows, worktrees, time, human attention — goes into one ledger as leases. Levels are queryable, and when a resource cannot be acquired the system returns the holder, queue position, or ETA instead of blocking or preempting.
4. **Human in the Loop (HITL)** — Humans hold the gates; machines handle facts. Fixed gates: G1 design approval (human), G2 implementation verification (machine + acceptance), G3 merge & release (human), G4 production observation (human). Automation only takes reversible steps, every automated decision leaves a trace in the ledger, and repeated failure suspends and escalates to a human.
5. **Value before Action (VbA)** — Can do ≠ should do; doing nothing is a legitimate decision. Deterministic delivery systems judge by `J = E[ΔV] - C - R` — value delivered minus cost and risk. Exploratory / research systems run separately and may allow purposeless or failed actions: failure is information.

## Status

Manifesto phase. Code arrives progressively from the beta plugin.

The first subpackage released under the LucyOS umbrella is [`@greatwhitesharklab/lucyos-session-persistence-postgres`](/guide/packages/session-persistence-postgres/overview): a PostgreSQL backend for the DeepSeek Harness session-persistence seam (`ctx.sessionPersistence`) and a PG-native `ctx.sessionQuery` full-text backend (`./query`). It is open source and available under the MIT License.

## Repository and links

- [greatwhitesharklab/dsh-plugin-lucyos](https://github.com/greatwhitesharklab/dsh-plugin-lucyos) — repository for the open-source packages under the LucyOS umbrella; see the root README for the manifesto and the root LICENSE for MIT terms.
- [Session persistence (PostgreSQL) — package README](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/README.md) ([中文](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/README.zh.md))
- [Switch plan: SQLite → PostgreSQL](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/docs/switch-sqlite-to-postgres.md) ([中文](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/packages/session-persistence-postgres/docs/switch-sqlite-to-postgres.zh.md))
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — upstream harness; see its [persistence subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md) and [session query subsystem](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/session-query.md) references.
- [License](https://github.com/greatwhitesharklab/dsh-plugin-lucyos/blob/main/LICENSE) — MIT.

## Where to go next

- [Session persistence (PostgreSQL) — Overview](/guide/packages/session-persistence-postgres/overview)
- [Install & configuration](/guide/packages/session-persistence-postgres/install-config)
- [Switch & limitations](/guide/packages/session-persistence-postgres/switch-limitations)
