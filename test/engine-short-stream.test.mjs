// 单流模式的截断防护（2026-12-09 审查发现）。
//
// 走单流的前提是「探测拿不到总长」。那种情况下如果第一次 GET 只返回一段
// （`206 bytes 0-99/1000`），旧代码会直接改名交付一个 100 字节的「完整文件」——
// 静默截断，踩的是这个项目第一条红线。
//
// 现在的规矩：一旦响应里出现总长，就按 Range 补齐；补不齐就报错，绝不改名。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine } from '../lib/engine/index.js'

const SIZE = 1000
const BODY = Buffer.alloc(SIZE, 0x5a)
const FIRST = 100 // 第一次只给 100 字节

/** HEAD 永远 405（逼出单流），GET 先给一小段，再按 Range 给剩下的。 */
async function partialServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(405)
      res.end()
      return
    }
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    // 探测会先 HEAD、再试 `bytes=0-0`。两个都拒掉，total 才会是 -1，
    // 引擎才真的走单流（否则它会分段，测的就不是这条路径了）。
    // 注意单流自己的 Range 是 `bytes=0-<很大>`，不能一起拒。
    if (range && range[1] === '0' && range[2] === '0') {
      res.writeHead(405)
      res.end()
      return
    }
    const start = range ? Number(range[1]) : 0
    if (start === 0) {
      // 第一次只给前 FIRST 个字节，但声明整长
      res.writeHead(206, {
        'content-range': `bytes 0-${FIRST - 1}/${SIZE}`,
        'content-length': String(FIRST),
      })
      res.end(BODY.subarray(0, FIRST))
      return
    }
    const slice = BODY.subarray(start)
    res.writeHead(206, {
      'content-range': `bytes ${start}-${SIZE - 1}/${SIZE}`,
      'content-length': String(slice.length),
    })
    res.end(slice)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}/f.bin`,
    close: async () => {
      server.closeAllConnections?.()
      await new Promise((r) => server.close(r))
    },
  }
}

test('单流第一次只拿到一段时，按 Range 补齐整份文件', async () => {
  const srv = await partialServer()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-short-'))
  const dest = path.join(dir, 'f.bin')
  try {
    const engine = new Engine({ root: dir, concurrency: 2, log: () => {} })
    const result = await engine.run({ jobKey: 'k', urls: [srv.url], destPath: dest, segmentCount: 2 })

    const written = await fs.readFile(dest)
    assert.equal(written.length, SIZE, '最终文件必须是完整长度')
    assert.equal(result.bytes, SIZE)
    // 内容也要对：前 100 由第一轮写，剩下由 Range 补
    assert.ok(written.equals(BODY), '补出来的内容必须和原件一致')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    await srv.close()
  }
})

test('服务器一直不给余下的字节时报错，不交付截断文件', async () => {
  let servedPartial = false
  const seenRanges = []
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(405)
      res.end()
      return
    }
    const range = req.headers.range ?? ''
    seenRanges.push(range)
    if (range === 'bytes=0-0') {
      // Keep the probe's total unknown without rejecting it, so the engine
      // really takes the single-stream path.
      res.writeHead(200, { 'content-length': '0' })
      res.end()
      return
    }
    if (range.startsWith('bytes=0-') && !servedPartial) {
      // The first single-stream request reaches the body and receives a short
      // 206. Earlier this test destroyed it before any bytes were written, so
      // it could not catch a truncated response being published.
      servedPartial = true
      res.writeHead(206, {
        'content-range': `bytes 0-${FIRST - 1}/${SIZE}`,
        'content-length': String(FIRST),
      })
      res.end(BODY.subarray(0, FIRST))
      return
    }
    // Every follow-up asking for the rest is cut off before it can deliver.
    res.destroy()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}/f.bin`

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-short2-'))
  const dest = path.join(dir, 'f.bin')
  try {
    const engine = new Engine({ root: dir, concurrency: 2, log: () => {} })
    await assert.rejects(
      () => engine.run({ jobKey: 'k', urls: [url], destPath: dest, segmentCount: 2 }),
      (error) => /short-stream|stream failed/i.test(String(error.message)) || error.code === 'stream-failed',
    )
    assert.equal(servedPartial, true, 'the first single-stream response must deliver bytes to the engine')
    assert.ok(
      seenRanges.some((range) => range.startsWith(`bytes=${FIRST}-`)),
      `the engine must request the remainder after the short response: ${seenRanges.join(', ')}`,
    )
    // 目标文件不该出现（.part 会被清掉）
    await assert.rejects(() => fs.readFile(dest), /ENOENT/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

// ------------------------------------------------------- 2026-12-23 审查遗留（#7）

test('#7 H13：单流兜底遇到摘要不符要原样上抛 content-mismatch，不能包成 stream-failed', async () => {
  const srv = await partialServer()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-short3-'))
  const dest = path.join(dir, 'f.bin')
  try {
    const engine = new Engine({ root: dir, concurrency: 2, log: () => {} })
    await assert.rejects(
      () =>
        engine.run({
          jobKey: 'k',
          urls: [srv.url],
          destPath: dest,
          segmentCount: 2,
          expectSha256: '0'.repeat(64),
        }),
      (error) => error?.code === 'content-mismatch',
    )
    await assert.rejects(() => fs.readFile(dest), /ENOENT/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    await srv.close()
  }
})

test('#7 M1：单流兜底也要走 HostQuota（acquire → release → onOk）', async () => {
  const srv = await partialServer()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-short4-'))
  const calls = []
  const quota = {
    acquire: async (host) => {
      calls.push(`acquire:${host}`)
      return () => calls.push(`release:${host}`)
    },
    ensureLimit: () => {},
    onOk: (host) => calls.push(`ok:${host}`),
    onLimited: (host) => calls.push(`limited:${host}`),
  }
  try {
    const engine = new Engine({ root: dir, concurrency: 2, log: () => {}, quota })
    await engine.run({ jobKey: 'k', urls: [srv.url], destPath: path.join(dir, 'f.bin') })
    const host = new URL(srv.url).hostname
    assert.ok(calls.includes(`acquire:${host}`), 'before the single-stream transfer')
    assert.ok(calls.includes(`release:${host}`), 'after it')
    assert.ok(calls.includes(`ok:${host}`), 'success is reported back to the quota')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    await srv.close()
  }
})
