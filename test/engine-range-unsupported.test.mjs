// ⑩ 服务器永久无视 Range 时的降级（2026-12-09 审查发现）。
//
// 以前：非首段的请求回 200 → `range-ignored` → 清掉当前 part 继续重试同一段，
// 失败次数烧光之后任务失败。可这个源明明能整份 GET 下来。
//
// 现在：连续两次 `range-ignored` 就升级成任务级降级 —— 停掉分段、
// 清掉布局、整文件单流一次。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine } from '../lib/engine/index.js'

const BODY = Buffer.alloc(8192)
for (let i = 0; i < BODY.length; i += 1) BODY[i] = i % 251

/** HEAD 老实报长度（所以会选分段），GET 一律回 200 整份 —— 完全不认 Range。 */
async function noRangeServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(BODY.length) })
      res.end()
      return
    }
    res.writeHead(200, { 'content-length': String(BODY.length) })
    res.end(BODY)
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

test('⑩ 源永远回 200 时降级成整文件单流，而不是把任务判死', async () => {
  const srv = await noRangeServer()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-norange-'))
  const dest = path.join(dir, 'f.bin')
  const events = []
  try {
    const engine = new Engine({ root: dir, concurrency: 2, log: () => {} })
    const result = await engine.run({
      jobKey: 'norange',
      urls: [srv.url],
      destPath: dest,
      totalBytes: BODY.length,
      segmentCount: 2,
      onEvent: (event) => events.push(event),
    })

    assert.equal(result.mode, 'stream', '应当降级成单流')
    assert.equal(result.bytes, BODY.length)
    const written = await fs.readFile(dest)
    assert.equal(written.length, BODY.length, '整份文件必须完整')
    assert.ok(written.equals(BODY), '内容必须和原件一致')
    assert.ok(
      events.some((e) => e.type === 'range-unsupported'),
      `应当发出 range-unsupported 事件，实际：${events.map((e) => e.type).join(',')}`,
    )
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    await srv.close()
  }
})
