/**
 * Tracker announces — BEP 3 (HTTP), BEP 23 (compact peers), BEP 15 (UDP).
 *
 * A tracker exists for exactly one thing: a list of `ip:port` to dial. It is
 * also the only discovery channel that works when the network refuses UDP
 * entirely (many campus / office nets block 6881 just in case), which is why
 * HTTP is tried before UDP is given up on.
 *
 * Review 2026-12-12 fixed four things here: HTTP announces ignored their own
 * timeout, a socket-level UDP error could crash the host, the rebuilt query
 * dropped a tracker's existing `?passkey=`, and the UDP reply read seeders and
 * leechers from the wrong offsets.
 */

import dgram from 'node:dgram'
import crypto from 'node:crypto'
import { decode } from './bencode.js'
import { fetch as undiciFetch } from '../http.js'

const PROTOCOL_ID = Buffer.from('0000041727101980', 'hex') // BEP 15 magic
const CONNECT = 0
const ANNOUNCE = 1
const ERROR = 3
const MAX_BODY = 1024 * 1024
const DEFAULT_TIMEOUT_MS = 8000

class TrackerError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'TrackerError'
    this.code = code
  }
}

/**
 * @param {object} opts
 * @param {string} opts.url
 * @param {Buffer} opts.infoHash
 * @param {Buffer} opts.peerId
 * @param {number} opts.port
 * @param {number} opts.left
 * @param {'started'|'stopped'|'completed'|''} [opts.event]
 * @param {number} [opts.numWant]
 * @param {number} [opts.timeoutMs]
 * @param {AbortSignal} [opts.signal]
 */
export async function announce(opts) {
  const protocol = new URL(opts.url).protocol
  if (protocol === 'http:' || protocol === 'https:') return announceHttp(opts)
  if (protocol === 'udp:') return announceUdp(opts)
  if (protocol === 'wss:' || protocol === 'ws:') {
    throw new TrackerError('tracker-unsupported', `websocket trackers are not supported (${opts.url})`)
  }
  throw new TrackerError('tracker-unsupported', `unknown tracker scheme ${protocol}`)
}

/** @param {any} opts */
async function announceHttp(opts) {
  const base = new URL(opts.url)
  // `searchParams.set` percent-encodes the '%' of an already-encoded value, so
  // info_hash arrives as plain text and the tracker answers 400. The query has to
  // be assembled by hand — and the tracker's own parameters (`?passkey=…`) kept,
  // or a private tracker rejects a request that used to work.
  const query = [
    `info_hash=${binaryQuery(opts.infoHash)}`,
    `peer_id=${binaryQuery(opts.peerId)}`,
    `port=${opts.port}`,
    'uploaded=0',
    'downloaded=0',
    `left=${Math.max(0, Math.floor(opts.left))}`,
    'compact=1',
    `numwant=${opts.numWant ?? 50}`,
    ...(opts.event ? [`event=${encodeURIComponent(opts.event)}`] : []),
  ].join('&')
  const existing = base.search ? base.search.slice(1) : ''
  const url = `${base.origin}${base.pathname}?${existing ? `${existing}&` : ''}${query}`

  const timeout = AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
  const response = await (opts.fetchImpl ?? undiciFetch)(url, {
    signal,
    headers: { 'user-agent': opts.userAgent ?? 'dsh-download-server', 'accept-encoding': 'identity' },
    redirect: 'follow',
    // An HTTPS tracker needs the same trust as any other HTTPS exit.
    ...(opts.dispatcher ? { dispatcher: opts.dispatcher } : {}),
  }).catch((error) => {
    throw new TrackerError('tracker-unreachable', `${opts.url}: ${error.message}`)
  })

  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new TrackerError('tracker-http', `${opts.url}: HTTP ${response.status}`)
  }
  const body = await readLimited(response, MAX_BODY, opts.url)
  let parsed
  try {
    parsed = decode(body, 0).value
  } catch {
    // Some trackers answer with a plain-text error and a 200.
    throw new TrackerError('tracker-invalid', `${opts.url}: ${body.toString('utf8', 0, 120)}`)
  }
  if (parsed['failure reason']) {
    throw new TrackerError('tracker-failure', `${opts.url}: ${String(parsed['failure reason'])}`)
  }

  return {
    peers: parsePeers(parsed.peers),
    interval: Number(parsed.interval) || 1800,
    minInterval: Number(parsed['min interval']) || undefined,
    complete: Number(parsed.complete) || 0,
    incomplete: Number(parsed.incomplete) || 0,
    trackerId: parsed['tracker id'] ? Buffer.from(parsed['tracker id']).toString('utf8') : undefined,
    url: opts.url,
  }
}

/**
 * BEP 15. Six-byte peers in one packet, no HTML, no rates — and usually dead
 * behind a campus firewall, which is why this times out fast instead of retrying.
 * @param {any} opts
 */
async function announceUdp(opts) {
  const url = new URL(opts.url)
  const port = Number(url.port) || 80
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const socket = dgram.createSocket(url.hostname.includes(':') ? 'udp6' : 'udp4')
  /** Last socket-level error, so a rejected exchange can say what happened. */
  let socketError
  const onSocketError = (error) => {
    socketError = error
  }
  // An 'error' event with no listener throws. The send callback is not a
  // substitute: some errors are emitted later, by the socket itself.
  socket.on('error', onSocketError)

  try {
    const deadline = Date.now() + timeoutMs
    const transaction = () => crypto.randomBytes(4)

    const exchange = (packet, expectAction, tx) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          socket.off('message', onMessage)
          reject(new TrackerError('tracker-timeout', `${opts.url}: no answer in ${timeoutMs} ms`))
        }, Math.max(200, deadline - Date.now()))

        function onMessage(message) {
          if (message.length < 8) return
          const action = message.readInt32BE(0)
          const received = message.readUInt32BE(4)
          if (received !== tx.readUInt32BE(0)) return
          clearTimeout(timer)
          socket.off('message', onMessage)
          if (action === ERROR) {
            reject(new TrackerError('tracker-failure', `${opts.url}: ${message.toString('utf8', 8)}`))
            return
          }
          if (action !== expectAction) {
            reject(new TrackerError('tracker-invalid', `${opts.url}: unexpected action ${action}`))
            return
          }
          resolve(message)
        }

        socket.on('message', onMessage)
        socket.send(packet, port, url.hostname, (error) => {
          if (error) {
            clearTimeout(timer)
            socket.off('message', onMessage)
            reject(new TrackerError('tracker-unreachable', `${opts.url}: ${error.message}`))
          }
        })
        if (socketError) {
          clearTimeout(timer)
          socket.off('message', onMessage)
          reject(new TrackerError('tracker-unreachable', `${opts.url}: ${socketError.message}`))
        }
      })

    const connectTx = transaction()
    const connectPacket = Buffer.alloc(16)
    PROTOCOL_ID.copy(connectPacket, 0)
    connectPacket.writeInt32BE(CONNECT, 8)
    connectTx.copy(connectPacket, 12)
    const connectReply = await exchange(connectPacket, CONNECT, connectTx)
    const connectionId = connectReply.subarray(8, 16)

    const announceTx = transaction()
    const request = Buffer.alloc(98)
    connectionId.copy(request, 0)
    request.writeInt32BE(ANNOUNCE, 8)
    announceTx.copy(request, 12)
    opts.infoHash.copy(request, 16)
    opts.peerId.copy(request, 36)
    request.writeBigInt64BE(0n, 56) // downloaded
    request.writeBigInt64BE(BigInt(Math.max(0, opts.left)), 64) // left
    request.writeBigInt64BE(0n, 72) // uploaded
    const eventCode = { '': 0, completed: 1, started: 2, stopped: 3 }[opts.event ?? ''] ?? 0
    request.writeInt32BE(eventCode, 80)
    request.writeUInt32BE(0, 84) // ip: let the tracker use the source address
    request.writeUInt32BE(0x1234_5678, 88) // key
    request.writeInt32BE(opts.numWant ?? 50, 92)
    request.writeUInt16BE(opts.port, 96)

    const reply = await exchange(request, ANNOUNCE, announceTx)
    return {
      peers: parseCompactPeers(reply.subarray(20)),
      interval: reply.readUInt32BE(8) || 1800,
      // BEP 15 order is interval, leechers, seeders — the old code had these two
      // swapped, which only ever showed up as a wrong seeder count in the log.
      incomplete: reply.readUInt32BE(12) || 0,
      complete: reply.readUInt32BE(16) || 0,
      url: opts.url,
    }
  } finally {
    socket.off('error', onSocketError)
    try {
      socket.close()
    } catch {
      /* already closed */
    }
  }
}

/**
 * @param {Buffer|Array<{ip: string, port: number}>|undefined} peers
 * @returns {Array<{host: string, port: number}>}
 */
export function parsePeers(peers) {
  if (!peers) return []
  if (Buffer.isBuffer(peers)) return parseCompactPeers(peers)
  if (!Array.isArray(peers)) return []
  const out = []
  for (const entry of peers) {
    if (!entry || typeof entry !== 'object') continue
    const host = typeof entry.ip === 'string' ? entry.ip : entry.ip instanceof Buffer ? entry.ip.toString('utf8') : undefined
    const port = Number(entry.port)
    if (host && Number.isInteger(port) && port > 0 && port < 65536) out.push({ host, port })
  }
  return out
}

/** BEP 23: 4-byte IPv4 + 2-byte port. IPv6 peers come as 18-byte entries (BEP 7). */
export function parseCompactPeers(buffer) {
  const out = []
  for (let offset = 0; offset + 6 <= buffer.length; offset += 6) {
    const ip = `${buffer[offset]}.${buffer[offset + 1]}.${buffer[offset + 2]}.${buffer[offset + 3]}`
    const port = buffer.readUInt16BE(offset + 4)
    if (port === 0) continue
    if (ip === '0.0.0.0') continue
    out.push({ host: ip, port })
  }
  return out
}

/**
 * Ask every tracker at once and merge. One dead tracker out of six is the norm;
 * waiting for them in sequence wastes ten seconds per announce.
 *
 * @param {string[]} trackers
 * @param {any} opts  same as announce(), minus `url`
 * @returns {Promise<{ peers: Array<{host: string, port: number}>, reports: any[] }>}
 */
export async function announceAll(trackers, opts) {
  const unique = [...new Set(trackers)]
  const results = await Promise.allSettled(
    unique.map((url) =>
      announce({ ...opts, url, timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS }).then((report) => ({ ...report, ok: true })),
    ),
  )
  const peers = []
  const seen = new Set()
  const reports = []
  for (const [index, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      const report = result.value
      for (const peer of report.peers) {
        const key = `${peer.host}:${peer.port}`
        if (seen.has(key)) continue
        seen.add(key)
        peers.push(peer)
      }
      reports.push({ url: unique[index], ok: true, peers: report.peers.length, seeders: report.complete, leechers: report.incomplete, interval: report.interval })
    } else {
      reports.push({ url: unique[index], ok: false, error: result.reason?.message ?? String(result.reason), code: result.reason?.code })
    }
  }
  return { peers, reports }
}

/** BEP 3 wants the raw bytes percent-encoded, not utf8-mangled. */
function binaryQuery(buffer) {
  let out = ''
  for (const byte of buffer) {
    // Unreserved characters can stay literal; everything else must be escaped.
    if (
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2d ||
      byte === 0x2e ||
      byte === 0x5f ||
      byte === 0x7e
    ) {
      out += String.fromCharCode(byte)
    } else {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
    }
  }
  return out
}

/** @param {Response} response @param {number} limit @param {string} url */
async function readLimited(response, limit, url) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > limit) {
    await response.body?.cancel().catch(() => {})
    throw new TrackerError('tracker-invalid', `${url}: response too large (${declared})`)
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.length
    if (total > limit) {
      await reader.cancel().catch(() => {})
      throw new TrackerError('tracker-invalid', `${url}: response too large`)
    }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

export { TrackerError, binaryQuery }
