// 交付门（2026-12-09，按审查建议）。
//
// 以前 sha256 校验在 `store.merge()` rename **之后**：摘要不符时坏文件已经
// 躺在最终路径上了。单流那条更糟 —— 它在校验之前就 return。
//
// 现在的规矩：先写暂存 → 校验 → 才发布。摘要不符时 destPath 必须不存在。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine } from '../lib/engine/index.js'

const SIZE = 2048
const BODY = Buffer.alloc(SIZE, 0x21)
const WRONG = 'a'.repeat(64)
const RIGHT = createHash('sha256').update(BODY).digest('hex')

test('有摘要且校验通过 → verified: true；没有摘要 → verified: false', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-gate0-'))
  try {
    const makeEngine = () =>
      new Engine({
        root: dir,
        concurrency: 1,
        log: () => {},
        fetchImpl: async ({ start, end, write }) => {
          const slice = BODY.subarray(start, end + 1)
          await write(slice)
          return { bytes: slice.length, total: SIZE, status: 206 }
        },
      })

    const verified = await makeEngine().run({
      jobKey: 'ok',
      urls: ['http://example.invalid/f.bin'],
      destPath: path.join(dir, 'a.bin'),
      totalBytes: SIZE,
      segmentCount: 1,
      expectSha256: RIGHT,
    })
    assert.equal(verified.verified, true, '有可信摘要并校验通过，必须标记为 verified')

    const unverified = await makeEngine().run({
      jobKey: 'no-sha',
      urls: ['http://example.invalid/f.bin'],
      destPath: path.join(dir, 'b.bin'),
      totalBytes: SIZE,
      segmentCount: 1,
    })
    assert.equal(unverified.verified, false, '没有摘要就只能算「传输完成」，不能冒充已验证')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('分段路径：摘要不符时最终路径不出现文件', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-gate1-'))
  const dest = path.join(dir, 'f.bin')
  try {
    const engine = new Engine({
      root: dir,
      concurrency: 1,
      log: () => {},
      // 假 fetcher：老老实实把字节写进去，内容故意不是摘要对应的那份
      fetchImpl: async ({ start, end, write }) => {
        const slice = BODY.subarray(start, end + 1)
        await write(slice)
        return { bytes: slice.length, total: SIZE, status: 206 }
      },
    })

    await assert.rejects(
      () =>
        engine.run({
          jobKey: 'gate1',
          urls: ['http://example.invalid/f.bin'],
          destPath: dest,
          totalBytes: SIZE,
          segmentCount: 1,
          expectSha256: WRONG,
        }),
      (error) => error.code === 'content-mismatch',
    )

    await assert.rejects(() => fs.readFile(dest), /ENOENT/, '摘要不符时不能发布成品')
    // 暂存也不该留着
    await assert.rejects(() => fs.readFile(`${dest}.merging`), /ENOENT/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('单流路径：摘要不符时同样不发布', async () => {
  // HEAD 与 bytes=0-0 都 405 → 探测拿不到总长 → 单流
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(405)
      res.end()
      return
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    if (range && range[1] === '0' && range[2] === '0') {
      res.writeHead(405)
      res.end()
      return
    }
    const start = range ? Number(range[1]) : 0
    const slice = BODY.subarray(start)
    res.writeHead(200, { 'content-length': String(slice.length) })
    res.end(slice)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}/f.bin`

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-gate2-'))
  const dest = path.join(dir, 'f.bin')
  try {
    const engine = new Engine({ root: dir, concurrency: 2, log: () => {} })
    await assert.rejects(
      () =>
        engine.run({
          jobKey: 'gate2',
          urls: [url],
          destPath: dest,
          segmentCount: 2,
          expectSha256: WRONG,
        }),
      (error) => /content-mismatch|stream failed/i.test(String(error.message)) || error.code === 'content-mismatch',
    )
    await assert.rejects(() => fs.readFile(dest), /ENOENT/, '单流摘要不符时也不能发布')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})
