// 续传门。问的是「这次的源头，和上次记下的，还是同一个文件吗」。
//
// 为什么必须有：DLS 给 aria2 的命令是无条件 continue=true，控制文件里也不绑 ETag。
// 远端把文件换成一个等长的新版本，续传就会把新文件的尾巴接在旧文件的头上 ——
// 长度对、内容错，不传 sha256 一个字节都发现不了。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine, normalizeEtag, probeSource, sameSource } from '../lib/engine/index.js'
import { SegmentSet } from '../lib/engine/segments.js'
import { Queue } from '../lib/queue.js'

const scratch = () => fs.mkdtemp(path.join(os.tmpdir(), 'dls-gate-'))

// ------------------------------------------------------------------ 归一化

test('normalizeEtag 只去弱校验前缀和引号，不动大小写', () => {
  // ETag 是区分大小写的不透明标识（RFC 9110）。统一小写会让 "Ab" 和 "aB"
  // 判成同一个版本 —— 等长换版时续传门会放行，把两版拼在一起。
  assert.equal(normalizeEtag('W/"ABC123"'), 'ABC123')
  assert.equal(normalizeEtag('"abc123"'), 'abc123')
  assert.equal(normalizeEtag('abc123'), 'abc123')
  assert.equal(normalizeEtag(undefined), '')
  assert.equal(normalizeEtag(''), '')
})

// ------------------------------------------------------------------ 判定

test('sameSource：长度变了就是换了', () => {
  const verdict = sameSource({ total: 100, etag: '"a"' }, { total: 200, etag: '"a"' })
  assert.equal(verdict.same, false)
  assert.match(verdict.reason, /length 100 -> 200/)
})

test('sameSource：等长但 ETag 变了，也是换了', () => {
  const verdict = sameSource({ total: 100, etag: '"a"' }, { total: 100, etag: '"b"' })
  assert.equal(verdict.same, false)
  assert.match(verdict.reason, /etag/)
})

test('sameSource：等长且 ETag 相同 → 同一个', () => {
  assert.equal(sameSource({ total: 100, etag: '"a"' }, { total: 100, etag: 'W/"a"' }).same, true)
})

test('sameSource：ETag 只有大小写不同 → 不是同一个（ETag 区分大小写）', () => {
  // 这两条以前会被判成同一个版本，续传就会把 "Ab" 的尾巴接在 "aB" 的头上。
  const verdict = sameSource({ total: 100, etag: '"Ab"' }, { total: 100, etag: '"aB"' })
  assert.equal(verdict.same, false)
  assert.match(verdict.reason, /etag/)
})

test('sameSource：只有 Last-Modified 能比的时候也认', () => {
  const before = { total: 100, lastModified: 'Wed, 21 Oct 2025 07:28:00 GMT' }
  const after = { total: 100, lastModified: 'Thu, 22 Oct 2025 07:28:00 GMT' }
  const verdict = sameSource(before, after)
  assert.equal(verdict.same, false)
  assert.match(verdict.reason, /last-modified/)
})

test('sameSource：少给一个头就放行 —— 镜像常常不吐 ETag，不该因此判死', () => {
  // 上次有 ETag，这次没有
  assert.equal(sameSource({ total: 100, etag: '"a"' }, { total: 100 }).same, true)
  // 上次没有，这次有
  assert.equal(sameSource({ total: 100 }, { total: 100, etag: '"a"' }).same, true)
})

test('sameSource：这次探不到长度（连不上）就不下结论', () => {
  assert.equal(sameSource({ total: 100, etag: '"a"' }, { total: -1 }).same, true)
})

test('sameSource：没有基线时一律放行', () => {
  assert.equal(sameSource(undefined, { total: 100, etag: '"a"' }).same, true)
})

// ------------------------------------------------------------------ 探测

test('probeSource 把长度和校验值一起带回来', async () => {
  const body = Buffer.alloc(1024, 0x41)
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      'content-length': String(body.length),
      etag: '"v1"',
      'last-modified': 'Wed, 21 Oct 2025 07:28:00 GMT',
    })
    res.end(req.method === 'HEAD' ? undefined : body)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const url = `http://127.0.0.1:${server.address().port}/f`
    const probe = await probeSource(url)
    assert.equal(probe.total, 1024)
    assert.equal(probe.etag, '"v1"')
    assert.equal(probe.lastModified, 'Wed, 21 Oct 2025 07:28:00 GMT')
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

// ------------------------------------------------------------------ 端到端

/** 一个可以中途换内容的服务器。 */
async function flipServer() {
  let version = 1
  const bodyOf = () => Buffer.alloc(64 * 1024, version === 1 ? 0x41 : 0x42)
  const server = http.createServer((req, res) => {
    const body = bodyOf()
    const headers = {
      'content-length': String(body.length),
      etag: `"v${version}"`,
      'accept-ranges': 'bytes',
    }
    if (req.method === 'HEAD') {
      res.writeHead(200, headers)
      res.end()
      return
    }
    const matched = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    if (matched) {
      const start = Number(matched[1])
      const end = Math.min(Number(matched[2]), body.length - 1)
      const slice = body.subarray(start, end + 1)
      res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${body.length}`, 'content-length': String(slice.length) })
      res.end(slice)
      return
    }
    res.writeHead(200, headers)
    res.end(body)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}/f`,
    flip: () => {
      version = 2
    },
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.()
        server.close(r)
      }),
  }
}

test('端到端：远端换了文件，续传被拦住并整份重下', async () => {
  const srv = await flipServer()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const engine = new Engine({ root: dir, concurrency: 2, log: () => {} })

    // 第一轮：拿到 v1 的校验值
    const first = await engine.run({ jobKey: 'g1', urls: [srv.url], destPath: out, segmentCount: 2 })
    assert.equal(first.validator.etag, '"v1"')
    assert.equal(first.validator.total, 64 * 1024)

    // 远端换成等长的新内容
    srv.flip()

    // 用旧校验值去跑：必须拒绝，而不是把新尾巴接在旧头上
    await assert.rejects(
      () =>
        engine.run({
          jobKey: 'g1',
          urls: [srv.url],
          destPath: path.join(dir, 'out2.bin'),
          segmentCount: 2,
          expected: first.validator,
        }),
      (error) => error.code === 'file-changed',
    )
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('端到端：队列遇到 file-changed 会清掉 part 从零重下，而不是失败', async () => {
  const srv = await flipServer()
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  const total = 64 * 1024
  const count = 2
  const set = SegmentSet.create(total, count)
  const partsDir = path.join(dir, '.dls-parts', 'j1')
  try {
    await fs.mkdir(partsDir, { recursive: true })
    await fs.writeFile(
      path.join(partsDir, 'layout.json'),
      JSON.stringify({ layout: set.layout, totalBytes: total, count }),
    )
    await fs.writeFile(path.join(partsDir, '0000.part'), Buffer.alloc(1024, 0x41))
    await fs.writeFile(path.join(partsDir, '0001.part'), Buffer.alloc(0))
    const engine = new Engine({ root: dir, concurrency: 2, log: () => {} })
    const table = new Map()
    // A resumable job from version 1: validator and old-version parts are
    // already persisted, exactly the state that makes the resume gate matter.
    table.set('j1', {
      id: 'J#1',
      seq: 1,
      ownerWorkspace: 'w',
      ownerSession: 's1',
      urls: [srv.url],
      destPath: out,
      state: 'paused',
      pauseReason: 'user',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      bytesTotal: total,
      bytesCheckpoint: 1024,
      attempts: 0,
      validator: { total, etag: '"v1"' },
      progress: { parts: [1024, 0] },
      connections: count,
    })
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
      engine,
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

    srv.flip()
    await queue.resume('J#1', { workspace: 'w', session: 's1' })
    const deadline = Date.now() + 20_000
    let view
    for (;;) {
      view = queue.get('J#1')
      if (['completed', 'failed', 'canceled'].includes(view.state) || Date.now() > deadline) break
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.equal(view.state, 'completed', JSON.stringify(view))
    // Version 1 started with 0x41 bytes. The result must be all 0x42: if the
    // queue only reported file-changed without dropping the old parts, the
    // second attempt would splice them with version 2 and finish corrupt.
    const delivered = await fs.readFile(out)
    assert.equal(delivered.length, total)
    assert.ok(delivered.equals(Buffer.alloc(total, 0x42)), 'the retry must download version 2 from zero')
    const record = table.get('j1')
    assert.equal(record.validator?.etag, '"v2"')
    assert.equal(record.attempts, 0, 'a changed remote is not counted as a failed attempt')

    await queue.close()
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
