# LucyOS

English | [简体中文](./README.zh-CN.md)

> An AI-native organization OS: run your company as a governed agent organization —
> the ledger is the only truth, process is data, and the measure of completeness
> is how few human interventions it needs.

## What LucyOS is

Not a chatbot framework. Not a swarm. An **organizational operating system** where:

- **Roles are configuration.** An org chart — orchestrator, builder, steward,
  workers — is declared as data; agents hold the roles and act within them.
- **One person or many.** A one-person company runs on decisions alone. Add
  people, and each brings an identity: agents resolve authority, permissions,
  and business answers from who they're talking to.
- **It runs as a service, not a chat window.** LucyOS instances coordinate
  through a single event ledger — every fact about the org lives in one place.

## The North Star: human non-participation as the metric

LucyOS has exactly one measure of completeness: **how few human interventions
it still needs**.

- Fewer interventions, more complete. Today it needs humans to merge PRs,
  approve designs, and adjudicate ambiguity; every such gate that gets
  datafied and automated is one step back for the human.
- Criteria must be machine-decidable: whether a transition passes, which lane
  a card belongs to, whether a reconciliation counts as passed — all derived
  from facts in the ledger, not case-by-case human verdicts.

## The five principles

Everything in LucyOS obeys these five; when they conflict, these win.

### 1. Recursive Self-Improvement (RSI)

> The system observes itself, modifies itself, verifies the change — and the
> change itself is auditable, rollbackable, and stoppable.

- Self-observation: facts about itself go into the ledger (not logs, not
  someone's memory)
- Self-modification: policy knowledge becomes behavior without a release
  cycle
- Self-verification: changes get observation windows and rollback paths

RSI takes the form of **accumulating knowledge**: skills (capability
knowledge), process data (procedural knowledge), memory (facts and lessons) —
three kinds of data assets. No training, no fine-tuning; when compute allows,
they become the model's training corpus.

### 2. State over Action (SOA)

> Don't define actions — define **state**; let agents read the state and
> decide for themselves.

- No hardcoded flows: no "dispatch X then Y" scripts — only the state surface
  (issues / PRs / labels / resource leases / release records)
- No schedulers: write reconcilers — compare actual vs expected state, close
  the gap
- State has exactly one source of truth: the same fact lives in one place;
  everything else is a view
- UI binds to state, not instances: entries survive session rotation

### 4. Human in the Loop (HITL)

> Humans hold the gates; machines handle facts. Machines never make
> irreversible decisions for people.

- Fixed gates: G1 design approval (human), G2 implementation verification
  (machine + acceptance), G3 merge & release (human), G4 production
  observation (human)
- Automation only takes reversible steps: what a reconciler may auto-assign
  is limited to reads, verifications, queues, retries; merges / releases /
  production writes always wait for humans
- Every automated decision leaves a trace: why dispatched, why waiting, why
  skipped — into the ledger
- Failure doesn't self-spin: repeated failure → suspend + escalate to a human

### 3. Everything is Resource (EIR)

> Everything is a resource: make it visible first, then talk about scheduling.

- Every consumable goes into one ledger: model concurrency, build slots, SIT
  locks, release windows, worktrees, time, human attention — all as leases
- Levels are queryable: one table answers "how many running, how many free,
  who holds what"
- Can't acquire → don't block or preempt: return the holder / queue position
  / ETA, and wait for the next free unit
- Resources unify as leases, preserving human rights and autonomy: machines
  can only book and queue — they can't take someone's slot

### 5. Value before Action (VbA)

> Can do ≠ should do. Doing nothing is a legitimate decision.

- Deterministic delivery systems judge by a simple test — $J = E[\Delta V] - C - R$
  (value delivered, minus cost, minus risk): no vanity
  metrics, no chasing task counts or token burn; the formula is a design
  abstraction — the concrete definition of value (knowledge accrual,
  exploratory payoff, human experience) is case-by-case
- Exploratory / research systems run separately: purposeless, failed,
  unexplainable-value actions are allowed — emergence, serendipity, and
  repurposing often come from what "looked useless at the time"; failure is
  information

## Status

Manifesto phase. Code arrives progressively from the beta plugin.

---

[![powered by dsh](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
