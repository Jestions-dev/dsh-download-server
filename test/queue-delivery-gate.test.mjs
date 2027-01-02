// 交付门真的接上了吗（2026-12-09 复审发现 issue #5 第 1 条）。
//
// 引擎从 0.9.6 起就是「暂存 → 校验 → 发布」，队列也在 0.9.7 加了 contentVerified。
// 但**队列从来没有把 expectSha256 传给引擎**：于是引擎跳过校验直接发布，
// 队列再对已经发布的文件做一次事后检查。结果是——
//   · 摘要错了，坏文件已经在最终路径上（引擎的承诺不成立）
//   · 摘要是对的，引擎仍返回 verified:false，用户看到「未验证」
//
// 这条测试走的是真实的 Queue + Engine 组合，故意不用 transport。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Queue } from '../lib/queue.js'
import { Transport } from '../lib/transport.js'
import { Engine } from '../lib/engine/index.js'

const SIZE = 128 * 1024
const GOOD = Buffer.alloc(SIZE, 0x5a)
const GOOD_SHA = createHash('sha256').update(GOOD).digest('hex')
const WRONG_SHA = 'b'.repeat(64)

async function serve(body) {
  const server = http.createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    if (!range) {
      res.writeHead(200, { 'content-length': String(SIZE), etag: '"v1"' })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }
    const start = Number(range[1])
    const end = range[2] ? Math.min(Number(range[2]), SIZE - 1) : SIZE - 1
    const slice = body.subarray(start, end + 1)
    res.writeHead(206, {
      etag: '"v1"',
      'content-range': `bytes ${start}-${end}/${SIZE}`,
      'content-length': String(slice.length),
    })
    res.end(req.method === 'HEAD' ? undefined : slice)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { url: `http://127.0.0.1:${server.address().port}/f.bin`, server }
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
  }
}

function makeQueue() {
  const transport = new Transport({}, () => {})
  transport.mode = 'direct'
  const engine = new Engine({ root: os.tmpdir(), concurrency: 4, log: () => {} })
  return new Queue({
    domain: memoryDomain(),
    transport,
    engine,
    config: {
      maxConcurrentJobs: 1,
      connectionsPerJob: 4,
      speedLimitKbps: 0,
      checkpointSeconds: 0.01,
      autoResumeOnHostRestart: false,
    },
    log: () => {},
  })
}

async function waitTerminal(queue, id, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const view = queue.get(id)
    if (!view || ['completed', 'failed', 'canceled'].includes(view.state) || Date.now() > deadline) return view
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

test('摘要正确时 download_status 必须报 contentVerified: true', async () => {
  const source = await serve(GOOD)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-gate-q-'))
  const queue = makeQueue()
  try {
    const dest = path.join(dir, 'ok.bin')
    const job = await queue.enqueue(
      { urls: [source.url], destPath: dest, expectSha256: GOOD_SHA, connections: 2 },
      { workspace: 'w', session: 's1' },
    )
    const done = await waitTerminal(queue, job.id)

    assert.equal(done.state, 'completed')
    assert.equal(done.contentVerified, true, '给了摘要且对上了，就是「内容已验证」')
    assert.equal(done.sha256Result, 'matched', '实测过：靠 expectSha256 推导会把已经校验成功的任务报成 mismatched')
    assert.ok((await fs.readFile(dest)).equals(GOOD))
  } finally {
    await queue.close()
    source.server.closeAllConnections?.()
    await new Promise((r) => source.server.close(r))
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('摘要不符时，最终路径上不能出现文件（交付门在发布之前）', async () => {
  const source = await serve(GOOD)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-gate-q2-'))
  const queue = makeQueue()
  try {
    const dest = path.join(dir, 'bad.bin')
    const job = await queue.enqueue(
      { urls: [source.url], destPath: dest, expectSha256: WRONG_SHA, connections: 2 },
      { workspace: 'w', session: 's1' },
    )
    const done = await waitTerminal(queue, job.id)

    assert.equal(done.state, 'failed')
    await assert.rejects(() => fs.stat(dest), { code: 'ENOENT' }, '错误的字节不许出现在最终路径')
    assert.equal(done.contentVerified, false)
  } finally {
    await queue.close()
    source.server.closeAllConnections?.()
    await new Promise((r) => source.server.close(r))
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('没给摘要时只承诺传输完成：contentVerified 为 false', async () => {
  const source = await serve(GOOD)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-gate-q3-'))
  const queue = makeQueue()
  try {
    const dest = path.join(dir, 'plain.bin')
    const job = await queue.enqueue(
      { urls: [source.url], destPath: dest, connections: 2 },
      { workspace: 'w', session: 's1' },
    )
    const done = await waitTerminal(queue, job.id)

    assert.equal(done.state, 'completed')
    assert.equal(done.contentVerified, false, '没有摘要就不能冒充「已验证」')
    assert.equal((await fs.stat(dest)).size, SIZE)
  } finally {
    await queue.close()
    source.server.closeAllConnections?.()
    await new Promise((r) => source.server.close(r))
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
