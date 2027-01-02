/**
 * A torrent job through the queue: enqueue -> run -> completed -> view.
 *
 * The point is not "can it download" (bt-engine-webseed covers that) but that a
 * job born from a `.torrent` URL lands in exactly the same state machine as an
 * HTTP one: owner, destination, checkpoint, completion, cleanup.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Queue } from '../lib/queue.js'
import { encode } from '../lib/bt/bencode.js'

function memoryDomain() {
  const table = new Map()
  return {
    table: () => ({
      entries: () => table.entries(),
      keys: () => table.keys(),
      get: (key) => table.get(key),
      put: async (key, value) => void table.set(key, value),
      delete: async (key) => void table.delete(key),
    }),
    global: {
      _v: { nextSeq: 1 },
      get() {
        return this._v
      },
      async set(value) {
        this._v = value
      },
    },
    _table: table,
  }
}

async function serve({ size = 1024 * 1024, pieceLength = 64 * 1024 } = {}) {
  const content = crypto.randomBytes(size)
  const hashes = []
  for (let offset = 0; offset < content.length; offset += pieceLength) {
    hashes.push(crypto.createHash('sha1').update(content.subarray(offset, offset + pieceLength)).digest())
  }
  const state = { torrent: Buffer.alloc(0) }
  const server = http.createServer((request, response) => {
    if (request.url === '/payload.torrent') {
      response.writeHead(200, { 'content-length': state.torrent.length })
      response.end(state.torrent)
      return
    }
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '')
    if (range) {
      const from = Number(range[1])
      const to = Math.min(Number(range[2]), content.length - 1)
      const body = content.subarray(from, to + 1)
      response.writeHead(206, { 'content-range': `bytes ${from}-${to}/${content.length}`, 'content-length': body.length })
      response.end(body)
      return
    }
    response.writeHead(200, { 'content-length': content.length })
    response.end(content)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  state.torrent = encode({
    info: { name: 'payload.bin', 'piece length': pieceLength, pieces: Buffer.concat(hashes), length: content.length },
    'url-list': `http://127.0.0.1:${port}/payload.bin`,
  })
  return { server, content, torrentUrl: `http://127.0.0.1:${port}/payload.torrent`, pieceCount: hashes.length }
}

test('torrent job: .torrent URL goes through the queue and completes', async (t) => {
  const { server, content, torrentUrl, pieceCount } = await serve()
  t.after(() => server.close())
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-queue-bt-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const queue = new Queue({
    domain: memoryDomain(),
    transport: {
      async transfer() {
        throw new Error('a torrent job must not touch the HTTP transport')
      },
    },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 4, speedLimitKbps: 0, checkpointSeconds: 0.05, btDht: 'off' },
    log: () => {},
  })

  const dest = path.join(dir, 'payload.bin')
  const job = await queue.enqueue({ urls: [torrentUrl], destPath: dest }, { workspace: 'w', session: 's1' })
  assert.equal(job.kind, 'torrent')

  const done = await queue.wait(job.id, 30_000)
  assert.equal(done.state, 'completed')
  assert.equal(done.bytesTotal, content.length)
  assert.equal(done.bytesDone, content.length)
  assert.equal(done.torrent.infoHash.length, 40)
  assert.deepEqual(done.torrent.pieces, { done: pieceCount, total: pieceCount })
  assert.deepEqual(await fs.readFile(dest), content)
  // Every piece was checked against the metainfo hash, so the job's content is
  // verified by the protocol rather than by a caller-supplied digest.
  assert.equal(done.contentVerified, true)
  await queue.close()
})

test('torrent job: a magnet without trackers is refused at enqueue with a reason', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-queue-bt-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const queue = new Queue({
    domain: memoryDomain(),
    transport: { async transfer() { throw new Error('unused') } },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 4, speedLimitKbps: 0, checkpointSeconds: 0.05, btDht: 'off' },
    log: () => {},
  })

  // Structurally valid magnet, no tracker: the queue accepts it (a magnet is a
  // legitimate source) and the failure only shows up when metadata is wanted.
  const job = await queue.enqueue(
    { urls: ['magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a&dn=nothing'], destPath: path.join(dir, 'x.bin') },
    { workspace: 'w', session: 's2' },
  )
  const done = await queue.wait(job.id, 20_000)
  assert.equal(done.state, 'failed')
  // With DHT off, a trackerless magnet has nowhere to look, and the message has
  // to say exactly that instead of "no peers".
  assert.match(done.lastError, /no tracker|no web seed|DHT is disabled/i)
  await queue.close()
})
