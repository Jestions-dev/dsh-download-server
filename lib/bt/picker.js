/**
 * Piece picker.
 *
 * Deliberately the simplest thing that is still correct: pieces are handed out
 * in ascending order with a moving cursor, skipping anything already verified or
 * currently in flight. Rarest-first buys swarm health on torrents with hundreds
 * of peers; for the job this engine actually does (a handful of peers or a
 * web seed) it only makes the file arrive out of order.
 *
 * The picker owns no bytes — it answers "which piece next" and nothing else.
 */

export class PiecePicker {
  /**
   * @param {object} params
   * @param {number} params.pieceCount
   * @param {Uint8Array} [params.verified]  1 = on disk and hash-checked
   */
  constructor({ pieceCount, verified }) {
    this.pieceCount = pieceCount
    this.verified = verified ?? new Uint8Array(pieceCount)
    this.inflight = new Map()
    this.cursor = 0
    /** Pieces a peer claimed to have; purely an ordering hint. */
    this.hints = new Set()
  }

  /** @param {number} index */
  isDone(index) {
    return this.verified[index] === 1
  }

  /** @param {number} index */
  isInflight(index) {
    return this.inflight.has(index)
  }

  /** @param {number} index @param {string} owner */
  claim(index, owner) {
    this.inflight.set(index, owner)
  }

  /** @param {number} index */
  release(index) {
    this.inflight.delete(index)
  }

  /** @param {number} index */
  markVerified(index) {
    this.verified[index] = 1
    this.inflight.delete(index)
  }

  /** @param {number} index */
  markLost(index) {
    this.verified[index] = 0
    this.inflight.delete(index)
  }

  /** @param {number} count */
  doneCount() {
    let total = 0
    for (let i = 0; i < this.pieceCount; i += 1) total += this.verified[i]
    return total
  }

  /**
   * Next piece to work on. Prefers pieces a peer has advertised, so a peer with
   * three pieces is useful immediately instead of idling until the cursor
   * reaches them.
   *
   * @param {(index: number) => boolean} [acceptable]
   * @returns {number | undefined}
   */
  next(acceptable) {
    for (const index of this.hints) {
      if (this.isDone(index) || this.isInflight(index)) continue
      if (acceptable && !acceptable(index)) continue
      this.hints.delete(index)
      return index
    }
    for (let step = 0; step < this.pieceCount; step += 1) {
      const index = (this.cursor + step) % this.pieceCount
      if (this.isDone(index) || this.isInflight(index)) continue
      if (acceptable && !acceptable(index)) continue
      this.cursor = (index + 1) % this.pieceCount
      return index
    }
    return undefined
  }

  /**
   * A contiguous run of missing pieces, capped at maxBytes.
   *
   * One HTTP request per piece wastes a round trip on every 256 KiB — on a slow
   * international route that is the whole throughput. A run turns N requests
   * into one, while each piece is still verified on its own.
   *
   * @param {object} opts
   * @param {number} opts.maxBytes
   * @param {(index: number) => number} opts.sizeOf
   * @returns {number[]}
   */
  nextRun({ maxBytes, sizeOf }) {
    const first = this.next()
    if (first === undefined) return []
    const run = [first]
    let bytes = sizeOf(first)
    for (let index = first + 1; index < this.pieceCount && bytes < maxBytes; index += 1) {
      if (this.isDone(index) || this.isInflight(index)) break
      run.push(index)
      bytes += sizeOf(index)
    }
    return run
  }

  /** @param {number} index */
  hint(index) {
    if (!this.isDone(index) && !this.isInflight(index)) this.hints.add(index)
  }

  /** @returns {number[]} */
  missing() {
    const out = []
    for (let i = 0; i < this.pieceCount; i += 1) if (!this.isDone(i)) out.push(i)
    return out
  }
}
