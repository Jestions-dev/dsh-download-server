/**
 * BitTorrent transfer engine (v2.x).
 *
 * The shape is the same one the HTTP engine already proved: a job owns a part
 * file, bytes only become "done" when they are verified, and the final artefact
 * appears at the destination in one step. What changes is the unit of truth —
 * here it is a **set of verified pieces**, not a prefix length.
 *
 * Sources are interchangeable and additive:
 *   peers      — BEP 3 wire, blocks of 16 KiB assembled into a piece
 *   web seeds  — BEP 19, an HTTP mirror that serves the torrent's own bytes
 * Both feed the same pipeline: piece bytes -> SHA-1 from the metainfo -> write
 * at offset -> mark verified. Nothing is ever "assumed" done.
 *
 * Resuming re-hashes every piece the ledger claims. That costs one pass over the
 * file (≈2 s per GB on SSD) and buys the only thing worth buying: a ledger that
 * cannot lie. The 2026-12-06 audit found silent corruption to be the one failure
 * nobody notices; a bitmap taken on faith is exactly that failure, one restart
 * later.
 *
 * Review 2026-12-12 (Codex) found seven things that could corrupt or hang here;
 * the fixes are marked `[review 12-12]` so the next reader knows why the code is
 * shaped this way.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { fetch as undiciFetch } from '../http.js'
import { Peer, BLOCK_SIZE, newPeerId } from './wire.js'
import { PiecePicker } from './picker.js'
import { announceAll } from './tracker.js'

const DEFAULT_MAX_PEERS = 24
const DEFAULT_WEBSEED_WORKERS = 4
const STALL_MS = 90_000
const PEER_PIECE_TIMEOUT_MS = 45_000
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024

export class BtError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'BtError'
    this.code = code
  }
}

export class BtEngine extends EventEmitter {
  /**
   * @param {object} options
   * @param {ReturnType<import('./metainfo.js').parseTorrent>} options.torrent
   * @param {string} options.blobPath       part file holding the whole byte axis
   * @param {Buffer} [options.peerId]
   * @param {string[]} [options.trackers]
   * @param {string[]} [options.webSeeds]
   * @param {number[]} [options.ledger]      piece indexes claimed complete by a previous run
   * @param {number} [options.port]
   * @param {number} [options.maxPeers]
   * @param {number} [options.webseedWorkers]
   * @param {number} [options.webseedRunBytes]
   * @param {AbortSignal} [options.signal]
   * @param {(level: string, message: string) => void} [options.log]
   * @param {number} [options.stallMs]
   */
  constructor(options) {
    super()
    this.torrent = options.torrent
    this.blobPath = options.blobPath
    this.peerId = options.peerId ?? newPeerId()
    this.trackers = [...new Set(options.trackers ?? this.torrent.announce ?? [])]
    this.webSeeds = [...new Set(options.webSeeds ?? this.torrent.urlList ?? [])]
    this.port = options.port ?? 6881
    this.maxPeers = options.maxPeers ?? DEFAULT_MAX_PEERS
    this.webseedWorkers = options.webseedWorkers ?? DEFAULT_WEBSEED_WORKERS
    this.webseedRunBytes = options.webseedRunBytes ?? 2 * 1024 * 1024
    // Optional BEP 5 node. Only asked when the trackers produced nobody, so a
    // normal torrent never pays for an extra UDP socket.
    this.dht = options.dht
    /** Extra request headers for web seeds (Cookie, Referer, …). */
    this.headers = options.headers ?? {}
    /** Dispatch web-seed requests through this (needed for system CAs / proxies). */
    this.dispatcher = options.dispatcher
    this.fetchImpl = options.fetchImpl ?? undiciFetch
    this.externalSignal = options.signal
    this.log = options.log ?? (() => {})
    this.stallMs = options.stallMs ?? STALL_MS

    // One cancellation path for everything this engine starts. The external
    // signal says "the user stopped this job"; the internal one says "this run
    // is over" — including when the stall guard fires, which used to leave
    // workers running against a closed file handle.
    this.controller = new AbortController()
    this.stopped = false
    this.workers = []
    /** Work that helps but must not delay completion (mirror sweeping). */
    this.background = []

    this.picker = new PiecePicker({ pieceCount: this.torrent.pieceCount })
    this.peers = new Set()
    this.verifiedBytes = 0
    this.handle = null
    this.bytesFromWebseed = 0
    this.bytesFromPeers = 0
    this.peerReports = []
    this.webseedReports = []
    this.failures = []
    this.ledger = options.ledger ?? []
    this.candidatePeers = []
    this.trackerReports = []
    this.seedScores = new Float64Array(this.webSeeds.length)
    this.seedTried = new Uint8Array(this.webSeeds.length)
    this.seedCursor = 0
    this.lastProgressAt = Date.now()

    this.onExternalAbort = () => {
      this.stopped = true
      this.controller.abort()
      this.abortPeers()
    }
    this.externalSignal?.addEventListener('abort', this.onExternalAbort, { once: true })
  }

  /** Aborted by the user, not by the engine deciding it is done. */
  get aborted() {
    return this.externalSignal?.aborted === true
  }

  get signal() {
    return this.controller.signal
  }

  pieceOffset(index) {
    return index * this.torrent.pieceLength
  }

  pieceLength(index) {
    const start = this.pieceOffset(index)
    return Math.min(this.torrent.pieceLength, this.torrent.totalLength - start)
  }

  get verifiedPieces() {
    const out = []
    for (let i = 0; i < this.torrent.pieceCount; i += 1) if (this.picker.isDone(i)) out.push(i)
    return out
  }

  get complete() {
    return this.picker.doneCount() === this.torrent.pieceCount
  }

  pieceHash(index) {
    return this.torrent.pieces.subarray(index * 20, index * 20 + 20)
  }

  /** Which torrent file owns a byte of the global axis (padding included). */
  fileAt(offset) {
    for (const file of this.torrent.files) {
      if (offset >= file.offset && offset < file.offset + file.length) return file
    }
    return undefined
  }

  /**
   * Open the part file, restore the ledger (by re-hashing, not by trusting it)
   * and then download whatever is left.
   *
   * @returns {Promise<{ bytes: number, total: number, pieces: number, fromWebseed: number, fromPeers: number, peers: any[], webseeds: any[] }>}
   */
  async run() {
    await fs.mkdir(path.dirname(this.blobPath), { recursive: true })
    // 'a+' refuses ftruncate on Windows (EPERM); the part file is random-access.
    this.handle = await fs.open(this.blobPath, 'r+').catch(async (error) => {
      if (error.code !== 'ENOENT') throw error
      return fs.open(this.blobPath, 'w+')
    })

    try {
      const stat = await this.handle.stat()
      if (stat.size !== this.torrent.totalLength) {
        // Sparse size, not allocation: NTFS/ext4 only allocate on write, so this
        // does not steal disk space the way preallocation did (SPEC §4 ④).
        await this.handle.truncate(this.torrent.totalLength)
      }
      await this.recheck(this.ledger)
      if (this.torrent.isPrivate && this.trackers.length === 0 && this.webSeeds.length === 0) {
        throw new BtError('bt-no-source', 'private torrent with no tracker or web seed: peers cannot be discovered')
      }
      await this.download()
    } finally {
      // [review 12-12] Everything below must happen on every exit path, including
      // the stall guard rejecting the race: stop the workers, cancel pending
      // requests, then close the handle they were writing to.
      this.stopped = true
      this.controller.abort()
      this.abortPeers()
      await Promise.allSettled(this.workers)
      this.workers = []
      await Promise.allSettled(this.background)
      this.background = []
      if (this.handle) {
        await this.handle.sync().catch(() => {})
        await this.handle.close().catch(() => {})
        this.handle = null
      }
      this.externalSignal?.removeEventListener('abort', this.onExternalAbort)
    }

    if (!this.complete) {
      throw new BtError(
        'bt-incomplete',
        `stopped with ${this.picker.doneCount()}/${this.torrent.pieceCount} pieces verified` +
          (this.failures.length > 0 ? `; last: ${this.failures[this.failures.length - 1]}` : ''),
      )
    }
    return {
      bytes: this.verifiedBytes,
      total: this.torrent.totalLength,
      pieces: this.torrent.pieceCount,
      fromWebseed: this.bytesFromWebseed,
      fromPeers: this.bytesFromPeers,
      peers: this.peerReports,
      webseeds: this.webseedReports,
    }
  }

  /**
   * Re-hash pieces the ledger claims. Anything that does not match is dropped
   * from the bitmap, so a tampered or truncated part file simply downloads again.
   * @param {number[]} ledger
   */
  async recheck(ledger) {
    if (!Array.isArray(ledger) || ledger.length === 0) return
    const wanted = [...new Set(ledger)].filter((index) => Number.isInteger(index) && index >= 0 && index < this.torrent.pieceCount)
    if (wanted.length === 0) return
    let kept = 0
    for (const index of wanted.sort((a, b) => a - b)) {
      if (this.aborted) break
      const length = this.pieceLength(index)
      const buffer = Buffer.allocUnsafe(length)
      let read = 0
      try {
        while (read < length) {
          const { bytesRead } = await this.handle.read(buffer, read, length - read, this.pieceOffset(index) + read)
          if (bytesRead === 0) break
          read += bytesRead
        }
      } catch {
        continue
      }
      if (read !== length) continue
      const digest = crypto.createHash('sha1').update(buffer).digest()
      if (!digest.equals(this.pieceHash(index))) {
        this.failures.push(`piece ${index} failed recheck`)
        continue
      }
      this.picker.markVerified(index)
      this.verifiedBytes += length
      kept += 1
      if (kept % 64 === 0) this.emitProgress()
    }
    this.emitProgress()
    this.log('info', `recheck kept ${kept}/${wanted.length} pieces (${this.verifiedBytes} bytes)`)
  }

  async download() {
    // Never wait on the ranking longer than this; a slow ranking is a hint, not
    // a prerequisite (2026-12-12 实测：60 个镜像的探测挂在 DNS 上，43 秒才返回).
    // A plain Promise.race would keep the 15 s timer pending after the ranking
    // wins, and a pending timer keeps the Node process alive that long.
    await withTimeout(this.rankWebseeds(), 15_000)
    if (this.complete) return

    for (let i = 0; i < this.webseedWorkers && this.webSeeds.length > 0; i += 1) {
      this.workers.push(this.webseedWorker(i))
    }
    if (this.webSeeds.length > 0) this.background.push(this.sweepWebseeds())

    // [review 12-12] Peers used to be managed before discovery finished, so the
    // candidate list was always empty and a tracker-only torrent never connected
    // once. Discovery must complete first; web seeds run in parallel regardless.
    const peerTask = this.discoverPeers().then(() => this.managePeers())
    this.workers.push(peerTask)

    const guard = this.stallGuard()
    await Promise.race([Promise.allSettled(this.workers), guard])
    guard.catch(() => {})
  }

  /** @returns {Promise<void>} */
  async discoverPeers() {
    if (this.trackers.length === 0) {
      await this.discoverViaDht()
      return
    }
    try {
      const { peers, reports } = await announceAll(this.trackers, {
        infoHash: this.torrent.infoHash,
        peerId: this.peerId,
        port: this.port,
        left: this.torrent.totalLength - this.verifiedBytes,
        event: 'started',
        numWant: Math.max(30, this.maxPeers * 2),
        timeoutMs: 8000,
        signal: this.signal,
        dispatcher: this.dispatcher,
        fetchImpl: this.fetchImpl,
      })
      this.trackerReports = reports
      for (const report of reports) {
        this.log('info', `tracker ${report.url}: ${report.ok ? `${report.peers} peers (${report.seeders} seeders)` : report.error}`)
      }
      this.candidatePeers = peers
      this.emit('peers', peers)
    } catch (error) {
      this.trackerReports = [{ ok: false, error: error.message }]
      this.log('warn', `peer discovery failed: ${error.message}`)
    }
    if (this.candidatePeers.length === 0) await this.discoverViaDht()
  }

  /**
   * Ask the DHT for peers. This is the only discovery channel that needs no
   * tracker, and the only one this machine cannot verify: outbound UDP to 6881
   * is dropped here, so a failure is expected and reported, never retried.
   */
  async discoverViaDht() {
    if (!this.dht) return
    // A web seed is already a source. Asking the DHT would add a socket, a
    // bootstrap delay and an 8 s lookup timeout before the download really
    // starts — for peers we do not need. DHT is the fallback for a torrent with
    // neither tracker nor mirror, which is exactly the trackerless-magnet case.
    if (this.webSeeds.length > 0) return
    try {
      const node = typeof this.dht === 'function' ? await this.dht() : this.dht
      if (!node) return
      const { peers, nodes } = await node.getPeers(this.torrent.infoHash, { timeoutMs: 8000 })
      if (peers.length > 0) {
        this.candidatePeers = peers
        this.emit('peers', peers)
      }
      this.log('info', `dht: ${peers.length} peer(s) from ${nodes} node(s)`)
    } catch (error) {
      this.log('warn', `dht lookup failed: ${error.message}`)
    }
  }

  async managePeers() {
    const queue = [...this.candidatePeers]
    if (queue.length === 0) return
    const connectNext = async () => {
      while (queue.length > 0 && !this.stopped && this.peers.size < this.maxPeers) {
        const candidate = queue.shift()
        if (!candidate) break
        const peer = new Peer({
          host: candidate.host,
          port: candidate.port,
          infoHash: this.torrent.infoHash,
          peerId: this.peerId,
          pieceCount: this.torrent.pieceCount,
        })
        try {
          await peer.open()
        } catch (error) {
          this.peerReports.push({ host: candidate.host, port: candidate.port, ok: false, error: error.message })
          continue
        }
        if (this.stopped) {
          peer.destroy()
          return
        }
        this.peers.add(peer)
        // Peer errors are events, and an unhandled 'error' event throws.
        peer.on('failed', (error) => this.log('warn', `peer ${peer.host}:${peer.port}: ${error.message}`))
        peer.on('close', () => this.peers.delete(peer))
        this.servePeer(peer).catch((error) => this.log('warn', `peer ${peer.host}:${peer.port}: ${error.message}`))
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, this.maxPeers) }, () => connectNext()))
    // Keep the manager alive until the download finishes or stops, so late
    // candidates (PEX, re-announce) can still be dialled.
    while (!this.stopped && !this.complete && this.peers.size > 0) await delay(1000)
  }

  /** @param {Peer} peer */
  async servePeer(peer) {
    let served = 0
    peer.on('have', ({ index }) => this.picker.hint(index))
    peer.on('bitfield', () => {
      for (let i = 0; i < this.torrent.pieceCount; i += 1) if (peer.hasPiece(i) && !this.picker.isDone(i)) this.picker.hint(i)
      if (peer.pieceCount > 0) peer.sendInterested()
    })
    if (peer.bitfield) peer.sendInterested()

    const waitUnchoke = () =>
      new Promise((resolve) => {
        if (!peer.choked) return resolve(true)
        const timer = setTimeout(() => resolve(false), 30_000)
        peer.once('unchoke', () => {
          clearTimeout(timer)
          resolve(true)
        })
        peer.once('close', () => {
          clearTimeout(timer)
          resolve(false)
        })
      })

    if (!(await waitUnchoke())) return

    while (!this.stopped && !this.complete) {
      const index = this.picker.next((candidate) => peer.hasPiece(candidate))
      if (index === undefined) {
        await delay(500)
        continue
      }
      this.picker.claim(index, `${peer.host}:${peer.port}`)
      try {
        const buffer = await this.fetchPieceFromPeer(peer, index)
        if (!buffer) {
          this.picker.release(index)
          this.peerReports.push({ host: peer.host, port: peer.port, ok: false, error: `piece ${index} timed out` })
          peer.destroy()
          return
        }
        const ok = await this.commitPiece(index, buffer, 'peer')
        if (!ok) {
          this.failures.push(`piece ${index} from ${peer.host}:${peer.port} failed SHA-1`)
          this.picker.release(index)
          continue
        }
        served += 1
        this.bytesFromPeers += buffer.length
      } catch (error) {
        this.picker.release(index)
        this.failures.push(`piece ${index}: ${error.message}`)
        peer.destroy()
        return
      }
    }
    if (served > 0) {
      this.peerReports.push({ host: peer.host, port: peer.port, ok: true, pieces: served })
      if (this.peerReports.length > 200) this.peerReports.splice(0, this.peerReports.length - 200)
    }
  }

  /**
   * Ask for every block of one piece, respecting the peer's advertised window.
   * Blocks are tracked individually (`index:begin`), which is what makes the
   * window real: keying by piece index meant one pending entry and a flood of
   * duplicate requests (review 2026-12-12).
   *
   * @param {Peer} peer
   * @param {number} index
   * @returns {Promise<Buffer | undefined>}
   */
  async fetchPieceFromPeer(peer, index) {
    const length = this.pieceLength(index)
    const buffer = Buffer.allocUnsafe(length)
    const received = new Uint8Array(Math.ceil(length / BLOCK_SIZE))
    let remaining = length
    let settled = false

    return new Promise((resolve) => {
      const timer = setTimeout(() => finish(undefined), PEER_PIECE_TIMEOUT_MS)

      const finish = (value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        peer.off('block', onBlock)
        peer.off('close', onClose)
        resolve(value)
      }
      const onClose = () => finish(undefined)
      const onBlock = ({ index: gotIndex, begin, data }) => {
        if (gotIndex !== index || settled) return
        if (begin + data.length > length) return
        const blockIndex = Math.floor(begin / BLOCK_SIZE)
        if (received[blockIndex]) return
        received[blockIndex] = 1
        data.copy(buffer, begin)
        remaining -= data.length
        this.lastProgressAt = Date.now()
        if (remaining <= 0) {
          finish(buffer)
          return
        }
        pump()
      }

      const pump = () => {
        if (settled || peer.choked) return
        for (let block = 0; block < received.length; block += 1) {
          if (received[block]) continue
          if (peer.pending.size >= peer.maxOutstanding) return
          const begin = block * BLOCK_SIZE
          if (peer.pending.has(`${index}:${begin}`)) continue
          if (!peer.request(index, begin, Math.min(BLOCK_SIZE, length - begin))) return
        }
      }

      peer.on('block', onBlock)
      peer.on('close', onClose)
      pump()
    })
  }

  /**
   * Write a piece and only then believe it.
   * @param {number} index
   * @param {Buffer} buffer
   * @param {'peer' | 'webseed'} source
   * @returns {Promise<boolean>}
   */
  async commitPiece(index, buffer, source) {
    if (this.aborted) return false
    const expected = this.pieceHash(index)
    const digest = crypto.createHash('sha1').update(buffer).digest()
    if (!digest.equals(expected)) {
      this.log('warn', `piece ${index} from ${source} failed SHA-1 (got ${digest.toString('hex')})`)
      return false
    }
    await this.writeAt(buffer, this.pieceOffset(index))
    this.picker.markVerified(index)
    this.verifiedBytes += buffer.length
    this.lastProgressAt = Date.now()
    this.emitProgress()
    return true
  }

  /** @param {Buffer} buffer @param {number} offset */
  async writeAt(buffer, offset) {
    if (!this.handle) throw new BtError('bt-disk', 'part file is closed')
    let written = 0
    while (written < buffer.length) {
      const { bytesWritten } = await this.handle.write(buffer, written, buffer.length - written, offset + written)
      if (bytesWritten <= 0) throw new BtError('bt-disk', `short write at ${offset + written}`)
      written += bytesWritten
    }
  }

  /**
   * Measure the mirrors nobody has tried yet, 16 KiB each, off the hot path.
   *
   * The first ranking only samples (24 of Arch's 460), and sampling plus a small
   * probability inside the request loop needed ~180 s to touch every mirror once
   * (2026-12-12: request rate × probability). This sweeper covers the rest in
   * well under a minute with ~8 concurrent probes, and the only thing it touches
   * is the scoreboard — it never claims a piece.
   */
  async sweepWebseeds() {
    if (this.torrent.files.length !== 1) return
    if (this.torrent.totalLength < 32 * 1024 * 1024) return
    const untried = []
    for (let index = 0; index < this.seedTried.length; index += 1) {
      if (!this.seedTried[index]) untried.push(index)
    }
    if (untried.length === 0) return
    const probeBytes = 256 * 1024
    const file = this.torrent.files[0]
    const offset = Math.floor((this.torrent.totalLength - probeBytes) / 2)
    // Bounded: 96 mirrors × 256 KiB ≈ 24 MiB of probe traffic on a torrent that is
    // already tens of MiB. More probes buy nothing once a few fast mirrors exist.
    const MAX_SWEEP = 96
    if (untried.length > MAX_SWEEP) {
      const step = Math.floor(untried.length / MAX_SWEEP)
      const sampled = []
      for (let i = 0; i < MAX_SWEEP; i += 1) sampled.push(untried[i * step])
      untried.length = 0
      untried.push(...sampled)
    }
    let cursor = 0
    const SEEKERS = 8
    const run = async () => {
      while (!this.stopped && cursor < untried.length) {
        const seedIndex = untried[cursor]
        cursor += 1
        if (this.seedTried[seedIndex]) continue
        this.seedTried[seedIndex] = 1
        const started = Date.now()
        try {
          const got = await this.fetchFileRange(file, offset - file.offset, probeBytes, seedIndex, 5000, true)
          this.noteSeed(got.seedIndex, probeBytes, Date.now() - started)
        } catch {
          this.seedScores[seedIndex] = 0
        }
      }
    }
    await Promise.all(Array.from({ length: SEEKERS }, run))
    const best = this.seedScores.indexOf(Math.max(...this.seedScores))
    // Report the best over *all* seeds, not just the ones this sweep touched: the
    // number that matters is the one the download is using.
    this.log(
      'info',
      `web seed sweep finished (${untried.length} probed); fastest overall: ${this.webSeeds[best]} @ ${this.seedScores[best].toFixed(2)} MiB/s`,
    )
  }

  /** @param {number} workerId */
  async webseedWorker(workerId) {
    let failuresHere = 0
    while (!this.stopped && !this.complete) {
      const seedIndex = this.pickSeed()
      const runBytes = Math.min(
        this.webseedRunBytes,
        Math.max(512 * 1024, this.torrent.pieceLength, Math.round(2 * 1048576 * (this.seedScores[seedIndex] || 0.5))),
      )
      const run = this.picker.nextRun({ maxBytes: runBytes, sizeOf: (index) => this.pieceLength(index) })
      if (run.length === 0) break
      for (const index of run) this.picker.claim(index, `webseed#${workerId}`)
      const offset = this.pieceOffset(run[0])
      const span = run.reduce((sum, index) => sum + this.pieceLength(index), 0)
      let got
      const startedAt = Date.now()
      try {
        got = await this.fetchTorrentRange(offset, span, seedIndex)
        this.noteSeed(got.seedIndex, span, Date.now() - startedAt)
        this.webseedReports.push({ ok: true, seed: this.webSeeds[got.seedIndex] })
        if (this.webseedReports.length > 200) this.webseedReports.splice(0, this.webseedReports.length - 200)
      } catch (error) {
        for (const index of run) this.picker.release(index)
        // Halve rather than zero: a transient hiccup should not exile a good
        // mirror, but three in a row will.
        this.seedScores[seedIndex] *= 0.4
        failuresHere += 1
        this.failures.push(`webseed range @${offset}: ${error.message}`)
        this.webseedReports.push({ ok: false, offset, error: error.message })
        if (failuresHere > 10) {
          this.log('warn', `webseed worker ${workerId} giving up after ${failuresHere} failures`)
          return
        }
        await delay(500)
        continue
      }
      const buffer = got.data
      let cursor = 0
      for (const index of run) {
        const length = this.pieceLength(index)
        const ok = await this.commitPiece(index, buffer.subarray(cursor, cursor + length), 'webseed')
        cursor += length
        if (!ok) {
          this.picker.release(index)
          this.failures.push(`webseed piece ${index} failed SHA-1`)
          continue
        }
        this.bytesFromWebseed += length
      }
      failuresHere = 0
    }
  }

  /**
   * BEP 19: fetch a range of the *torrent* byte axis from a web seed.
   *
   * [review 12-12] The old code sent the global offset to a per-file URL, so the
   * second file of a multi-file torrent asked for the wrong bytes. A range is
   * split at file boundaries, padding is filled locally with zeros (BEP 47 says
   * padding hashes as zeros), and each real segment is fetched from its own URL.
   *
   * @param {number} offset
   * @param {number} length
   * @param {number} preferredIndex
   */
  async fetchTorrentRange(offset, length, preferredIndex = -1) {
    const segments = []
    let at = offset
    let remaining = length
    while (remaining > 0) {
      const file = this.fileAt(at)
      if (!file) throw new BtError('bt-webseed', `no file covers torrent offset ${at}`)
      const inFile = at - file.offset
      const take = Math.min(remaining, file.length - inFile)
      segments.push({ file, fileOffset: inFile, length: take })
      at += take
      remaining -= take
    }

    const parts = []
    let seedIndexUsed = preferredIndex
    for (const segment of segments) {
      if (segment.file.padding) {
        parts.push(Buffer.alloc(segment.length))
        continue
      }
      const got = await this.fetchFileRange(segment.file, segment.fileOffset, segment.length, seedIndexUsed)
      parts.push(got.data)
      seedIndexUsed = got.seedIndex
    }
    return { data: Buffer.concat(parts), seedIndex: seedIndexUsed }
  }

  /** @param {number} index @param {number} length @param {number} [preferredIndex] */
  async fetchPieceFromWebseed(index, length, preferredIndex = -1) {
    return this.fetchTorrentRange(this.pieceOffset(index), length, preferredIndex)
  }

  /**
   * @param {{ path: string, padding?: boolean }} file
   * @param {number} fileOffset
   * @param {number} length
   * @param {number} preferredIndex
   * @param {number} [timeoutMs]
   */
  async fetchFileRange(file, fileOffset, length, preferredIndex = -1, timeoutMs = 12_000, strict = false) {
    const errors = []
    const order = []
    // strict: measure the one endpoint asked about, no fallback. Used by probing,
    // where falling through would credit the wrong mirror with the sample.
    for (let step = 0; step < (strict ? 1 : this.webSeeds.length); step += 1) {
      order.push((preferredIndex + step + this.webSeeds.length) % this.webSeeds.length)
    }
    for (const seedIndex of order) {
      const url = this.webseedUrl(this.webSeeds[seedIndex], file)
      const timeout = AbortSignal.timeout(timeoutMs)
      try {
        const response = await this.fetchImpl(url, {
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
          signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
          headers: {
            ...this.headers,
            range: `bytes=${fileOffset}-${fileOffset + length - 1}`,
            // Compression changes Content-Range denominators — the 2026-12-06
            // silent-corruption bug in the HTTP engine (SPEC §6 ⑩).
            'accept-encoding': 'identity',
            'user-agent': 'dsh-download-server',
          },
        })
        if (response.status === 206) {
          const buffer = await readBody(response, length + 1)
          if (buffer.length !== length) throw new Error(`short range: ${buffer.length}/${length}`)
          return { data: buffer, seedIndex }
        }
        if (response.status === 200) {
          // The mirror ignored Range and sent the whole body. Usable only when the
          // body is exactly the bytes we asked for (offset 0, whole file).
          const buffer = await readBody(response, Math.max(length, this.torrent.totalLength) + 1)
          if (fileOffset === 0 && buffer.length === length) return { data: buffer, seedIndex }
          throw new Error(`mirror ignored Range (asked ${fileOffset}+${length}, got ${buffer.length})`)
        }
        throw new Error(`HTTP ${response.status}`)
      } catch (error) {
        if (this.aborted) throw new BtError('bt-aborted', 'download aborted')
        errors.push(`${this.webSeeds[seedIndex]}: ${error.message}`)
      }
    }
    throw new BtError('bt-webseed', errors.join(' | ') || 'no web seed answered')
  }

  /**
   * @param {string} base
   * @param {{ path: string }} file
   */
  webseedUrl(base, file) {
    const root = base.endsWith('/') ? base : `${base}/`
    if (this.torrent.files.length === 1) {
      // A url-list entry pointing at the file itself is used verbatim.
      return base.endsWith('/') ? `${base}${encodeURIComponent(file.path)}` : base
    }
    const relative = file.path.split('/').map(encodeURIComponent).join('/')
    return `${root}${encodeURIComponent(this.torrent.name)}/${relative}`
  }

  pickSeed() {
    // No exploration here: the sweeper below covers the mirror list far faster
    // than a percentage of the request loop ever could.
    if (this.seedScores.some((score) => score > 0)) return this.bestSeed()
    for (let step = 0; step < this.seedTried.length; step += 1) {
      const index = (this.seedCursor + step) % this.seedTried.length
      if (!this.seedTried[index]) {
        this.seedTried[index] = 1
        this.seedCursor = (index + 1) % this.seedTried.length
        return index
      }
    }
    return this.bestSeed()
  }

  bestSeed() {
    let best = 0
    let bestScore = -Infinity
    for (let index = 0; index < this.seedScores.length; index += 1) {
      const score = this.seedScores[index] * (0.8 + Math.random() * 0.4)
      if (score > bestScore) {
        bestScore = score
        best = index
      }
    }
    return best
  }

  /** @param {number} index @param {number} bytes @param {number} ms */
  noteSeed(index, bytes, ms) {
    const rate = bytes / 1048576 / Math.max(0.001, ms / 1000)
    const previous = this.seedScores[index]
    this.seedScores[index] = previous <= 0 ? rate : previous * 0.6 + rate * 0.4
  }

  /**
   * Measure candidate mirrors once with a small range, before the download
   * starts. The probe measures round-trip more than bandwidth, so it is only a
   * hint: the download starts at 15 s regardless and keeps re-ranking.
   */
  async rankWebseeds() {
    if (this.webSeeds.length <= 1) return
    if (this.torrent.totalLength < 32 * 1024 * 1024) return
    const probeBytes = 256 * 1024
    const offset = Math.floor((this.torrent.totalLength - probeBytes) / 2)
    const single = this.torrent.files.length === 1
    if (!single) return
    const sample = 24
    const candidates =
      this.webSeeds.length <= sample
        ? this.webSeeds.map((_, index) => index)
        : Array.from({ length: sample }, (_, step) => Math.floor((step * this.webSeeds.length) / sample))
    const results = []
    let running = 0
    const deadline = Date.now() + 25_000
    await new Promise((resolve) => {
      let next = 0
      const launch = () => {
        if (Date.now() > deadline && running === 0) {
          resolve()
          return
        }
        while (running < 12 && next < candidates.length && Date.now() <= deadline) {
          const index = candidates[next]
          next += 1
          running += 1
          const started = Date.now()
          const file = this.fileAt(offset)
          this.fetchFileRange(file, offset - file.offset, probeBytes, index, 6000, true)
            .then((got) => {
              this.noteSeed(got.seedIndex, probeBytes, Date.now() - started)
              results.push({ index: got.seedIndex, rate: this.seedScores[got.seedIndex] })
            })
            .catch(() => {
              this.seedScores[index] = 0
            })
            .finally(() => {
              running -= 1
              if (next >= candidates.length && running === 0) resolve()
              else launch()
            })
        }
      }
      launch()
    })
    for (const index of candidates) this.seedTried[index] = 1
    const usable = results.filter((entry) => entry.rate > 0).sort((a, b) => b.rate - a.rate)
    const cutoff = (usable[0]?.rate ?? 0) * 0.15
    for (let index = 0; index < this.seedScores.length; index += 1) {
      if (this.seedScores[index] < cutoff) this.seedScores[index] = 0
    }
    this.log(
      'info',
      'web seeds ranked: ' +
        (usable.length > 0
          ? usable.slice(0, 4).map((entry) => new URL(this.webSeeds[entry.index]).host + ' ' + entry.rate.toFixed(2) + ' MiB/s').join(', ')
          : 'none answered'),
    )
    this.emit('seeds', usable.map((entry) => ({ url: this.webSeeds[entry.index], rate: entry.rate })))
  }

  /** Fail loudly instead of displaying motion that is not happening. */
  stallGuard() {
    return new Promise((_, reject) => {
      const interval = setInterval(() => {
        if (this.stopped || this.complete) {
          clearInterval(interval)
          return
        }
        if (Date.now() - this.lastProgressAt > this.stallMs) {
          clearInterval(interval)
          reject(
            new BtError(
              'bt-stalled',
              `no verified piece for ${Math.round(this.stallMs / 1000)} s ` +
                `(${this.picker.doneCount()}/${this.torrent.pieceCount} pieces, ${this.peers.size} peers, ${this.failures.at(-1) ?? 'no error'})`,
            ),
          )
        }
      }, 5000)
      interval.unref?.()
    })
  }

  emitProgress() {
    this.emit('progress', {
      done: this.verifiedBytes,
      total: this.torrent.totalLength,
      pieces: this.picker.doneCount(),
      pieceCount: this.torrent.pieceCount,
      peers: this.peers.size,
    })
  }

  abortPeers() {
    for (const peer of this.peers) peer.destroy()
    this.peers.clear()
  }

  /**
   * Put the finished torrent where the caller asked for it.
   *
   * [review 12-12] Publishing is now staged: bytes go to a sibling temp name and
   * only then replace the target, so a failure halfway through leaves the old
   * file intact. Directory symlinks inside the destination are refused — a
   * torrent that ships `sub/file` must not be able to write through a junction
   * the user placed there. And an abort anywhere in this method means the job is
   * not published at all.
   *
   * @param {string} destPath  file for a single-file torrent, directory otherwise
   */
  async publish(destPath) {
    if (!this.complete) throw new BtError('bt-incomplete', 'refusing to publish a partial torrent')
    if (this.aborted) throw new BtError('bt-aborted', 'aborted before publish')

    const single = this.torrent.files.length === 1
    const handle = await fs.open(this.blobPath, 'r')
    try {
      if (single) {
        // The destination path is the caller's own choice, so its ancestors are
        // not ours to police; only torrent-supplied components are checked below.
        await fs.mkdir(path.dirname(destPath), { recursive: true })
        const staged = `${destPath}.dls-new`
        await fs.rm(staged, { force: true })
        try {
          await fs.rename(this.blobPath, staged)
        } catch (error) {
          if (error.code !== 'EXDEV') throw error
          await copyRange(handle, staged, 0, this.torrent.totalLength)
        }
        if (this.aborted) throw new BtError('bt-aborted', 'aborted before publish')
        // Replace only now that the new file is complete.
        await fs.rename(staged, destPath)
        return { files: [destPath] }
      }

      await fs.mkdir(destPath, { recursive: true })
      const written = []
      // Validate the whole target set before writing a single byte: a link or a
      // name collision discovered halfway leaves a half-updated directory.
      const claimed = new Set()
      for (const file of this.torrent.files) {
        const parts = file.path.split('/')
        const target = path.join(destPath, ...parts)
        const key = target.toLowerCase()
        if (claimed.has(key)) throw new BtError('bt-publish', `two torrent entries target the same path: ${target}`)
        claimed.add(key)
        // Validate the final component too, not only the directories above it:
        // a pre-existing link at the file itself must be rejected before any
        // earlier member is published.
        await assertNoLinkComponents(destPath, parts, { allowFile: true })
        const existing = await fs.stat(target).catch(() => undefined)
        if (existing?.isDirectory()) throw new BtError('bt-publish', `a directory is in the way: ${target}`)
      }
      for (const file of this.torrent.files) {
        if (this.aborted) throw new BtError('bt-aborted', 'aborted during publish')
        const parts = file.path.split('/')
        const target = path.join(destPath, ...parts)
        await fs.mkdir(path.dirname(target), { recursive: true })
        if (file.padding) continue
        if (file.length === 0) {
          // A legitimate empty file: stage and rename instead of truncating the
          // target. A hard link at the target would otherwise silently wipe the
          // other name too; rename only replaces this directory entry.
          await assertNoLinkComponents(destPath, parts, { allowFile: true })
          const staged = `${target}.dls-new`
          await fs.rm(staged, { force: true })
          await fs.writeFile(staged, Buffer.alloc(0), { flag: 'wx' })
          await fs.rename(staged, target)
          written.push(target)
          continue
        }
        const staged = `${target}.dls-new`
        await fs.rm(staged, { force: true })
        await copyRange(handle, staged, file.offset, file.length)
        await fs.rename(staged, target)
        written.push(target)
      }
      return { files: written }
    } finally {
      await handle.close()
    }
  }
}

/** @param {number} ms */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Resolve with `promise`, or stop waiting after `ms`. Unlike Promise.race the
 * timer is cleared on the winning path, so it cannot hold the process open.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @returns {Promise<T | undefined>}
 */
function withTimeout(promise, ms) {
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/**
 * Read a response body with a hard ceiling. A mirror that answers a 32 KiB range
 * request with a multi-gigabyte body must not be able to allocate it
 * (review 2026-12-12).
 *
 * @param {Response} response
 * @param {number} limit
 */
async function readBody(response, limit) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`body too large: ${declared} > ${limit}`)
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > Math.min(limit, MAX_RESPONSE_BYTES)) {
      await reader.cancel().catch(() => {})
      throw new Error(`body too large: > ${Math.min(limit, MAX_RESPONSE_BYTES)} bytes`)
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

/**
 * Copy a range of the blob into `target`, looping on short writes.
 * [review 12-12] One `write()` per read is not a write: a short write silently
 * dropped bytes and still reported a verified publish.
 *
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {string} target
 * @param {number} offset
 * @param {number} length
 */
async function copyRange(handle, target, offset, length) {
  const out = await fs.open(target, 'w')
  try {
    const chunk = Buffer.allocUnsafe(Math.min(4 * 1024 * 1024, Math.max(length, 1)))
    let done = 0
    while (done < length) {
      const size = Math.min(chunk.length, length - done)
      const { bytesRead } = await handle.read(chunk, 0, size, offset + done)
      if (bytesRead === 0) throw new BtError('bt-disk', `blob ended early at ${offset + done}`)
      let written = 0
      while (written < bytesRead) {
        const { bytesWritten } = await out.write(chunk, written, bytesRead - written)
        if (bytesWritten <= 0) throw new BtError('bt-disk', `short write at ${target}`)
        written += bytesWritten
      }
      done += bytesRead
    }
  } finally {
    await out.close()
  }
}

/**
 * Refuse to publish through a symlink or NTFS junction that a torrent's own file
 * list would walk through. Only the components below `root` are checked: the
 * caller's destination may sit behind a junction by their own choice, and
 * policing that would break legitimate setups.
 *
 * `lstat` reports Windows junctions as symbolic links, which is what we want.
 *
 * @param {string} root
 * @param {string[]} parts  components from the torrent
 * @param {{ allowFile?: boolean }} [options] permit a regular final file (the target itself)
 */
async function assertNoLinkComponents(root, parts, { allowFile = false } = {}) {
  let current = root
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part)
    const stat = await fs.lstat(current).catch(() => undefined)
    if (stat?.isSymbolicLink()) {
      throw new BtError('bt-publish', `refusing to publish through a link: ${current}`)
    }
    const leafFile = allowFile && index === parts.length - 1 && stat?.isFile()
    if (stat && !stat.isDirectory() && !leafFile) {
      throw new BtError('bt-publish', `a file blocks the directory ${current}`)
    }
  }
}

export { BLOCK_SIZE, newPeerId, readBody, copyRange, assertNoLinkComponents }
