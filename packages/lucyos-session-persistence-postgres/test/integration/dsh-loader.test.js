/**
 * Real-DSH process integration for the PostgreSQL session persistence provider
 * (#387). One command:
 *
 *   npm --prefix packages/lucyos-session-persistence-postgres run test:integration
 *
 * What it does, entirely inside temporary directories (never touches the real
 * ~/.dsh, ~/.lucyos, or any live profile):
 *
 *  1. starts a one-shot throwaway Postgres (docker, postgres:17-alpine, random
 *     password and host port, container removed afterwards);
 *  2. materializes a fresh `headless` profile under a temporary DSH_HOME by
 *     booting the real `dsh` CLI once (`dsh headless --help`);
 *  3. installs the provider into the profile environment by hand (copies the
 *     package into `<profile>/node_modules`, symlinks `pg` from this
 *     subpackage's node_modules and the three runtime peers from the running
 *     DSH install, copies the probe plugin beside the profile patch file);
 *  4. writes the README's profile patch (`cordis.patch.yml`): JSONL disabled,
 *     PostgreSQL provider inserted, probe inserted;
 *  5. write phase — real loader boots the composition; the probe creates a
 *     session + a seeded fork child through `ctx.sessionPersistence`, flushes,
 *     stats and lists, and exits;
 *  6. agent phase — `dsh headless "<task>"` (keyless: model credentials are
 *     scrubbed from the child env) drives the production live write path;
 *  7. read phase — a NEW loader process reopens every session, validates the
 *     full event logs (contiguity, content, inherited marker), write-opens the
 *     parent (cross-process ownership release proof), appends, flushes,
 *     re-reads, and checks the harness session's stat/list visibility.
 *
 * Skips (with instructions) when `dsh` or docker is unavailable, or when
 * `DSH_PG_PROTO_INTEGRATION=0` is set.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, cpSync, symlinkSync, readFileSync, existsSync, readdirSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const SUBPACKAGE = resolvePath(HERE, '..', '..')

/** Unique schema per run so reruns over one database cannot collide. */
const SCHEMA = `pgsp_i_${Date.now().toString(36)}_${randomUUID().slice(0, 8).replaceAll('-', '')}`

// ---------------------------------------------------------------------------
// Environment discovery (skip conditions)

/** Find the real `dsh` CLI and the install root whose node_modules holds its packages. */
function resolveDsh() {
  const pathDirs = (process.env.PATH ?? '').split(':')
  for (const dir of pathDirs) {
    if (dir === '') continue
    const candidate = join(dir, 'dsh')
    if (!existsSync(candidate)) continue
    let real
    try { real = realpathSync(candidate) } catch { continue }
    // Walk up from the binary to the node_modules that owns the dsh package.
    let current = dirname(real)
    for (let depth = 0; depth < 6; depth++) {
      if (existsSync(join(current, 'node_modules', '@deepseek-ai', 'dsh-session-persistence'))) {
        return { bin: candidate, peerRoot: join(current, 'node_modules') }
      }
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  }
  return null
}

/** True when the docker daemon answers within a few seconds. */
function dockerReady() {
  const result = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 10_000, encoding: 'utf8' })
  return result.status === 0
}

// ---------------------------------------------------------------------------
// One-shot Postgres (docker), modeled on scripts/provision-pg.sh mode 3

function startPostgres(rootLabel) {
  const container = `dsh-pg-int-${Date.now()}-${randomUUID().slice(0, 8)}`
  const user = 'pgint'
  const adminDb = 'pgint'
  const password = randomUUID().replaceAll('-', '')
  spawnSync('docker', ['rm', '-f', container], { timeout: 30_000 })
  const run = spawnSync('docker', [
    'run', '-d', '--name', container, '--rm',
    '-e', `POSTGRES_USER=${user}`,
    '-e', `POSTGRES_PASSWORD=${password}`,
    '-e', `POSTGRES_DB=${adminDb}`,
    '-p', '127.0.0.1:0:5432',
    'postgres:17-alpine',
  ], { encoding: 'utf8', timeout: 120_000 })
  assert.equal(run.status, 0, `docker run failed: ${run.stderr}`)
  // Record the container for the fail-safe sweeper immediately: a throw after
  // `docker run` (readiness, CREATE DATABASE) must still leave a stoppable
  // handle behind — this is what leaked a container on the first flaky run.
  runningContainers.add(container)
  const port = parseHostPort(spawnSync('docker', ['port', container, '5432'], { encoding: 'utf8', timeout: 10_000 }).stdout)
  // Ready means "the image entrypoint finished": pg_isready already answers
  // during the entrypoint's temporary bootstrap server, when POSTGRES_DB does
  // not exist yet, so a plain readiness probe races CREATE DATABASE. Probe the
  // admin database itself instead.
  let ready = false
  for (let attempt = 0; attempt < 45; attempt++) {
    const probe = spawnSync('docker', ['exec', container, 'psql', '-U', user, '-d', adminDb, '-c', 'SELECT 1'], { encoding: 'utf8', timeout: 10_000 })
    if (probe.status === 0) { ready = true; break }
    spawnSync('sleep', ['1'])
  }
  assert.ok(ready, `postgres container ${container} (${rootLabel}) never became ready`)
  const database = `dsh_pg_int_${Date.now().toString(36)}`
  const created = spawnSync('docker', ['exec', container, 'psql', '-U', user, '-d', adminDb, '-c', `CREATE DATABASE ${database}`], { encoding: 'utf8', timeout: 15_000 })
  assert.equal(created.status, 0, `CREATE DATABASE failed: ${created.stderr}`)
  const connectionString = `postgres://${user}:${password}@127.0.0.1:${port}/${database}`
  return {
    container,
    connectionString,
    async stop() {
      spawnSync('docker', ['rm', '-f', container], { timeout: 30_000 })
    },
  }
}

/** Every container this process started; removed again by the fail-safe sweeper. */
const runningContainers = new Set()

/** Remove every container this process started, even after a mid-start throw. */
async function stopAllContainers() {
  for (const container of [...runningContainers]) {
    spawnSync('docker', ['rm', '-f', container], { timeout: 30_000 })
    runningContainers.delete(container)
  }
}

function parseHostPort(output) {
  const match = /:(\d+)\s*$/m.exec(output ?? '')
  assert.ok(match, `cannot parse docker port output: ${JSON.stringify(output)}`)
  return Number(match[1])
}

// ---------------------------------------------------------------------------
// Profile + provider installation (temporary DSH_HOME only)

function scrubbedEnv(root, extra = {}) {
  // Allowlist: no model keys, no real-home paths — keyless and home-isolated
  // by construction. PG credentials travel through the environment only.
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: join(root, 'home'),
    DSH_HOME: join(root, 'dsh-home'),
    LUCY_HOME: join(root, 'home', '.lucyos'),
    TERM: 'dumb',
    NO_COLOR: '1',
    ...extra,
  }
}

function runDsh(args, env, timeoutMs = 180_000) {
  const dsh = resolveDsh()
  return new Promise((resolveRun) => {
    const child = spawn(dsh.bin, args, { cwd: join(dirname(env.DSH_HOME), 'cwd'), env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs)
    child.stdout.on('data', chunk => { stdout += chunk })
    child.stderr.on('data', chunk => { stderr += chunk })
    child.on('error', (error) => { clearTimeout(timer); resolveRun({ code: -1, stdout, stderr: `${stderr}\n${String(error)}` }) })
    child.on('close', (code) => { clearTimeout(timer); resolveRun({ code, stdout, stderr }) })
  })
}

/** Copy the provider into the profile environment and wire its dependencies. */
function installProvider(profileDir, dsh) {
  const nodeModules = join(profileDir, 'node_modules')
  const mount = join(nodeModules, '@greatwhitesharklab', 'lucyos-session-persistence-postgres')
  mkdirSync(mount, { recursive: true })
  for (const entry of readdirSync(SUBPACKAGE)) {
    if (entry === 'node_modules' || entry === 'test' || entry === '.gitignore') continue
    cpSync(join(SUBPACKAGE, entry), join(mount, entry), { recursive: true })
  }
  // Runtime dependency: symlink this subpackage's installed pg (hoisted-style).
  symlinkSync(join(SUBPACKAGE, 'node_modules', 'pg'), join(nodeModules, 'pg'), 'dir')
  // Peers: symlink the exact module files the running harness itself imports,
  // so cordis Service/identity checks see one module instance, not copies.
  // The query engine (#448) pulls the whole session-query chain, so every
  // @deepseek-ai package in the harness install is a peer in practice.
  mkdirSync(join(nodeModules, '@deepseek-ai'), { recursive: true })
  const peerDir = join(dsh.peerRoot, '@deepseek-ai')
  for (const peer of readdirSync(peerDir)) {
    symlinkSync(join(peerDir, peer), join(nodeModules, '@deepseek-ai', peer), 'dir')
  }
  // Non-scoped peer of dsh-session-query (zod).
  for (const extra of ['zod', 'schemastery']) {
    const source = join(dsh.peerRoot, extra)
    if (existsSync(source)) symlinkSync(source, join(nodeModules, extra), 'dir')
  }
  // Probe plugin: anchored beside the profile patch file by relative path.
  cpSync(join(HERE, 'helpers', 'pg-probe'), join(profileDir, 'pg-probe'), { recursive: true })
  return mount
}

/** The README's profile patch: JSONL off, PostgreSQL on, probe attached. */
function writeProfilePatch(profileDir) {
  writeFileSync(join(profileDir, 'cordis.patch.yml'), `# #387 real-DSH integration patch (temporary profile; production keeps JSONL/SQLite).
- id: session-persistence-jsonl
  disabled: true
- insert:
    - id: session-persistence-postgres
      name: '@greatwhitesharklab/lucyos-session-persistence-postgres'
      config:
        connectionString: !!js "process.env.DSH_PG_PROTO_CONNECTION_STRING"
        schema: ${SCHEMA}
    - id: pg-probe
      name: './pg-probe/index.js'
      inject: [sessions, sessionProjections]
`)
}

// ---------------------------------------------------------------------------
// The test

test('real DSH process mounts the PostgreSQL provider, persists sessions, and reopens them across processes', { skip: false }, async t => {
  const dsh = resolveDsh()
  if (process.env.DSH_PG_PROTO_INTEGRATION === '0') t.skip('DSH_PG_PROTO_INTEGRATION=0 disables the real-DSH integration run')
  if (dsh === null) t.skip('no real dsh CLI found on PATH')
  if (!dockerReady()) t.skip('docker daemon unavailable; start docker to run the real-DSH integration')

  const root = mkdtempSync(join(tmpdir(), `dsh-pg-int-${Date.now()}-`))
  mkdirSync(join(root, 'home'), { recursive: true })
  mkdirSync(join(root, 'dsh-home'), { recursive: true })
  mkdirSync(join(root, 'cwd'), { recursive: true })
  const writeReport = join(root, 'write-report.json')
  const readReport = join(root, 'read-report.json')
  const readRequest = join(root, 'read-request.json')
  const pg = { stop: stopAllContainers }
  t.after(async () => {
    if (process.env.DSH_PG_PROTO_INTEGRATION_KEEP === '1') {
      console.error(`[dsh-loader] keeping fixtures: ${root}; postgres container ${pg.container} kept — remove it with: docker rm -f ${pg.container}`)
      return
    }
    await pg.stop()
    rmSync(root, { recursive: true, force: true })
  })

  // -- 1. one-shot Postgres -------------------------------------------------
  Object.assign(pg, startPostgres(root))

  // -- 2. fresh headless profile under the temporary DSH_HOME ---------------
  const boot = await runDsh(['headless', '--help'], scrubbedEnv(root))
  assert.equal(boot.code, 0, `dsh headless --help failed to materialize the profile: ${boot.stderr}`)
  const profileDir = join(root, 'dsh-home', 'profiles', 'headless')
  assert.ok(existsSync(join(profileDir, 'package.json')), `profile was not created at ${profileDir}`)

  // -- 3. install the provider + probe into the profile environment ---------
  installProvider(profileDir, dsh)
  writeProfilePatch(profileDir)

  // -- 4. write phase: real loader mounts the provider, probe persists ------
  const write = await runDsh(['--profile', 'headless'], scrubbedEnv(root, {
    DSH_PG_PROTO_CONNECTION_STRING: pg.connectionString,
    PG_PROBE_MODE: 'write',
    PG_PROBE_REPORT: writeReport,
    PG_PROBE_CWD: join(root, 'cwd'),
  }), 240_000)
  const writeResult = readReportSafely(writeReport)
  assert.equal(write.code, 0, `write phase dsh exited ${write.code}; stderr:\n${tail(write.stderr)}\nprobe failures: ${JSON.stringify(writeResult?.failures)}`)
  assert.ok(writeResult, 'write phase produced no probe report')
  assert.deepEqual(writeResult.failures, [], `write-phase probe failures: ${JSON.stringify(writeResult.failures)}`)
  const sessionIds = Object.keys(writeResult.sessions)
  assert.equal(sessionIds.length, 2, 'write phase should record parent + fork child')

  // -- 5. agent phase: real headless agent loop (keyless) -------------------
  const agent = await runDsh(['--profile', 'headless', '--json', 'integration probe: reply with the single word ok'], scrubbedEnv(root, {
    DSH_PG_PROTO_CONNECTION_STRING: pg.connectionString,
  }), 240_000)
  // Without model credentials the turn fails after the session exists; the
  // durability claims are verified in the read phase against Postgres.
  assert.ok(!/ERR_MODULE_NOT_FOUND|Cannot find package/.test(agent.stderr),
    `agent phase failed to load the provider:\n${tail(agent.stderr)}`)
  // Negative control: the JSONL backend is disabled in this profile, so no
  // compressed JSONL log may exist for the harness session anywhere under the
  // profile's JSONL root.
  const sessionsRoot = join(root, 'dsh-home', 'sessions')
  const jsonlLeftovers = existsSync(sessionsRoot) ? readdirSync(sessionsRoot) : []
  assert.deepEqual(jsonlLeftovers.filter(name => name.endsWith('.jsonl.zstd')), [],
    `JSONL logs written despite the disabled provider: ${JSON.stringify(jsonlLeftovers)}`)

  // -- 6. read phase: NEW process reopens and validates everything ----------
  writeFileSync(readRequest, JSON.stringify({
    sessions: writeResult.sessions,
    agentSession: { expectCwd: join(root, 'cwd'), minEvents: 1 },
  }))
  const read = await runDsh(['--profile', 'headless'], scrubbedEnv(root, {
    DSH_PG_PROTO_CONNECTION_STRING: pg.connectionString,
    PG_PROBE_MODE: 'read',
    PG_PROBE_REPORT: readReport,
    PG_PROBE_REQUEST: readRequest,
    PG_PROBE_CWD: join(root, 'cwd'),
  }), 240_000)
  const readResult = readReportSafely(readReport)
  assert.equal(read.code, 0, `read phase dsh exited ${read.code}; stderr:\n${tail(read.stderr)}\nprobe failures: ${JSON.stringify(readResult?.failures)}`)
  assert.ok(readResult, 'read phase produced no probe report')
  assert.deepEqual(readResult.failures, [], `read-phase probe failures: ${JSON.stringify(readResult.failures)}`)
})

/** Read a probe report, tolerating absence (the caller asserts on it). */
function readReportSafely(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}

/** Last lines of a stream for failure messages. */
function tail(text, lines = 15) {
  return (text ?? '').trimEnd().split('\n').slice(-lines).join('\n')
}

// ---------------------------------------------------------------------------
// #448: the PG-native sessionQuery service behind the real loader — two rows
// from ONE package (persistence main entry + `./query` subpath), a real
// not-ready gate, crash-restart resume without re-reads, differential parity
// with the official SQLite engine in a real process, and write convergence.
//
// Scale note: the production corpus is ~1.16GB / ~1491 sessions; this fixture
// seeds 24 sessions of realistic mixed-script text instead. Every mechanism
// under test (revision diff, 20-session batches, per-session checkpoints,
// GIN candidates, FTS5 verification, cursor generations) is per-session and
// scale-invariant; T1's contract tests assert the batching mechanics
// directly (45 sessions → 20/20/5 commits, read-count assertions).

test('real DSH process mounts both #448 rows: fast gate, crash-restart resume, official differential, write convergence', async t => {
  const dsh = resolveDsh()
  if (process.env.DSH_PG_PROTO_INTEGRATION === '0') t.skip('DSH_PG_PROTO_INTEGRATION=0 disables the real-DSH integration run')
  if (dsh === null) t.skip('no real dsh CLI found on PATH')
  if (!dockerReady()) t.skip('docker daemon unavailable; start docker to run the real-DSH integration')

  const schema = `pgsrch_${Date.now().toString(36)}_${randomUUID().slice(0, 8).replaceAll('-', '')}`
  const root = mkdtempSync(join(tmpdir(), `dsh-pg-srch-${Date.now()}-`))
  mkdirSync(join(root, 'home'), { recursive: true })
  mkdirSync(join(root, 'dsh-home'), { recursive: true })
  mkdirSync(join(root, 'cwd'), { recursive: true })
  const writeReport = join(root, 'search-write-report.json')
  const readReport = join(root, 'search-read-report.json')
  const pg = { stop: stopAllContainers }
  t.after(async () => {
    await pg.stop()
    if (process.env.DSH_PG_PROTO_INTEGRATION_KEEP !== '1') {
      rmSync(root, { recursive: true, force: true })
    } else {
      console.error(`[dsh-loader] keeping #448 fixtures: ${root}`)
    }
  })

  // -- 1. one-shot Postgres -------------------------------------------------
  Object.assign(pg, startPostgres(root))

  // -- 2. fresh headless profile --------------------------------------------
  const boot = await runDsh(['headless', '--help'], scrubbedEnv(root))
  assert.equal(boot.code, 0, `dsh headless --help failed: ${tail(boot.stderr)}`)
  const profileDir = join(root, 'dsh-home', 'profiles', 'headless')

  // -- 3. install provider + query entry + probe; both rows in one patch ----
  installProvider(profileDir, dsh)
  writeFileSync(join(profileDir, 'cordis.patch.yml'), `# #448 real-DSH integration patch (temporary profile).
- id: session-query-sqlite
  disabled: true
- id: session-persistence-jsonl
  disabled: true
- insert:
    - id: session-persistence-postgres
      name: '@greatwhitesharklab/lucyos-session-persistence-postgres'
      config:
        connectionString: !!js "process.env.DSH_PG_PROTO_CONNECTION_STRING"
        schema: ${schema}
        poolMax: 8
    - id: session-query-postgres
      name: '@greatwhitesharklab/lucyos-session-persistence-postgres/query'
      inject: [sessions, sessionProjections]
      config:
        connectionString: !!js "process.env.DSH_PG_PROTO_CONNECTION_STRING"
        schema: ${schema}
        poolMax: 4
        indexer:
          enabled: false
    - id: pg-probe
      name: './pg-probe/index.js'
      inject: [sessions, sessionProjections]
`)

  const searchEnv = (extra = {}) => scrubbedEnv(root, {
    DSH_PG_PROTO_CONNECTION_STRING: pg.connectionString ?? '',
    PG_PROBE_SEARCH_SCHEMA: schema,
    ...extra,
  })

  // -- 4. write phase: seed 24 sessions, index only the first 10, exit ------
  const total = 24
  const indexedFirst = 10
  const write = await runDsh(['--profile', 'headless'], searchEnv({
    PG_PROBE_MODE: 'search-write',
    PG_PROBE_SEARCH_TOTAL: String(total),
    PG_PROBE_SEARCH_INDEX_FIRST: String(indexedFirst),
    PG_PROBE_REPORT: writeReport,
    PG_PROBE_CWD: join(root, 'cwd'),
  }), 300_000)
  const writeResult = readReportSafely(writeReport)
  assert.equal(write.code, 0, `search-write phase exited ${write.code}; stderr:\n${tail(write.stderr, 25)}\nreport: ${JSON.stringify(writeResult)}`)
  assert.ok(writeResult, 'search-write produced no report')
  assert.deepEqual(writeResult.failures, [], `search-write failures: ${JSON.stringify(writeResult.failures)}`)
  assert.equal(writeResult.corpusTotal, total)

  // -- 5. read phase: NEW process resumes the backlog and proves the rest ---
  const read = await runDsh(['--profile', 'headless'], searchEnv({
    PG_PROBE_MODE: 'search-read',
    PG_PROBE_SEARCH_TOTAL: String(total),
    PG_PROBE_SEARCH_INDEX_FIRST: String(indexedFirst),
    PG_PROBE_REPORT: readReport,
    PG_PROBE_CWD: join(root, 'cwd'),
  }), 300_000)
  const readResult = readReportSafely(readReport)
  assert.equal(read.code, 0, `search-read phase exited ${read.code}; stderr:\n${tail(read.stderr)}\nreport: ${JSON.stringify(readResult)}`)
  assert.ok(readResult, 'search-read produced no report')
  assert.deepEqual(readResult.failures, [], `search-read failures: ${JSON.stringify(readResult.failures)}`)
  const observations = readResult.observations ?? {}
  // gate refused fast with the honest progress message
  assert.equal(observations.gate?.code, 'SESSION_QUERY_INDEX_FAILED')
  assert.ok(observations.gate?.elapsedMs < 10_000, `gate latency ${observations.gate?.elapsedMs}ms`)
  assert.match(observations.gate?.message ?? '', new RegExp(`0/${total}`), 'gate message should report progress')
  // resume read only the pending sessions (the write process's 10 checkpoints held)
  assert.equal(observations.resume?.committed, total - indexedFirst)
  assert.equal(observations.resume?.markedReady, true)
  // differential against the official engine reported zero mismatches
  assert.ok((observations.differentials ?? []).length >= 9, 'differential requests did not all run')
  // convergence + cursor staleness recorded as passed (failures list is empty)
  assert.equal(observations.convergence?.converged, true)
  assert.equal(observations.cursor?.stale, 'SESSION_QUERY_STALE_CURSOR')
})
