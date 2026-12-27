/**
 * DLS data model. Zero dependencies, plain JS.
 *
 * @typedef {'queued'|'running'|'paused'|'completed'|'failed'|'canceled'} JobState
 * @typedef {'user'|'session_closed'|'host_restart'} PauseReason
 *
 * @typedef {object} JobRecord
 * @property {string} id             `J#1042`
 * @property {number} seq            monotonic sequence, matches the number in id
 * @property {string} ownerWorkspace WorkspaceId (uuid)
 * @property {string} ownerSession   SessionId (uuid) of the parent session
 * @property {string} [origin]       subagent name, display and audit only
 * @property {string[]} urls
 * @property {string} destPath
 * @property {Record<string, string>} [headers]  custom HTTP headers, sent on every attempt
 * @property {JobState} state
 * @property {PauseReason} [pauseReason]
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {number} bytesTotal     -1 when unknown
 * @property {number} bytesCheckpoint  checkpoint bytes, not live progress
 * @property {number} attempts
 * @property {string} [lastError]
 * @property {number} [connections]  explicit segment count requested by the caller;
 *                                   absent means the engine derives it from size
 * @property {'auto'|'aria2'} [channel]  transport override. Absent follows config;
 *                                   'auto' explicitly keeps the built-in segmented
 *                                   engine; 'aria2' asks for the escape hatch, falling
 *                                   back to the engine when aria2 is not installed
 * @property {{ parts: number[] }} [progress]  per-segment bytes on disk. This, not
 *                                   `bytesCheckpoint`, is what a resume needs: a byte
 *                                   count cannot say which pieces are already there
 * @property {number[]} [lastSegments]  the ledger of a job that will never resume
 *                                   (canceled). Kept only so the view can still say
 *                                   how the transfer was split; never used to resume.
 * @property {{ total?: number, etag?: string, lastModified?: string }} [validator]
 *                                   what the source looked like when we started. A resume
 *                                   probes again and refuses to append bytes from a
 *                                   different file; a mismatch restarts from zero
 * @property {string[]} [badUrls]    candidates this job caught serving content that
 *                                  failed verification; skipped while others remain
 * @property {number} [contentFailures] how many digest mismatches this job has hit
 * @property {'torrent'} [kind]  absent means the HTTP segmented engine. 'torrent' means
 *                                   the job came from a .torrent or a magnet link and runs
 *                                   through lib/bt/ (piece hashes, swarm, web seeds)
 * @property {string} [infoHash]     40-char hex info-hash of a torrent job
 * @property {string} [torrentName]  the torrent's own name, as the metadata says it
 * @property {number} [btPieceCount] how many pieces the torrent has
 * @property {number[]} [btPieces]   indexes of pieces written to disk and verified. This is
 *                                   the torrent equivalent of `progress.parts`: a byte count
 *                                   cannot say which pieces exist, and restoring a torrent
 *                                   from a byte count means starting over. Re-hashed on resume,
 *                                   never trusted on sight
 * @property {string[]} [webSeeds]   BEP 19 mirrors carried by the torrent (url-list)
 * @property {string} [expectSha256]
 * @property {boolean} [verified]  the engine proved the delivered bytes against
 * @property {number} [finalBytes]
 */

export const JOB_STATES = Object.freeze([
  'queued',
  'running',
  'paused',
  'completed',
  'failed',
  'canceled',
])

const TERMINAL = new Set(['completed', 'failed', 'canceled'])

/** @param {JobState} state */
export function isTerminal(state) {
  return TERMINAL.has(state)
}

/** @param {number} seq */
export function formatJobId(seq) {
  return `J#${seq}`
}

const JOB_ID_RE = /^J#(\d+)$/

/** @param {string} id @returns {number | undefined} */
export function parseJobId(id) {
  const m = JOB_ID_RE.exec(id)
  return m ? Number(m[1]) : undefined
}
