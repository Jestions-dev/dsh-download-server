/**
 * What a torrent job must *not* do: overwrite the user's file when its own
 * digest check fails, and quietly reuse a completed job of a different kind.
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
      deleteMany: async (keys) => {
        let removed = 0
        for (const key of keys) if (table.delete(key)) removed += 1
        return removed
      },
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
  }
}

/** Serves `/payload.torrent` (metainfo) and `/payload.bin` (content, Range). */
async function serve(size = 256 * 1024, pieceLength = 64 * 1024) {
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
    if (!range) {
      response.writeHead(200, { 'content-length': content.length })
      response.end(content)
      return
    }
    const from = Number(range[1])
    const to = Math.min(Number(range[2]), content.length - 1)
    const body = content.subarray(from, to + 1)
    response.writeHead(206, { 'content-range': `bytes ${from}-${to}/${content.length}`, 'content-length': body.length })
    response.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  state.torrent = encode({
    info: { name: 'payload.bin', 'piece length': pieceLength, pieces: Buffer.concat(hashes), length: content.length },
    'url-list': `http://127.0.0.1:${port}/payload.bin`,
  })
  return { server, content, torrentUrl: `http://127.0.0.1:${port}/payload.torrent` }
}

test('torrent: a wrong expectSha256 fails before the existing file is touched', async (t) => {
  const { server, torrentUrl } = await serve()
  t.after(() => server.close())
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-bt-digest-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const dest = path.join(dir, 'payload.bin')
  await fs.writeFile(dest, 'ORIGINAL CONTENT')

  const queue = new Queue({
    domain: memoryDomain(),
    transport: {
      async transfer({ destPath }) {
        await fs.writeFile(destPath, 'torrent file bytes')
        return { bytes: 18, total: 18 }
      },
    },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 4, speedLimitKbps: 0, checkpointSeconds: 0.05, btDht: 'off' },
    log: () => {},
  })
  t.after(() => queue.close())

  const job = await queue.enqueue(
    { urls: [torrentUrl], destPath: dest, expectSha256: 'a'.repeat(64) },
    { workspace: 'w', session: 's1' },
  )
  const done = await queue.wait(job.id, 30_000)

  assert.equal(done.state, 'failed')
  assert.match(done.lastError, /sha256 mismatch/i)
  // The whole point: the digest is checked on the part file, so the user's file
  // is still there, byte for byte.
  assert.equal(await fs.readFile(dest, 'utf8'), 'ORIGINAL CONTENT')
  assert.equal(done.contentVerified, false)
})

test('torrent: a completed file job blocks a torrent job on the same path', async (t) => {
  const { server, torrentUrl } = await serve()
  t.after(() => server.close())
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-bt-kind-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const dest = path.join(dir, 'metainfo.torrent')
  const queue = new Queue({
    domain: memoryDomain(),
    transport: {
      async transfer({ destPath }) {
        await fs.writeFile(destPath, 'torrent file bytes')
        return { bytes: 18, total: 18 }
      },
    },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 4, speedLimitKbps: 0, checkpointSeconds: 0.05, btDht: 'off' },
    log: () => {},
  })
  t.after(() => queue.close())

  // Download the .torrent *as a file* — a legitimate thing to want.
  const asFile = await queue.enqueue({ urls: [torrentUrl], destPath: dest, kind: 'file' }, { workspace: 'w', session: 's2' })
  const finished = await queue.wait(asFile.id, 30_000)
  assert.equal(finished.state, 'completed')

  // Same URL, same path, but now "download its contents" — this must conflict
  // rather than overwrite the file that job just produced.
  await assert.rejects(
    queue.enqueue({ urls: [torrentUrl], destPath: dest, kind: 'torrent' }, { workspace: 'w', session: 's2' }),
    (error) => error.code === 'dest-in-use' && /file/.test(error.message),
  )
})

test('torrent: cleanup(all) deletes exactly the published files', async (t) => {
  const { server, torrentUrl } = await serve()
  t.after(() => server.close())
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-bt-clean-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const out = path.join(dir, 'out')
  const dest = path.join(out, 'payload.bin')
  const queue = new Queue({
    domain: memoryDomain(),
    transport: {
      async transfer({ destPath }) {
        await fs.writeFile(destPath, 'torrent file bytes')
        return { bytes: 18, total: 18 }
      },
    },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 4, speedLimitKbps: 0, checkpointSeconds: 0.05, btDht: 'off' },
    log: () => {},
  })
  t.after(() => queue.close())

  const job = await queue.enqueue({ urls: [torrentUrl], destPath: dest }, { workspace: 'w', session: 's3' })
  assert.equal((await queue.wait(job.id, 30_000)).state, 'completed')
  assert.equal((await fs.stat(dest)).isFile(), true)

  const report = await queue.cleanup('all', { workspace: 'w', session: 's3' })
  assert.equal(report.removedFiles, 1)
  assert.ok(report.freedBytes > 0)
  await assert.rejects(fs.stat(dest), /ENOENT/)
})
