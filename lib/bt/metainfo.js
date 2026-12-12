/**
 * `.torrent` / magnet parsing, with the info-hash taken from raw bytes.
 *
 * Everything here is BEP 3 (metainfo), BEP 9 (magnet / metadata exchange),
 * BEP 12 (multi-tracker tiers), BEP 19 (web seeds), BEP 27 (private), BEP 47
 * (padding files).
 *
 * Two rules that decide whether a client works at all:
 *   - the info-hash is SHA-1 over the `info` dict **as it appears on the wire**;
 *     re-encoding our own object graph produces a hash nobody else has.
 *   - a torrent's file list is a single contiguous byte axis, and a piece may
 *     straddle two files (BEP 3). Padding files (BEP 47) occupy the axis but are
 *     never written to disk.
 */

import crypto from 'node:crypto'
import { decode, spanOfTopLevelKey, encode, BencodeError } from './bencode.js'

const MAX_PIECE_LENGTH = 64 * 1024 * 1024
const MAX_PIECES = 2 ** 22

class MetainfoError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'MetainfoError'
    this.code = code
  }
}

/**
 * @param {Buffer} buf
 * @param {{ trackers?: string[], webSeeds?: string[], name?: string }} [extra]
 */
export function parseTorrent(buf, extra = {}) {
  let root
  try {
    root = decode(buf, 0).value
  } catch (error) {
    throw new MetainfoError('torrent-invalid', `not a bencoded file: ${error.message}`)
  }
  if (!root || typeof root !== 'object' || Buffer.isBuffer(root)) {
    throw new MetainfoError('torrent-invalid', 'torrent root must be a dictionary')
  }
  if (!root.info) throw new MetainfoError('torrent-invalid', 'torrent has no "info" dictionary')

  const span = spanOfTopLevelKey(buf, 'info')
  const rawInfo = buf.subarray(span.start, span.end)
  const parsed = parseInfo(root.info, rawInfo)

  return {
    ...parsed,
    announce: dedupeStrings([...(extra.trackers ?? []), ...announceList(root, extra.trackers)]),
    urlList: dedupeStrings([...(extra.webSeeds ?? []), ...stringList(root['url-list'])]),
    comment: textOf(root.comment) ?? textOf(root['created by']),
    nameHint: extra.name,
  }
}

/**
 * Metadata that arrived over the wire (BEP 9) is a bare `info` dictionary. Its
 * raw bytes are already serialised exactly as the peer sent them — keep them.
 *
 * @param {Buffer} rawInfo
 */
export function parseInfoBuffer(rawInfo) {
  let info
  try {
    info = decode(rawInfo, 0).value
  } catch (error) {
    throw new MetainfoError('torrent-invalid', `metadata is not bencoded: ${error.message}`)
  }
  return parseInfo(info, rawInfo)
}

/** @param {any} info @param {Buffer} rawInfo */
function parseInfo(info, rawInfo) {
  if (typeof info !== 'object' || !info) throw new MetainfoError('torrent-invalid', 'info must be a dictionary')

  const name = textOf(info.name) ?? textOf(info['name.utf-8'])
  if (!name) throw new MetainfoError('torrent-invalid', 'info has no name')

  const pieceLength = info['piece length']
  if (!Number.isSafeInteger(pieceLength) || pieceLength <= 0) {
    throw new MetainfoError('torrent-invalid', 'info has no valid "piece length"')
  }
  // A 4 KiB piece size on a 60 GB torrent is 15M hashes; a 256 MB piece size is
  // a failed download per lost peer. Reject both ends rather than crawl.
  if (pieceLength > MAX_PIECE_LENGTH) {
    throw new MetainfoError('torrent-invalid', `piece length ${pieceLength} is unreasonably large`)
  }

  const pieces = info.pieces
  if (!Buffer.isBuffer(pieces) || pieces.length === 0 || pieces.length % 20 !== 0) {
    throw new MetainfoError('torrent-invalid', '"pieces" must be a non-empty multiple of 20 bytes')
  }
  const pieceCount = pieces.length / 20
  if (pieceCount > MAX_PIECES) throw new MetainfoError('torrent-invalid', `too many pieces (${pieceCount})`)

  const files = layoutFiles(info, name)
  const totalLength = files.reduce((sum, file) => sum + file.length, 0)

  const expected = totalLength === 0 ? 0 : Math.ceil(totalLength / pieceLength)
  // BEP 3: piece count is derived from the byte axis. A mismatch means either a
  // corrupt file or a forged one; both must die here, not during verification.
  if (expected !== pieceCount) {
    throw new MetainfoError(
      'torrent-invalid',
      `pieces ${pieceCount} disagree with length ${totalLength} / piece length ${pieceLength} (expected ${expected})`,
    )
  }
  if (totalLength === 0) throw new MetainfoError('torrent-invalid', 'torrent holds no bytes')

  const infoHash = crypto.createHash('sha1').update(rawInfo).digest()

  return {
    infoHash,
    infoHashHex: infoHash.toString('hex'),
    name: sanitizeName(name),
    pieceLength,
    pieceCount,
    pieces,
    totalLength,
    // Bytes that actually hit the disk: padding files are hashed as zeros but
    // never written (BEP 47), so "download size" and "disk size" differ.
    diskLength: files.reduce((sum, file) => sum + (file.padding ? 0 : file.length), 0),
    files,
    isPrivate: info.private === 1,
    rawInfo,
  }
}

/** @param {any} info @param {string} name */
function layoutFiles(info, name) {
  if (Buffer.isBuffer(info.files) || !info.files) {
    const length = info.length
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new MetainfoError('torrent-invalid', 'single-file torrent needs a valid "length"')
    }
    return [{ path: sanitizeName(name), length, offset: 0, padding: false }]
  }
  if (!Array.isArray(info.files) || info.files.length === 0) {
    throw new MetainfoError('torrent-invalid', '"files" must be a non-empty list')
  }
  const files = []
  const paths = []
  let offset = 0
  for (const [index, entry] of info.files.entries()) {
    if (!entry || typeof entry !== 'object') throw new MetainfoError('torrent-invalid', `file #${index} is not a dictionary`)
    const length = entry.length
    if (!Number.isSafeInteger(length) || length < 0) {
      throw new MetainfoError('torrent-invalid', `file #${index} has no valid length`)
    }
    const parts = stringList(entry['path.utf-8']).length > 0 ? stringList(entry['path.utf-8']) : stringList(entry.path)
    if (parts.length === 0) throw new MetainfoError('torrent-invalid', `file #${index} has no path`)
    const segments = parts.map(sanitizeSegment)
    const relative = segments.join('/')
    const key = relative.toLowerCase()
    // Sanitising can merge two different remote paths (a:b and a?b both become
    // a_b), and Windows treats A.bin and a.bin as one file. Publishing both
    // would have one truncate the other and still report success.
    for (const previous of paths) {
      if (previous === key) throw new MetainfoError('torrent-invalid', 'two files collapse to the same path: ' + relative)
      if (key.startsWith(previous + '/') || previous.startsWith(key + '/')) {
        throw new MetainfoError('torrent-invalid', 'a file and a directory share a path: ' + relative)
      }
    }
    paths.push(key)
    files.push({
      path: relative,
      length,
      offset,
      // BEP 47 marks padding with attr="p". The path heuristic is only a
      // fallback for encoders that omit attr; it must not be the only test.
      padding:
        (textOf(entry.attr) ?? '').includes('p') ||
        (entry.attr === undefined && segments[0] === '.pad' && segments.length === 2),
    })
    offset += length
  }
  return files
}

/** @param {any} root @param {string[]|undefined} extraTrackers */
function announceList(root, extraTrackers) {
  const out = []
  const singleAnnounce = textOf(root.announce)
  if (singleAnnounce) out.push(singleAnnounce)
  if (Array.isArray(root['announce-list'])) {
    for (const tier of root['announce-list']) {
      if (!Array.isArray(tier)) continue
      for (const url of tier) {
        const text = textOf(url)
        if (text) out.push(text)
      }
    }
  }
  // BEP 12 allows tiers to be tried tier by tier; we keep the flattened order,
  // which preserves the preference order across tiers and inside one.
  return dedupeStrings(out)
}

/**
 * @param {string} uri
 * @returns {{ infoHash: Buffer, infoHashHex: string, name?: string, trackers: string[], webSeeds: string[], selectOnly?: number[] }}
 */
export function parseMagnet(uri) {
  let url
  try {
    url = new URL(uri)
  } catch {
    throw new MetainfoError('magnet-invalid', `not a URI: ${uri}`)
  }
  if (url.protocol !== 'magnet:') throw new MetainfoError('magnet-invalid', `not a magnet link: ${url.protocol}`)

  let infoHash
  const topics = url.searchParams.getAll('xt')
  for (const xt of topics) {
    const match = /^urn:btih:([0-9a-zA-Z]{32,40})$/i.exec(xt.trim())
    if (!match) continue
    const raw = match[1]
    infoHash = raw.length === 40 ? Buffer.from(raw, 'hex') : decodeBase32(raw)
    if (!infoHash) throw new MetainfoError('magnet-invalid', `bad info-hash in ${xt}`)
    break
  }
  if (!infoHash) throw new MetainfoError('magnet-invalid', 'no urn:btih info-hash in magnet link')
  if (infoHash.length !== 20) throw new MetainfoError('magnet-invalid', 'info-hash must be 20 bytes')

  const trackers = dedupeStrings(url.searchParams.getAll('tr'))
  const webSeeds = dedupeStrings([...url.searchParams.getAll('ws'), ...url.searchParams.getAll('as')])
  const name = url.searchParams.get('dn') ?? undefined
  const selectOnly = parseSelectOnly(url.searchParams.get('so'))

  return {
    infoHash,
    infoHashHex: infoHash.toString('hex'),
    name: name ? sanitizeName(name) : undefined,
    trackers,
    webSeeds,
    selectOnly,
  }
}

/** BEP 53: `so=0,2,4-6` — 0-based file indexes to keep. */
function parseSelectOnly(text) {
  if (!text) return undefined
  const out = []
  const MAX_SELECTION = 10_000
  for (const part of text.split(',')) {
    const range = /^(\d+)-(\d+)$/.exec(part.trim())
    if (range) {
      const from = Number(range[1])
      const to = Number(range[2])
      // Beyond 2^53 `from + step` stops growing, so the old loop could never
      // reach its bound and appended forever (review 2026-12-12).
      if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from) continue
      const span = to - from + 1
      if (span > MAX_SELECTION) continue
      for (let step = 0; step < span && out.length < MAX_SELECTION; step += 1) out.push(from + step)
    } else if (/^\d+$/.test(part.trim())) {
      const value = Number(part.trim())
      if (Number.isSafeInteger(value) && out.length < MAX_SELECTION) out.push(value)
    }
  }
  return out.length > 0 ? [...new Set(out)].sort((a, b) => a - b) : undefined
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

/** @param {string} text @returns {Buffer | undefined} */
export function decodeBase32(text) {
  let bits = 0
  let value = 0
  const out = []
  for (const char of text.toUpperCase()) {
    const index = BASE32.indexOf(char)
    if (index < 0) return undefined
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** @param {Buffer} infoHash @param {string[]} trackers @param {string} [name] */
export function magnetOf(infoHash, trackers = [], name) {
  const parts = [`xt=urn:btih:${infoHash.toString('hex')}`]
  if (name) parts.push(`dn=${encodeURIComponent(name)}`)
  for (const tracker of trackers) parts.push(`tr=${encodeURIComponent(tracker)}`)
  return `magnet:?${parts.join('&')}`
}

/**
 * Re-serialise a parsed torrent's info dict — used to cache metadata for magnets
 * so a restart does not need to find a peer that still has it.
 */
export function encodeInfo(parsed) {
  return encode(rawInfoObject(parsed))
}

/** @param {ReturnType<typeof parseInfo>} parsed */
function rawInfoObject(parsed) {
  const info = {
    name: parsed.name,
    'piece length': parsed.pieceLength,
    pieces: parsed.pieces,
  }
  const real = parsed.files.filter((file) => !file.padding)
  if (real.length === 1 && real[0].path === parsed.name) info.length = real[0].length
  else info.files = parsed.files.map((file) => ({ length: file.length, path: file.path.split('/') }))
  if (parsed.isPrivate) info.private = 1
  return info
}

/** @param {Buffer} buffer @returns {number[]} */
export function pieceHashes(buffer) {
  const out = []
  for (let offset = 0; offset < buffer.length; offset += 20) out.push(buffer.subarray(offset, offset + 20))
  return out
}

/** @param {any} value */
function textOf(value) {
  if (typeof value === 'string') return value
  if (Buffer.isBuffer(value)) return value.toString('utf8')
  return undefined
}

/** @param {any} value @returns {string[]} */
function stringList(value) {
  if (typeof value === 'string') return [value]
  if (Buffer.isBuffer(value)) return [value.toString('utf8')]
  if (!Array.isArray(value)) return []
  return value.map((entry) => textOf(entry)).filter((entry) => typeof entry === 'string' && entry.length > 0)
}

/** @param {string[]} list */
function dedupeStrings(list) {
  return [...new Set(list.map((item) => String(item).trim()).filter(Boolean))]
}

/**
 * Remote data becomes a path. `..`, absolute paths and Windows names are the
 * whole attack surface of "extract a torrent", so they die here.
 * @param {string} name
 */
export function sanitizeName(name) {
  const cleaned = [...String(name)].map((ch) => (ch.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(ch) ? '_' : ch)).join('').replace(/^\.+$/, '_').trim()
  return cleaned.length > 0 ? cleaned.slice(0, 200) : 'torrent'
}

/** @param {string} segment */
function sanitizeSegment(segment) {
  const cleaned = sanitizeName(segment)
  return cleaned === '.' || cleaned === '..' ? '_' : cleaned
}

/** @param {string} relative */
export function joinRelative(relative) {
  return relative.split('/').filter((part) => part && part !== '.' && part !== '..')
}

export { MetainfoError, BencodeError }
