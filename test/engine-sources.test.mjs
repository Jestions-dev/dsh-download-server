// 源归因：哪条 host 实际交付了多少字节、失败了几次。
//
// 分段并发时「谁在干活」不是看得出来的：8 条并发可能来自 3 个镜像，
// 其中一条只贡献了几百 KB。出事时你总得知道该怀疑谁。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine } from '../lib/engine/index.js'
import { Queue } from '../lib/queue.js'

const SIZE = 512 * 1024
const BODY = Buffer.allocUnsafe(SIZE)
for (let i = 0; i < SIZE; i += 1) BODY[i] = (i * 17) & 0xff
const SHA = createHash('sha256').update(BODY).digest('hex')

const scratch = () => fs.mkdtemp(path.join(os.tmpdir(), 'dls-src-'))

/**
 * @param {object} [options]
 * @param {(attempt: number) => false | number} [options.failStatus]
 *        返回一个状态码就按该状态失败，返回 false 则正常服务
 */
async function serve(options = {}) {
  let attempt = 0
  const hits = { ok: 0, failed: 0 }
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(SIZE), 'accept-ranges': 'bytes' })
      res.end()
      return
    }
    attempt += 1
    const status = options.failStatus?.(attempt)
    if (status) {
      hits.failed += 1
      res.writeHead(status)
      res.end()
      return
    }
    hits.ok += 1
    const matched = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    const start = matched ? Number(matched[1]) : 0
    const end = matched ? Math.min(Number(matched[2]), SIZE - 1) : SIZE - 1
    const slice = BODY.subarray(start, end + 1)
    if (matched) {
      res.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${SIZE}`,
        'content-length': String(slice.length),
      })
    } else {
      res.writeHead(200, { 'content-length': String(SIZE) })
    }
    res.end(slice)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}/f.bin`,
    hits,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.()
        server.close(r)
      }),
  }
}

test('成功路径：sources 记下每条 host 的请求数与字节数，加起来等于文件', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const engine = new Engine({ root: dir, concurrency: 2, log: () => {} })
    const result = await engine.run({
      jobKey: 's1',
      urls: [srv.url],
      destPath: out,
      segmentCount: 2,
      expectSha256: SHA,
    })

    assert.equal(result.sources.length, 1, '只有一个 host')
    const [entry] = result.sources
    assert.equal(entry.host, '127.0.0.1')
    assert.equal(entry.ok, 2, '两段各成功一次')
    assert.equal(entry.failed, 0)
    assert.equal(entry.bytes, SIZE, '归因的字节数必须等于文件大小')
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('失败也计数：失败过的 host 会在 sources 里留下 failed', async () => {
  // 每段的第一次请求都 500，重试成功
  const srv = await serve({ failStatus: (n) => (n === 1 || n === 2 ? 500 : false) })
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const engine = new Engine({ root: dir, concurrency: 2, log: () => {} })
    const result = await engine.run({
      jobKey: 's2',
      urls: [srv.url],
      destPath: out,
      segmentCount: 2,
      expectSha256: SHA,
    })

    const [entry] = result.sources
    assert.equal(entry.host, '127.0.0.1')
    assert.equal(entry.failed, 2, '两次失败都要记在账上')
    assert.equal(entry.ok, 2, '重试成功的那两次也算')
    assert.equal(entry.bytes, SIZE)
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('队列：失败按错误码归类，status 里能看出「为什么慢」', async () => {
  // 每段的头两次请求都 500，之后成功
  const srv = await serve({ failStatus: (n) => (n <= 2 ? 500 : false) })
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const table = new Map()
    const domain = {
      table: () => ({
        entries: () => table.entries(),
        keys: () => table.keys(),
        get: (k) => table.get(k),
        put: async (k, v) => void table.set(k, v),
        delete: async (k) => void table.delete(k),
      }),
      global: { _v: { nextSeq: 1 }, get() { return this._v }, async set(v) { this._v = v } },
    }
    const queue = new Queue({
      domain,
      transport: { mirrorReports: new Map(), async verifiedUrls(u) { return u } },
      engine: new Engine({ root: dir, concurrency: 2, log: () => {} }),
      config: {
        maxConcurrentJobs: 1,
        connectionsPerJob: 2,
        speedLimitKbps: 0,
        checkpointSeconds: 0.01,
        autoResumeOnHostRestart: false,
      },
      log: () => {},
    })
    await queue.recover()

    const job = await queue.enqueue({ urls: [srv.url], destPath: out, connections: 2 }, { workspace: 'w', session: 's1' })
    const deadline = Date.now() + 20000
    let view
    for (;;) {
      view = queue.get(job.id)
      if (['completed', 'failed', 'canceled'].includes(view.state) || Date.now() > deadline) break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(view.state, 'completed', '重试之后仍然要下完')

    const record = table.get('j1')
    assert.ok(record.failures?.http >= 1, `失败要按错误码归类，实际：${JSON.stringify(record.failures)}`)
    assert.equal(record.lastFailure?.code, 'http', '要记下最后一次失败的原因')
    assert.ok(record.lastFailure.message.includes('500'))

    await queue.close()
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('队列：download_status 里能看到 sources，重启后仍然保留', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const table = new Map()
    const domain = {
      table: () => ({
        entries: () => table.entries(),
        keys: () => table.keys(),
        get: (k) => table.get(k),
        put: async (k, v) => void table.set(k, v),
        delete: async (k) => table.delete(k),
      }),
      global: { _v: { nextSeq: 1 }, get() { return this._v }, async set(v) { this._v = v } },
    }
    const queue = new Queue({
      domain,
      transport: { mirrorReports: new Map(), async verifiedUrls(u) { return u } },
      engine: new Engine({ root: dir, concurrency: 2, log: () => {} }),
      config: {
        maxConcurrentJobs: 1,
        connectionsPerJob: 2,
        speedLimitKbps: 0,
        checkpointSeconds: 0.01,
        autoResumeOnHostRestart: false,
      },
      log: () => {},
    })
    await queue.recover()

    const job = await queue.enqueue({ urls: [srv.url], destPath: out, connections: 2 }, { workspace: 'w', session: 's1' })
    const deadline = Date.now() + 20000
    let view
    for (;;) {
      view = queue.get(job.id)
      if (['completed', 'failed', 'canceled'].includes(view.state) || Date.now() > deadline) break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(view.state, 'completed')

    // 落盘的那份记录里要有
    const record = table.get('j1')
    assert.ok(Array.isArray(record.sources) && record.sources.length === 1, '记录里应当留着 sources')
    assert.equal(record.sources[0].bytes, SIZE)

    // 重启之后（新队列、同 domain）视图里还能看到
    const restarted = new Queue({
      domain,
      transport: { mirrorReports: new Map(), async verifiedUrls(u) { return u } },
      engine: new Engine({ root: dir, concurrency: 2, log: () => {} }),
      config: { maxConcurrentJobs: 1, connectionsPerJob: 2, speedLimitKbps: 0, checkpointSeconds: 30 },
      log: () => {},
    })
    await restarted.recover()
    const after = restarted.get(job.id)
    assert.equal(after.sources?.[0]?.host, '127.0.0.1', '重启后仍然能回答「这个文件是从哪来的」')

    await queue.close()
    await restarted.close()
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
