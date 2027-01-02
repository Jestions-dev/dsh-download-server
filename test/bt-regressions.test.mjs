/**
 * Regression tests for the defects the 2026-12-12 review found.
 *
 * Each one failed before its fix, and each failure mode was silent: a frozen
 * event loop, a wasted download, a file written to the wrong offset. They are
 * here to keep those shapes from coming back.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import crypto from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Peer, newPeerId } from '../lib/bt/wire.js'
import { encode } from '../lib/bt/bencode.js'
import { parseTorrent, parseMagnet, MetainfoError } from '../lib/bt/metainfo.js'
import { resolveTorrent, runTorrent } from '../lib/bt/transfer.js'

const PROTOCOL = 'BitTorrent protocol'

/** A fake peer: performs the handshake, then runs a script of raw frames. */
async function fakePeer(t, { pieceCount = 10, onHandshake, after }) {
  const infoHash = crypto.randomBytes(20)
  const peerId = newPeerId()
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0)
    let handshaken = false
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (!handshaken) {
        if (buffer.length < 68) return
        handshaken = true
        const reserved = Buffer.alloc(8)
        reserved[5] |= 0x10
        socket.write(
          Buffer.concat([Buffer.from([19]), Buffer.from(PROTOCOL, 'ascii'), reserved, buffer.subarray(28, 48), peerId]),
        )
        buffer = buffer.subarray(68)
        onHandshake?.(socket)
        after?.(socket, { infoHash })
        return
      }
      onFrame?.(buffer)
    })
    let onFrame
    socket.onFrame = (fn) => {
      onFrame = fn
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  return { server, infoHash, peerId, port: server.address().port }
}

test('wire: a negative frame length does not freeze the process', async (t) => {
  const { infoHash, peerId, port } = await fakePeer(t, {
    after: (socket) => {
      // 0xfffffffc as a signed int32 is -4; the old loop sliced onto itself.
      const frame = Buffer.alloc(8)
      frame.writeUInt32BE(0xfffffffc, 0)
      frame.writeUInt8(4, 4)
      socket.write(frame)
    },
  })
  const peer = new Peer({ host: '127.0.0.1', port, infoHash, peerId, pieceCount: 10 })
  const failed = new Promise((resolve) => peer.once('failed', resolve))
  await peer.open()
  const error = await Promise.race([failed, new Promise((resolve) => setTimeout(() => resolve('timeout'), 3000))])
  assert.notEqual(error, 'timeout', 'peer should reject the frame instead of spinning')
  assert.match(String(error.message ?? error), /message/)
  peer.destroy()
})

test('wire: a request carries the 4-byte length prefix', async (t) => {
  // The client's first message is the extension handshake, so collect a byte
  // stream and look for the request frame inside it.
  const chunks = []
  const { infoHash, peerId, port } = await fakePeer(t, {
    after: (socket) => {
      socket.write(Buffer.from([0, 0, 0, 1, 1])) // unchoke
      socket.on('data', (chunk) => chunks.push(chunk))
    },
  })
  const peer = new Peer({ host: '127.0.0.1', port, infoHash, peerId, pieceCount: 10 })
  await peer.open()
  await new Promise((resolve) => setTimeout(resolve, 100))
  assert.equal(peer.request(0, 0, 16384), true)
  await new Promise((resolve) => setTimeout(resolve, 200))

  const stream = Buffer.concat(chunks)
  // The client's own 68-byte handshake is the first thing on the wire.
  let offset = stream.toString('ascii', 1, 20) === PROTOCOL ? 68 : 0
  let request
  while (offset + 4 <= stream.length) {
    const length = stream.readUInt32BE(offset)
    const end = offset + 4 + length
    if (end > stream.length) break
    if (length === 13 && stream[offset + 4] === 6) request = stream.subarray(offset, end)
    offset = end
  }
  assert.ok(request, 'server should receive a well-framed request of 13 bytes')
  assert.equal(request.readUInt32BE(5), 0, 'piece index')
  assert.equal(request.readUInt32BE(9), 0, 'block begin')
  assert.equal(request.readUInt32BE(13), 16384, 'block length')
  peer.destroy()
})

test('wire: the extension handshake starts with extension id 0', async (t) => {
  let firstMessage
  const { infoHash, peerId, port } = await fakePeer(t, {
    after: (socket) => {
      socket.on('data', (chunk) => {
        if (firstMessage) return
        if (chunk.length >= 5) firstMessage = chunk
      })
    },
  })
  const peer = new Peer({ host: '127.0.0.1', port, infoHash, peerId, pieceCount: 10 })
  await peer.open()
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.ok(firstMessage, 'client should send an extension handshake')
  const length = firstMessage.readUInt32BE(0)
  assert.equal(firstMessage[4], 20, 'message id 20 (extended)')
  assert.equal(firstMessage[5], 0, 'first body byte is the extension id 0')
  assert.equal(length, firstMessage.length - 4)
  peer.destroy()
})

test('wire: a HAVE outside the torrent does not allocate a bitmap', async (t) => {
  const { infoHash, peerId, port } = await fakePeer(t, {
    after: (socket) => {
      const frame = Buffer.alloc(9)
      frame.writeUInt32BE(5, 0)
      frame.writeUInt8(4, 4)
      frame.writeUInt32BE(0x7fffffff, 5)
      socket.write(frame)
    },
  })
  const peer = new Peer({ host: '127.0.0.1', port, infoHash, peerId, pieceCount: 10 })
  let have = false
  peer.on('have', () => {
    have = true
  })
  await peer.open()
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(have, false, 'out-of-range HAVE must be dropped')
  assert.ok((peer.bitfield?.length ?? 0) <= 2, 'no giant allocation')
  peer.destroy()
})

test('metainfo: a huge so= range is ignored instead of looping forever', () => {
  const magnet = parseMagnet('magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a&so=9007199254740992-9007199254740992')
  assert.equal(magnet.selectOnly, undefined)
})

test('metainfo: a plain announce key is read even though bencode yields a Buffer', () => {
  const hashes = crypto.createHash('sha1').update(Buffer.alloc(4)).digest()
  const buffer = encode({
    announce: 'udp://tracker.example:6969/announce',
    info: { name: 'a.bin', 'piece length': 1024, pieces: hashes, length: 4 },
  })
  const parsed = parseTorrent(buffer)
  assert.deepEqual(parsed.announce, ['udp://tracker.example:6969/announce'])
})

test('metainfo: two paths that sanitise to the same name are refused', () => {
  const buffer = encode({
    info: {
      name: 'bundle',
      'piece length': 1024,
      pieces: crypto.randomBytes(20),
      files: [
        { length: 512, path: ['a:b'] },
        { length: 512, path: ['a?b'] },
      ],
    },
  })
  assert.throws(() => parseTorrent(buffer), MetainfoError)
})

test('metainfo: BEP 47 padding is recognised from attr, not from the name', () => {
  const buffer = encode({
    info: {
      name: 'bundle',
      'piece length': 1024,
      pieces: crypto.randomBytes(20),
      files: [
        { length: 100, path: ['real.txt'] },
        { length: 924, path: ['.pad', '924'], attr: Buffer.from('p') },
      ],
    },
  })
  const parsed = parseTorrent(buffer)
  assert.equal(parsed.files[0].padding, false)
  assert.equal(parsed.files[1].padding, true)
  assert.equal(parsed.diskLength, 100)
})

test('engine: a multi-file torrent fetches each file with its own offset', async (t) => {
  const first = crypto.randomBytes(70 * 1024)
  const second = crypto.randomBytes(50 * 1024)
  const pieceLength = 32 * 1024
  const pieces = []
  for (let offset = 0; offset < first.length + second.length; offset += pieceLength) {
    const slice = Buffer.concat([first, second]).subarray(offset, offset + pieceLength)
    pieces.push(crypto.createHash('sha1').update(slice).digest())
  }
  const state = { torrent: Buffer.alloc(0) }
  const requests = []
  const server = http.createServer((request, response) => {
    if (request.url === '/bundle.torrent') {
      response.writeHead(200, { 'content-length': state.torrent.length })
      response.end(state.torrent)
      return
    }
    const body = request.url.endsWith('/one.bin') ? first : second
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '')
    if (!range) {
      response.writeHead(200, { 'content-length': body.length })
      response.end(body)
      return
    }
    const from = Number(range[1])
    const to = Math.min(Number(range[2]), body.length - 1)
    requests.push({ url: request.url, from, to })
    const slice = body.subarray(from, to + 1)
    response.writeHead(206, { 'content-range': `bytes ${from}-${to}/${body.length}`, 'content-length': slice.length })
    response.end(slice)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port
  state.torrent = encode({
    info: {
      name: 'bundle',
      'piece length': pieceLength,
      pieces: Buffer.concat(pieces),
      files: [
        { length: first.length, path: ['one.bin'] },
        { length: second.length, path: ['two.bin'] },
      ],
    },
    'url-list': `http://127.0.0.1:${port}/bundle/`,
  })

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-bt-multi-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const parsed = await resolveTorrent({ sources: [`http://127.0.0.1:${port}/bundle.torrent`], cachePath: path.join(dir, 'meta') })
  assert.equal(parsed.files.length, 2)
  const destDir = path.join(dir, 'out')
  const result = await runTorrent({
    torrent: parsed,
    blobPath: path.join(dir, 'parts', 'blob'),
    destPath: destDir,
    webseedWorkers: 2,
  })
  assert.equal(result.pieces, Math.ceil((first.length + second.length) / pieceLength))
  assert.deepEqual(await fs.readFile(path.join(destDir, 'one.bin')), first)
  assert.deepEqual(await fs.readFile(path.join(destDir, 'two.bin')), second)
  // The second file must have been requested from its own URL with a small offset.
  const secondRequests = requests.filter((entry) => entry.url.endsWith('/two.bin'))
  assert.ok(secondRequests.length > 0, 'second file must be fetched from its own URL')
  assert.ok(
    secondRequests.every((entry) => entry.from < second.length),
    'offsets must be relative to the file, not the torrent',
  )
})

test('transfer: cached metadata keeps the tracker hints', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-bt-cache-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const cachePath = path.join(dir, 'meta')
  const rawInfo = encode({ name: 'x.bin', 'piece length': 1024, pieces: crypto.randomBytes(20), length: 4 })
  const infoHash = crypto.createHash('sha1').update(rawInfo).digest('hex')
  await fs.mkdir(cachePath, { recursive: true })
  await fs.writeFile(path.join(cachePath, 'info.bencode'), rawInfo)
  await fs.writeFile(
    path.join(cachePath, 'sources.json'),
    JSON.stringify({ trackers: ['udp://t.example:6969/announce'], webSeeds: ['https://mirror.example/x/'] }),
  )

  const resolved = await resolveTorrent({ sources: [`magnet:?xt=urn:btih:${infoHash}`], cachePath })
  assert.deepEqual(resolved.announce, ['udp://t.example:6969/announce'])
  assert.deepEqual(resolved.urlList, ['https://mirror.example/x/'])
  assert.equal(resolved.infoHashHex, infoHash)
})
