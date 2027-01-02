// 跨任务接管分片 —— 端到端（不是规则单测）。
//
// 规则单测（adopt-rules）只证明「判断对不对」；这条证明「目录真的改名了、进度真的接上了」。
// 造法：往 domain 里塞一条 failed 记录 + 在盘上摆好分片目录和 layout.json，
// 再用同一个 dest 入队一个新任务，看它是否接管。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Queue } from '../lib/queue.js'
import { SegmentSet } from '../lib/engine/segments.js'

function memoryDomain(seed = [], nextSeq = 1) {
  const table = new Map(seed)
  return {
    table: () => ({
      entries: () => table.entries(),
      keys: () => table.keys(),
      get: (k) => table.get(k),
      put: async (k, v) => void table.set(k, v),
      delete: async (k) => void table.delete(k),
    }),
    global: { _v: { nextSeq }, get() { return this._v }, async set(v) { this._v = v } },
    _table: table,
  }
}

/** Stay in flight so assertions can inspect the adopted state before completion. */
function hangingTransfer() {
  return (spec) =>
    new Promise((_resolve, reject) => {
      spec.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
}

/** 摆一个 failed 记录 + 一份可接管的分片目录。 */
async function seedFailedJob({ dir, destPath, total, count, sha, written }) {
  const set = SegmentSet.create(total, count)
  const partsDir = path.join(path.dirname(destPath), '.dls-parts', 'j1')
  await fs.mkdir(partsDir, { recursive: true })
  // 先把段按大小写满（内容无所谓，接管只关心长度与账本）
  for (const segment of set.plan) {
    const have = written[segment.index] ?? 0
    if (have > 0) await fs.writeFile(path.join(partsDir, `${String(segment.index).padStart(4, '0')}.part`), Buffer.alloc(have, 0x41))
    else await fs.writeFile(path.join(partsDir, `${String(segment.index).padStart(4, '0')}.part`), Buffer.alloc(0))
  }
  await fs.writeFile(
    path.join(partsDir, 'layout.json'),
    JSON.stringify({ layout: set.layout, totalBytes: total, count }),
  )

  const record = {
    id: 'J#1',
    seq: 1,
    ownerWorkspace: 'w',
    ownerSession: 's1',
    urls: ['http://127.0.0.1:1/file.bin'],
    destPath,
    state: 'failed',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    bytesTotal: total,
    bytesCheckpoint: written.reduce((a, b) => a + b, 0),
    attempts: 3,
    expectSha256: sha,
    validator: { total, etag: '"v1"' },
    progress: { parts: written.slice() },
    partsRetainedUntil: Date.now() + 24 * 60 * 60 * 1000,
    connections: count,
  }
  return record
}

test('同 dest + 同摘要：目录被改名成新 jobKey，进度接上', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'adopt-e2e-'))
  const dest = path.join(dir, 'big.bin')
  const sha = 'c'.repeat(64)
  const total = 4096
  const count = 4
  try {
    const record = await seedFailedJob({ dir, destPath: dest, total, count, sha, written: [1024, 1024, 512, 0] })
    const domain = memoryDomain([[record.id, record]], 2)
    const queue = new Queue({
      domain,
      transport: { transfer: hangingTransfer() },
      config: { maxConcurrentJobs: 1, connectionsPerJob: count, speedLimitKbps: 0, checkpointSeconds: 999 },
      log: () => {},
    })

    try {
      const job = await queue.enqueue({ urls: ['http://example.test/file.bin'], destPath: dest, expectSha256: sha, connections: count }, { workspace: 'w', session: 's1' })
      assert.equal(job.deduped, undefined)
      // 等它跑到接管那一步。bytesCheckpoint 不是视图字段；bytesDone / segments 才是可观察的进度。
      let view
      for (let i = 0; i < 100; i += 1) {
        view = queue.get(job.id)
        if (view?.bytesDone > 0 || ['completed', 'failed', 'paused'].includes(view?.state)) break
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(view.bytesDone, 2560, '接管后视图应当直接显示旧任务的进度')
      assert.deepEqual(view.segments, [1024, 1024, 512, 0])

      const partsRoot = path.join(path.dirname(dest), '.dls-parts')
      const entries = await fs.readdir(partsRoot).catch(() => [])
      // 旧目录应当已经不在（被改名或清掉），新任务目录存在说明接管发生了
      assert.ok(entries.includes('j2'), `接管后应当有新任务的目录，实际：${entries.join(',')}`)
      assert.equal(entries.includes('j1'), false, '旧目录应当已经改名给新任务')
    } finally {
      await queue.close()
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('有新摘要但旧任务没有共享 URL 且摘要不同：不接管', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'adopt-e2e2-'))
  const dest = path.join(dir, 'big.bin')
  const total = 4096
  const count = 4
  try {
    const record = await seedFailedJob({
      dir, destPath: dest, total, count, sha: 'd'.repeat(64), written: [1024, 1024, 1024, 1024],
    })
    record.urls = ['http://other.invalid/file.bin']
    const domain = memoryDomain([[record.id, record]], 2)
    const queue = new Queue({
      domain,
      transport: { transfer: hangingTransfer() },
      config: { maxConcurrentJobs: 1, connectionsPerJob: count, speedLimitKbps: 0, checkpointSeconds: 999 },
      log: () => {},
    })
    try {
      const job = await queue.enqueue(
        { urls: ['http://example.test/file.bin'], destPath: dest, expectSha256: 'e'.repeat(64), connections: count },
        { workspace: 'w', session: 's1' },
      )
      await new Promise((r) => setTimeout(r, 200))
      const view = queue.get(job.id)
      assert.equal(view.bytesDone, 0, '不接管就不该有继承的进度')
      assert.equal(view.segments, undefined, '没有接管时不应带着旧任务的段账本')
      assert.equal(domain._table.get('j2')?.adoptFrom, undefined, '没有符合条件的候选就不该登记接管')
      const partsRoot = path.join(path.dirname(dest), '.dls-parts')
      const entries = await fs.readdir(partsRoot).catch(() => [])
      assert.ok(entries.includes('j1'), '旧目录应当原样留着（不接管就不动它）')
    } finally {
      await queue.close()
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
