/**
 * `download_status` must survive a JSON round-trip.
 *
 * Found the honest way: the first real torrent job after 0.10.0 shipped made
 * `download_status` fail with "value is not lossless JSON". The view had grown a
 * nested `torrent` block whose fields are undefined until the metadata arrives,
 * and the shallow `compact()` only stripped undefined at the top level. An
 * undefined value disappears on stringify, so the payload was not lossless.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Queue } from '../lib/queue.js'

function memoryDomain(seed) {
  const table = new Map(seed)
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
    global: { _v: { nextSeq: 2 }, get() { return this._v }, async set(value) { this._v = value } },
    _table: table,
  }
}

/** A torrent job that has not resolved its metadata yet: infoHash is undefined. */
function freshTorrentRecord(dir) {
  return {
    id: 'J#1',
    seq: 1,
    ownerWorkspace: 'w',
    ownerSession: 's',
    urls: ['https://example.com/arch.torrent'],
    destPath: path.join(dir, 'arch.iso'),
    kind: 'torrent',
    state: 'queued',
    createdAt: 1,
    updatedAt: 1,
    bytesTotal: -1,
    bytesCheckpoint: 0,
    attempts: 0,
  }
}

test('the view of a torrent job with no metadata is still lossless JSON', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-view-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const queue = new Queue({
    domain: memoryDomain([['j1', freshTorrentRecord(dir)]]),
    transport: { async transfer() { return { bytes: 0, total: 0 } } },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 1, speedLimitKbps: 0, checkpointSeconds: 999, autoResumeOnHostRestart: false },
    log: () => {},
  })
  t.after(() => queue.close())

  const view = queue.get('J#1')
  assert.ok(view, 'the job should exist')
  const roundTripped = JSON.parse(JSON.stringify(view))
  assert.deepEqual(roundTripped, view, 'anything that does not survive JSON breaks download_status')
  // The nested block must not carry undefined placeholders either.
  assert.equal('infoHash' in (view.torrent ?? {}), false)
})

test('health() with no DHT yet is lossless too', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-health-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const queue = new Queue({
    domain: memoryDomain([]),
    transport: { async transfer() { return { bytes: 0, total: 0 } } },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 1, speedLimitKbps: 0, checkpointSeconds: 999 },
    log: () => {},
  })
  t.after(() => queue.close())
  const health = queue.health()
  assert.deepEqual(JSON.parse(JSON.stringify(health)), health)
})
