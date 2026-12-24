/**
 * Ordered live-event batching for the live write path.
 *
 * The first admitted event opens a fixed batching window; later events join it
 * without extending the deadline. A full window drains immediately. A failed
 * commit re-retains its batch in order, pauses the automatic path, and reports
 * loudly; the next explicit drain retries and rejects, so the calling surface
 * (`session/flush`, handle flush, close) observes the failure while the
 * admitted events stay in order.
 *
 * This is an independent implementation written for this provider; it follows
 * the observable semantics the seam documents for the live write path, not any
 * shipped provider's code.
 */

export class LiveWriteWindow {
  #events = []
  #timer
  #draining
  #paused = false
  #report
  #delayMs
  #maxEvents
  #persist

  /**
   * @param {object} options
   * @param {number} options.delayMs - batching window length.
   * @param {number} options.maxEvents - events per persisted batch.
   * @param {(batch: readonly unknown[]) => Promise<void>} options.persist -
   *   durability write for one batch.
   * @param {(error: unknown) => void} options.report - automatic-failure sink.
   */
  constructor({ delayMs, maxEvents, persist, report }) {
    this.#delayMs = delayMs
    this.#maxEvents = maxEvents
    this.#persist = persist
    this.#report = report
  }

  /** Events admitted but not yet durable. */
  get length() { return this.#events.length }

  /** Whether a durability drain is currently running. */
  get active() { return this.#draining !== undefined }

  /**
   * Admit event snapshots and schedule the durability deadline.
   * @param {readonly unknown[]} snapshots - detached event records.
   * @param {((error: unknown) => void)} [report] - replaces the failure sink.
   */
  append(snapshots, report) {
    if (snapshots.length === 0) return
    this.#events.push(...snapshots)
    if (report !== undefined) this.#report = report
    if (this.#paused) return
    if (this.#events.length >= this.#maxEvents) {
      this.#beginDrain()
    } else if (this.#timer === undefined) {
      this.#timer = setTimeout(() => {
        this.#timer = undefined
        this.#beginDrain()
      }, this.#delayMs)
    }
  }

  /**
   * Commit all admitted events in order; concurrent callers join one drain.
   * Rejects with the persistence failure when the paused automatic path is
   * explicitly retried.
   */
  drain() {
    if (this.#draining !== undefined) return this.#draining
    this.#cancelTimer()
    this.#paused = false
    this.#draining = this.#commit().finally(() => {
      this.#draining = undefined
      if (this.#events.length > 0 && !this.#paused) this.#beginDrain()
    })
    return this.#draining
  }

  /** Clear any pending window deadline (an explicit drain supersedes it). */
  #cancelTimer() {
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer)
      this.#timer = undefined
    }
  }

  /** Fire-and-forget drain used by the automatic path. */
  #beginDrain() {
    this.drain().catch((error) => {
      // commit() already re-retained the batch and paused scheduling.
      try { this.#report?.(error) } catch { /* reporting must never throw */ }
    })
  }

  async #commit() {
    while (this.#events.length > 0) {
      this.#cancelTimer()
      const batch = this.#events.splice(0, this.#maxEvents)
      try {
        await this.#persist(batch)
      } catch (error) {
        // Retain the rejected batch at the front, pause, and surface the
        // failure to whoever is joining this drain.
        this.#events = batch.concat(this.#events)
        this.#paused = true
        throw error
      }
    }
  }
}
