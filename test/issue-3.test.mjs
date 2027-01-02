// 2026-12-07 的 Linux 实测反馈（issue #3）里，三条是真问题。
//
// ① pythonhosted → tuna 的镜像因为 ETag 不同被拒 → 已在 mirrors.js 修（长度为准）
// ② 失败作业留下 0 字节的 `<dest>.part`      → 单流模式没有清理
// ③ 换源 / 续传完成后 sources、bytesTotal 丢失 → 归因只靠 30 秒打点，短作业等不到
//
// 这个文件锁住 ② 和 ③。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine } from '../lib/engine/index.js'
import { Queue } from '../lib/queue.js'

/** 一个只回 404 的服务器：探测会失败，于是引擎走单流模式。 */
async function serve404() {
  const server = http.createServer((req, res) => {
    res.writeHead(404)
    res.end('nope')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}/missing.bin`,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    },
  }
}

test('单流模式彻底失败后，不留下 0 字节的 .part', async () => {
  const srv = await serve404()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-i3-'))
  const dest = path.join(dir, 'gone.bin')
  try {
    const engine = new Engine({ root: dir, concurrency: 2, log: () => {} })
    await assert.rejects(() =>
      engine.run({ jobKey: 'k', urls: [srv.url], destPath: dest, segmentCount: 2 }),
    )
    // 目录里不该有 gone.bin.part —— 它没有续传价值，只会让失败的任务看起来像下了一半
    const leftover = await fs.readdir(dir)
    assert.equal(leftover.includes('gone.bin.part'), false, `目录里残留：${leftover.join(', ')}`)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    await srv.close()
  }
})

// ---------------------------------------------------------------- ③ 归因账本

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
      async set(v) { this._v = v },
    },
  }
}

/** 一个「一报进度就完成」的引擎替身：整个过程远短于 30 秒打点。 */
function instantEngine() {
  return {
    async run(job) {
      const total = 3_000_000
      job.onProgress?.({
        done: total,
        total,
        segments: [total],
        sources: [{ host: 'mirror.test', ok: 1, failed: 0, bytes: total }],
      })
      return { bytes: total, total, resumed: false, segments: [total], mode: 'stream' }
    },
    quota: { snapshot: () => ({ globalInUse: 0, globalLimit: 32, hosts: [] }) },
  }
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return true
    if (Date.now() > deadline) return false
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('短作业（没赶上打点）完成后，bytesTotal 与 sources 也要落地', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-i3s-'))
  const queue = new Queue({
    domain: makeDomain(),
    transport: { mirrorReports: new Map(), async verifiedUrls(u) { return u }, async transfer() { throw new Error('不该走 transport') } },
    engine: instantEngine(),
    config: {
      maxConcurrentJobs: 1,
      connectionsPerJob: 2,
      speedLimitKbps: 0,
      checkpointSeconds: 30, // 关键：比这个作业的寿命长得多
      autoResumeOnHostRestart: false,
    },
    log: () => {},
    env: {},
  })
  try {
    await queue.recover()
    const caller = { workspace: 'w', session: 's1' }
    const job = await queue.enqueue(
      { urls: ['https://mirror.test/f.bin'], destPath: path.join(dir, 'f.bin') },
      caller,
    )
    assert.ok(await waitFor(() => queue.get(job.id)?.state === 'completed'), '应当完成')

    const view = queue.get(job.id)
    assert.equal(view.bytesTotal, 3_000_000, '总大小必须留下，不能是 -1')
    assert.ok(Array.isArray(view.sources) && view.sources.length === 1, `归因必须留下，实际：${JSON.stringify(view.sources)}`)
    assert.equal(view.sources[0].host, 'mirror.test')
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
