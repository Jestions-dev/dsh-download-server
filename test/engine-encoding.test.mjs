// 压缩与字节区间不兼容。
//
// 实测 raw.githubusercontent.com：
//
//   HEAD + accept-encoding: gzip   → Content-Length: 222528, Content-Encoding: gzip
//   HEAD + accept-encoding: identity → Content-Length: 956452
//   GET  + Range + gzip            → Content-Range: bytes 0-99/222528
//
// 分母变了，说明 Range 的偏移落在**压缩流**上。按偏移取回来顺序拼接，
// 得到的是一个 .bin 文件名的 gzip 正文 —— 长度对、内容错，正是「静默损坏」。
// Node 的 fetch 默认就发 `accept-encoding: gzip, deflate`，所以必须显式压掉。

import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { SegmentError, fetchSegment } from '../lib/engine/fetcher.js'

const BODY = Buffer.alloc(1000, 0x41)
const FAST = { idleTimeoutMs: 2000, windowMs: 1000, warmupMs: 0, slowRatio: 0.5, slowWindows: 3, tickMs: 20 }

async function serve(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}/f.bin`,
    close: () => new Promise((resolve) => server.close(resolve)),
    server,
  }
}

function collector() {
  const chunks = []
  return {
    write: async (chunk) => void chunks.push(Buffer.from(chunk)),
    get bytes() {
      return chunks.reduce((sum, c) => sum + c.length, 0)
    },
  }
}

test('取段时必须要求 identity —— 不能接受压缩正文', async () => {
  let seen
  const srv = await serve((req, res) => {
    seen = req.headers['accept-encoding']
    const matched = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    const start = Number(matched[1])
    const end = Math.min(Number(matched[2]), BODY.length - 1)
    const slice = BODY.subarray(start, end + 1)
    res.writeHead(206, {
      'content-range': `bytes ${start}-${end}/${BODY.length}`,
      'content-length': String(slice.length),
    })
    res.end(slice)
  })
  try {
    const sink = collector()
    await fetchSegment({ url: srv.url, start: 0, end: 99, totalBytes: BODY.length, write: sink.write, limits: FAST })
    // undici 会把它自己的值拼上去（实测得到 "identity, identity"），所以别断言相等，
    // 断言真正要紧的事：请求里没有压缩算法。
    assert.ok(seen, '应当带 accept-encoding')
    assert.doesNotMatch(seen, /gzip|deflate|br/i, `请求不该接受压缩，实际发了：${seen}`)
    assert.equal(sink.bytes, 100)
  } finally {
    await srv.close()
  }
})

test('服务器硬压缩时拒绝，而不是把压缩字节当正文写下去', async () => {
  const gz = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00])
  const srv = await serve((req, res) => {
    res.writeHead(206, {
      'content-range': `bytes 0-7/${gz.length}`,
      'content-length': String(gz.length),
      'content-encoding': 'gzip',
    })
    res.end(gz)
  })
  try {
    const sink = collector()
    await assert.rejects(
      () => fetchSegment({ url: srv.url, start: 0, end: 7, totalBytes: gz.length, write: sink.write, limits: FAST }),
      (error) => {
        assert.ok(error instanceof SegmentError)
        assert.equal(error.code, 'content-encoding')
        return true
      },
    )
    assert.equal(sink.bytes, 0, '一个字节都不该写进去')
  } finally {
    await srv.close()
  }
})

test('自定义请求头不会覆盖掉 identity', async () => {
  let seen
  const srv = await serve((req, res) => {
    seen = req.headers['accept-encoding']
    res.writeHead(206, {
      'content-range': `bytes 0-9/${BODY.length}`,
      'content-length': '10',
    })
    res.end(BODY.subarray(0, 10))
  })
  try {
    const sink = collector()
    await fetchSegment({
      url: srv.url,
      start: 0,
      end: 9,
      totalBytes: BODY.length,
      // 调用方可能自己带了个 accept-encoding，但我们不能用它
      headers: { 'accept-encoding': 'gzip' },
      write: sink.write,
      limits: FAST,
    })
    assert.ok(seen && !/gzip|deflate|br/i.test(seen), `调用方传的 gzip 不能生效，实际发了：${seen}`)
  } finally {
    await srv.close()
  }
})
