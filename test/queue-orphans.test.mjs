/**
 * Orphan detection (audit 2026-12-12, issue #6 M2): a job whose owning session
 * no longer exists has to be cancelled. The queue had no liveness probe at all,
 * so this never ran in production.
 *
 * The probe's hard part is the third answer: "the session service has not loaded
 * it yet" must not look like "gone", or every job would be cancelled at boot.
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

function record({ id, dest, session }) {
  return {
    id,
    seq: Number(id.slice(2)),
    ownerWorkspace: 'w',
    ownerSession: session,
    urls: ['http://127.0.0.1:1/x.bin'],
    destPath: dest,
    state: 'paused',
    pauseReason: 'host_restart',
    createdAt: 1,
    updatedAt: 1,
    bytesTotal: 10,
    bytesCheckpoint: 0,
    attempts: 0,
  }
}

test('an orphaned job is cancelled, a live one is not', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-orphan-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const dead = record({ id: 'J#1', dest: path.join(dir, 'dead.bin'), session: 'gone' })
  const live = record({ id: 'J#2', dest: path.join(dir, 'live.bin'), session: 'here' })
  const queue = new Queue({
    // Storage keys are the path-safe form of the id ("j1", not "J#1"); the queue
    // looks records up by that key.
    domain: memoryDomain([
      ['j1', dead],
      ['j2', live],
    ]),
    transport: { async transfer() { return { bytes: 0, total: 0 } } },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 1, speedLimitKbps: 0, checkpointSeconds: 999, autoResumeOnHostRestart: false },
    log: () => {},
    isOwnerAlive: async (session) => session === 'here',
  })
  t.after(() => queue.close())

  await queue.recover()
  assert.equal(queue.get('J#1').state, 'canceled', 'a job whose session is gone must not stay paused forever')
  assert.match(String(queue.get('J#1').lastError), /owner session/)
  assert.equal(queue.get('J#2').state, 'paused', 'a live session keeps its job')
})
