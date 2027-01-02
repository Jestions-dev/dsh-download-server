// 队列 × 引擎的接线。这里测的是「用户真的会碰到的路径」：
// 入队 → 分段下载 → 段级进度可见 → 暂停 → 重启 → 续传 → 清理。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine } from '../lib/engine/index.js'
import { Queue } from '../lib/queue.js'

const SIZE = 400 * 1024
const BODY = Buffer.allocUnsafe(SIZE)
for (let i = 0; i < SIZE; i += 1) BODY[i] = (i * 37) & 0xff
const BODY_SHA = createHash('sha256').update(BODY).digest('hex')

const scratch = () => fs.mkdtemp(path.join(os.tmpdir(), 'dls-qe-'))

async function exists(file) {
  try {
    await fs.stat(file)
    return true
  } catch {
    return false
  }
}

/**
 * Range-capable server. `delayMs` per chunk lets a test pause mid-flight.
 * Tests that need to observe a transfer in progress must use SLOW: with the
 * default settings a 400 KB body over loopback finishes in about 70 ms, which is
 * faster than any of the sampling below.
 */
async function serve({ delayMs = 0, chunkSize = 64 * 1024 } = {}) {
  const ranges = []
  const server = http.createServer(async (req, res) => {
    const range = req.headers.range ?? null
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(SIZE), 'accept-ranges': 'bytes' })
      res.end()
      return
    }
    if (range) ranges.push(range)
    const matched = /^bytes=(\d+)-(\d+)$/.exec(range ?? '')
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

    let sent = 0
    for (;;) {
      if (sent >= slice.length) {
        res.end()
        return
      }
      if (res.destroyed) return
      res.write(slice.subarray(sent, sent + chunkSize))
      sent += chunkSize
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}/f.bin`,
    ranges,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(resolve)
      }),
  }
}

function memoryDomain() {
  const table = new Map()
  return {
    table: () => ({
      entries: () => table.entries(),
      keys: () => table.keys(),
      get: (k) => table.get(k),
      put: async (k, v) => void table.set(k, v),
      delete: async (k) => table.delete(k),
    }),
    global: {
      _v: { nextSeq: 1 },
      get() {
        return this._v
      },
      async set(v) {
        this._v = v
      },
    },
    _table: table,
  }
}

/** 一个只提供 verifiedUrls 的假 transport：引擎路径不该碰真正的传输层。 */
function stubTransport() {
  return {
    mirrorReports: new Map(),
    modeInfo: () => ({ mode: 'engine' }),
    async verifiedUrls(urls) {
      return urls
    },
    async transfer() {
      throw new Error('transport must not be used when the engine is wired')
    },
  }
}

function makeQueue(domain, { root, log = () => {} } = {}) {
  const engine = new Engine({ root, concurrency: 4, log })
  return new Queue({
    domain,
    transport: stubTransport(),
    engine,
    config: {
      maxConcurrentJobs: 1,
      connectionsPerJob: 4,
      speedLimitKbps: 0,
      checkpointSeconds: 0.05,
      autoResumeOnHostRestart: false,
    },
    log,
  })
}

const caller = (session = 's1') => ({ workspace: 'w', session })
const tick = (ms) => new Promise((r) => setTimeout(r, ms))

/** Slow enough to have a mid-flight state worth observing (~1.5 s per segment). */
const SLOW = { chunkSize: 8 * 1024, delayMs: 30 }

async function waitTerminal(queue, id, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const view = queue.get(id)
    if (!view || ['completed', 'failed', 'canceled'].includes(view.state) || Date.now() > deadline) return view
    await tick(20)
  }
}

// ---------------------------------------------------------------- 基本路径

test('引擎路径：入队后完成，成品逐字节正确，transport 完全没被调用', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const queue = makeQueue(memoryDomain(), { root: dir })
    await queue.recover()
    const job = await queue.enqueue(
      { urls: [srv.url], destPath: out, expectSha256: BODY_SHA, connections: 4 },
      caller(),
    )
    const done = await waitTerminal(queue, job.id)

    assert.equal(done.state, 'completed')
    assert.equal(done.bytesDone, SIZE)
    assert.ok((await fs.readFile(out)).equals(BODY), '成品必须与源相同')
    assert.ok(srv.ranges.length >= 2, `应当分段取数，实际请求：${srv.ranges.join(' | ')}`)
    await queue.close()
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('段级进度可见：status 里能看到每一段各自下了多少', async () => {
  const srv = await serve(SLOW)
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const queue = makeQueue(memoryDomain(), { root: dir })
    await queue.recover()
    const job = await queue.enqueue({ urls: [srv.url], destPath: out, connections: 4 }, caller())

    // 轮询采样容易错过中间态（引擎 300ms 才汇报一次，本地回环又很快）。
    // 暂停是确定性动作：停下时的段账本必须显示「有的段下了、有的没下完」。
    const deadline = Date.now() + 10000
    for (;;) {
      const view = queue.get(job.id)
      if (view && view.bytesDone > 0) break
      if (Date.now() > deadline) break
      await tick(20)
    }
    const paused = await queue.pause(job.id, caller())

    const parts = paused.segments
    assert.ok(parts, 'status 必须带 segments')
    assert.equal(parts.length, 4, `应当是 4 段，实际：${JSON.stringify(parts)}`)
    assert.ok(
      parts.some((n) => n > 0) && !parts.every((n) => n === parts[0] && n * 4 === SIZE),
      `暂停时应当处于「下了一部分」而不是「全 0」或「全满」，实际：${JSON.stringify(parts)}`,
    )
    assert.ok(
      parts.reduce((a, b) => a + b, 0) === paused.bytesDone,
      '段账本之和必须等于总进度',
    )
    await queue.close()
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('connections 参数被尊重：要 4 段就是 4 段', async () => {
  const srv = await serve(SLOW)
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const queue = makeQueue(memoryDomain(), { root: dir })
    await queue.recover()
    const job = await queue.enqueue({ urls: [srv.url], destPath: out, connections: 4 }, caller())

    // 等到第一次进度上报（引擎 300ms 才会报一次），而不是盲等固定时间
    const deadline = Date.now() + 10000
    let view
    while (Date.now() < deadline) {
      view = queue.get(job.id)
      if (view?.segments) break
      await tick(30)
    }
    assert.equal(view.connections, 4)
    assert.equal(view.segments?.length, 4, '段数应当等于 connections')
    await waitTerminal(queue, job.id)
    await queue.close()
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ---------------------------------------------------------------- 暂停 / 续传

test('暂停留下 part 与段账本，恢复后从断点接着下而不是重来', async () => {
  const srv = await serve(SLOW)
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const domain = memoryDomain()
    const queue = makeQueue(domain, { root: dir })
    await queue.recover()
    const job = await queue.enqueue({ urls: [srv.url], destPath: out, connections: 4 }, caller())

    // 等到有点进度再暂停
    const deadline = Date.now() + 5000
    for (;;) {
      const view = queue.get(job.id)
      if (view && view.bytesDone > 4096) break
      if (Date.now() > deadline) break
      await tick(20)
    }
    const paused = await queue.pause(job.id, caller())
    assert.equal(paused.state, 'paused')
    assert.ok(paused.bytesDone > 0)

    const record = domain._table.get('j1')
    assert.ok(record.progress?.parts?.length === 4, '段账本必须落盘，否则恢复只能重来')
    const before = record.progress.parts.slice()

    srv.ranges.length = 0
    await queue.resume(job.id, caller())
    const done = await waitTerminal(queue, job.id)

    assert.equal(done.state, 'completed')
    assert.ok((await fs.readFile(out)).equals(BODY))
    // 恢复后不该再从 0 开始请求整份
    assert.equal(
      srv.ranges.some((r) => r.startsWith('bytes=0-')),
      before[0] === 0,
      `恢复的起点不对，实际请求：${srv.ranges.join(' | ')}`,
    )
    await queue.close()
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('重启（新队列、同 domain）后能接着上次的段继续', async () => {
  const srv = await serve(SLOW)
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  const domain = memoryDomain()
  try {
    const first = makeQueue(domain, { root: dir })
    await first.recover()
    const job = await first.enqueue({ urls: [srv.url], destPath: out, connections: 4 }, caller())
    const deadline = Date.now() + 5000
    for (;;) {
      const view = first.get(job.id)
      if (view && view.bytesDone > 8192) break
      if (Date.now() > deadline) break
      await tick(20)
    }
    await first.pause(job.id, caller())
    await first.close()

    // 模拟一次 DSH 重启：新的 Queue 从同一份 domain 与磁盘恢复
    const second = makeQueue(domain, { root: dir })
    await second.recover()
    const recovered = second.get(job.id)
    assert.equal(recovered.state, 'paused')
    assert.ok(recovered.segments?.some((n) => n > 0), '重启后段账本必须还在')

    srv.ranges.length = 0
    await second.resume(job.id, caller())
    const done = await waitTerminal(second, job.id)
    assert.equal(done.state, 'completed')
    assert.ok((await fs.readFile(out)).equals(BODY))
    await second.close()
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('完成之后 part 目录被清掉，不把文件在盘上留两份', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const queue = makeQueue(memoryDomain(), { root: dir })
    await queue.recover()
    const job = await queue.enqueue({ urls: [srv.url], destPath: out, connections: 2 }, caller())
    await waitTerminal(queue, job.id)

    assert.ok((await fs.readFile(out)).equals(BODY))
    assert.equal(await exists(path.join(dir, '.dls-parts', 'j1')), false, '完成后不该留着 parts')
    await queue.close()
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('取消会删掉该 job 的 part 目录 —— 否则那几百 MB 谁也用不上', async () => {
  const srv = await serve(SLOW)
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const queue = makeQueue(memoryDomain(), { root: dir })
    await queue.recover()
    const job = await queue.enqueue({ urls: [srv.url], destPath: out, connections: 2 }, caller())

    const deadline = Date.now() + 10000
    for (;;) {
      const view = queue.get(job.id)
      if (view && view.bytesDone > 0) break
      if (Date.now() > deadline) break
      await tick(20)
    }
    // 一旦动起来，磁盘上就该有 part
    assert.equal(await exists(path.join(dir, '.dls-parts', 'j1')), true, '刚开始下就该有 part 目录')

    const canceled = await queue.cancel(job.id, caller())
    assert.equal(canceled.state, 'canceled')
    assert.equal(await exists(path.join(dir, '.dls-parts', 'j1')), false, '取消必须把 part 一起删掉')
    assert.equal(await exists(out), false, '成品路径也不能留半截')
    await queue.close()
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ---------------------------------------------------------------- 校验

test('sha256 不匹配 → content-mismatch，坏文件被删而不是交付', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const queue = makeQueue(memoryDomain(), { root: dir })
    await queue.recover()
    const job = await queue.enqueue({ urls: [srv.url], destPath: out, expectSha256: '0'.repeat(64), connections: 2 }, caller())
    const done = await waitTerminal(queue, job.id)

    assert.equal(done.state, 'failed')
    assert.match(done.lastError, /every candidate source|sha256 mismatch/)
    assert.equal(await exists(out), false, '错误内容不能留在最终路径')
    await queue.close()
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
