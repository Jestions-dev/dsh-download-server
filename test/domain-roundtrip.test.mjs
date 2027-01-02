/**
 * Regressions for the two critical findings of the 2026-12-12 audit (issue #6):
 * a record schema that drops fields on reopen, and an id counter that two
 * concurrent enqueues can both claim.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { JobRecordSchema } from '../lib/domain.js'
import { Queue } from '../lib/queue.js'

/** A record written by a real torrent job, with every field the queue uses. */
function fullRecord() {
  return {
    id: 'J#7',
    seq: 7,
    ownerWorkspace: 'w',
    ownerSession: 's',
    origin: 'lead',
    urls: ['magnet:?xt=urn:btih:c12fe1c06bba254a9dc9f519b335aa7c1367a88a'],
    destPath: 'D:/out/debian.iso',
    destRequested: 'D:/out',
    state: 'paused',
    pauseReason: 'sandbox',
    createdAt: 1,
    updatedAt: 2,
    bytesTotal: 758_000_000,
    bytesCheckpoint: 4_000_000,
    attempts: 1,
    expectSha256: 'a'.repeat(64),
    headers: { referer: 'https://example.com' },
    progress: { parts: [1, 2, 3] },
    validator: { total: 10, etag: '"x"' },
    sources: [{ host: 'example.com', ok: 1 }],
    failures: { stall: 2 },
    badUrls: ['https://bad.example/x'],
    verified: true,
    sha256Result: 'matched',
    connections: 8,
    channel: 'aria2',
    proxy: 'http://127.0.0.1:7890',
    kind: 'torrent',
    infoHash: 'c12fe1c06bba254a9dc9f519b335aa7c1367a88a',
    torrentName: 'debian.iso',
    btPieceCount: 3032,
    btPieces: [0, 1, 2],
    webSeeds: ['https://mirror.example/debian.iso'],
    pieceVerified: true,
    published: false,
    publishedFiles: ['D:/out/debian.iso'],
    partsDir: 'D:/out/.dls-parts/j7',
    adoptFrom: 'J#3',
    partsRetainedUntil: 99,
    pluginVersion: '0.10.0',
  }
}

test('domain: every field the queue writes survives a schema parse', () => {
  const record = fullRecord()
  const parsed = JobRecordSchema.parse(record)
  for (const key of Object.keys(record)) {
    assert.ok(key in parsed, `schema dropped "${key}" — it would vanish on reopen`)
  }
  assert.equal(parsed.kind, 'torrent')
  assert.deepEqual(parsed.btPieces, [0, 1, 2])
  assert.deepEqual(parsed.partsDir, 'D:/out/.dls-parts/j7')
})

test('domain: an explicit auto channel is valid and survives a schema parse', () => {
  const parsed = JobRecordSchema.parse({ ...fullRecord(), channel: 'auto' })
  assert.equal(parsed.channel, 'auto')
})

test('domain: a permission-paused record is valid, not "corrupt"', () => {
  // 'sandbox' was missing from the enum, so the record failed validation on the
  // next open and was backed up and skipped — the job disappeared from the queue.
  const parsed = JobRecordSchema.parse({ ...fullRecord(), pauseReason: 'sandbox' })
  assert.equal(parsed.pauseReason, 'sandbox')
})

test('domain: a field this schema does not know yet is kept, not dropped', () => {
  const parsed = JobRecordSchema.parse({ ...fullRecord(), futureField: { a: 1 } })
  assert.deepEqual(parsed.futureField, { a: 1 })
})

test('domain: a genuinely broken record is still rejected', () => {
  assert.throws(() => JobRecordSchema.parse({ ...fullRecord(), state: 'bogus' }))
  assert.throws(() => JobRecordSchema.parse({ ...fullRecord(), urls: [] }))
})

/** A domain whose global write lands late, like the real storage layer. */
function slowDomain() {
  const table = new Map()
  let globalValue = { nextSeq: 1 }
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
      get: () => globalValue,
      async set(value) {
        // Persist first, then update memory — the real layer's order, which is
        // exactly what made "read, await, write" racy.
        await new Promise((resolve) => setTimeout(resolve, 15))
        globalValue = value
      },
    },
    _table: table,
  }
}

test('queue: concurrent enqueues never share an id', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-seq-'))

  const queue = new Queue({
    domain: slowDomain(),
    transport: { async transfer() { return { bytes: 0, total: 0 } } },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 1, speedLimitKbps: 0, checkpointSeconds: 999 },
    log: () => {},
  })
  // Close before removing: on Windows an open parts directory cannot be
  // removed, and after hooks run in registration order.
  t.after(async () => {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const jobs = await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      queue.enqueue(
        { urls: [`http://127.0.0.1:1/file-${index}.bin`], destPath: path.join(dir, `f${index}.bin`) },
        { workspace: 'w', session: 's' },
      ),
    ),
  )
  const ids = jobs.map((job) => job.id)
  assert.equal(new Set(ids).size, 5, `duplicate ids: ${ids.join(', ')}`)
  assert.equal(new Set(jobs.map((job) => job.dest)).size, 5)
})
