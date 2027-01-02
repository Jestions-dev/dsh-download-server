// 协调器。用真实 HTTP 服务器跑通整条链路：探测 → 切段 → 取数 → 落盘 → 拼接 → 校验。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine, EngineError, decideCount } from '../lib/engine/index.js'
import { SegmentSet } from '../lib/engine/segments.js'
import { PartStore } from '../lib/engine/store.js'

const BODY = Buffer.alloc(1000, 0x41)
const BODY_SHA = createHash('sha256').update(BODY).digest('hex')

const scratch = () => fs.mkdtemp(path.join(os.tmpdir(), 'dls-engine-'))

async function exists(file) {
  try {
    await fs.stat(file)
    return true
  } catch {
    return false
  }
}

/**
 * 守规矩的 Range 服务器，记录每次请求的 Range，并可注入「第几次请求出故障」。
 * @param {object} [options]
 * @param {Buffer} [options.body]
 * @param {(attempt: number, req: any) => false | {status?: number, headers?: any, body?: Buffer} | 'ignore-range'} [options.fail]
 */
async function serve(options = {}) {
  const body = options.body ?? BODY
  const ranges = []
  let counter = 0
  const server = http.createServer((req, res) => {
    const range = req.headers.range ?? null
    counter += 1
    ranges.push(range)

    const fault = options.fail?.(counter, req)
    if (fault === 'ignore-range') {
      res.writeHead(200, { 'content-length': String(body.length) })
      res.end(req.method === 'HEAD' ? undefined : body)
      return
    }
    if (fault) {
      res.writeHead(fault.status ?? 500, fault.headers ?? {})
      res.end(fault.body ?? undefined)
      return
    }

    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(body.length), 'accept-ranges': 'bytes' })
      res.end()
      return
    }

    const matched = /^bytes=(\d+)-(\d+)$/.exec(range ?? '')
    if (!matched) {
      res.writeHead(200, { 'content-length': String(body.length) })
      res.end(body)
      return
    }
    const start = Number(matched[1])
    const end = Math.min(Number(matched[2]), body.length - 1)
    const slice = body.subarray(start, end + 1)
    res.writeHead(206, {
      'content-range': `bytes ${start}-${end}/${body.length}`,
      'content-length': String(slice.length),
    })
    res.end(slice)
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

function makeEngine(dir, overrides = {}) {
  return new Engine({ root: dir, concurrency: 4, log: () => {}, ...overrides })
}

// ------------------------------------------------------------------ 段数

test('decideCount 按段长反推，不是按文件大小分档', () => {
  assert.equal(decideCount(100, 8), 1, '比 1 MB 还小 → 1 段')
  assert.equal(decideCount(2 * 1024 * 1024, 8), 2)
  assert.equal(decideCount(4 * 1024 * 1024, 8), 4)
  assert.equal(decideCount(64 * 1024 * 1024, 8), 8, '受并发上限约束')
  assert.equal(decideCount(-1, 8), 1, '未知大小 → 1 段')
})

// ------------------------------------------------------------------ 正常路径

test('端到端：分段下载、拼接、成品字节完全正确', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const engine = makeEngine(dir)
    const result = await engine.run({
      jobKey: 'j1',
      urls: [srv.url],
      destPath: out,
      segmentCount: 4,
      expectSha256: BODY_SHA,
    })

    assert.equal(result.mode, 'segmented')
    assert.equal(result.bytes, 1000)
    assert.equal(result.total, 1000)
    assert.deepEqual(result.segments, [250, 250, 250, 250])
    assert.ok((await fs.readFile(out)).equals(BODY), '成品必须与源逐字节相同')
    assert.equal(await exists(`${out}.merging`), false, '不能留中间产物')

    // 四个段就是四个 Range 请求（加上头部探测）
    const getRanges = srv.ranges.filter((r) => r !== null)
    assert.equal(getRanges.length, 4, '每段一个 Range 请求')
    assert.ok(getRanges.every((r) => /^bytes=\d+-\d+$/.test(r)))
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('进度回调给出段级视图，不是只有一个总数', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  const seen = []
  try {
    const engine = makeEngine(dir)
    await engine.run({
      jobKey: 'j1',
      urls: [srv.url],
      destPath: out,
      segmentCount: 2,
      onProgress: (p) => seen.push(p),
    })
    assert.ok(seen.length >= 2)
    const last = seen[seen.length - 1]
    assert.equal(last.done, 1000)
    assert.equal(last.segments.length, 2, '每一段自己的进度都要能看到')
    assert.deepEqual(last.segments, [500, 500])
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------------------ 重试

test('单段失败一次后重试成功，最终成品仍然正确', async () => {
  let failed = false
  const srv = await serve({
    fail: (attempt) => {
      // 第 3 次请求（某个段的第一次取数）假装 500
      if (attempt === 3 && !failed) {
        failed = true
        return { status: 500 }
      }
      return false
    },
  })
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const result = await makeEngine(dir).run({
      jobKey: 'j1',
      urls: [srv.url],
      destPath: out,
      segmentCount: 2,
      expectSha256: BODY_SHA,
    })
    assert.equal(result.bytes, 1000)
    assert.ok((await fs.readFile(out)).equals(BODY))
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('某段一直失败 → segment-exhausted，不假装完成', async () => {
  // 只让 GET 失败，HEAD 保留 —— 否则探不到总长会走单流兜底，测的就不是分段耗尽了
  const srv = await serve({ fail: (attempt, req) => (req.method === 'HEAD' ? false : { status: 500 }) })
  const dir = await scratch()
  try {
    await assert.rejects(
      () =>
        makeEngine(dir, { segmentAttempts: 2 }).run({
          jobKey: 'j1',
          urls: [srv.url],
          destPath: path.join(dir, 'out.bin'),
          segmentCount: 2,
        }),
      (error) => error instanceof EngineError && error.code === 'segment-exhausted',
    )
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------------------ 续传

test('断点续传：只向服务器要剩下那部分，不从 0 重来', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    // 造一个「下了一半」的现场：段 0 满、段 1 一半、段 2/3 空
    const store = new PartStore(dir, 'j1')
    const set = SegmentSet.create(1000, 4)
    await store.prepare({ layout: set.layout, totalBytes: 1000, count: 4 })
    await fs.writeFile(store.partPath(0), BODY.subarray(0, 250))
    await fs.writeFile(store.partPath(1), BODY.subarray(250, 350))

    const engine = makeEngine(dir)
    const result = await engine.run({
      jobKey: 'j1',
      urls: [srv.url],
      destPath: out,
      segmentCount: 4,
      resume: { parts: [250, 100, 0, 0] },
      expectSha256: BODY_SHA,
    })

    assert.equal(result.resumed, true)
    assert.equal(result.bytes, 1000)
    assert.ok((await fs.readFile(out)).equals(BODY), '续传后的成品必须完整')

    // 段 1 应当从 350 开始要，而不是 250
    assert.ok(
      srv.ranges.includes('bytes=350-499'),
      `续传起点错了，实际请求：${srv.ranges.filter(Boolean).join(' | ')}`,
    )
    // 段 0 已经满了，绝不该再请求
    assert.equal(srv.ranges.includes('bytes=0-249'), false, '已完成的段不能再下一次')
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('布局变了（段数不同）→ 整份作废，从 0 重下', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const store = new PartStore(dir, 'j1')
    const old = SegmentSet.create(1000, 2) // 两段的老布局
    await store.prepare({ layout: old.layout, totalBytes: 1000, count: 2 })
    await fs.writeFile(store.partPath(0), BODY.subarray(0, 500))

    const result = await makeEngine(dir).run({
      jobKey: 'j1',
      urls: [srv.url],
      destPath: out,
      segmentCount: 4, // 现在要四段
      resume: { parts: [500, 0] },
    })

    assert.equal(result.resumed, false, '布局变了就不能算续传')
    assert.ok((await fs.readFile(out)).equals(BODY))
    assert.equal(await exists(store.partPath(0)), true, 'part 目录被重建了')
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('磁盘上的垃圾 part（长度超过段长）被丢弃并重下', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const store = new PartStore(dir, 'j1')
    const set = SegmentSet.create(1000, 4)
    await store.prepare({ layout: set.layout, totalBytes: 1000, count: 4 })
    // 第 2 段塞进 900 字节的垃圾（段长只有 250）
    await fs.writeFile(store.partPath(2), Buffer.alloc(900, 0x42))

    const result = await makeEngine(dir).run({
      jobKey: 'j1',
      urls: [srv.url],
      destPath: out,
      segmentCount: 4,
      expectSha256: BODY_SHA,
    })
    assert.equal(result.bytes, 1000)
    assert.ok((await fs.readFile(out)).equals(BODY), '垃圾不能污染成品')
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------------------ 校验

test('sha256 不匹配 → content-mismatch，且不把坏文件当成品交付', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    await assert.rejects(
      () =>
        makeEngine(dir).run({
          jobKey: 'j1',
          urls: [srv.url],
          destPath: out,
          segmentCount: 2,
          expectSha256: '0'.repeat(64),
        }),
      (error) => error instanceof EngineError && error.code === 'content-mismatch',
    )
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------------------ 服务器不守规矩

test('服务器无视 Range 回 200 且有已下数据 → 该段从 0 重来，成品仍正确', async () => {
  let ignored = false
  const srv = await serve({
    fail: (attempt) => {
      // 第一次 GET 就忽略 Range，逼第 0 段之后的行为走重来分支
      if (!ignored) {
        ignored = true
        return 'ignore-range'
      }
      return false
    },
  })
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const result = await makeEngine(dir).run({
      jobKey: 'j1',
      urls: [srv.url],
      destPath: out,
      segmentCount: 2,
      expectSha256: BODY_SHA,
    })
    assert.equal(result.bytes, 1000)
    assert.ok((await fs.readFile(out)).equals(BODY))
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('远端文件被换掉（总长变了）→ file-changed，绝不用旧段拼新文件', async () => {
  const srv = await serve({
    fail: (attempt, req) => {
      const range = req.headers.range ?? ''
      const matched = /^bytes=(\d+)-/.exec(range)
      if (!matched) return false
      const start = Number(matched[1])
      if (start === 0) return false // 第一段正常
      // 后面的段：服务器变成另一个更大的文件
      return {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${start + 9}/2000`, 'content-length': '10' },
        body: Buffer.alloc(10),
      }
    },
  })
  const dir = await scratch()
  try {
    await assert.rejects(
      () =>
        makeEngine(dir).run({
          jobKey: 'j1',
          urls: [srv.url],
          destPath: path.join(dir, 'out.bin'),
          segmentCount: 2,
        }),
      (error) => error instanceof EngineError && error.code === 'file-changed',
    )
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------------------ 单流兜底

test('拿不到总长 → 单流模式，成品仍然正确', async () => {
  const srv = await serve({
    fail: (attempt, req) => {
      // HEAD 不给长度；Range 请求也不给 Content-Range（当普通 GET 处理）
      if (req.method === 'HEAD') return { status: 200, headers: {} }
      return 'ignore-range'
    },
  })
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const result = await makeEngine(dir).run({
      jobKey: 'j1',
      urls: [srv.url],
      destPath: out,
      expectSha256: BODY_SHA,
    })
    assert.equal(result.mode, 'stream')
    assert.equal(result.total, -1)
    assert.ok((await fs.readFile(out)).equals(BODY))
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------- 2026-12-23 审查遗留（#7）

test('#7 H9：续传门没过时绝不先发 probed —— 新 validator 不会在旧分片作废前落盘', async () => {
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(BODY.length), etag: '"v2"', 'accept-ranges': 'bytes' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-length': String(BODY.length) })
    res.end(BODY)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/f.bin`
  const dir = await scratch()
  const events = []
  try {
    await assert.rejects(
      () =>
        makeEngine(dir).run({
          jobKey: 'j1',
          urls: [url],
          destPath: path.join(dir, 'out.bin'),
          segmentCount: 2,
          expected: { total: BODY.length, etag: '"v1"' },
          onEvent: (event) => events.push(event),
        }),
      (error) => error instanceof EngineError && error.code === 'file-changed',
    )
    assert.equal(
      events.some((event) => event.type === 'probed'),
      false,
      '续传门拒绝时不应把新的 (etag v2) validator 交给调用方落盘',
    )
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})

test('#7 M2：layout 与 part 就在盘上、但 job 还没写过 resume 账本 → 按磁盘长度续传，不从头重下', async () => {
  const srv = await serve()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const set = SegmentSet.create(BODY.length, 2)
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: set.layout, totalBytes: BODY.length, count: 2 })
    // 第一段下了 100 字节，第二段还没开始
    await fs.writeFile(store.partPath(0), BODY.subarray(0, 100))
    srv.ranges.length = 0

    const result = await makeEngine(dir).run({
      jobKey: 'j1',
      urls: [srv.url],
      destPath: out,
      segmentCount: 2,
      // 故意不给 resume —— 模拟「首次 checkpoint 之前崩掉」
    })

    const getRanges = srv.ranges.filter((r) => r !== null && r !== 'bytes=0-0')
    assert.equal(getRanges.length, 2, '只请求两段各自剩下的部分')
    assert.ok(
      getRanges.every((r) => !/(^|=)0-/.test(r) || r.startsWith(`bytes=${set.plan[1].start}-`)),
      `不能从头重下：${getRanges.join(' ')}`,
    )
    assert.equal(result.resumed, true)
    assert.ok((await fs.readFile(out)).equals(BODY))
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('#7 M3：显式 connections 大于 concurrency 时，worker 数要跟着上去', async () => {
  const body = Buffer.alloc(16_000, 0x42)
  let active = 0
  let peak = 0
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(body.length), 'accept-ranges': 'bytes' })
      res.end()
      return
    }
    const matched = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    if (!matched) {
      res.writeHead(200, { 'content-length': String(body.length) })
      res.end(body)
      return
    }
    active += 1
    peak = Math.max(peak, active)
    const start = Number(matched[1])
    const end = Math.min(Number(matched[2]), body.length - 1)
    const slice = body.subarray(start, end + 1)
    setTimeout(() => {
      active -= 1
      res.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${body.length}`,
        'content-length': String(slice.length),
      })
      res.end(slice)
    }, 40)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/f.bin`
  const dir = await scratch()
  try {
    const engine = new Engine({ root: dir, concurrency: 4, log: () => {} })
    await engine.run({
      jobKey: 'j1',
      urls: [url],
      destPath: path.join(dir, 'out.bin'),
      segmentCount: 16,
    })
    assert.ok(peak > 4, `concurrency=4 但显式要了 16 条 → 峰值并发应该 > 4，实际 ${peak}`)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
})
