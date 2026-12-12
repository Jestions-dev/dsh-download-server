/**
 * Peer wire protocol �?BEP 3 (messages), BEP 10 (extension handshake),
 * BEP 6 (have-all / have-none), BEP 9 (ut_metadata).
 *
 * One object per peer connection. It knows the protocol and nothing about
 * pieces, files or scheduling: it says "peer has piece 12" and accepts
 * "give me 16 KiB at offset 4096", and the engine decides what that means.
 *
 * Message ids, fixed by the protocol:
 *   0 choke · 1 unchoke · 2 interested · 3 not interested · 4 have
 *   5 bitfield · 6 request · 7 piece · 8 cancel · 9 port · 20 extended
 *
 * Two framing rules this file exists to enforce, both found by review on
 * 2026-12-12 and both silent when wrong:
 *   - a message is `int32 length` + `length` bytes; the length is **unsigned**
 *     and every successful parse must consume bytes, or the read loop spins
 *     forever inside the event loop and takes every other job with it.
 *   - the extension handshake body starts with the extension id `0`; without
 *     it the peer reads the first byte of the bencode dictionary as an id.
 */

import net from 'node:net'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { decode } from './bencode.js'

export const BLOCK_SIZE = 16 * 1024
const PROTOCOL = 'BitTorrent protocol'
const HANDSHAKE_LENGTH = 68
/** A single wire message may not exceed this; 2 MiB is generous for bitfields. */
const MAX_MESSAGE = 2 * 1024 * 1024
/** What we advertise for ut_metadata. Inbound metadata messages arrive with id 1. */
const OUR_UT_METADATA_ID = 1

export class PeerError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'PeerError'
    this.code = code
  }
}

/**
 * @typedef {object} PeerOptions
 * @property {string} host
 * @property {number} port
 * @property {Buffer} infoHash
 * @property {Buffer} peerId
 * @property {number} [pieceCount]  refuse HAVE indexes outside the torrent
 * @property {number} [timeoutMs]
 * @property {Buffer} [metadata]
 * @property {number} [metadataSize]
 */

export class Peer extends EventEmitter {
  /** @param {PeerOptions} options */
  constructor(options) {
    super()
    this.host = options.host
    this.port = options.port
    this.infoHash = options.infoHash
    this.peerId = options.peerId
    this.pieceCountHint = options.pieceCount ?? 0
    this.timeoutMs = options.timeoutMs ?? 20_000
    this.socket = null
    this.buffer = Buffer.alloc(0)
    this.handshaken = false
    this.closed = false
    /** @type {Uint8Array | null} */
    this.bitfield = null
    this.pieceCount = 0
    this.choked = true
    this.interested = false
    this.peerInterested = false
    /** @type {Map<string, {index: number, begin: number, length: number}>} one entry per block in flight */
    this.pending = new Map()
    /** Peer's ut_metadata id (what *it* wants to receive). Ours is always 1. */
    this.peerUtMetadataId = undefined
    this.metadataSize = options.metadataSize ?? 0
    /** @type {Buffer | undefined} */
    this.metadata = options.metadata
    this.maxOutstanding = 8
    this.lastActivity = Date.now()
    this.haveAll = false
    this.supportsExtension = false
    this.supportsFast = false
  }

  open() {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host: this.host, port: this.port })
      this.socket = socket
      let settled = false
      const finish = (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (error) {
          this.destroy()
          reject(error)
        } else {
          resolve(this)
        }
      }
      const timer = setTimeout(() => {
        finish(new PeerError('peer-timeout', `${this.host}:${this.port} handshake timed out`))
      }, this.timeoutMs)

      // One error handler for the whole life of the socket. A socket error with
      // no listener is an uncaught exception, and in a plugin host that means the
      // whole process (and every other download) dies with it.
      socket.on('error', (error) => {
        this.fail(new PeerError('peer-unreachable', `${this.host}:${this.port}: ${error.message}`))
        finish(new PeerError('peer-unreachable', `${this.host}:${this.port}: ${error.message}`))
      })
      socket.once('connect', () => {
        try {
          this.writeHandshake()
        } catch (error) {
          finish(new PeerError('peer-write', `${this.host}:${this.port}: ${error.message}`))
        }
      })
      socket.on('data', (chunk) => {
        this.onData(chunk, finish)
      })
      socket.on('close', () => {
        this.closed = true
        finish(new PeerError('peer-closed', `${this.host}:${this.port} closed during handshake`))
        this.emit('close', { peer: this })
      })
      socket.setTimeout(this.timeoutMs * 3, () => {
        this.fail(new PeerError('peer-timeout', `${this.host}:${this.port} went quiet`))
      })
      socket.setNoDelay(true)
    })
  }

  /** @param {Buffer} chunk @param {(error?: Error) => void} finish */
  onData(chunk, finish) {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    this.lastActivity = Date.now()

    if (!this.handshaken) {
      if (this.buffer.length < HANDSHAKE_LENGTH) return
      const error = this.readHandshake(this.buffer.subarray(0, HANDSHAKE_LENGTH))
      if (error) {
        if (typeof finish === 'function') finish(error)
        this.destroy()
        return
      }
      this.buffer = this.buffer.subarray(HANDSHAKE_LENGTH)
      this.handshaken = true
      if (typeof finish === 'function') finish()
      if (this.supportsExtension) this.sendExtensionHandshake()
      else this.emit('ready', this)
    }
    this.readMessages()
  }

  writeHandshake() {
    const reserved = Buffer.alloc(8)
    reserved[5] |= 0x10 // BEP 10 extension protocol
    reserved[7] |= 0x04 // BEP 6 fast extension
    this.socket.write(
      Buffer.concat([Buffer.from([PROTOCOL.length]), Buffer.from(PROTOCOL, 'ascii'), reserved, this.infoHash, this.peerId]),
    )
  }

  /** @param {Buffer} buffer @returns {PeerError | undefined} */
  readHandshake(buffer) {
    if (buffer[0] !== PROTOCOL.length || buffer.toString('ascii', 1, 20) !== PROTOCOL) {
      return new PeerError('peer-protocol', `${this.host}:${this.port} is not speaking BitTorrent`)
    }
    const infoHash = buffer.subarray(28, 48)
    if (!infoHash.equals(this.infoHash)) {
      return new PeerError('peer-infohash', `${this.host}:${this.port} answered for ${infoHash.toString('hex')}`)
    }
    const reserved = buffer.subarray(20, 28)
    this.supportsExtension = (reserved[5] & 0x10) !== 0
    this.supportsFast = (reserved[7] & 0x04) !== 0
    this.remotePeerId = buffer.subarray(48, 68)
    return undefined
  }

  sendExtensionHandshake() {
    const payload = {
      m: { ut_metadata: OUR_UT_METADATA_ID },
      v: 'dsh-download-server',
      ...(this.metadataSize ? { metadata_size: this.metadataSize } : {}),
    }
    // BEP 10: the message body is `extension id 0` followed by the bencoded dict.
    this.write(20, Buffer.concat([Buffer.from([0]), encodeHandshake(payload)]))
  }

  readMessages() {
    for (;;) {
      if (this.buffer.length < 4) return
      // Unsigned: `readInt32BE` makes 0xfffffffc a negative length, which used to
      // slice the buffer onto itself and loop forever.
      const length = this.buffer.readUInt32BE(0)
      if (length > MAX_MESSAGE) {
        this.fail(new PeerError('peer-malformed', `${this.host}:${this.port} announced a ${length}-byte message`))
        return
      }
      if (length === 0) {
        this.buffer = this.buffer.subarray(4)
        continue
      }
      if (this.buffer.length < 4 + length) return
      const message = this.buffer.subarray(4, 4 + length)
      this.buffer = this.buffer.subarray(4 + length)
      this.handleMessage(message)
      if (this.closed) return
    }
  }

  /** @param {Buffer} message */
  handleMessage(message) {
    const id = message[0]
    const body = message.subarray(1)
    switch (id) {
      case 0:
        this.choked = true
        this.pending.clear()
        this.emit('choke', this)
        return
      case 1:
        this.choked = false
        this.emit('unchoke', this)
        return
      case 2:
        this.peerInterested = true
        return
      case 3:
        this.peerInterested = false
        return
      case 4: {
        if (body.length < 4) return
        const index = body.readUInt32BE(0)
        if (!this.acceptPieceIndex(index)) return
        this.setPiece(index)
        this.emit('have', { peer: this, index })
        return
      }
      case 5: {
        const bytes = this.pieceCountHint > 0 ? Math.ceil(this.pieceCountHint / 8) : body.length
        this.bitfield = Uint8Array.from(body.subarray(0, Math.max(0, Math.min(body.length, Math.max(bytes, 1)))))
        this.pieceCount = this.pieceCountHint > 0 ? this.pieceCountHint : this.bitfield.length * 8
        this.emit('bitfield', this)
        return
      }
      case 6:
        // Leech-only client: we never serve pieces (SPEC-v2 §3 item 14).
        return
      case 7: {
        if (body.length < 8) return
        const index = body.readUInt32BE(0)
        const begin = body.readUInt32BE(4)
        this.pending.delete(`${index}:${begin}`)
        this.emit('block', { peer: this, index, begin, data: body.subarray(8) })
        return
      }
      case 8:
        return
      case 9:
        this.listenPort = body.length >= 2 ? body.readUInt16BE(0) : undefined
        return
      case 20:
        this.handleExtended(body)
        return
      case 14: // BEP 6 have-all
        this.haveAll = true
        this.emit('bitfield', this)
        return
      case 15: // BEP 6 have-none
        this.haveAll = false
        this.bitfield = new Uint8Array(0)
        this.emit('bitfield', this)
        return
      default:
        return
    }
  }

  /** Guard against a HAVE that would make us allocate a bitmap nobody asked for. */
  acceptPieceIndex(index) {
    if (!Number.isInteger(index) || index < 0) return false
    if (this.pieceCountHint > 0 && index >= this.pieceCountHint) return false
    return true
  }

  /** @param {Buffer} body */
  handleExtended(body) {
    if (body.length === 0) return
    const extensionId = body[0]
    const payload = body.subarray(1)

    if (extensionId === 0) {
      const dict = decodeOrNull(payload)
      if (!dict) return
      const m = dict.m && typeof dict.m === 'object' ? dict.m : {}
      const advertised = Number(m.ut_metadata)
      this.peerUtMetadataId = Number.isFinite(advertised) && advertised > 0 ? advertised : undefined
      if (Number.isFinite(Number(dict.metadata_size))) this.metadataSize = Number(dict.metadata_size)
      if (Number.isFinite(Number(dict.reqq))) this.maxOutstanding = Math.max(1, Math.min(64, Number(dict.reqq)))
      this.emit('ready', this)
      return
    }

    // Inbound ut_metadata arrives under *our* advertised id, not the peer's.
    if (extensionId === OUR_UT_METADATA_ID) {
      const header = findBencodeEnd(payload)
      if (header < 0) return
      const dict = decodeOrNull(payload.subarray(0, header))
      if (!dict) return
      const type = Number(dict.msg_type)
      const piece = Number(dict.piece)
      if (type === 1 && Number.isInteger(piece)) {
        this.emit('metadataPiece', {
          peer: this,
          index: piece,
          totalSize: Number(dict.total_size),
          data: payload.subarray(header),
        })
      } else if (type === 2) {
        this.emit('metadataReject', { peer: this, index: piece })
      }
    }
  }

  /** @param {number} index */
  setPiece(index) {
    const byteIndex = index >> 3
    if (!this.bitfield || this.bitfield.length <= byteIndex) {
      const next = new Uint8Array(Math.max(byteIndex + 1, this.bitfield?.length ?? 0))
      if (this.bitfield) next.set(this.bitfield)
      this.bitfield = next
    }
    this.bitfield[byteIndex] |= 0x80 >> (index & 7)
    this.pieceCount = Math.max(this.pieceCount, index + 1)
  }

  /** @param {number} index */
  hasPiece(index) {
    if (this.haveAll) return true
    if (!this.bitfield) return false
    const byteIndex = index >> 3
    if (byteIndex >= this.bitfield.length) return false
    return (this.bitfield[byteIndex] & (0x80 >> (index & 7))) !== 0
  }

  /** @param {number} index @param {number} begin @param {number} length */
  request(index, begin, length) {
    if (this.choked || !this.socket || this.closed) return false
    const key = `${index}:${begin}`
    if (this.pending.has(key)) return false
    const payload = Buffer.allocUnsafe(12)
    payload.writeUInt32BE(index, 0)
    payload.writeUInt32BE(begin, 4)
    payload.writeUInt32BE(length, 8)
    this.pending.set(key, { index, begin, length })
    // `write` adds the 4-byte length prefix; a hand-rolled 13-byte frame without
    // it was the bug that made every real peer hang up (review 2026-12-12).
    this.write(6, payload)
    return true
  }

  /** @param {number} index @param {number} begin */
  cancel(index, begin) {
    if (!this.socket || this.closed) return
    this.pending.delete(`${index}:${begin}`)
    const payload = Buffer.allocUnsafe(12)
    payload.writeUInt32BE(index, 0)
    payload.writeUInt32BE(begin, 4)
    payload.writeUInt32BE(BLOCK_SIZE, 8)
    this.write(8, payload)
  }

  sendInterested() {
    if (this.interested || this.closed) return
    this.interested = true
    this.write(2, Buffer.alloc(0))
  }

  sendNotInterested() {
    if (!this.interested || this.closed) return
    this.interested = false
    this.write(3, Buffer.alloc(0))
  }

  /** @param {number} index */
  requestMetadataPiece(index) {
    if (!this.peerUtMetadataId || this.closed) return false
    const header = Buffer.from(`d8:msg_typei0e5:piecei${index}ee`, 'ascii')
    this.write(20, Buffer.concat([Buffer.from([this.peerUtMetadataId]), header]))
    return true
  }

  /** @param {number} id @param {Buffer} payload */
  write(id, payload) {
    if (!this.socket || this.closed || this.socket.destroyed) return
    const header = Buffer.allocUnsafe(5)
    header.writeUInt32BE(payload.length + 1, 0)
    header.writeUInt8(id, 4)
    this.socket.write(Buffer.concat([header, payload]))
  }

  /** @param {Error} error */
  fail(error) {
    if (this.closed) return
    // `emit('error')` with no listener throws. Callers are not required to listen;
    // the failure is delivered through 'failed' and then 'close'.
    this.emit('failed', error)
    this.destroy(error)
  }

  destroy(error) {
    const wasClosed = this.closed
    this.closed = true
    this.pending.clear()
    if (this.socket) {
      this.socket.removeAllListeners('data')
      this.socket.destroy()
      this.socket = null
    }
    if (!wasClosed) this.emit('close', { peer: this, error })
  }
}

/** Hand-rolled bencode for the extension handshake: one small, sorted dict. */
function encodeHandshake({ m, v, metadata_size }) {
  const parts = ['d1:md']
  for (const name of Object.keys(m).sort()) parts.push(`${Buffer.byteLength(name)}:${name}i${m[name]}e`)
  parts.push('e')
  if (v) parts.push(`1:v${Buffer.byteLength(v)}:${v}`)
  if (metadata_size) parts.push(`13:metadata_sizei${metadata_size}e`)
  parts.push('e')
  return Buffer.from(parts.join(''), 'ascii')
}

function decodeOrNull(buffer) {
  try {
    return decode(buffer, 0).value
  } catch {
    return null
  }
}

/**
 * Where does the bencoded header of a ut_metadata piece message end?
 * Returns the offset just past the dictionary, or -1.
 * @param {Buffer} buffer
 */
export function findBencodeEnd(buffer) {
  if (buffer[0] !== 0x64) return -1
  let depth = 0
  let i = 0
  while (i < buffer.length) {
    const byte = buffer[i]
    if (byte === 0x64 || byte === 0x6c) {
      depth += 1
      i += 1
      continue
    }
    if (byte === 0x65) {
      depth -= 1
      i += 1
      if (depth === 0) return i
      continue
    }
    if (byte === 0x69) {
      const end = buffer.indexOf(0x65, i + 1)
      if (end < 0) return -1
      i = end + 1
      continue
    }
    if (byte >= 0x30 && byte <= 0x39) {
      const colon = buffer.indexOf(0x3a, i)
      if (colon < 0) return -1
      const length = Number(buffer.toString('ascii', i, colon))
      if (!Number.isFinite(length) || length < 0) return -1
      i = colon + 1 + length
      if (i > buffer.length) return -1
      continue
    }
    return -1
  }
  return -1
}

const PEER_ID_PREFIX = '-DS0100-'

export function newPeerId() {
  // BEP 3 fixes the whole handshake at 68 bytes, so peer_id is exactly 20. A
  // 9-character prefix made ours 21 bytes, and a real peer drops such a
  // connection before parsing a single message (review 2026-12-12).
  return Buffer.concat([Buffer.from(PEER_ID_PREFIX, 'ascii'), crypto.randomBytes(12)])
}

export { OUR_UT_METADATA_ID, MAX_MESSAGE }
