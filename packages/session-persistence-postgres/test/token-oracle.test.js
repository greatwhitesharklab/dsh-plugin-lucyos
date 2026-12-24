/**
 * Unit: the node:sqlite FTS5 tokenization oracle and the in-memory
 * verification-stage helpers (#448). No PostgreSQL required.
 *
 * The expectations here were pinned empirically against the same SQLite
 * build (3.54.x) the official provider runs on: these are not assumptions
 * about unicode61, they are its observed behavior.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { Fts5TokenOracle, sanitizeFtsText, openFtsStageDb } from '../src/query/token-oracle.js'
import {
  TSVECTOR_MAX_LEXEME_BYTES,
  quoteTsvectorLexeme,
  truncateTsvectorLexeme,
} from '../src/indexer.js'
import {
  buildPgEventWhere,
  buildPgSessionWhere,
  buildStageEventWhere,
  buildStageSessionWhere,
  runVerificationStage,
} from '../src/query/fts-stage.js'
import { makeSnippet, normalizeQuery, quoteFtsData } from '../src/query/query-kit.js'

test('token oracle reproduces FTS5 unicode61 token streams exactly', async () => {
  const oracle = new Fts5TokenOracle()
  try {
    const cases = [
      // letter/digit runs stay one token; dots split; underscores split
      ['abc123', ['abc123']],
      ['v1.2.3', ['v1', '2', '3']],
      ['foo_bar baz-qux', ['bar', 'baz', 'foo', 'qux']],
      ["self-esteem don't e2e", ['don', 'esteem', 'e2e', 'self', 't']],
      // case and diacritic folding
      ['Café Naïve', ['cafe', 'naive']],
      ['İstanbul ıspanak', ['istanbul', 'ıspanak']],
      ['Straße GRÜN', ['grun', 'straße']],
      ['Σύζυγος', ['σύζυγοσ']],
      ['ЖŽжž', ['жzжz']],
      // CJK runs are single tokens; script boundaries do not split
      ['会话搜索', ['会话搜索']],
      ['自研PG查询', ['自研pg查询']],
      // combining/spacing marks separate tokens (and are not kept)
      ['काम', ['क', 'म']],
      // reserved marker characters and NUL act as separators after sanitize
      ['a\u0000b', ['a', 'b']],
      [sanitizeFtsText('fdd0\uFDD0fdd1'), ['fdd0', 'fdd1']],
      // emoji skin-tone modifiers are token characters, plain symbols are not
      ['👍🏽 done', ['done', '🏽']],
      // no token characters at all
      ['!!! ...', []],
    ]
    for (const [text, expected] of cases) {
      assert.deepEqual(await oracle.tokens(text), [...expected].sort(), `tokens(${JSON.stringify(text)})`)
    }
  } finally {
    oracle.close()
  }
})

test('token oracle survives long runs without unbounded growth', async () => {
  const oracle = new Fts5TokenOracle({ resetAfterDocs: 8 })
  try {
    for (let index = 0; index < 40; index++) {
      const tokens = await oracle.tokens(`needle${index} haystack shared`)
      assert.deepEqual(tokens.sort(), [`needle${index}`, 'haystack', 'shared'].sort())
    }
  } finally {
    oracle.close()
  }
})

test('tsvector/tsquery lexeme quoting escapes single quotes', () => {
  assert.equal(quoteTsvectorLexeme("it's"), `'it''s'`)
  assert.equal(quoteTsvectorLexeme('plain'), `'plain'`)
})

test('tsvector/tsquery lexemes are truncated to <=2046 UTF-8 bytes on code-point boundaries', () => {
  assert.equal(TSVECTOR_MAX_LEXEME_BYTES, 2046)
  assert.equal(truncateTsvectorLexeme('short'), 'short')
  const exact = 'x'.repeat(2046)
  assert.equal(truncateTsvectorLexeme(exact), exact)
  const ascii = truncateTsvectorLexeme('a'.repeat(2500))
  assert.equal(ascii, 'a'.repeat(2046))
  const cjk = truncateTsvectorLexeme('中'.repeat(1000))
  assert.equal(cjk, '中'.repeat(682))
  assert.equal(Buffer.byteLength(cjk, 'utf8'), 2046)
  const emoji = truncateTsvectorLexeme('👍'.repeat(600))
  assert.equal(emoji, '👍'.repeat(511), '4-byte code points must not be split')
  assert.ok(Buffer.byteLength(emoji, 'utf8') <= 2046)
  assert.ok(!emoji.includes('\uFFFD'))
  // quoting still doubles single quotes after truncation
  const quoted = quoteTsvectorLexeme(`${'a'.repeat(2045)}'b`)
  assert.equal(quoted, `'${'a'.repeat(2045)}'''`)
})

test('sanitizeFtsText maps reserved marker characters', () => {
  assert.equal(sanitizeFtsText('a\0b\uFDD0c\uFDD1d'), 'a\uFFFDb\uFFFDc\uFFFDd')
  assert.equal(normalizeQuery('  multiple   spaces \t '), 'multiple spaces')
  assert.throws(() => normalizeQuery('   '), /non-whitespace/)
  assert.throws(() => normalizeQuery('bad\0query'), /NUL/)
  assert.throws(() => normalizeQuery(42), /must be text/)
  assert.equal(quoteFtsData('say "needle"'), '"say ""needle"""')
})

test('verification stage ranks, filters, and paginates like the official pipeline', async () => {
  const rows = [
    doc('a', 0, 'alpha beta needle', 10, 2), // one match
    doc('b', 0, 'needle needle needle', 11, 3), // three matches → best
    doc('c', 0, 'needle', 9, 1), // one match, older
    doc('d', 0, 'nothing here', 12, 0), // no match
  ]
  const raw = await runVerificationStage(rows, {
    phrase: quoteFtsData('needle'),
    sessionWhere: { sql: '', params: [] },
    eventWhere: { sql: '', params: [] },
    scope: 'sessions',
    limit: 2,
    offset: 0,
  })
  // ranking: match_count DESC → b(3); then a/c (1 match each) by
  // document_length ASC → c(6 chars) before a(16); d has no match. The stage
  // returns limit+1 rows (the pagination lookahead the kit page() slices).
  assert.deepEqual(raw.map((row) => row.session_id), ['b', 'c', 'a'])
  assert.equal(raw[0].match_count, 3)
  assert.ok(raw[0].marked_text.includes('\uFDD0needle\uFDD1'))
  // page 2
  const page2 = await runVerificationStage(rows, {
    phrase: quoteFtsData('needle'),
    sessionWhere: { sql: '', params: [] },
    eventWhere: { sql: '', params: [] },
    scope: 'sessions',
    limit: 2,
    offset: 2,
  })
  assert.deepEqual(page2.map((row) => row.session_id), ['a'])
})

test('verification stage enforces phrase adjacency across separators', async () => {
  const rows = [
    doc('adjacent', 0, 'alpha beta gamma', 1, 0),
    doc('separated', 0, 'alpha x beta', 1, 0),
  ]
  const hits = async (query) => (await runVerificationStage(rows, {
    phrase: quoteFtsData(query),
    sessionWhere: { sql: '', params: [] },
    eventWhere: { sql: '', params: [] },
    scope: 'sessions',
    limit: 10,
    offset: 0,
  })).map((row) => row.session_id).sort()
  assert.deepEqual(await hits('alpha beta'), ['adjacent'])
  assert.deepEqual(await hits('"beta gamma"'), ['adjacent'])
  // a quoted hyphen phrase matches across the hyphen separator
  const hyphen = [doc('h', 0, 'self-esteem', 1, 0)]
  const hyphenHits = await runVerificationStage(hyphen, {
    phrase: quoteFtsData('self-esteem'),
    sessionWhere: { sql: '', params: [] },
    eventWhere: { sql: '', params: [] },
    scope: 'sessions',
    limit: 10,
    offset: 0,
  })
  assert.deepEqual(hyphenHits.map((row) => row.session_id), ['h'])
})

test('stage WHERE builders compile metadata filters', () => {
  const sessionWhere = buildStageSessionWhere([
    { kind: 'id', values: ['a', 'b'] },
    { kind: 'cwd', values: ['/x', null] },
    { kind: 'created-at', from: 1 },
    { kind: 'availability', values: ['persisted'] },
  ])
  // (#494 P0) plain numeric comparisons, no CAST: millisecond epoch values
  // overflow PG's CAST(bigint AS INTEGER); both sides compare natively.
  assert.equal(sessionWhere.sql, 'session_id IN (?, ?) AND (cwd IN (?) OR cwd IS NULL) AND created_at >= ? AND persisted = 1')
  assert.deepEqual(sessionWhere.params, ['a', 'b', '/x', 1])

  const eventWhere = buildStageEventWhere([
    { kind: 'seq', from: 2, to: 4 },
    { kind: 'type', values: ['user/message'] },
    { kind: 'surface', values: ['current', 'log-only'] },
  ])
  assert.equal(eventWhere.sql, 'seq >= ? AND seq <= ? AND type IN (?) AND surface IN (?, ?)')
  assert.deepEqual(eventWhere.params, [2, 4, 'user/message', 'current', 'log-only'])

  const pgSession = buildPgSessionWhere([{ kind: 'id', values: ['a'] }, { kind: 'availability', values: ['live'] }])
  assert.equal(pgSession.sql, 'i.session_id IN ($1)')
  const pgSessionPersisted = buildPgSessionWhere([{ kind: 'availability', values: ['persisted'] }])
  assert.equal(pgSessionPersisted.sql, '')
  const pgEvent = buildPgEventWhere([{ kind: 'time', to: 5 }])
  assert.equal(pgEvent.sql, 'd.time <= $1')
  const pgNumbered = buildPgSessionWhere([{ kind: 'id', values: ['a', 'b'] }, { kind: 'cwd', values: ['/x'] }])
  assert.equal(pgNumbered.sql, 'i.session_id IN ($1, $2) AND (i.cwd IN ($3))')

  // text clauses are rejected upstream (materializeMetadataFilters); the raw
  // stage builder classifies them as unknown kinds
  assert.throws(() => buildStageEventWhere([{ kind: 'text', text: 'nope' }]), /unknown kind "text"/)
})

test('empty phrases (punctuation-only queries) match nothing in the stage', async () => {
  const rows = [doc('a', 0, 'café naïve', 1, 0)]
  const raw = await runVerificationStage(rows, {
    phrase: quoteFtsData('!!!'),
    sessionWhere: { sql: '', params: [] },
    eventWhere: { sql: '', params: [] },
    scope: 'sessions',
    limit: 10,
    offset: 0,
  })
  assert.deepEqual(raw, [])
})

test('makeSnippet cuts around the first match with ellipses', () => {
  const marked = `prefix ${'x'.repeat(300)} \uFDD0needle\uFDD1 tail`
  const snippet = makeSnippet(marked, 60)
  assert.ok(snippet.length <= 61, `snippet length ${snippet.length}`)
  assert.ok(snippet.includes('needle'), 'snippet should contain the match')
  // the cut reaches the end of the text, so there is no trailing ellipsis
  assert.ok(snippet.startsWith('…') && !snippet.endsWith('…'))
  const midMarked = `\uFDD0needle\uFDD1 ${'y'.repeat(300)}`
  const midSnippet = makeSnippet(midMarked, 40)
  assert.ok(midSnippet.startsWith('needle') && midSnippet.endsWith('…'))
  assert.equal(makeSnippet('short \uFDD0hit\uFDD1', 240), 'short hit')
  assert.equal(makeSnippet('   spaces\t\tcollapsed  ', 240), 'spaces collapsed')
})

function doc(sessionId, seq, text, time, matchCountUnused) {
  return {
    sessionId,
    seq,
    type: 'user/message',
    time,
    surface: 'current',
    text,
    live: 0,
    persisted: 1,
    version: 4,
    createdAt: 1_766_000_000_000,
    cwd: null,
    parentSession: null,
    seedLength: null,
    delegationDepth: null,
    agentPreset: null,
  }
}

// openFtsStageDb is exercised through runVerificationStage above; a direct
// column-layout check keeps the constructor contract pinned.
test('openFtsStageDb creates the documented layout', async () => {
  const db = await openFtsStageDb(['session_id UNINDEXED', 'live UNINDEXED'])
  try {
    db.prepare('INSERT INTO docs (text, session_id, live) VALUES (?, ?, ?)').run('hello world', 's1', 1)
    const hits = db.prepare('SELECT session_id, live FROM docs WHERE docs MATCH ?').all('hello')
    // JSON roundtrip: node:sqlite rows are null-prototype objects
    assert.deepEqual(JSON.parse(JSON.stringify(hits)), [{ session_id: 's1', live: 1 }])
  } finally {
    db.close()
  }
})
