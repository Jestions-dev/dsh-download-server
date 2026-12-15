/**
 * The bridge between a queue job and the BitTorrent engine.
 *
 * A DLS job is born from URLs. A torrent job is born from one of two things:
 *   .torrent  — a file that already carries the metadata (name, files, hashes)
 *   magnet    — only an info-hash; the metadata has to be fetched from a peer
 *               first, which means "you cannot know what you are downloading
 *               until you have found someone who has it" (BEP 9).
 *
 * Both paths end at the same place: a blob of verified pieces, then a publish.
 *
 * Metadata is cached as **raw info bytes + a small sidecar**, never as a
 * re-encoded dictionary: the info-hash is a hash of those exact bytes, and
 * re-encoding is how a cached torrent stops matching the swarm (review
 * 2026-12-12). The sidecar keeps the tracker and web-seed hints, which are not
 * part of `info` — without it a resumed magnet job had no sources at all.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { parseMagnet, parseTorrent, parseInfoBuffer, MetainfoError } from './metainfo.js'
import { BtEngine, BtError, readBody } from './engine.js'
import { fetch as undiciFetch } from '../http.js'
import { Peer, newPeerId } from './wire.js'
import { announceAll } from './tracker.js'

const METADATA_BLOCK = 16 * 1024
const MAX_METADATA_BYTES = 4 * 1024 * 1024
const MAX_TORRENT_BYTES = 16 * 1024 * 1024
const METADATA_TIMEOUT_MS = 45_000
const HANDSHAKE_WAIT_MS = 10_000

/**
 * Work out what to download, from whatever the caller gave us.
 *
 * @param {object} opts
 * @param {string[]} opts.sources   magnets and/or http(s) .torrent URLs
 * @param {string} opts.cachePath   directory for the cached info + sidecar
 * @param {Buffer} [opts.peerId]
 * @param {(level: string, message: string) => void} [opts.log]
 * @param {AbortSignal} [opts.signal]
 * @returns {Promise<ReturnType<typeof parseTorrent>>}
 */
export async function resolveTorrent({
  sources,
  cachePath,
  peerId = newPeerId(),
  log = () => {},
  signal,
  dht,
  dispatcher,
  fetchImpl = undiciFetch, headers }) {
  const magnets = []
  const torrentUrls = []
  for (const source of sources) {
    if (source.startsWith('magnet:')) magnets.push(source)
    else torrentUrls.push(source)
  }

  const cached = await readCache(cachePath, sources)
  if (cached) {
    log('info', `metadata cache hit for ${cached.infoHashHex} (${cached.files.length} file(s), ${cached.announce.length} tracker(s), ${cached.urlList.length} web seed(s))`)
    return cached
  }

  for (const url of torrentUrls) {
    try {
      const response = await fetchImpl(url, {
        signal,
        ...(dispatcher ? { dispatcher } : {}),
        // Caller headers matter here too: a private tracker or a signed mirror
        // wants its Cookie / Referer on the .torrent request itself.
        headers: { ...headers, 'accept-encoding': 'identity', 'user-agent': 'dsh-download-server' },
      })
      if (!response.ok) throw new MetainfoError('torrent-unreachable', `${url}: HTTP ${response.status}`)
      const buffer = await readBody(response, MAX_TORRENT_BYTES)
      const parsed = { ...parseTorrent(buffer), sourceUrl: url }
      await writeCache(cachePath, parsed)
      log('info', `torrent ${parsed.infoHashHex} from ${url} (${parsed.files.length} file(s), ${parsed.pieceCount} pieces)`)
      return parsed
    } catch (error) {
      if (error instanceof MetainfoError && error.code === 'torrent-invalid') throw error
      log('warn', `torrent ${url}: ${error.message}`)
    }
  }

  if (magnets.length === 0) {
    throw new MetainfoError('torrent-unreachable', `no usable source among ${sources.join(', ')}`)
  }

  const parsedMagnets = magnets.map((uri) => parseMagnet(uri))
  const magnet = parsedMagnets[0]
  const trackers = [...new Set(parsedMagnets.flatMap((entry) => entry.trackers))]
  const webSeeds = [...new Set(parsedMagnets.flatMap((entry) => entry.webSeeds))]
  let dhtPeers
  if (trackers.length === 0 && webSeeds.length === 0) {
    // A trackerless magnet is exactly what DHT exists for. If there is no DHT
    // either, say so plainly instead of pretending to try.
    const node = typeof dht === 'function' ? await dht() : dht
    if (!node) {
      throw new MetainfoError(
        'bt-no-source',
        'this magnet link carries no tracker (tr=), no web seed (ws=) and DHT is disabled, so ' +
          'there is nothing to ask for the metadata. Add a tracker or pass the .torrent file.',
      )
    }
    log('info', `resolving metadata for ${magnet.infoHashHex} via DHT`)
    const found = await node.getPeers(magnet.infoHash, { timeoutMs: 12000 })
    dhtPeers = found.peers
    if (dhtPeers.length === 0) {
      throw new BtError('bt-no-peers', `DHT returned no peers for ${magnet.infoHashHex} (${found.nodes} node(s) answered)`)
    }
  }

  if (trackers.length > 0) log('info', `resolving metadata for ${magnet.infoHashHex} via ${trackers.length} tracker(s)`)
  const info = await fetchMetadata({ infoHash: magnet.infoHash, trackers, peers: dhtPeers, peerId, log, signal })
  const parsed = parseInfoBuffer(info)
  if (!parsed.infoHash.equals(magnet.infoHash)) {
    throw new MetainfoError('bt-metadata', `peer metadata hashes to ${parsed.infoHashHex}, magnet asked for ${magnet.infoHashHex}`)
  }
  // Which magnet produced this metadata — a content failure has to be able to
  // blame one source instead of the whole job.
  const merged = { ...parsed, announce: trackers, urlList: webSeeds, sourceUrl: magnets[0] }
  await writeCache(cachePath, merged)
  return merged
}

/**
 * BEP 9 over live peers: ask each peer for 16 KiB chunks of the info dict until
 * the whole thing hashes to the info-hash we started from.
 *
 * @param {object} opts
 * @returns {Promise<Buffer>} the raw info dictionary, exactly as the peer wrote it
 */
export async function fetchMetadata({ infoHash, trackers, peers: given, peerId = newPeerId(), log = () => {}, dispatcher, fetchImpl, signal, timeoutMs = METADATA_TIMEOUT_MS }) {
  const deadline = Date.now() + timeoutMs
  let candidates = Array.isArray(given) ? [...given] : []

  if (candidates.length === 0) {
    if (trackers.length === 0) {
      throw new BtError('bt-no-source', 'no tracker to ask for peers; DHT is not enabled in this build path')
    }
    const { peers, reports } = await announceAll(trackers, {
      infoHash,
      peerId,
      port: 6881,
      left: 0,
      event: 'started',
      numWant: 50,
      timeoutMs: 8000,
      signal,
      dispatcher,
      fetchImpl,
    })
    for (const report of reports) {
      log('info', `tracker ${report.url}: ${report.ok ? `${report.peers} peers` : report.error}`)
    }
    if (peers.length === 0) {
      throw new BtError('bt-no-peers', `no peers from ${trackers.length} tracker(s): ${reports.map((r) => r.error ?? '0 peers').join('; ')}`)
    }
    candidates = peers
  }

  const info = await dialForMetadata({ candidates, infoHash, peerId, signal, deadline, log })
  if (info) return info
  throw new BtError(
    'bt-metadata',
    `none of the ${candidates.length} peers supplied metadata within ${Math.round(timeoutMs / 1000)} s` +
      ' (public peer lists are mostly stale: entries behind NAT that no longer listen)',
  )
}

/**
 * Dial peers until one hands over the info dict, or the deadline passes.
 *
 * The list is shuffled and walked by 12 workers. Both matter: tracker answers
 * cluster dead entries (one NAT gateway, dozens of ports), and a sequential walk
 * with a 3.5 s handshake timeout only ever reaches ~13 of 150 peers inside the
 * budget — which is how "150 peers announced, metadata never found" happened
 * (2026-12-12, measured on a mobile hotspot).
 *
 * @param {object} opts
 * @returns {Promise<Buffer | undefined>}
 */
async function dialForMetadata({ candidates, infoHash, peerId, signal, deadline, log }) {
  const queue = shuffle(candidates)
  let cursor = 0
  const attempt = async () => {
    while (cursor < queue.length && Date.now() < deadline && !signal?.aborted) {
      const candidate = queue[cursor]
      cursor += 1
      try {
        const info = await metadataFromPeer({ candidate, infoHash, peerId, signal, deadline })
        if (info) return info
      } catch (error) {
        log('info', `peer ${candidate.host}:${candidate.port}: ${error.message}`)
      }
    }
    return undefined
  }
  const results = await Promise.all(Array.from({ length: 12 }, attempt))
  return results.find(Boolean)
}

/** @param {object} opts */
async function metadataFromPeer({ candidate, infoHash, peerId, signal, deadline }) {
  const budget = Math.max(1200, Math.min(3500, deadline - Date.now()))
  const peer = new Peer({ host: candidate.host, port: candidate.port, infoHash, peerId, timeoutMs: budget })
  await peer.open()
  try {
    // The metadata size arrives in the *extension* handshake, which is a separate
    // message after the base handshake. Reading `metadataSize` right after
    // open() therefore sees 0 for every normal peer (review 2026-12-12).
    const handshake = await waitForMetadataOffer(peer, signal, deadline)
    if (!handshake) return undefined
    peer.sendInterested()
    return await collectMetadata(peer, infoHash, signal, deadline)
  } finally {
    peer.destroy()
  }
}

/** @returns {Promise<boolean>} whether the peer advertises ut_metadata + a size */
function waitForMetadataOffer(peer, signal, deadline) {
  const offered = () =>
    Boolean(peer.peerUtMetadataId) && peer.metadataSize > 0 && peer.metadataSize <= MAX_METADATA_BYTES
  if (offered()) return Promise.resolve(true)

  return new Promise((resolve) => {
    const timeout = Math.max(500, Math.min(HANDSHAKE_WAIT_MS, deadline - Date.now(), 3500))
    const timer = setTimeout(() => finish(false), timeout)
    const finish = (value) => {
      clearTimeout(timer)
      peer.off('ready', onReady)
      peer.off('close', onClose)
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onReady = () => {
      if (offered()) finish(true)
    }
    const onClose = () => finish(false)
    const onAbort = () => finish(false)
    peer.on('ready', onReady)
    peer.on('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Collect the info dictionary block by block.
 *
 * Every block is validated before it is kept: fixed 16 KiB length except the
 * tail, a consistent `total_size`, and an index inside the declared range. The
 * assembled bytes are hashed against the info-hash we started from — a peer that
 * lies about either is simply not believed, and the caller moves on to the next
 * peer (review 2026-12-12).
 *
 * @param {Peer} peer
 * @param {Buffer} infoHash
 * @returns {Promise<Buffer | undefined>}
 */
async function collectMetadata(peer, infoHash, signal, deadline) {
  const size = peer.metadataSize
  if (!Number.isInteger(size) || size <= 0 || size > MAX_METADATA_BYTES) return undefined
  const blocks = Math.ceil(size / METADATA_BLOCK)
  const parts = new Array(blocks).fill(undefined)
  let received = 0

  return new Promise((resolve) => {
    const timeout = Math.max(1000, Math.min(30_000, deadline - Date.now()))
    const timer = setTimeout(() => finish(undefined), timeout)
    const finish = (value) => {
      clearTimeout(timer)
      peer.off('metadataPiece', onPiece)
      peer.off('close', onClose)
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onClose = () => finish(undefined)
    const onAbort = () => finish(undefined)
    const onPiece = ({ index, data, totalSize }) => {
      if (!Number.isInteger(index) || index < 0 || index >= blocks || parts[index]) return
      const expected = index === blocks - 1 ? size - index * METADATA_BLOCK : METADATA_BLOCK
      if (data.length !== expected) return
      if (Number.isFinite(totalSize) && totalSize !== size) return
      parts[index] = data
      received += 1
      if (received < blocks) {
        const missing = parts.findIndex((part) => part === undefined)
        if (missing >= 0) peer.requestMetadataPiece(missing)
        return
      }
      const buffer = Buffer.concat(parts, size)
      const digest = crypto.createHash('sha1').update(buffer).digest()
      finish(digest.equals(infoHash) ? buffer : undefined)
    }
    peer.on('metadataPiece', onPiece)
    peer.on('close', onClose)
    signal?.addEventListener('abort', onAbort, { once: true })
    for (let i = 0; i < blocks; i += 1) peer.requestMetadataPiece(i)
  })
}

/**
 * Cache layout: `<cachePath>/info.bencode` holds the raw info bytes, and
 * `<cachePath>/sources.json` holds what is *not* inside `info` (trackers, web
 * seeds). Keeping them apart is what keeps the info-hash stable.
 *
 * @param {string} cachePath
 * @param {string[]} sources
 */
async function readCache(cachePath, sources) {
  try {
    const raw = await fs.readFile(path.join(cachePath, 'info.bencode'))
    const parsed = parseInfoBuffer(raw)
    const wanted = sources
      .map((source) => {
        try {
          return source.startsWith('magnet:') ? parseMagnet(source).infoHashHex : undefined
        } catch {
          return undefined
        }
      })
      .filter(Boolean)
    if (wanted.length > 0 && !wanted.includes(parsed.infoHashHex)) return undefined

    let sourcesMeta = {}
    try {
      sourcesMeta = JSON.parse(await fs.readFile(path.join(cachePath, 'sources.json'), 'utf8'))
    } catch {
      sourcesMeta = {}
    }
    const fromMagnets = sources.filter((source) => source.startsWith('magnet:')).map((source) => parseMagnet(source))
    const trackers = [...new Set([...(sourcesMeta.trackers ?? []), ...fromMagnets.flatMap((entry) => entry.trackers), ...(parsed.announce ?? [])])]
    const webSeeds = [...new Set([...(sourcesMeta.webSeeds ?? []), ...fromMagnets.flatMap((entry) => entry.webSeeds), ...(parsed.urlList ?? [])])]
    return { ...parsed, announce: trackers, urlList: webSeeds, sourceUrl: sourcesMeta.sourceUrl }
  } catch {
    return undefined
  }
}

/** @param {string} cachePath @param {ReturnType<typeof parseTorrent>} parsed */
async function writeCache(cachePath, parsed) {
  try {
    await fs.mkdir(cachePath, { recursive: true })
    await fs.writeFile(path.join(cachePath, 'info.bencode'), parsed.rawInfo)
    await fs.writeFile(
      path.join(cachePath, 'sources.json'),
      JSON.stringify({
        trackers: parsed.announce ?? [],
        webSeeds: parsed.urlList ?? [],
        name: parsed.name,
        sourceUrl: parsed.sourceUrl,
      }),
    )
  } catch {
    /* a cache that cannot be written is not an error */
  }
}

/**
 * One job, start to finish: resume-check, download, publish.
 *
 * @param {object} opts
 * @param {ReturnType<typeof parseTorrent>} opts.torrent
 * @param {string} opts.blobPath
 * @param {string} opts.destPath
 * @param {number[]} [opts.ledger]
 * @param {{ getPeers: (infoHash: Buffer, options?: any) => Promise<{peers: any[], nodes: number}> }} [opts.dht]
 * @param {number} [opts.maxPeers]
 * @param {number} [opts.webseedWorkers]
 * @param {(progress: {done: number, total: number, pieces: number, pieceCount: number, peers: number}) => void} [opts.onProgress]
 * @param {(pieces: number[]) => void} [opts.onCheckpoint]
 * @param {() => Promise<void>} [opts.beforePublish]  re-check permission / digest while only the blob exists
 * @param {(event: any) => void} [opts.onEvent]
 * @param {AbortSignal} [opts.signal]
 * @param {(level: string, message: string) => void} [opts.log]
 */
export async function runTorrent(opts) {
  const engine = new BtEngine({
    torrent: opts.torrent,
    blobPath: opts.blobPath,
    ledger: opts.ledger,
    headers: opts.headers,
    dht: opts.dht,
    maxPeers: opts.maxPeers,
    webseedWorkers: opts.webseedWorkers,
    signal: opts.signal,
    log: opts.log,
    dispatcher: opts.dispatcher,
    fetchImpl: opts.fetchImpl,
  })

  // The piece ledger is what a restart needs; a byte counter cannot say which
  // pieces are already on disk. Persist it about every 5 s, not on every block.
  let lastCheckpoint = 0
  engine.on('progress', (progress) => {
    opts.onProgress?.(progress)
    const now = Date.now()
    if (opts.onCheckpoint && now - lastCheckpoint >= 5000) {
      lastCheckpoint = now
      opts.onCheckpoint(engine.verifiedPieces)
    }
  })
  engine.on('peers', (peers) => opts.onEvent?.({ type: 'peers', count: peers.length }))

  const result = await engine.run()
  opts.onCheckpoint?.(engine.verifiedPieces)
  // Everything that can still say "no" runs here, while the finished bytes are
  // only in the part file: permission re-check, user digest, abort. Publishing
  // first and validating afterwards would replace a good file with a bad one
  // (review 2026-12-12).
  await opts.beforePublish?.()
  // publish() refuses to run when the job was aborted, so a pause that lands
  // during the last pieces cannot be overwritten with `completed`.
  const published = await engine.publish(opts.destPath)
  opts.onEvent?.({
    type: 'published',
    files: published.files.length,
    pieces: result.pieces,
    fromWebseed: result.fromWebseed,
    fromPeers: result.fromPeers,
  })
  return { ...result, files: published.files, verifiedPieces: engine.verifiedPieces }
}

/**
 * Fisher-Yates over a copy. Tracker peer lists cluster their dead entries (one
 * NAT gateway, dozens of ports, all gone), so walking them in order spends the
 * whole metadata budget inside one dead cluster.
 * @template T
 * @param {T[]} list
 * @returns {T[]}
 */
function shuffle(list) {
  const out = [...list]
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    const swap = out[i]
    out[i] = out[j]
    out[j] = swap
  }
  return out
}

export { BtError, MetainfoError, newPeerId }
