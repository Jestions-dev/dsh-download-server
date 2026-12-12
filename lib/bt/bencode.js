/**
 * Bencode — the only serialisation format BitTorrent uses (BEP 3).
 *
 * Zero dependencies, and strict on purpose: a lenient parser accepts data that
 * peers would reject, which turns "the metadata is broken" into "the download
 * fails 20 minutes later for no visible reason".
 *
 * Conventions:
 *   strings  -> Buffer (never lossy utf8: `pieces` is raw SHA-1 bytes)
 *   integers -> number, safe-integer range only (a piece length of 2^60 is an attack)
 *   lists    -> Array
 *   dicts    -> null-prototype object (no `__proto__` surprises from remote data)
 *
 * @see BEP 3 https://www.bittorrent.org/beps/bep_0003.html
 */

const MAX_DEPTH = 64

class BencodeError extends Error {
  constructor(message, offset) {
    super(offset === undefined ? message : `${message} (at byte ${offset})`)
    this.name = 'BencodeError'
    this.code = 'bencode-invalid'
    this.offset = offset
  }
}

/**
 * @param {Buffer} buf
 * @param {number} [from]
 * @returns {{ value: any, offset: number }}
 */
export function decode(buf, from = 0) {
  if (!Buffer.isBuffer(buf)) throw new BencodeError('decode expects a Buffer')
  const [value, offset] = read(buf, from, 0)
  return { value, offset }
}

/** @param {Buffer} buf */
export function decodeAll(buf) {
  const { value } = decode(buf, 0)
  return value
}

/** @param {Buffer} buf @param {number} i @param {number} depth @returns {[any, number]} */
function read(buf, i, depth) {
  if (depth > MAX_DEPTH) throw new BencodeError('nesting too deep', i)
  const byte = buf[i]
  if (byte === undefined) throw new BencodeError('unexpected end of data', i)

  if (byte === 0x69 /* i */) {
    const end = buf.indexOf(0x65, i + 1) // 'e'
    if (end < 0) throw new BencodeError('unterminated integer', i)
    const text = buf.toString('ascii', i + 1, end)
    if (!/^-?(0|[1-9]\d*)$/.test(text)) throw new BencodeError(`bad integer "${text}"`, i)
    const n = Number(text)
    if (!Number.isSafeInteger(n)) throw new BencodeError(`integer out of safe range "${text}"`, i)
    return [n, end + 1]
  }

  if (byte === 0x6c /* l */) {
    const list = []
    let j = i + 1
    for (;;) {
      const b = buf[j]
      if (b === undefined) throw new BencodeError('unterminated list', i)
      if (b === 0x65 /* e */) return [list, j + 1]
      const [item, next] = read(buf, j, depth + 1)
      list.push(item)
      j = next
    }
  }

  if (byte === 0x64 /* d */) {
    const dict = Object.create(null)
    let j = i + 1
    let previousKey
    for (;;) {
      const b = buf[j]
      if (b === undefined) throw new BencodeError('unterminated dictionary', i)
      if (b === 0x65) return [dict, j + 1]
      if (b < 0x30 || b > 0x39) throw new BencodeError('dictionary key must be a string', j)
      const [key, next] = readString(buf, j, i)
      // BEP 3 requires sorted keys; unsorted ones come from broken encoders and
      // are how "same info-hash, different file list" tricks travel.
      if (previousKey !== undefined && Buffer.compare(previousKey, key) >= 0) {
        throw new BencodeError(`dictionary keys out of order ("${key.toString()}" after "${previousKey.toString()}")`, j)
      }
      previousKey = key
      const [value, after] = read(buf, next, depth + 1)
      dict[key.toString('utf8')] = value
      j = after
    }
  }

  if (byte >= 0x30 && byte <= 0x39) {
    const [str, next] = readString(buf, i, i)
    return [str, next]
  }

  throw new BencodeError(`unexpected byte 0x${byte.toString(16)}`, i)
}

/** @returns {[Buffer, number]} */
function readString(buf, i, start) {
  const colon = buf.indexOf(0x3a, i)
  if (colon < 0) throw new BencodeError('unterminated string length', start)
  const text = buf.toString('ascii', i, colon)
  if (!/^(0|[1-9]\d*)$/.test(text)) throw new BencodeError(`bad string length "${text}"`, i)
  const length = Number(text)
  const from = colon + 1
  const to = from + length
  if (to > buf.length) throw new BencodeError('string runs past end of data', i)
  return [buf.subarray(from, to), to]
}

/**
 * @param {any} value
 * @returns {Buffer}
 */
export function encode(value) {
  const parts = []
  write(value, parts)
  return Buffer.concat(parts)
}

/** @param {any} value @param {Buffer[]} out */
function write(value, out) {
  if (Buffer.isBuffer(value)) {
    out.push(Buffer.from(`${value.length}:`, 'ascii'), value)
    return
  }
  if (typeof value === 'string') {
    const buf = Buffer.from(value, 'utf8')
    out.push(Buffer.from(`${buf.length}:`, 'ascii'), buf)
    return
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value)) throw new BencodeError(`cannot encode non-integer ${value}`)
    out.push(Buffer.from(`i${value}e`, 'ascii'))
    return
  }
  if (typeof value === 'bigint') {
    out.push(Buffer.from(`i${value}e`, 'ascii'))
    return
  }
  if (Array.isArray(value)) {
    out.push(Buffer.from('l', 'ascii'))
    for (const item of value) write(item, out)
    out.push(Buffer.from('e', 'ascii'))
    return
  }
  if (value && typeof value === 'object') {
    out.push(Buffer.from('d', 'ascii'))
    // Keys must be sorted raw bytes, not JS default `sort()` on utf16.
    const keys = Object.keys(value).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    for (const key of keys) {
      if (value[key] === undefined) continue
      write(key, out)
      write(value[key], out)
    }
    out.push(Buffer.from('e', 'ascii'))
    return
  }
  throw new BencodeError(`cannot encode ${typeof value}`)
}

/**
 * Byte range of one top-level dictionary value, without re-encoding it.
 *
 * The info-hash is the SHA-1 of the `info` dictionary **exactly as it appears on
 * the wire**. Re-encoding our own parse is how clients end up announcing an
 * info-hash nobody else knows (key order, integer notation, extra keys), so the
 * raw span is the only correct input.
 *
 * @param {Buffer} buf
 * @param {string} key
 * @returns {{ start: number, end: number }}
 */
export function spanOfTopLevelKey(buf, key) {
  if (buf[0] !== 0x64) throw new BencodeError('torrent must be a dictionary')
  let i = 1
  for (;;) {
    const b = buf[i]
    if (b === undefined) throw new BencodeError('unterminated dictionary', i)
    if (b === 0x65) throw new BencodeError(`no "${key}" key in dictionary`, i)
    const [name, afterName] = readString(buf, i, i)
    const end = skip(buf, afterName)
    if (name.toString() === key) return { start: afterName, end }
    i = end
  }
}

/** @param {Buffer} buf @param {number} i @returns {number} offset just past the value */
export function skip(buf, i) {
  const byte = buf[i]
  if (byte === undefined) throw new BencodeError('unexpected end of data', i)
  if (byte === 0x69) {
    const end = buf.indexOf(0x65, i + 1)
    if (end < 0) throw new BencodeError('unterminated integer', i)
    return end + 1
  }
  if (byte === 0x6c || byte === 0x64) {
    const terminator = 0x65
    let j = i + 1
    for (;;) {
      const b = buf[j]
      if (b === undefined) throw new BencodeError('unterminated container', i)
      if (b === terminator) return j + 1
      j = byte === 0x64 ? skip(buf, skip(buf, j)) : skip(buf, j)
    }
  }
  if (byte >= 0x30 && byte <= 0x39) {
    const [, next] = readString(buf, i, i)
    return next
  }
  throw new BencodeError(`unexpected byte 0x${byte.toString(16)}`, i)
}

export { BencodeError }
