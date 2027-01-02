// 崩塌即重连。
//
// 实测（research/笔记-代理与并发实测.md）：代理用约 1.2 GB / 17.5 分钟后塌到 3%，
// 停滞窗口是 0 —— 读超时永远不触发。断开重连之后能接着下。
//
// 这里的考点不是「能不能发现变慢」（那是 fetcher 的测试），而是
// **重连不该算失败**：一个两小时的代理下载塌七八次是常态，
// 如果每次都烧掉一次 segmentAttempts，第四次崩塌就会让整个作业失败。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine } from '../lib/engine/index.js'

const SIZE = 4 * 1024 * 1024
const BODY = Buffer.allocUnsafe(SIZE)
for (let i = 0; i < SIZE; i += 1) BODY[i] = (i * 11) & 0xff

const scratch = () => fs.mkdtemp(path.join(os.tmpdir(), 'dls-reconnect-'))

/** 快窗口参数：一次崩塌只要 100ms 就能判出来。 */
const FAST_LIMITS = {
  idleTimeoutMs: 5000,
  windowMs: 100,
  warmupMs: 0,
  collapseRatio: 0.2,
  collapseWindows: 1,
  degradeMs: 600_000,
  tickMs: 20,
}

/**
 * 第一个请求（start=0）先猛吐再塌掉；之后任何从中间开始的请求都全速。
 * 这样第一次连接必然崩塌，重连之后必然成功。
 */
async function collapseOnceServer() {
  let requests = 0
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(SIZE), 'accept-ranges': 'bytes' })
      res.end()
      return
    }
    requests += 1
    const matched = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '')
    const start = matched ? Number(matched[1]) : 0
    const end = matched && matched[2] ? Math.min(Number(matched[2]), SIZE - 1) : SIZE - 1
    const slice = BODY.subarray(start, end + 1)
    res.writeHead(206, {
      'content-range': `bytes ${start}-${end}/${SIZE}`,
      'content-length': String(slice.length),
    })

    if (start > 0) {
      // 重连之后：全速
      res.end(slice)
      return
    }

    // 第一次：先给一大口把基线拉起来，然后每 50ms 一个字节 —— 不沉默，只是塌了
    res.write(slice.subarray(0, 65536))
    let sent = 65536
    const trickle = setInterval(() => {
      if (res.writableEnded || sent >= slice.length) return
      res.write(slice.subarray(sent, sent + 1))
      sent += 1
    }, 50)
    res.on('close', () => clearInterval(trickle))
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return {
    url: `http://127.0.0.1:${server.address().port}/f.bin`,
    get requests() {
      return requests
    },
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.()
        server.close(r)
      }),
  }
}

test('崩塌之后重连，作业照样下完 —— 而且重连不烧重试次数', async () => {
  const srv = await collapseOnceServer()
  const dir = await scratch()
  const events = []
  try {
    const engine = new Engine({
      root: dir,
      concurrency: 1,
      // 只允许失败一次：如果崩塌被算成失败，第二次崩塌就会让作业失败。
      segmentAttempts: 1,
      log: () => {},
      limits: FAST_LIMITS,
    })
    const result = await engine.run({
      jobKey: 'r1',
      urls: [srv.url],
      destPath: path.join(dir, 'out.bin'),
      segmentCount: 1,
      onEvent: (event) => events.push(event),
    })

    assert.equal(result.bytes, SIZE, '整份都要下完')
    assert.ok((await fs.readFile(path.join(dir, 'out.bin'))).equals(BODY), '内容要逐字节正确')

    const reconnects = events.filter((e) => e.type === 'segment-reconnect')
    assert.ok(reconnects.length >= 1, `应当至少发生一次崩塌重连，实际事件：${events.map((e) => e.type)}`)
    assert.equal(reconnects[0].code, 'collapsed')
    assert.ok(srv.requests >= 2, '应当开了不止一个请求（重连 = 新连接）')

    // 重连不计入失败
    const errors = events.filter((e) => e.type === 'segment-error')
    assert.equal(errors.length, 0, `崩塌不该被记成 segment-error，实际：${JSON.stringify(errors)}`)
  } finally {
    await srv.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('重连有上限：线路一直不恢复时作业会失败，而不是永远挂着', async () => {
  // 每次请求都只给 1 字节 —— 基线上不去，也就判不出崩塌；
  // 用一个永远塌的服务器太绕，直接测上限更容易：让 fetchImpl 每次都抛 collapsed。
  const dir = await scratch()
  try {
    let calls = 0
    const engine = new Engine({
      root: dir,
      concurrency: 1,
      segmentAttempts: 3,
      maxReconnects: 2,
      log: () => {},
      fetchImpl: async () => {
        calls += 1
        const error = new Error('rate collapsed to 3% of baseline')
        error.code = 'collapsed'
        throw error
      },
    })
    await assert.rejects(
      () =>
        engine.run({
          jobKey: 'r2',
          urls: ['http://example.test/f.bin'],
          destPath: path.join(dir, 'out.bin'),
          segmentCount: 1,
          totalBytes: 1024,
        }),
      (error) => error.code === 'segment-exhausted',
    )
    assert.ok(calls <= 4, `maxReconnects=2 时不该无限重连，实际尝试 ${calls} 次`)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
