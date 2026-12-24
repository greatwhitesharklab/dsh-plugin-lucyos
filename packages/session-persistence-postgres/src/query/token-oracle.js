/**
 * Exact FTS5 `unicode61` tokenization through `node:sqlite` (the same SQLite
 * build the official `dsh-session-query-sqlite` provider runs on).
 *
 * PostgreSQL's text-search parser segments text differently from SQLite's
 * FTS5 `unicode61` tokenizer (e.g. `abc123` is one FTS5 token; combining
 * marks separate tokens; `İ` folds to `i`, final `ς` folds to `σ`; emoji
 * skin-tone modifiers are token characters). Rather than reimplementing
 * those rules in JavaScript and risking recall drift between the PG
 * candidate stage and the SQLite verification stage, every token stream
 * this package stores or queries is produced by the real tokenizer via a
 * scratch FTS5 table read back through `fts5vocab`. That makes the tokens
 * in the PG `tsvector` column — and the tokens derived from a search query
 * — byte-identical to what the in-memory FTS5 verification stage (and the
 * official SQLite provider) would derive from the same text.
 *
 * Empirical ground truth pinned by test/unit-equivalent fixtures
 * (test/token-oracle.test.js): contiguous letter/digit runs stay one token
 * (`abc123`), `.` splits (`v1.2.3` → `v1 2 3`), `_` splits, combining marks
 * split (`काम` → `क`, `म`), precomposed Latin diacritics fold and vanish
 * (`café` → `cafe`), an empty phrase (punctuation-only query) matches zero
 * rows.
 */

/** Lazily-imported DatabaseSync constructor (node:sqlite is built into Node >= 22.5). */
let DatabaseSync = undefined

/** Ensure node:sqlite is usable, with a clear failure for exotic builds. */
async function requireSqlite() {
  if (DatabaseSync !== undefined) return DatabaseSync
  let module
  try {
    module = await import('node:sqlite')
  } catch (error) {
    throw new Error(`search tokenization requires the built-in node:sqlite module: ${String(error?.message ?? error)}`, { cause: error })
  }
  DatabaseSync = module.DatabaseSync
  if (typeof DatabaseSync !== 'function') {
    throw new Error('search tokenization requires node:sqlite DatabaseSync, which this Node build does not provide')
  }
  return DatabaseSync
}

/**
 * Tokenization oracle over one shared in-memory SQLite database.
 *
 * The scratch table holds exactly one document at a time; its `fts5vocab`
 * shadow lists that document's distinct folded terms. Reset keeps the
 * scratch small by rebuilding the pair past `resetAfterDocs` documents
 * (FTS5 DELETE grows the index until a rebuild).
 */
export class Fts5TokenOracle {
  #db
  #docsInserted = 0
  #resetAfterDocs
  #rowid = 0
  #closed = false

  constructor({ resetAfterDocs = 20_000 } = {}) {
    this.#resetAfterDocs = resetAfterDocs
  }

  /** Open (or reopen) the scratch database. Idempotent. */
  async start() {
    if (this.#db !== undefined) return
    const Database = await requireSqlite()
    this.#db = new Database(':memory:')
    this.#buildScratch()
  }

  #buildScratch() {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS scratch_doc (body TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS scratch_doc_fts USING fts5(body, content='scratch_doc', content_rowid='rowid', tokenize='unicode61');
      -- 'instance' mode: one row per token occurrence with doc = the fts rowid,
      -- so DISTINCT term per doc gives the document's exact token set. ('row'
      -- mode's doc column is a document frequency, not a rowid.)
      CREATE VIRTUAL TABLE IF NOT EXISTS scratch_vocab USING fts5vocab(scratch_doc_fts, instance);
    `)
  }

  #resetScratch() {
    this.#db.exec(`
      DROP TABLE IF EXISTS scratch_vocab;
      DROP TABLE IF EXISTS scratch_doc_fts;
      DROP TABLE IF EXISTS scratch_doc;
    `)
    this.#buildScratch()
    this.#docsInserted = 0
    this.#rowid = 0
  }

 /**
   * Distinct unicode61-folded tokens of `text`, in sorted (lexicographic)
   * order — set semantics are all PG's tsvector/tsquery need.
   * Returns an empty array for text without token characters.
   * @param {string} text - sanitized document text (NUL-free).
   * @returns {Promise<string[]>}
   */
  async tokens(text) {
    if (this.#closed) throw new Error('token oracle is closed')
    await this.start()
    if (this.#docsInserted >= this.#resetAfterDocs) this.#resetScratch()
    const rowid = ++this.#rowid
    this.#db.prepare('INSERT INTO scratch_doc(rowid, body) VALUES (?, ?)').run(rowid, text)
    this.#db.prepare("INSERT INTO scratch_doc_fts(rowid, body) SELECT rowid, body FROM scratch_doc WHERE rowid = ?").run(rowid)
    this.#docsInserted += 1
    const rows = this.#db.prepare('SELECT DISTINCT term FROM scratch_vocab WHERE doc = ? ORDER BY term').all(rowid)
    this.#db.prepare('DELETE FROM scratch_doc_fts WHERE rowid = ?').run(rowid)
    this.#db.prepare('DELETE FROM scratch_doc WHERE rowid = ?').run(rowid)
    return rows.map((row) => row.term)
  }

  /** Release the in-memory database. Idempotent. */
  close() {
    if (this.#closed) return
    this.#closed = true
    try { this.#db?.close() } catch { /* double close is harmless here */ }
    this.#db = undefined
  }
}

/** Shared sanitizer mirroring the official provider's `sanitizeFtsText`. */
export function sanitizeFtsText(text) {
  return text.replaceAll('\0', '\uFFFD').replaceAll('\uFDD0', '\uFFFD').replaceAll('\uFDD1', '\uFFFD')
}

/**
 * Open a short-lived in-memory FTS5 database used by the verification stage.
 * `columns` lists the UNINDEXED metadata columns next to the indexed `text`.
 * @param {string[]} columns - column definitions appended to the FTS5 declaration.
 */
export async function openFtsStageDb(columns) {
  const Database = await requireSqlite()
  const db = new Database(':memory:')
  db.exec(`CREATE VIRTUAL TABLE docs USING fts5(text, ${columns.join(', ')}, tokenize='unicode61')`)
  return db
}
