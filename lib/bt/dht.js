/**
 * BEP 5 DHT over IPv4 UDP, with bounded memory and bounded lookups.
 */

import dgram from 'node:dgram'
import crypto from 'node:crypto'
import dns from 'node:dns'
import { isIPv4 } from 'node:net'
import { EventEmitter } from 'node:events'
import { decode, encode } from './bencode.js'

export const DHT_BOOTSTRAP = [
  { host: 'router.bittorrent.com', port: 6881 },
  { host: 'router.utorrent.com', port: 6881 },
  { host: 'dht.transmissionbt.com', port: 6881 },
  { host: 'dht.libtorrent.org', port: 25401 },
]

const QUERY_TIMEOUT = 4000
const MAX_PENDING = 32
const MAX_NODES = 64
const MAX_TOKENS = 256
const MAX_HASHES = 128
const MAX_PEERS = 64
const TOKEN_PERIOD = 5 * 60_000
const PEER_TTL = 30 * 60_000

export class Dht extends EventEmitter {
  /** Create an IPv4 DHT node; an injected socket is owned and closed by this node. */
  constructor(options = {}) {
    super()
    const nodeId = options.nodeId ?? crypto.randomBytes(20)
    requireId(nodeId, 'nodeId')
    const port = options.port ?? 0
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new RangeError('port must be an integer between 0 and 65535')
    }

    this.nodeId = Buffer.from(nodeId)
    this.port = port
    this.timeoutMs = duration(options.timeoutMs, QUERY_TIMEOUT)
    this.bootstrap = normalizeBootstrap(options.bootstrap ?? DHT_BOOTSTRAP)
    this.socket = options.socket ?? dgram.createSocket('udp4')
    this.log = typeof options.log === 'function' ? options.log : () => {}
    this.bound = false
    this.stopped = false
    this.table = []
    this.pending = new Map()
    this.tokens = new Map()
    this.peerStore = new Map()
    this.secret = crypto.randomBytes(32)
    this.counters = { queries: 0, responses: 0, errors: 0 }
    this.startPromise = null
    this.finishBind = null

    this.onMessage = (packet, remote) => {
      try {
        this.handleMessage(packet, remote)
      } catch {
        // Network input and application listeners must not escape this callback.
      }
    }
    this.onSocketError = (error) => {
      if (this.stopped) return
      this.counters.errors++
      if (this.finishBind) {
        this.finishBind(error)
        return
      }
      this.writeLog('warn', `DHT socket: ${error.message}`)
      for (const pending of [...this.pending.values()]) pending.finish(null)
    }
    this.onSocketClose = () => this.stop()

    this.socket.on('message', this.onMessage)
    this.socket.on('error', this.onSocketError)
    this.socket.on('close', this.onSocketClose)
  }

  /** Bind and try bootstrap routers; unreachable routers do not fail startup. */
  async start() {
    if (this.stopped) return
    if (!this.startPromise) this.startPromise = this.startNode()
    return this.startPromise
  }

  async startNode() {
    try {
      const ready = await this.bind()
      if (!ready || this.stopped) return
    } catch (error) {
      this.stop()
      this.safeEmit('error', error)
      throw error
    }

    this.safeEmit('listening', this.socket.address())
    if (this.stopped) return

    await Promise.all(this.bootstrap.map(async (node) => {
      const reply = await this.query(node, 'find_node', { target: this.nodeId })
      if (this.stopped) return
      this.writeLog(
        reply ? 'info' : 'warn',
        `DHT bootstrap ${endpoint(node)}: ${reply ? 'answered' : 'no usable response'}`,
      )
    }))
  }

  bind() {
    return new Promise((resolve, reject) => {
      let settled = false
      let timer
      const onListening = () => {
        try {
          const address = this.socket.address()
          if (address.family !== 'IPv4') {
            finish(new Error('DHT requires an IPv4 UDP socket'))
            return
          }
          this.port = address.port
          this.bound = true
          finish(null, true)
        } catch (error) {
          finish(error)
        }
      }
      const finish = (error, ready = false) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.socket.off('listening', onListening)
        this.finishBind = null
        if (error) reject(error)
        else resolve(ready)
      }

      this.finishBind = finish
      this.socket.once('listening', onListening)
      timer = setTimeout(() => finish(new Error('DHT socket bind timed out')), this.timeoutMs)

      try {
        let alreadyBound = false
        try {
          alreadyBound = this.socket.address().port > 0
        } catch {
          // address() throws before a dgram socket has bound.
        }
        if (alreadyBound) onListening()
        else this.socket.bind(this.port, '0.0.0.0')
      } catch (error) {
        finish(error)
      }
    })
  }

  /** Stop permanently, settling all outstanding work and closing the socket. */
  stop() {
    if (this.stopped) return
    this.stopped = true
    this.bound = false
    this.finishBind?.(null, false)
    for (const pending of [...this.pending.values()]) pending.finish(null)
    this.tokens.clear()
    this.peerStore.clear()

    this.socket.off('message', this.onMessage)
    this.socket.off('close', this.onSocketClose)

    // Keep the error guard until close completes, including a pending DNS bind.
    const cleanup = () => {
      this.socket.off('error', this.onSocketError)
      this.socket.off('close', cleanup)
    }
    this.socket.once('close', cleanup)
    try {
      this.socket.close()
    } catch {
      cleanup()
    }
  }

  /** Find peers in at most three rounds; nodes counts usable lookup responders. */
  async getPeers(infoHash, options = {}) {
    requireId(infoHash, 'infoHash')
    const hash = Buffer.from(infoHash)
    const deadline = Date.now() + duration(options.timeoutMs, 15_000, true)
    const peers = new Map()
    const visited = new Set()
    let nodes = 0

    for (const peer of this.storedPeers(hash)) peers.set(endpoint(peer), peer)

    let walked = 0
    for (let round = 0; round < 6; round++) {
      if (!this.bound || this.stopped || Date.now() >= deadline) break
      const batch = this.closest(hash)
        .filter((node) => !visited.has(node.id.toString('hex')))
        .slice(0, 8)
      walked += batch.length
      if (batch.length === 0) break

      await Promise.all(batch.map(async (node) => {
        visited.add(node.id.toString('hex'))
        const reply = await this.query(
          node, 'get_peers', { info_hash: hash }, deadline - Date.now(),
        )
        if (!reply) return
        nodes++
        for (const value of reply.values ?? []) {
          const peer = unpackPeer(value)
          if (peer && peers.size < MAX_PEERS) peers.set(endpoint(peer), peer)
        }
      }))
    }

    this.writeLog('info', `get_peers ${hash.toString('hex').slice(0, 8)}: ${peers.size} peer(s), ${nodes}/${walked} node(s) answered`)
    const result = { peers: [...peers.values()], nodes, walked }
    if (result.peers.length) {
      this.safeEmit('peers', {
        infoHash: Buffer.from(hash),
        peers: result.peers.map((peer) => ({ ...peer })),
      })
    }
    return result
  }

  /** Obtain fresh tokens and announce; nodes counts successful acknowledgements. */
  async announcePeer(infoHash, port) {
    requireId(infoHash, 'infoHash')
    if (!validPort(port)) throw new RangeError('port must be between 1 and 65535')
    const hash = Buffer.from(infoHash)
    if (!this.bound || this.stopped) return { announced: false, nodes: 0 }

    await this.getPeers(hash)
    const candidates = this.closest(hash).filter((node) => {
      const saved = this.tokens.get(endpoint(node))
      return saved &&
        saved.hash === hash.toString('hex') &&
        Date.now() - saved.time < TOKEN_PERIOD
    }).slice(0, 8)

    let nodes = 0
    for (let offset = 0; offset < candidates.length; offset += 3) {
      if (this.stopped) break
      await Promise.all(candidates.slice(offset, offset + 3).map(async (node) => {
        const saved = this.tokens.get(endpoint(node))
        if (!saved || saved.hash !== hash.toString('hex')) return
        const reply = await this.query(node, 'announce_peer', {
          info_hash: hash,
          port,
          token: saved.token,
          // BEP 5 makes the observed UDP source port authoritative here.
          implied_port: 1,
        })
        if (reply) nodes++
      }))
    }
    return { announced: nodes > 0, nodes }
  }

  /** Return routing size and cumulative outbound-query, response and error counts. */
  stats() {
    return { nodes: this.table.length, ...this.counters, bound: this.bound }
  }

  query(node, method, args, budget = this.timeoutMs) {
    if (!this.bound || this.stopped || this.pending.size >= MAX_PENDING || budget <= 0) {
      return Promise.resolve(null)
    }

    return new Promise((resolve) => {
      let tx = crypto.randomBytes(2)
      while (this.pending.has(tx.toString('hex'))) tx = crypto.randomBytes(2)
      const key = tx.toString('hex')
      let timer
      const pending = {
        method,
        args,
        host: null,
        port: node.port,
        id: node.id,
        finish: (reply) => {
          if (this.pending.get(key) !== pending) return
          this.pending.delete(key)
          clearTimeout(timer)
          resolve(reply)
        },
      }

      this.pending.set(key, pending)
      timer = setTimeout(() => {
        this.counters.errors++
        pending.finish(null)
      }, Math.min(this.timeoutMs, budget))

      const fail = () => {
        if (this.pending.get(key) !== pending) return
        this.counters.errors++
        pending.finish(null)
      }
      const send = (host) => {
        if (this.stopped || this.pending.get(key) !== pending) return
        if (!isIPv4(host)) {
          fail()
          return
        }
        pending.host = host
        try {
          const packet = encode({
            t: tx, y: 'q', q: method, a: { ...args, id: this.nodeId },
          })
          this.counters.queries++
          this.socket.send(packet, node.port, host, (error) => {
            if (error) fail()
          })
        } catch {
          fail()
        }
      }

      try {
        if (isIPv4(node.host)) send(node.host)
        else {
          // Reserve the transaction before DNS so resolution shares its deadline.
          dns.lookup(node.host, { family: 4 }, (error, host) => {
            if (error) fail()
            else send(host)
          })
        }
      } catch {
        fail()
      }
    })
  }

  handleMessage(packet, remote) {
    if (!this.bound || this.stopped || !Buffer.isBuffer(packet) || packet.length < 2) return
    if (!isIPv4(remote.address) || !validPort(remote.port)) return
    const { value: message, offset } = decode(packet)
    if (offset !== packet.length || !dictionary(message)) return
    if (!Buffer.isBuffer(message.t) || message.t.length < 1 || message.t.length > 64) return
    if (!Buffer.isBuffer(message.y) || message.y.length !== 1) return

    const kind = message.y.toString()
    if (kind === 'q') {
      this.handleQuery(message, { host: remote.address, port: remote.port })
      return
    }
    if (kind !== 'r' && kind !== 'e') return
    if (message.t.length !== 2) return

    const pending = this.pending.get(message.t.toString('hex'))
    if (!pending || pending.host !== remote.address || pending.port !== remote.port) return

    if (kind === 'e') {
      if (!Array.isArray(message.e) || message.e.length !== 2 ||
          !Number.isInteger(message.e[0]) || !Buffer.isBuffer(message.e[1])) return
      this.counters.errors++
      pending.finish(null)
      return
    }

    const reply = message.r
    if (!validReply(reply, pending.method)) return
    if (pending.id && !pending.id.equals(reply.id)) return

    const node = { id: reply.id, host: remote.address, port: remote.port }
    if (reply.nodes) {
      for (let offset = 0; offset < reply.nodes.length; offset += 26) {
        const peer = unpackPeer(reply.nodes.subarray(offset + 20, offset + 26))
        if (peer) this.remember({ id: reply.nodes.subarray(offset, offset + 20), ...peer })
      }
    }
    // After the advertised nodes, so the responder's real address wins on an id clash.
    this.remember(node)
    if (pending.method === 'get_peers') {
      putCapped(this.tokens, endpoint(node), {
        token: Buffer.from(reply.token),
        hash: pending.args.info_hash.toString('hex'),
        time: Date.now(),
      }, MAX_TOKENS)
    }
    this.counters.responses++
    pending.finish(reply)
  }

  handleQuery(message, remote) {
    const args = message.a
    if (!Buffer.isBuffer(message.q) || !dictionary(args) || !validId(args.id)) return
    const method = message.q.toString()
    let reply = { id: this.nodeId }

    if (method === 'find_node') {
      if (!validId(args.target)) return
      reply.nodes = this.compactNodes(args.target, args.id)
    } else if (method === 'get_peers') {
      if (!validId(args.info_hash)) return
      reply.token = this.makeToken(remote.host)
      const peers = this.storedPeers(args.info_hash)
      if (peers.length) reply.values = peers.slice(0, 32).map(packPeer)
      else reply.nodes = this.compactNodes(args.info_hash, args.id)
    } else if (method === 'announce_peer') {
      if (!validId(args.info_hash) || !Buffer.isBuffer(args.token)) return
      if (args.implied_port !== undefined && !Number.isInteger(args.implied_port)) return
      const port = args.implied_port ? remote.port : args.port
      if (!validPort(port)) return
      if (!this.acceptToken(remote.host, args.token)) {
        this.send({ t: message.t, y: 'e', e: [203, 'Invalid token'] }, remote)
        return
      }
      this.storePeer(args.info_hash, { host: remote.host, port })
    } else if (method !== 'ping') {
      this.send({ t: message.t, y: 'e', e: [204, 'Method unknown'] }, remote)
      return
    }

    this.remember({ id: args.id, ...remote })
    this.send({ t: message.t, y: 'r', r: reply }, remote)
  }

  send(message, remote) {
    if (this.stopped || !this.bound) return
    try {
      this.socket.send(encode(message), remote.port, remote.host, (error) => {
        if (error && !this.stopped) this.counters.errors++
      })
    } catch {
      this.counters.errors++
    }
  }

  remember(node) {
    if (!validId(node.id) || node.id.equals(this.nodeId) ||
        !isIPv4(node.host) || node.host === '0.0.0.0' || !validPort(node.port)) return
    // A flat, ID-deduplicated list of 64 nodes, sorted by distance to our ID,
    // keeps this implementation small; every valid nodes reply refreshes it.
    this.table = this.table.filter((entry) => !entry.id.equals(node.id))
    this.table.push({ id: Buffer.from(node.id), host: node.host, port: node.port })
    this.table.sort((a, b) => compareDistance(a.id, b.id, this.nodeId))
    if (this.table.length > MAX_NODES) this.table.length = MAX_NODES
  }

  closest(target) {
    return [...this.table].sort((a, b) => compareDistance(a.id, b.id, target))
  }

  compactNodes(target, requester) {
    return Buffer.concat(this.closest(target)
      .filter((node) => !node.id.equals(requester))
      .slice(0, 8)
      .map((node) => Buffer.concat([node.id, packPeer(node)])))
  }

  makeToken(host, epoch = Math.floor(Date.now() / TOKEN_PERIOD)) {
    return crypto.createHmac('sha256', this.secret)
      .update(`${epoch}:${host}`)
      .digest()
      .subarray(0, 16)
  }

  acceptToken(host, token) {
    if (token.length !== 16) return false
    const epoch = Math.floor(Date.now() / TOKEN_PERIOD)
    return crypto.timingSafeEqual(token, this.makeToken(host, epoch)) ||
      crypto.timingSafeEqual(token, this.makeToken(host, epoch - 1))
  }

  storePeer(hash, peer) {
    const key = hash.toString('hex')
    let entries = this.peerStore.get(key)
    if (!entries) entries = new Map()
    putCapped(entries, endpoint(peer), { ...peer, expires: Date.now() + PEER_TTL }, MAX_PEERS)
    putCapped(this.peerStore, key, entries, MAX_HASHES)
  }

  storedPeers(hash) {
    const key = hash.toString('hex')
    const entries = this.peerStore.get(key)
    if (!entries) return []
    const peers = []
    const now = Date.now()
    for (const [address, peer] of entries) {
      if (peer.expires <= now) entries.delete(address)
      else peers.push({ host: peer.host, port: peer.port })
    }
    if (entries.size === 0) this.peerStore.delete(key)
    return peers
  }

  writeLog(level, message) {
    try {
      this.log(level, message)
    } catch {
      // Logging is optional and must not affect network progress.
    }
  }

  safeEmit(event, payload) {
    if (event === 'error' && this.listenerCount('error') === 0) return
    try {
      this.emit(event, payload)
    } catch {
      // Consumer exceptions must not interrupt shutdown or a socket callback.
    }
  }
}

function validReply(reply, method) {
  if (!dictionary(reply) || !validId(reply.id)) return false
  if (reply.nodes !== undefined &&
      (!Buffer.isBuffer(reply.nodes) || reply.nodes.length % 26 !== 0)) return false
  if (reply.values !== undefined &&
      (!Array.isArray(reply.values) ||
       !reply.values.every((value) => Buffer.isBuffer(value) && value.length === 6))) return false
  if (reply.token !== undefined &&
      (!Buffer.isBuffer(reply.token) || reply.token.length < 1 || reply.token.length > 256)) return false
  if (method === 'find_node') return Buffer.isBuffer(reply.nodes)
  if (method === 'get_peers') {
    return Buffer.isBuffer(reply.token) &&
      (Buffer.isBuffer(reply.nodes) || Array.isArray(reply.values))
  }
  return true
}

function dictionary(value) {
  return value !== null && typeof value === 'object' &&
    !Array.isArray(value) && !Buffer.isBuffer(value)
}

function validId(value) {
  return Buffer.isBuffer(value) && value.length === 20
}

function requireId(value, name) {
  if (!validId(value)) throw new TypeError(`${name} must be a 20-byte Buffer`)
}

function validPort(port) {
  return Number.isInteger(port) && port > 0 && port <= 65535
}

function duration(value, fallback, allowZero = false) {
  if (value === undefined) return fallback
  if (!Number.isFinite(value) || value < (allowZero ? 0 : 1) || value > 2_147_483_647) {
    throw new RangeError('timeoutMs is outside the supported timer range')
  }
  return Math.floor(value)
}

function endpoint(node) {
  return `${node.host}:${node.port}`
}

function compareDistance(a, b, target) {
  // Lexicographic XOR bytes compare the full unsigned 160-bit distance.
  for (let i = 0; i < 20; i++) {
    const difference = (a[i] ^ target[i]) - (b[i] ^ target[i])
    if (difference) return difference
  }
  return 0
}

function packPeer(peer) {
  const compact = Buffer.alloc(6)
  peer.host.split('.').forEach((byte, index) => {
    compact[index] = Number(byte)
  })
  compact.writeUInt16BE(peer.port, 4)
  return compact
}

function unpackPeer(compact) {
  const host = `${compact[0]}.${compact[1]}.${compact[2]}.${compact[3]}`
  const port = compact.readUInt16BE(4)
  if (!validPort(port) || host === '0.0.0.0') return null
  return { host, port }
}

function putCapped(map, key, value, cap) {
  map.delete(key)
  map.set(key, value)
  while (map.size > cap) map.delete(map.keys().next().value)
}

function normalizeBootstrap(input) {
  const entries = typeof input === 'string' ? [input] : input
  if (!Array.isArray(entries)) throw new TypeError('bootstrap must be an array or string')
  const nodes = new Map()
  for (const entry of entries) {
    let host
    let port
    if (typeof entry === 'string') {
      const match = /^([^:\s]+)(?::([0-9]+))?$/.exec(entry)
      if (!match) throw new TypeError(`Invalid bootstrap address: ${entry}`)
      host = match[1]
      port = match[2] === undefined ? 6881 : Number(match[2])
    } else if (entry && typeof entry === 'object') {
      host = entry.host
      port = entry.port ?? 6881
    }
    if (typeof host !== 'string' || !host || /[:\s]/.test(host) || !validPort(port)) {
      throw new TypeError('Invalid IPv4 bootstrap endpoint')
    }
    const node = { host, port }
    nodes.set(endpoint(node), node)
  }
  return [...nodes.values()]
}
