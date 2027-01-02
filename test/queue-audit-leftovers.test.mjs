// 2026-12-23: the issue #6 leftovers — destination reservation, checkpoint honesty
// after a restart, the retention sweep, and torrent file-set conflicts.

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Queue } from '../lib/queue.js'

function memoryDomain({ slowGlobal = false } = {}) {
  const table = new Map()
  return {
    table: () => ({
      entries: () => table.entries(),
      keys: () => table.keys(),
      get: (key) => table.get(key),
      put: async (key, value) => void table.set(key, value),
      delete: async (key) => table.delete(key),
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
        if (slowGlobal) await new Promise((resolve) => setTimeout(resolve, 15))
        this._v = value
      },
    },
    _table: table,
  }
}

/** A transport that never finishes a transfer, but honours abort (so close is quick). */
function hangingTransfer() {
  return (spec) =>
    new Promise((_resolve, reject) => {
      spec.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
}

function makeQueue(domain, { now, transfer } = {}) {
  return new Queue({
    domain,
    transport: {
      mode: 'direct',
      mirrorReports: new Map(),
      transfer: transfer ?? hangingTransfer(),
    },
    config: {
      maxConcurrentJobs: 1,
      connectionsPerJob: 4,
      speedLimitKbps: 0,
      checkpointSeconds: 30,
      autoResumeOnHostRestart: false,
      btDht: 'off',
    },
    log: () => {},
    ...(now ? { now } : {}),
  })
}

function storedRecord(overrides) {
  return {
    id: 'J#1',
    seq: 1,
    ownerWorkspace: 'w',
    ownerSession: 's1',
    origin: 'lead',
    urls: ['https://example.com/a.bin'],
    destPath: 'D:/out/a.bin',
    state: 'paused',
    createdAt: 1,
    updatedAt: 1,
    bytesTotal: 1000,
    bytesCheckpoint: 0,
    attempts: 0,
    ...overrides,
  }
}

// ------------------------------------------------------------------ #6 H3

test('#6 H3：同一目的地的两个并发入队，只有一个能登记成功', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-dest-lock-'))
  const domain = memoryDomain({ slowGlobal: true })
  const queue = makeQueue(domain)
  try {
    const dest = path.join(dir, 'same.bin')
    const results = await Promise.allSettled([
      queue.enqueue({ urls: ['https://example.com/a.bin'], destPath: dest }, { workspace: 'w', session: 's1' }),
      queue.enqueue({ urls: ['https://other.example.org/b.bin'], destPath: dest }, { workspace: 'w', session: 's2' }),
    ])
    const fulfilled = results.filter((result) => result.status === 'fulfilled')
    const rejected = results.filter((result) => result.status === 'rejected')
    assert.equal(fulfilled.length, 1, 'exactly one enqueue may win the destination')
    assert.equal(rejected.length, 1)
    assert.equal(rejected[0].reason.code, 'dest-in-use')
    assert.equal(queue.list().length, 1, 'no second job may be registered')
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('#6 H3：并发入队的同一个请求合并回同一条任务', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-dest-lock2-'))
  const queue = makeQueue(memoryDomain({ slowGlobal: true }))
  try {
    const dest = path.join(dir, 'same.bin')
    const results = await Promise.all([
      queue.enqueue({ urls: ['https://example.com/a.bin'], destPath: dest }, { workspace: 'w', session: 's1' }),
      queue.enqueue({ urls: ['https://example.com/a.bin'], destPath: dest }, { workspace: 'w', session: 's2' }),
    ])
    assert.equal(results[0].id, results[1].id)
    assert.equal(queue.list().length, 1)
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('#6 H3：junction 别名与真实路径算同一个目的地', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-dest-junction-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const real = path.join(dir, 'real')
  await fs.mkdir(real)
  const alias = path.join(dir, 'alias')
  try {
    await fs.symlink(real, alias, 'junction')
  } catch (error) {
    t.skip(`cannot create a junction here: ${error.message}`)
    return
  }

  const domain = memoryDomain()
  domain._table.set('j1', storedRecord({ state: 'paused', destPath: path.join(alias, 'x.bin') }))
  const queue = makeQueue(domain)
  try {
    await queue.recover()
    await assert.rejects(
      () =>
        queue.enqueue(
          { urls: ['https://example.org/x.bin'], destPath: path.join(real, 'x.bin') },
          { workspace: 'w', session: 's2' },
        ),
      (error) => error.code === 'dest-in-use',
    )
  } finally {
    await queue.close()
  }
})

// ------------------------------------------------------------------ #6 M4

test('#6 M4：重启后旧 checkpoint 标为未复核，新任务不受影响', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-checkpoint-flag-'))
  const domain = memoryDomain()
  domain._table.set(
    'j1',
    storedRecord({ id: 'J#1', seq: 1, state: 'paused', pauseReason: 'user', bytesCheckpoint: 100, progress: { parts: [100] } }),
  )
  const queue = makeQueue(domain)
  try {
    await queue.recover()
    const old = queue.get('J#1')
    assert.equal(old.checkpointUnverified, true, 'the restored checkpoint is not verified yet')

    domain._table.clear()
    domain.global._v = { nextSeq: 2 } // the first record used J#1; ids are never reused
    const fresh = await queue.enqueue(
      { urls: ['https://example.com/new.bin'], destPath: path.join(dir, 'new.bin') },
      { workspace: 'w', session: 's2' },
    )
    assert.equal('checkpointUnverified' in fresh, false, 'nothing to verify for a new job')
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------------------ #6 M5

test('#6 M5：七天保留期到期的分片在 recover 时回收，未到期的不动', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-retention-'))
  const domain = memoryDomain()
  const expiredDir = path.join(dir, '.dls-parts', 'j1')
  const freshDir = path.join(dir, '.dls-parts', 'j2')
  await fs.mkdir(expiredDir, { recursive: true })
  await fs.mkdir(freshDir, { recursive: true })
  await fs.writeFile(path.join(expiredDir, '0000.part'), Buffer.alloc(10))
  await fs.writeFile(path.join(freshDir, '0000.part'), Buffer.alloc(10))
  const now = 1_000_000_000
  domain._table.set(
    'j1',
    storedRecord({
      id: 'J#1',
      seq: 1,
      state: 'failed',
      destPath: path.join(dir, 'a.bin'),
      partsDir: expiredDir,
      partsRetainedUntil: now - 1,
      progress: { parts: [10] },
    }),
  )
  domain._table.set(
    'j2',
    storedRecord({
      id: 'J#2',
      seq: 2,
      state: 'failed',
      destPath: path.join(dir, 'b.bin'),
      partsDir: freshDir,
      partsRetainedUntil: now + 60_000,
      progress: { parts: [10] },
    }),
  )
  const queue = makeQueue(domain, { now: () => now })
  try {
    await queue.recover()
    await assert.rejects(() => fs.stat(expiredDir), /ENOENT/, 'expired parts are reclaimed')
    assert.ok((await fs.stat(freshDir)).isDirectory(), 'unexpired parts stay')
    assert.equal(queue.get('J#1').partialRetained, undefined)
    const kept = domain._table.get('j1')
    assert.equal(kept.partsRetainedUntil, undefined)
    assert.equal(kept.progress, undefined)
    assert.equal(domain._table.get('j2').partsRetainedUntil, now + 60_000)
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------------------ #6 M1

test('#6 M1：种子的目标目录覆盖到已完成的文件任务子路径 → 入队就拒绝', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-torrent-dir-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const domain = memoryDomain()
  // A completed file job already owns <dir>/out/a.txt.
  domain._table.set(
    'j1',
    storedRecord({
      id: 'J#1',
      seq: 1,
      state: 'completed',
      destPath: path.join(dir, 'out', 'a.txt'),
      bytesTotal: 10,
      bytesCheckpoint: 10,
    }),
  )
  const queue = makeQueue(domain)
  t.after(() => queue.close())

  // The torrent's destination is a directory that contains a.txt: the old root-only
  // comparison (`/out` vs `/out/a.txt`) missed this.
  await assert.rejects(
    () =>
      queue.enqueue(
        { urls: ['https://example.com/bundle.torrent'], kind: 'torrent', destPath: path.join(dir, 'out') },
        { workspace: 'w', session: 's2' },
      ),
    (error) => error.code === 'dest-in-use',
  )
})

test('#6 M1：正在下载的种子目标目录挡住其中的 HTTP 文件任务', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-torrent-dir2-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const domain = memoryDomain()
  domain._table.set(
    'j1',
    storedRecord({
      id: 'J#1',
      seq: 1,
      state: 'paused',
      pauseReason: 'user',
      kind: 'torrent',
      destPath: path.join(dir, 'out'),
    }),
  )
  const queue = makeQueue(domain)
  t.after(() => queue.close())
  await queue.recover()

  await assert.rejects(
    () =>
      queue.enqueue(
        { urls: ['https://example.com/a.txt'], destPath: path.join(dir, 'out', 'a.txt') },
        { workspace: 'w', session: 's2' },
      ),
    (error) => error.code === 'dest-in-use',
  )
})
