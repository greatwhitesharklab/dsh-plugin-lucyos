/**
 * Real-DSH integration probe for the PostgreSQL session persistence provider
 * (#387) and the PG-native sessionQuery service (#448). Loaded by the real
 * cordis loader as a profile patch plugin; drives `ctx.sessionPersistence`
 * and `ctx.sessionQuery` inside the harness process and reports its
 * observations as JSON.
 *
 * Modes (environment):
 * - `PG_PROBE_MODE=write` — create a parent session (2 events), a seeded fork
 *   child (inherited marker + own event), flush, stat and list; write the ids
 *   and expectations to `PG_PROBE_REPORT`.
 * - `PG_PROBE_MODE=read` — with `PG_PROBE_REQUEST` (JSON from the write
 *   phase): reopen both sessions read-only in THIS process, validate event
 *   contiguity, content, and the inherited marker; then write-open the parent,
 *   append two more events, flush, and re-read. Exit code 0 = all checks pass.
 * - `PG_PROBE_MODE=search-write` (#448) — seed the full-text corpus
 *   (`PG_PROBE_SEARCH_TOTAL` sessions of realistic mixed-script text), then,
 *   when `PG_PROBE_SEARCH_INDEX_FIRST` is set, index exactly that many
 *   sessions via one bounded indexer pass and exit — leaving the rest of the
 *   backlog for the next process (the crash-restart resume scenario).
 * - `PG_PROBE_MODE=search-read` (#448) — with the same corpus environment:
 *   probe the not-ready gate for speed, resume the backlog in one bounded
 *   pass (the index checkpoints decide what is re-read), run the differential
 *   against a locally-constructed official SQLite engine over the SAME
 *   persistence, verify write convergence and cursor staleness (driving the
 *   indexer explicitly because the integration profiles disable the
 *   background loop and #466 makes inline sync opt-in), and report.
 *
 * The probe is a test fixture: it is copied beside the profile patch file at
 * test time, is never mounted in any production profile, and exits the process
 * explicitly so the harness boot does not proceed to its app main.
 */

import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SESSION_FORMAT_VERSION } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Context } from '@deepseek-ai/cordis'
import SessionQuerySqlite from '@deepseek-ai/dsh-session-query-sqlite'

export const name = 'pg-probe'

/**
 * Caller-fiber admission: the query engine's internals read `ctx.sessions`
 * and friends through dynamically-admitted proxies, so the probe fiber must
 * admit them or every search call throws "cannot get property without inject".
 */
export const inject = ['sessions', 'sessionProjections', 'sessionPersistence', 'sessionQuery']

/** Timestamp base shared by every fixture event, keeps `time` monotonic. */
const BASE_TIME = 1_766_000_000_000

function makeHeader(id, cwd, overrides = {}) {
  return { version: SESSION_FORMAT_VERSION, id, createdAt: BASE_TIME, cwd, isSeeded: false, ...overrides }
}

function turnStart(seq, turn) {
  return { type: 'turn/start', seq, time: BASE_TIME + seq, data: { turn } }
}

function turnEnd(seq, turn) {
  return { type: 'turn/end', seq, time: BASE_TIME + seq, data: { turn, reason: { kind: 'completed' } } }
}

function endSeed(seq) {
  return { type: 'session/end-seed', seq, time: BASE_TIME + seq, data: { inherited: true } }
}

function check(ok, message, failures) {
  if (!ok) failures.push(message)
  return ok
}

/** Validate one read slice: contiguous seqs and expected event identities. */
function validateEvents(id, slice, expected, failures) {
  const { events } = slice
  check(events.length === expected.length, `${id}: event count ${events.length} != ${expected.length}`, failures)
  events.forEach((event, index) => {
    check(event.seq === index, `${id}: seq at index ${index} is ${event.seq}`, failures)
    check(event.type === expected[index], `${id}: type at seq ${index} is ${event.type}, expected ${expected[index]}`, failures)
  })
  return events
}

function snapshotOf(snapshot, failures, id) {
  check(snapshot !== undefined, `${id}: stat snapshot missing`, failures)
  check(snapshot?.header?.id === id, `${id}: stat header id mismatch`, failures)
  return { id: snapshot?.header?.id, revision: typeof snapshot?.revision === 'string' || typeof snapshot?.revision === 'number' ? String(snapshot.revision) : undefined }
}

/**
 * Run one probe mode against `ctx.sessionPersistence` and return the report.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 */
async function probe(ctx) {
  const mode = process.env.PG_PROBE_MODE
  const cwd = process.env.PG_PROBE_CWD ?? process.cwd()
  const failures = []
  if (mode === 'search-write') return probeSearchWrite(ctx, failures)
  if (mode === 'search-read') return probeSearchRead(ctx, failures)
  const service = await new Promise((resolve, reject) => {
    ctx.inject(['sessionPersistence'], child => resolve(child.sessionPersistence))
    // Unreachable in practice: the postgres provider is mounted in the same
    // composition; a loader failure surfaces before this timer matters.
    setTimeout(() => reject(new Error('sessionPersistence was never injected')), 60_000)
  })

  if (mode === 'write') {
    const idA = `pg-int-parent-${Date.now()}-${randomUUID().slice(0, 8)}`
    const idB = `pg-int-child-${Date.now()}-${randomUUID().slice(0, 8)}`

    const parent = await service.create(makeHeader(idA, cwd))
    await parent.append([turnStart(0, 0), turnEnd(1, 0)])
    await parent.flush()

    const child = await service.create(makeHeader(idB, cwd, { isSeeded: true }), {
      inheritedEventCount: 2,
      parentSource: {
        sessionId: idA,
        endSeq: 2,
        events: [turnStart(0, 0), turnEnd(1, 0), endSeed(2), turnStart(3, 1)],
      },
    })
    await child.append([turnEnd(4, 1)])
    await child.flush()

    const statA = await service.stat(idA)
    const statB = await service.stat(idB)
    const listed = await service.list()
    const listedIds = listed.map(entry => entry.header.id)

    check(statA !== undefined, `write: stat(${idA}) undefined`, failures)
    check(statB !== undefined, `write: stat(${idB}) undefined`, failures)
    check(listedIds.includes(idA) && listedIds.includes(idB), `write: list misses created sessions: ${JSON.stringify(listedIds)}`, failures)
    check(statB?.header?.isSeeded === true, 'write: child stat header isSeeded !== true', failures)

    await parent.close()
    await child.close()

    return {
      mode,
      failures,
      sessions: {
        [idA]: { expectEvents: ['turn/start', 'turn/end'], expectInherited: 0, stat: snapshotOf(statA, failures, idA) },
        [idB]: {
          expectEvents: ['turn/start', 'turn/end', 'session/end-seed', 'turn/start', 'turn/end'],
          expectInherited: 2,
          stat: snapshotOf(statB, failures, idB),
        },
      },
    }
  }

  if (mode === 'read') {
    const request = JSON.parse(readFileSync(process.env.PG_PROBE_REQUEST, 'utf8'))
    const list = await service.list()
    const listIds = list.map(entry => entry.header.id)
    const observations = {}

    for (const [id, expectation] of Object.entries(request.sessions)) {
      const reader = await service.open(id, 'read')
      const slice = await reader.read()
      check(reader.header.isSeeded === expectation.expectEvents.includes('session/end-seed'), `${id}: read handle header isSeeded mismatch`, failures)
      await reader.close()
      const events = validateEvents(id, slice, expectation.expectEvents, failures)
      if (events.length > 0) {
        const seedIndex = expectation.expectEvents.indexOf('session/end-seed')
        if (seedIndex >= 0) {
          check(events[seedIndex]?.data?.inherited === true, `${id}: inherited marker data missing at seq ${seedIndex}`, failures)
        }
        const handle = await service.open(id, 'write')
        // Cross-process proof: write-open succeeds only when the write
        // phase's ownership claim (advisory + row) was released by close.
        const before = await handle.read()
        check(before.events.length === expectation.expectEvents.length, `${id}: write-open read ${before.events.length} events`, failures)
        const nextSeq = before.events.length
        await handle.append([turnStart(nextSeq, nextSeq / 2), turnEnd(nextSeq + 1, nextSeq / 2)])
        await handle.flush()
        const after = await handle.read()
        check(after.events.length === nextSeq + 2, `${id}: post-append read ${after.events.length} events, expected ${nextSeq + 2}`, failures)
        await handle.close()
        // Reopen read-only: the appended batch must be durable already.
        const rereader = await service.open(id, 'read')
        const reread = await rereader.read()
        await rereader.close()
        check(reread.events.length === nextSeq + 2, `${id}: reopen read ${reread.events.length} events, expected ${nextSeq + 2}`, failures)
        expectation.expectEvents = [...expectation.expectEvents, 'turn/start', 'turn/end']
        observations[id] = { reopened: true, crossProcessAppend: nextSeq, finalEvents: reread.events.length }
      }
    }

    const agent = request.agentSession ?? {}
    const harnessSessions = []
    if (agent.expectCwd !== undefined) {
      const matches = listIds.filter(id => !id.startsWith('pg-int-'))
      check(matches.length >= 1, `read: no harness session in list besides probe sessions (${JSON.stringify(listIds)})`, failures)
      for (const id of matches) {
        const snapshot = list.find(entry => entry.header.id === id)
        check(snapshot?.header?.cwd === agent.expectCwd, `read: harness session ${id} cwd ${snapshot?.header?.cwd} != ${agent.expectCwd}`, failures)
        if (snapshot?.header?.cwd === agent.expectCwd) {
          const agentReader = await service.open(id, 'read')
          const slice = await agentReader.read()
          check(slice.events.length >= (agent.minEvents ?? 1), `read: harness session ${id} has ${slice.events.length} events (< ${agent.minEvents ?? 1})`, failures)
          check(agentReader.header.isSeeded === false, `read: harness session ${id} unexpectedly seeded`, failures)
          await agentReader.close()
          harnessSessions.push({ id, events: slice.events.length, types: slice.events.map(event => event.type) })
        }
      }
    }

    check(listIds.length >= Object.keys(request.sessions).length, `read: list (${listIds.length}) misses probe sessions`, failures)
    return { mode, failures, observations, harnessSessions, listedSessions: listIds.length }
  }

  throw new Error(`unknown PG_PROBE_MODE ${JSON.stringify(mode)}`)
}

// ---------------------------------------------------------------------------
// #448 search modes

/** The corpus texts: mixed scripts and tokenizer edge cases, each with a needle. */
function searchCorpusTexts(index) {
  const flavors = [
    (needle) => [`alpha beta ${needle} closing`, `second event with ${needle} tail`],
    (needle) => [`${needle} ${needle} ${needle} ${needle}`],
    (needle) => [`自研 PG 会话搜索验证 ${needle}`, `${needle} 中文补充说明`],
    (needle) => [`café naïve ${needle} déjà vu`],
    (needle) => [`self-esteem ${needle} variant e2e`],
    (needle) => [`v1.2.3 release ${needle} 42`, `192.168.1.1 gateway ${needle}`],
    (needle) => [`see https://x.com/path?q=1 ${needle} docs`],
    (needle) => [`punct !!! ${needle} ?? done`],
  ]
  return flavors[index % flavors.length]('needle')
}

function messageEvents(texts) {
  return texts.map((text, index) => ({
    type: 'user/message',
    seq: index,
    time: 1_766_000_000_000 + index,
    data: createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }),
    surfaceOp: 'append',
  }))
}

async function seedSearchCorpus(service, total) {
  const ids = []
  for (let index = 0; index < total; index++) {
    const id = `pg-srch-${String(index).padStart(2, '0')}-${randomUUID().slice(0, 8)}`
    const texts = searchCorpusTexts(index)
    const header = { version: SESSION_FORMAT_VERSION, id, createdAt: 1_766_000_000_000 + index, cwd: '/tmp/pg-search-probe', isSeeded: false }
    const handle = await service.create(header)
    await handle.append(messageEvents(texts))
    await handle.flush()
    await handle.close()
    ids.push(id)
  }
  return ids
}

function searchServices(ctx) {
  // With the module-level inject above, apply's context admits the services
  // directly. Wait for both to appear before reporting them.
  const wait = (name) => new Promise((resolve, reject) => {
    const started = Date.now()
    const tick = () => {
      const service = ctx[name]
      if (service !== undefined && service !== null) return resolve(service)
      if (Date.now() - started > 60_000) return reject(new Error(`${name} was never injected`))
      setTimeout(tick, 50)
    }
    tick()
  })
  return Promise.all([wait('sessionPersistence'), wait('sessionQuery')])
    .then(([persistence, engine]) => ({ persistence, engine }))
}

/** Differential fixture: the official SQLite engine over its own context, sharing this persistence. */
async function mountOfficialTwin(persistence, connectionString, schema) {
  const child = new Context()
  child.sessions = { list: () => [], get: () => undefined }
  child.sessionProjections = { register: async () => ({ stateOf: () => ({ blank: true, lastPromptAt: null }) }), getProjections: () => undefined }
  // Bundle-style integrations override PG_PROBE_PROVIDER_SPEC to mount the
  // provider through their own export; package-local tests keep the bare
  // package name.
  const providerSpec = process.env.PG_PROBE_PROVIDER_SPEC || '@greatwhitesharklab/lucyos-session-persistence-postgres'
  const { apply: providerApply } = await import(providerSpec)
  await providerApply(child, { connectionString, schema, poolMax: 2 })
  const directory = mkdtempSync(join(tmpdir(), 'pg448-official-'))
  const engine = new SessionQuerySqlite(child, { path: join(directory, 'official.db') })
  return { engine, async close() { await child.sessionPersistence.close().catch(() => {}); await engine.close().catch(() => {}) } }
}

async function probeSearchWrite(ctx, failures) {
  const total = Number(process.env.PG_PROBE_SEARCH_TOTAL ?? 24)
  const indexFirst = Number(process.env.PG_PROBE_SEARCH_INDEX_FIRST ?? 0)
  const { persistence, engine } = await searchServices(ctx)
  const ids = await seedSearchCorpus(persistence, total)
  let resumeStats = null
  if (indexFirst > 0) {
    resumeStats = await engine.runIndexerPass({ maxSessions: indexFirst })
    check(resumeStats.committed === indexFirst, `first pass indexed ${resumeStats.committed}, expected ${indexFirst}`, failures)
  }
  return { mode: 'search-write', failures, corpusTotal: total, ids, indexedFirst: indexFirst, firstPassStats: resumeStats }
}

async function probeSearchRead(ctx, failures) {
  const total = Number(process.env.PG_PROBE_SEARCH_TOTAL ?? 24)
  const indexedFirst = Number(process.env.PG_PROBE_SEARCH_INDEX_FIRST ?? 0)
  const connectionString = process.env.DSH_PG_PROTO_CONNECTION_STRING
  const schema = process.env.PG_PROBE_SEARCH_SCHEMA
  const { persistence, engine } = await searchServices(ctx)
  const observations = {}

  // 1. The not-ready gate refuses fast instead of waiting for the library.
  const gateStart = Date.now()
  const gateError = await engine.searchSessions({ query: 'needle' }).then(() => null, (error) => error)
  const gateElapsedMs = Date.now() - gateStart
  check(gateError?.code === 'SESSION_QUERY_INDEX_FAILED', `gate error code: ${gateError?.code ?? 'none'}`, failures)
  check(gateElapsedMs < 10_000, `gate took ${gateElapsedMs}ms (must refuse fast, not wait for the backfill)`, failures)
  observations.gate = { code: gateError?.code ?? null, elapsedMs: gateElapsedMs, message: gateError?.message }

  // 2. Resume: the checkpoint rows decide what is read; completed sessions never re-read.
  const resume = await engine.runIndexerPass({ maxSessions: 1000 })
  check(resume.committed === total - indexedFirst, `resume committed ${resume.committed}, expected ${total - indexedFirst}`, failures)
  check(resume.markedReady === true, 'resume pass did not flip readiness', failures)
  observations.resume = resume

  // 3. Differential against the official SQLite engine on the same corpus.
  const twin = await mountOfficialTwin(persistence, connectionString, schema)
  const requests = [
    { query: 'needle' },
    { query: 'alpha beta' },
    { query: 'needle needle' },
    { query: '会话搜索' },
    { query: 'cafe' },
    { query: 'self-esteem' },
    { query: 'v1.2.3' },
    { query: 'needle', limit: 2 },
    { query: 'needle', eventFilters: [{ kind: 'type', values: ['user/message'] }] },
  ]
  const differentials = []
  for (const request of requests) {
    const ours = await engine.searchSessions(request)
    const official = await twin.engine.searchSessions(request)
    const same = JSON.stringify(ours.items) === JSON.stringify(official.items)
    if (!same) {
      failures.push(`differential mismatch for ${JSON.stringify(request)}`)
      differentials.push({ request, oursCount: ours.items.length, officialCount: official.items.length })
    } else {
      differentials.push({ request: request.query, hits: ours.items.length, match: true })
    }
  }
  const firstId = (await persistence.list()).map((entry) => entry.header.id).find((id) => id.startsWith('pg-srch-'))
  const oursEvents = await engine.searchEvents({ sessionId: firstId, query: 'needle' })
  const officialEvents = await twin.engine.searchEvents({ sessionId: firstId, query: 'needle' })
  check(JSON.stringify(oursEvents.items) === JSON.stringify(officialEvents.items), `event search mismatch for ${firstId}`, failures)
  await twin.close()
  observations.differentials = differentials

  // 4. Write convergence: a freshly persisted session becomes searchable.
  const freshId = `pg-srch-fresh-${randomUUID().slice(0, 8)}`
  const freshHandle = await persistence.create({ version: SESSION_FORMAT_VERSION, id: freshId, createdAt: Date.now(), cwd: '/tmp/pg-search-probe', isSeeded: false })
  await freshHandle.append(messageEvents(['brandnew convergence token evidence']))
  await freshHandle.flush()
  await freshHandle.close()
  // #466: the integration profiles disable the background indexer and inline
  // sync defaults to 0, so catch-up is driven explicitly here (the same
  // `runOnce` the background loop schedules).
  const convergencePass = await engine.runIndexerPass({ maxSessions: 1000 })
  check(convergencePass.remaining === 0, `convergence pass left ${convergencePass.remaining} sessions pending`, failures)
  const convergenceStart = Date.now()
  let converged = false
  for (;;) {
    const page = await engine.searchSessions({ query: 'brandnew convergence' })
    if (page.items.some((hit) => hit.header.id === freshId)) { converged = true; break }
    if (Date.now() - convergenceStart > 20_000) break
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  check(converged, 'the freshly persisted session never became searchable within 20s', failures)
  observations.convergence = { converged, elapsedMs: Date.now() - convergenceStart, pass: convergencePass }

  // 5. Cursor generations: pages bind request+generation; corpus movement stales them.
  const page1 = await engine.searchSessions({ query: 'needle', limit: 2 })
  check(page1.nextCursor !== undefined, 'needle page did not produce a continuation cursor', failures)
  const bumpHandle = await persistence.open(firstId, 'write')
  await bumpHandle.append([{
    type: 'turn/end', seq: 2, time: Date.now(),
    data: { turn: 1, reason: { kind: 'error', error: { message: 'cursor mover needle' } } },
  }])
  await bumpHandle.flush()
  await bumpHandle.close()
  // Drive the catch-up pass before asserting cursor staleness so the
  // generation bump is deterministic under #466's opt-in inline sync.
  const bumpPass = await engine.runIndexerPass({ maxSessions: 1000 })
  check(bumpPass.remaining === 0, `cursor bump pass left ${bumpPass.remaining} sessions pending`, failures)
  const staleError = await engine.searchSessions({ query: 'needle', limit: 2, cursor: page1.nextCursor }).then(() => null, (error) => error)
  check(staleError?.code === 'SESSION_QUERY_STALE_CURSOR', `expected STALE_CURSOR, got ${staleError?.code ?? 'no error'}`, failures)
  const freshPage = await engine.searchSessions({ query: 'cursor mover' })
  check(freshPage.items.some((hit) => hit.header.id === firstId), 'appended text not searchable after indexer catch-up', failures)
  observations.cursor = { stale: staleError?.code ?? null, freshHits: freshPage.items.length, pass: bumpPass }

  return { mode: 'search-read', failures, observations, corpusTotal: total, indexedFirst }
}

/**
 * Plugin entry. Runs the probe once the persistence service is injectable,
 * writes the JSON report, and exits the process with 0/1.
 * @param {import('@deepseek-ai/cordis').Context} ctx - plugin context.
 */
export async function apply(ctx) {
  const reportPath = process.env.PG_PROBE_REPORT
  // No mode configured (e.g. the agent phase mounts the same patch without
  // the probe): stay loaded as an inert plugin; do not touch the context.
  if (!process.env.PG_PROBE_MODE || reportPath === undefined) return
  let report
  let code = 0
  try {
    report = await probe(ctx)
    if (report.failures.length > 0) code = 1
  } catch (error) {
    report = { mode: process.env.PG_PROBE_MODE, failures: [String(error?.stack ?? error)] }
    code = 1
  }
  writeFileSync(reportPath, JSON.stringify(report, null, 2))
  console.error(`[pg-probe] mode=${report.mode} failures=${report.failures.length} -> ${reportPath}`)
  process.exit(code)
}
