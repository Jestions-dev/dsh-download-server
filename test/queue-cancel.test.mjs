// 取消之后，job 上的数字必须描述**真实发生过的事**。
//
// 这是一个真 bug 的回归测试：打点每 30 秒一次（checkpointSeconds），所以
// 「下了 300 MB 之后取消」完全可能落在两次打点之间 —— 那时记录里还是
// `bytesTotal: -1 / bytesDone: 0`，等于用一组假数字描述一场真下载。
//
// 顺带补齐 partialRetained：取消会删掉 parts，调用方需要知道"那些字节已经不在了"，
// 否则只能从 bytesDone 猜，猜错就去 resume 一个已经空了的 job。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Queue } from '../lib/queue.js'

/** Queue 期望的 domain 形状：table() 返回同步的 Map 风格接口。 */
function makeDomain() {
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
      async get() { return this._v },
      async set(value) { this._v = value },
    },
  }
}

/**
 * 一个「报一次进度然后就挂住」的引擎替身：这样取消一定发生在打点之前。
 * @param {{done: number, total: number, parts: number[]}} progress
 */
function hangingEngine(progress, onStart) {
  return {
    async run(job) {
      onStart?.(job)
      job.onProgress?.({
        done: progress.done,
        total: progress.total,
        // 真实引擎发的是「每段已下字节数」的数字数组，不是对象
        segments: progress.parts.slice(),
        sources: [{ host: 'example.test', ok: 1, failed: 0, bytes: progress.done }],
      })
      // 一直挂着，直到外层 abort
      await new Promise((resolve, reject) => {
        if (job.signal?.aborted) {
          reject(new Error('aborted'))
          return
        }
        job.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        void resolve
      })
    },
    quota: { snapshot: () => ({ globalInUse: 0, globalLimit: 32, hosts: [] }) },
  }
}

function makeQueue(engine) {
  return new Queue({
    domain: makeDomain(),
    transport: {
      mirrorReports: new Map(),
      async verifiedUrls(urls) { return urls },
      async transfer() { throw new Error('transport 不该被调用') },
    },
    engine,
    config: {
      maxConcurrentJobs: 1,
      connectionsPerJob: 2,
      speedLimitKbps: 0,
      checkpointSeconds: 30, // 关键：比测试寿命长得多，保证打点不会来救场
      autoResumeOnHostRestart: false,
    },
    log: () => {},
    env: {},
  })
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return true
    if (Date.now() > deadline) return false
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('取消早于打点：bytesTotal / bytesDone 用实时值，不是 -1 / 0', async () => {
  const engine = hangingEngine({ done: 577_583_619, total: 2_136_926_208, parts: [300_000_000, 277_583_619] })
  const queue = makeQueue(engine)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-cancel-'))
  try {
    await queue.recover()
    const job = await queue.enqueue(
      { urls: ['https://example.test/big.iso'], destPath: path.join(dir, 'big.iso'), connections: 2 },
      { workspace: 'w', session: 's1' },
    )
    assert.ok(await waitFor(() => (queue.get(job.id)?.bytesDone ?? 0) > 0), '应当先看到实时进度')

    const view = await queue.cancel(job.id, { workspace: 'w', session: 's1' })

    assert.equal(view.state, 'canceled')
    assert.equal(view.bytesTotal, 2_136_926_208, '已知总大小不能在取消时丢掉')
    assert.equal(view.bytesDone, 577_583_619, '取消瞬间下到的字节数要如实报告')
    assert.equal(view.partialRetained, false, 'parts 被删了，必须如实说')
    assert.deepEqual(view.segments, [300_000_000, 277_583_619], '段账本仍可用于描述发生过什么')

    // 记录里也不能留着「还能续传」的假象
    const stored = await queue.get(job.id)
    assert.equal(stored.progress?.parts, undefined, 'parts 已删，段账本必须清掉')
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('取消之后再 resume：bad-state，而不是拿着空账本假装能续', async () => {
  const engine = hangingEngine({ done: 1024, total: 4096, parts: [1024, 0] })
  const queue = makeQueue(engine)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-cancel-'))
  try {
    await queue.recover()
    const caller = { workspace: 'w', session: 's1' }
    const job = await queue.enqueue(
      { urls: ['https://example.test/f'], destPath: path.join(dir, 'f.bin') },
      caller,
    )
    assert.ok(await waitFor(() => (queue.get(job.id)?.bytesDone ?? 0) > 0))
    await queue.cancel(job.id, caller)

    await assert.rejects(() => queue.resume(job.id, caller), (error) => {
      assert.equal(error.code, 'bad-state')
      return true
    })
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('速度未知时不给 ETA，改给 idleSeconds —— 「卡住还是正常」看后者', async () => {
  const engine = hangingEngine({ done: 4096, total: 16384, parts: [4096, 0] })
  const queue = makeQueue(engine)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-eta-'))
  try {
    await queue.recover()
    const caller = { workspace: 'w', session: 's1' }
    const job = await queue.enqueue(
      { urls: ['https://example.test/f'], destPath: path.join(dir, 'f.bin') },
      caller,
    )
    assert.ok(await waitFor(() => (queue.get(job.id)?.bytesDone ?? 0) > 0))

    const view = queue.get(job.id)
    // 只说了一次进度，速度还是 0 —— 这时候算出来的 ETA 是假的
    assert.equal(view.etaSeconds, undefined, '速度未知就不该给 ETA')
    assert.equal(typeof view.idleSeconds, 'number', '应当给出「多久没新字节」')
    assert.ok(view.idleSeconds >= 0 && view.idleSeconds < 10)
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('暂停保留 parts：partialRetained 是 true，而且段账本还在', async () => {
  const engine = hangingEngine({ done: 8192, total: 16384, parts: [8192, 0] })
  const queue = makeQueue(engine)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-pause-'))
  try {
    await queue.recover()
    const caller = { workspace: 'w', session: 's1' }
    const job = await queue.enqueue(
      { urls: ['https://example.test/f'], destPath: path.join(dir, 'f.bin') },
      caller,
    )
    assert.ok(await waitFor(() => (queue.get(job.id)?.bytesDone ?? 0) > 0))

    const view = await queue.pause(job.id, caller)
    assert.equal(view.state, 'paused')
    assert.equal(view.partialRetained, true, '暂停的数据还在盘上')
    assert.deepEqual(view.segments, [8192, 0], '暂停要留下段账本才谈得上续传')
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
