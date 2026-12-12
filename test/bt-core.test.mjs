import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { decode, encode, spanOfTopLevelKey, BencodeError } from '../lib/bt/bencode.js'
import { parseTorrent, parseMagnet, decodeBase32, sanitizeName, MetainfoError } from '../lib/bt/metainfo.js'
import { PiecePicker } from '../lib/bt/picker.js'
import { parseCompactPeers, binaryQuery } from '../lib/bt/tracker.js'

/** Build a real .torrent buffer: pieces are the SHA-1 of actual content. */
function makeTorrent({ content = crypto.randomBytes(1024), pieceLength = 256, name = 'sample.bin', trackers = ['udp://tracker.example:6969/announce'] }) {
  const hashes = []
  for (let offset = 0; offset < content.length; offset += pieceLength) {
    hashes.push(crypto.createHash('sha1').update(content.subarray(offset, offset + pieceLength)).digest())
  }
  const info = {
    name,
    'piece length': pieceLength,
    pieces: Buffer.concat(hashes),
    length: content.length,
  }
  return { buffer: encode({ announce: trackers[0], 'announce-list': [trackers], info, 'url-list': 'https://mirror.example/sample.bin' }), content, info }
}

test('bencode: round-trips integers, strings, lists and dicts', () => {
  const value = { a: 1, b: [Buffer.from('xy'), 'z'], c: Object.assign(Object.create(null), { d: -3 }) }
  const encoded = encode(value)
  const decoded = decode(encoded, 0).value
  assert.equal(decoded.a, 1)
  assert.deepEqual(decoded.b[0], Buffer.from('xy'))
  // Values stay Buffers: pieces is raw SHA-1 bytes and must not be decoded.
  assert.deepEqual(decoded.b[1], Buffer.from('z'))
  assert.equal(decoded.c.d, -3)
})

test('bencode: rejects unsorted dictionary keys', () => {
  // BEP 3 requires sorted keys; accepting them silently is how two encodings of
  // "the same" torrent end up with different info-hashes.
  const bad = Buffer.from('d1:bi1e1:ai2ee', 'ascii')
  assert.throws(() => decode(bad, 0), BencodeError)
})

test('bencode: rejects leading zeros and huge integers', () => {
  assert.throws(() => decode(Buffer.from('i03e', 'ascii'), 0), BencodeError)
  assert.throws(() => decode(Buffer.from('i99999999999999999999e', 'ascii'), 0), BencodeError)
})

test('bencode: spanOfTopLevelKey returns the raw bytes, not a re-encoding', () => {
  const { buffer } = makeTorrent({})
  const span = spanOfTopLevelKey(buffer, 'info')
  const raw = buffer.subarray(span.start, span.end)
  assert.equal(raw[0], 0x64) // dictionary
  assert.equal(decode(raw, 0).value.name.toString(), 'sample.bin')
})

test('metainfo: info-hash is the SHA-1 of the raw info dictionary', () => {
  const { buffer } = makeTorrent({})
  const span = spanOfTopLevelKey(buffer, 'info')
  const expected = crypto.createHash('sha1').update(buffer.subarray(span.start, span.end)).digest('hex')
  assert.equal(parseTorrent(buffer).infoHashHex, expected)
})

test('metainfo: parses a single-file torrent', () => {
  const { buffer, content } = makeTorrent({ content: crypto.randomBytes(1000), pieceLength: 256 })
  const parsed = parseTorrent(buffer)
  assert.equal(parsed.name, 'sample.bin')
  assert.equal(parsed.pieceLength, 256)
  assert.equal(parsed.pieceCount, 4)
  assert.equal(parsed.totalLength, content.length)
  assert.equal(parsed.files.length, 1)
  assert.equal(parsed.files[0].offset, 0)
  assert.equal(parsed.urlList.length, 1)
})

test('metainfo: refuses a piece count that disagrees with the length', () => {
  const { buffer, info } = makeTorrent({})
  // Drop one hash: the file still parses as bencode, but the torrent is a lie.
  const broken = encode({ info: { ...info, pieces: info.pieces.subarray(0, info.pieces.length - 20) } })
  assert.throws(() => parseTorrent(broken), MetainfoError)
})

test('metainfo: multi-file layout walks one byte axis and skips padding', () => {
  const files = [
    { length: 100, path: ['a.txt'] },
    { length: 50, path: ['.pad', '50'], attr: 'p' },
    { length: 100, path: ['dir', 'b.txt'] },
  ]
  const total = 250
  const hashes = []
  for (let i = 0; i < Math.ceil(total / 250); i += 1) hashes.push(crypto.randomBytes(20))
  const info = { name: 'bundle', 'piece length': 250, pieces: Buffer.concat(hashes), files }
  const parsed = parseTorrent(encode({ info }))
  assert.deepEqual(
    parsed.files.map((file) => [file.path, file.offset, file.padding]),
    [
      ['a.txt', 0, false],
      ['.pad/50', 100, true],
      ['dir/b.txt', 150, false],
    ],
  )
  assert.equal(parsed.totalLength, total)
  assert.equal(parsed.diskLength, 200)
})

test('metainfo: magnet links parse hex and base32 info-hashes', () => {
  const hex = 'c12fe1c06bba254a9dc9f519b335aa7c1367a88a'
  const base32 = 'YEX6DQDLXISUVHOJ6UM3GNNKPQJWPKEK'
  const fromHex = parseMagnet(`magnet:?xt=urn:btih:${hex}&dn=Name&tr=udp%3A%2F%2Ft.example%3A80%2Fa`)
  const fromBase32 = parseMagnet(`magnet:?xt=urn:btih:${base32}`)
  assert.equal(fromHex.infoHashHex, hex)
  assert.deepEqual(fromHex.trackers, ['udp://t.example:80/a'])
  assert.equal(fromHex.name, 'Name')
  assert.equal(fromBase32.infoHashHex, hex)
})

test('metainfo: base32 decoder matches a known value', () => {
  const hex = 'c12fe1c06bba254a9dc9f519b335aa7c1367a88a'
  assert.equal(decodeBase32('YEX6DQDLXISUVHOJ6UM3GNNKPQJWPKEK').toString('hex'), hex)
})

test('metainfo: magnet without an info-hash is refused', () => {
  assert.throws(() => parseMagnet('magnet:?dn=nothing'), MetainfoError)
  assert.throws(() => parseMagnet('https://example.com/x.torrent'), MetainfoError)
})

test('metainfo: names cannot escape the destination directory', () => {
  const escaped = sanitizeName('../../etc/passwd')
  assert.ok(!escaped.includes('/') && !escaped.includes('\\'))
  assert.ok(!escaped.split(/[\\\\/]/).includes('..'))
  assert.equal(sanitizeName('a/b\\c'), 'a_b_c')
  assert.equal(sanitizeName('ok name.iso'), 'ok name.iso')
})

test('picker: hands out pieces in order and never twice', () => {
  const picker = new PiecePicker({ pieceCount: 4 })
  const first = picker.next()
  picker.claim(first, 'peer-a')
  const second = picker.next()
  assert.notEqual(second, first)
  picker.claim(second, 'peer-b')
  assert.deepEqual([first, second], [0, 1])
  picker.markVerified(0)
  picker.release(1)
  // The cursor keeps going forward: contiguity is worth more than re-filling
  // the lowest hole immediately, and the hole is still reported by missing().
  assert.equal(picker.next(), 2)
  assert.deepEqual(picker.missing(), [1, 2, 3])
  assert.equal(picker.doneCount(), 1)
})

test('picker: prefers pieces a peer advertised', () => {
  const picker = new PiecePicker({ pieceCount: 100 })
  picker.hint(77)
  assert.equal(picker.next(), 77)
  picker.markVerified(77)
  assert.equal(picker.next(), 0)
})

test('tracker: parses BEP 23 compact peer lists', () => {
  const body = Buffer.from([10, 0, 0, 1, 0x1a, 0xe1, 192, 168, 1, 2, 0x00, 0x50])
  assert.deepEqual(parseCompactPeers(body), [
    { host: '10.0.0.1', port: 6881 },
    { host: '192.168.1.2', port: 80 },
  ])
})

test('tracker: percent-encodes info-hash bytes instead of utf8', () => {
  // The 2026-12-12 live test: `searchParams.set` re-encodes '%', the tracker
  // reads 60 bytes of text and answers 400. Every byte must be escaped here.
  const encoded = binaryQuery(Buffer.from([0x00, 0xff, 0x41]))
  assert.equal(encoded, '%00%FFA')
})
