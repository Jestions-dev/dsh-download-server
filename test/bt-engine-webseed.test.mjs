/**
 * End-to-end: a torrent whose only source is a web seed (BEP 19), served by a
 * local HTTP server that honours Range. This is the path that works on networks
 * where the swarm is unreachable, so it is the one that must never regress.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { encode } from '../lib/bt/bencode.js'
import { parseTorrent } from '../lib/bt/metainfo.js'
import { resolveTorrent, runTorrent } from '../lib/bt/transfer.js'
import { BtEngine } from '../lib/bt/engine.js'

function makeTorrent(content, pieceLength, webSeed) {
  const hashes = []
  for (let offset = 0; offset < content.length; offset += pieceLength) {
    hashes.push(crypto.createHash('sha1').update(content.subarray(offset, offset + pieceLength)).digest())
  }
  return encode({
    info: { name: 'payload.bin', 'piece length': pieceLength, pieces: Buffer.concat(hashes), length: content.length },
    'url-list': webSeed,
  })
}

/**
 * One server, two routes: `/file.torrent` serves the metainfo and everything
 * else serves the payload with Range support (or without, when ignoreRange).
 */
async function serve({ size, pieceLength = 64 * 1024, ignoreRange = false }) {
  const content = crypto.randomBytes(size)
  const state = { torrent: Buffer.alloc(0) }
  const server = http.createServer((request, response) => {
    if (request.url === '/file.torrent') {
      response.writeHead(200, { 'content-length': state.torrent.length })
      response.end(state.torrent)
      return
    }
    const range = ignoreRange ? null : /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '')
    if (range) {
      const from = Number(range[1])
      const to = Math.min(Number(range[2]), content.length - 1)
      const body = content.subarray(from, to + 1)
      response.writeHead(206, {
        'content-range': `bytes ${from}-${to}/${content.length}`,
        'content-length': body.length,
      })
      response.end(body)
      return
    }
    response.writeHead(200, { 'content-length': content.length })
    response.end(content)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const webSeed = `http://127.0.0.1:${port}/payload.bin`
  state.torrent = makeTorrent(content, pieceLength, webSeed)
  return {
    server,
    content,
    webSeed,
    torrentUrl: `http://127.0.0.1:${port}/file.torrent`,
    torrent: parseTorrent(state.torrent),
  }
}

test('web seed: downloads every piece, verifies it, and publishes the file', async (t) => {
  const { server, content, torrentUrl } = await serve({ size: 300 * 1024 })
  t.after(() => server.close())
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-bt-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const parsed = await resolveTorrent({ sources: [torrentUrl], cachePath: path.join(dir, 'meta') })
  assert.equal(parsed.pieceCount, 5)
  assert.equal(parsed.urlList.length, 1)

  const destPath = path.join(dir, 'out', 'payload.bin')
  const result = await runTorrent({
    torrent: parsed,
    blobPath: path.join(dir, 'parts', 'blob'),
    destPath,
    webseedWorkers: 3,
  })

  assert.equal(result.bytes, content.length)
  assert.equal(result.pieces, 5)
  assert.equal(result.fromWebseed, content.length)
  assert.equal(result.fromPeers, 0)
  assert.deepEqual(await fs.readFile(destPath), content)
})

test('web seed: a mirror that ignores Range and sends something else is not trusted', async (t) => {
  // A 200 body may only be used when it is exactly the bytes we asked for. A
  // mirror that answers 200 with an unrelated body must fail loudly instead of
  // being sliced by offset (that slice would be silent corruption).
  const content = crypto.randomBytes(120 * 1024)
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-length': 500 })
    response.end(Buffer.alloc(500, 0x42))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const port = server.address().port

  const torrent = parseTorrent(makeTorrent(content, 64 * 1024, `http://127.0.0.1:${port}/payload.bin`))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-bt-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  await assert.rejects(
    runTorrent({ torrent, blobPath: path.join(dir, 'parts', 'blob'), destPath: path.join(dir, 'out', 'payload.bin'), webseedWorkers: 1 }),
    (error) => error.code === 'bt-incomplete' && /ignored Range/i.test(error.message),
  )
})

test('resume: the ledger is re-hashed, and a corrupted piece is downloaded again', async (t) => {
  const { server, content, torrentUrl } = await serve({ size: 200 * 1024 })
  t.after(() => server.close())
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-bt-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const parsed = await resolveTorrent({ sources: [torrentUrl], cachePath: path.join(dir, 'meta') })
  const blobPath = path.join(dir, 'parts', 'blob')
  // Phase one stops before publishing: a single-file publish renames the blob
  // away, and this test needs the part file to survive the corruption step.
  const engine = new BtEngine({ torrent: parsed, blobPath, webseedWorkers: 2 })
  const first = await engine.run()
  assert.equal(first.pieces, 4)

  // Corrupt one piece of the part file, then claim all four pieces are done.
  // A bitmap taken on faith would publish the corruption; re-hashing catches it.
  const handle = await fs.open(blobPath, 'r+')
  await handle.write(Buffer.from('XXXX'), 0, 4, 70 * 1024)
  await handle.close()

  const second = await runTorrent({
    torrent: parsed,
    blobPath,
    destPath: path.join(dir, 'b', 'payload.bin'),
    ledger: [0, 1, 2, 3],
    webseedWorkers: 2,
  })
  assert.equal(second.pieces, 4)
  assert.deepEqual(await fs.readFile(path.join(dir, 'b', 'payload.bin')), content)
})

test('magnet: a link without trackers or web seeds is refused with a reason', async () => {
  await assert.rejects(
    resolveTorrent({
      sources: ['magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a&dn=nothing'],
      cachePath: path.join(os.tmpdir(), 'dls-bt-none', 'meta'),
    }),
    (error) => error.code === 'bt-no-source' && /tracker|web seed/i.test(error.message),
  )
})
