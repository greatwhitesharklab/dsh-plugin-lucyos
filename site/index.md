---
layout: home

hero:
  name: LucyOS
  text: An AI-native organization OS on DeepSeek Harness
  tagline: Roles as configuration, the ledger as the single source of truth, and human interventions as the completeness metric. Manifesto phase — the first open-source package is available.
  actions:
    - theme: brand
      text: Get started
      link: /guide/overview
    - theme: alt
      text: GitHub
      link: https://github.com/greatwhitesharklab/dsh-plugin-lucyos

features:
  - title: AI-native organization OS
    details: Not a chatbot framework and not a swarm. Run your company as a governed agent organization that runs as a service, not as a chat window.
  - title: Roles are configuration
    details: An org chart — orchestrator, builder, steward, workers — is declared as data; agents hold roles and act within them. One person or many — added people bring identities, and agents resolve authority, permissions, and business answers from who they are talking to.
  - title: The ledger is the single source of truth
    details: LucyOS instances coordinate through a single event ledger; every fact about the organization lives in one place. State over action — reconcilers compare actual and expected state instead of hardcoded flows.
  - title: Humans hold the gates
    details: Human in the Loop. Humans keep the design, merge/release, and production-observation gates; machines handle facts and only take reversible steps. Every automated decision leaves a trace in the ledger.
  - title: Open-source PostgreSQL persistence
    details: The first package released under the LucyOS umbrella — @greatwhitesharklab/lucyos-session-persistence-postgres — adds PostgreSQL session persistence and PG-native full-text session search to DeepSeek Harness.
  - title: Manifesto phase
    details: LucyOS is in its manifesto phase; code arrives progressively from the beta plugin. The first subpackage, @greatwhitesharklab/lucyos-session-persistence-postgres, is open source and available under the MIT License in this repository.
---
