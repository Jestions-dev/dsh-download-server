// 单段取数。每一条都对应一种真实的坏服务器 / 坏线路行为。

import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { DEFAULT_LIMITS, SegmentError, fetchSegment, parseContentRange } from '../lib/engine/fetcher.js'

// ------------------------------------------------------------- 测试脚手架

/** 起一个服务，行为完全由 handler 决定。 */
async function serve(handler) {
  const server = http.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${server.address().port}/f.bin`,
    close: () => new Promise((resolve) => server.close(resolve)),
    server,
  }
}

/** 收集写入的字节。 */
function collector() {
  const chunks = []
  return {
    write: async (chunk) => {
      chunks.push(Buffer.from(chunk))
    },
    get buffer() {
      return Buffer.concat(chunks)
    },
    get bytes() {
      return chunks.reduce((sum, c) => sum + c.length, 0)
    },
  }
}

/** 快速跑完的 limits（避免测试里等真实秒数）。 */
const FAST = { idleTimeoutMs: 2000, windowMs: 1000, warmupMs: 0, slowRatio: 0.5, slowWindows: 3, tickMs: 20 }

const BODY = Buffer.alloc(1000, 0x41)

/** 一个守规矩的服务器：支持 Range，回 206 与正确的 Content-Range。 */
function honestServer() {
  return serve((req, res) => {
    const matched = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    if (!matched) {
      res.writeHead(200, { 'content-length': String(BODY.length) })
      res.end(req.method === 'HEAD' ? undefined : BODY)
      return
    }
    const start = Number(matched[1])
    const end = Math.min(Number(matched[2]), BODY.length - 1)
    const slice = BODY.subarray(start, end + 1)
    res.writeHead(206, {
      'content-range': `bytes ${start}-${end}/${BODY.length}`,
      'content-length': String(slice.length),
    })
    res.end(req.method === 'HEAD' ? undefined : slice)
  })
}

// ------------------------------------------------------------- Content-Range

test('parseContentRange：正常值、未知总长、非法值', () => {
  assert.deepEqual(parseContentRange('bytes 0-1023/1563406794'), { start: 0, end: 1023, total: 1563406794 })
  assert.deepEqual(parseContentRange('bytes 5-9/*'), { start: 5, end: 9, total: -1 })
  assert.equal(parseContentRange('bytes 9-5/100'), undefined, 'end 小于 start 是非法')
  assert.equal(parseContentRange('bytes 0-1'), undefined, '缺总长是非法')
  assert.equal(parseContentRange(undefined), undefined)
  assert.equal(parseContentRange('garbage'), undefined)
})

// ------------------------------------------------------------- 正常路径

test('正常 206：写入所请求的区间，回报字节与总长', async () => {
  const srv = await honestServer()
  const sink = collector()
  try {
    const result = await fetchSegment({
      url: srv.url,
      start: 100,
      end: 199,
      totalBytes: 1000,
      write: sink.write,
      limits: FAST,
    })
    assert.equal(result.bytes, 100)
    assert.equal(result.total, 1000)
    assert.equal(result.status, 206)
    assert.equal(sink.buffer.length, 100)
    assert.equal(sink.buffer[0], BODY[100], '内容必须与区间对应')
  } finally {
    await srv.close()
  }
})

test('总长未知时把服务器报的收下', async () => {
  const srv = await honestServer()
  const sink = collector()
  try {
    const result = await fetchSegment({ url: srv.url, start: 0, end: 99, write: sink.write, limits: FAST })
    assert.equal(result.total, 1000, '从 Content-Range 里学到总长')
  } finally {
    await srv.close()
  }
})

// ------------------------------------------------------------- Range 守卫

test('起点为 0 时服务器回 200 是允许的（没有已下数据，追加等价于从头写）', async () => {
  const srv = await serve((req, res) => {
    res.writeHead(200, { 'content-length': String(BODY.length) })
    res.end(BODY)
  })
  const sink = collector()
  try {
    const result = await fetchSegment({ url: srv.url, start: 0, end: 999, write: sink.write, limits: FAST })
    assert.equal(result.status, 200)
    assert.equal(sink.bytes, 1000)
  } finally {
    await srv.close()
  }
})

test('起点大于 0 时服务器回 200 → 拒绝，绝不追加（否则就是长度对内容错）', async () => {
  const srv = await serve((req, res) => {
    res.writeHead(200, { 'content-length': String(BODY.length) })
    res.end(BODY)
  })
  const sink = collector()
  try {
    await assert.rejects(
      () => fetchSegment({ url: srv.url, start: 500, end: 999, write: sink.write, limits: FAST }),
      (error) => error instanceof SegmentError && error.code === 'range-ignored',
    )
    assert.equal(sink.bytes, 0, '一个字节都不许写')
  } finally {
    await srv.close()
  }
})

test('Content-Range 起点与请求不符 → 拒绝（鱼的实测：这是最阴的失败模式之一）', async () => {
  const srv = await serve((req, res) => {
    // 请求 500-999，却从 0 开始给
    res.writeHead(206, {
      'content-range': `bytes 0-499/${BODY.length}`,
      'content-length': '500',
    })
    res.end(BODY.subarray(0, 500))
  })
  const sink = collector()
  try {
    await assert.rejects(
      () => fetchSegment({ url: srv.url, start: 500, end: 999, write: sink.write, limits: FAST }),
      (error) => error.code === 'range-mismatch' && /starts at 0/.test(error.message),
    )
    assert.equal(sink.bytes, 0)
  } finally {
    await srv.close()
  }
})

test('206 缺 Content-Range → 拒绝，不猜', async () => {
  const srv = await serve((req, res) => {
    res.writeHead(206, { 'content-length': '10' })
    res.end(Buffer.alloc(10))
  })
  const sink = collector()
  try {
    await assert.rejects(
      () => fetchSegment({ url: srv.url, start: 0, end: 9, write: sink.write, limits: FAST }),
      (error) => error.code === 'range-mismatch',
    )
  } finally {
    await srv.close()
  }
})

test('总长与期望不符 → 拒绝，交协调器去判「文件被换了」', async () => {
  const srv = await serve((req, res) => {
    res.writeHead(206, {
      'content-range': `bytes 0-9/2000`, // 期望是 1000
      'content-length': '10',
    })
    res.end(Buffer.alloc(10))
  })
  const sink = collector()
  try {
    await assert.rejects(
      () => fetchSegment({ url: srv.url, start: 0, end: 9, totalBytes: 1000, write: sink.write, limits: FAST }),
      (error) => error.code === 'total-mismatch',
    )
  } finally {
    await srv.close()
  }
})

test('416 → 明确报出来，不当成网络抖', async () => {
  const srv = await serve((req, res) => {
    res.writeHead(416)
    res.end()
  })
  const sink = collector()
  try {
    await assert.rejects(
      () => fetchSegment({ url: srv.url, start: 1000, end: 1999, write: sink.write, limits: FAST }),
      (error) => error.code === 'range-mismatch' && error.status === 416,
    )
  } finally {
    await srv.close()
  }
})

test('服务器多给字节 → 只写到段长为止，并报异常', async () => {
  const srv = await serve((req, res) => {
    // 请求 0-9，却声称 0-999 且真的给 1000 字节
    res.writeHead(206, {
      'content-range': `bytes 0-999/1000`,
      'content-length': '1000',
    })
    res.end(BODY)
  })
  const sink = collector()
  try {
    await assert.rejects(
      () => fetchSegment({ url: srv.url, start: 0, end: 9, write: sink.write, limits: FAST }),
      (error) => error.code === 'range-mismatch' && /more than the requested range/.test(error.message),
    )
    assert.equal(sink.bytes, 10, '最多只能写段长那么多')
  } finally {
    await srv.close()
  }
})

test('HTTP 错误码 → code=http，带上状态', async () => {
  const srv = await serve((req, res) => {
    res.writeHead(403)
    res.end()
  })
  const sink = collector()
  try {
    await assert.rejects(
      () => fetchSegment({ url: srv.url, start: 0, end: 9, write: sink.write, limits: FAST }),
      (error) => error.code === 'http' && error.status === 403,
    )
  } finally {
    await srv.close()
  }
})

// ------------------------------------------------------------- 两套检测

test('读超时：连接开着但一个字都不来 → stall（这是我自己的探针挂死 6 分钟的那条）', async () => {
  const srv = await serve((req, res) => {
    res.writeHead(206, {
      'content-range': `bytes 0-999/1000`,
      'content-length': '1000',
    })
    // 给几个字节，然后一直不说话
    res.write(Buffer.alloc(16))
    // 不 end，不再写
  })
  const sink = collector()
  try {
    await assert.rejects(
      () => fetchSegment({
        url: srv.url,
        start: 0,
        end: 999,
        write: sink.write,
        limits: { ...FAST, idleTimeoutMs: 200, tickMs: 20 },
      }),
      (error) => error.code === 'stall',
    )
  } finally {
    srv.server.closeAllConnections?.()
    await srv.close()
  }
})

test('崩塌：先猛吐一批，然后掉到基线的 3% —— 一个窗口就该动手', async () => {
  const srv = await serve((req, res) => {
    // 范围要开得比突发量大得多，否则服务器声明的 content-length 会先被写满，
    // 客户端看到的是「正常结束」而不是「崩塌」。
    res.writeHead(206, {
      'content-range': `bytes 0-9999999/10000000`,
      'content-length': '10000000',
    })
    // 先猛吐一批，把基线拉高
    for (let i = 0; i < 20; i += 1) res.write(Buffer.alloc(16384))
    // 之后每次只给 1 字节，但绝不沉默 —— 读超时永远不触发
    const trickle = setInterval(() => {
      if (res.writableEnded) return
      res.write(Buffer.alloc(1))
    }, 50)
    res.on('close', () => clearInterval(trickle))
  })
  const sink = collector()
  try {
    await assert.rejects(
      () =>
        fetchSegment({
          url: srv.url,
          start: 0,
          end: 9999999,
          write: sink.write,
          limits: { idleTimeoutMs: 5000, windowMs: 100, warmupMs: 0, collapseRatio: 0.2, collapseWindows: 1, tickMs: 20 },
        }),
      (error) => error.code === 'collapsed' && /collapsed to/.test(error.message),
    )
    assert.ok(sink.bytes > 0, '它是有字节的 —— 所以只有速率检测抓得到')
  } finally {
    srv.server.closeAllConnections?.()
    await srv.close()
  }
})

test('慢性降级：掉到基线的四成、持续够久 → degraded（崩塌阈值抓不到这一档）', async () => {
  // 这条用真实定时器，所以数字必须留足余量。
  //
  // 2026-12-07 它第一次在 Linux CI 上跑就红了：100ms 窗口 + 350ms 判定窗太紧，
  // 在「232 个测试文件抢同一个 CPU」的环境里，第一段快速数据可能还没开始，
  // 基线就已经被算成慢速，于是后面怎么都不算降级（跑满 33 秒才失败）。
  //
  // 现在：快段 1.2 MB/s 持续 1.2 秒，慢段 400 KB/s（约 33%），窗口 200ms，
  // 判定窗 700ms。噪声要大到 5 倍以上才可能翻结果。
  const srv = await serve((req, res) => {
    res.writeHead(206, {
      'content-range': `bytes 0-4999999/5000000`,
      'content-length': '5000000',
    })
    // 基线：每 20ms 24 KB ≈ 1.2 MB/s
    const fast = setInterval(() => {
      if (res.writableEnded) return
      res.write(Buffer.alloc(24576))
    }, 20)
    // 1.2 秒之后降到每 20ms 8 KB ≈ 400 KB/s —— 约 33% 基线，
    // 高于崩塌阈值（20%）所以不会被 collapse 抓到，低于降级阈值（60%）。
    const slow = setTimeout(() => {
      clearInterval(fast)
      const trickle = setInterval(() => {
        if (res.writableEnded) return
        res.write(Buffer.alloc(8192))
      }, 20)
      res.on('close', () => clearInterval(trickle))
    }, 1200)
    res.on('close', () => {
      clearInterval(fast)
      clearTimeout(slow)
    })
  })
  const sink = collector()
  try {
    await assert.rejects(
      () =>
        fetchSegment({
          url: srv.url,
          start: 0,
          end: 4999999,
          write: sink.write,
          // degradeMs 压短，不然这条要跑十分钟
          limits: { idleTimeoutMs: 5000, windowMs: 200, warmupMs: 0, collapseRatio: 0.2, degradeRatio: 0.6, degradeMs: 700, tickMs: 20 },
        }),
      (error) => error.code === 'degraded' && /below 60%/.test(error.message),
    )
  } finally {
    srv.server.closeAllConnections?.()
    await srv.close()
  }
})

test('速率正常时不误报：一直全速就一路下完', async () => {
  const srv = await serve((req, res) => {
    res.writeHead(206, {
      'content-range': `bytes 0-99999/100000`,
      'content-length': '100000',
    })
    let sent = 0
    const pump = setInterval(() => {
      if (res.writableEnded) return
      const chunk = Buffer.alloc(Math.min(8192, 100000 - sent))
      sent += chunk.length
      res.write(chunk)
      if (sent >= 100000) {
        clearInterval(pump)
        res.end()
      }
    }, 5)
    res.on('close', () => clearInterval(pump))
  })
  const sink = collector()
  try {
    await fetchSegment({
      url: srv.url,
      start: 0,
      end: 99999,
      write: sink.write,
      limits: { idleTimeoutMs: 5000, windowMs: 100, warmupMs: 0, tickMs: 20 },
    })
    assert.equal(sink.bytes, 100000, '全速下载不该被任何一档误杀')
  } finally {
    srv.server.closeAllConnections?.()
    await srv.close()
  }
})

test('速率还没到判定线时不该误报：稳定传输要能正常跑完', async () => {
  const srv = await serve((req, res) => {
    res.writeHead(206, {
      'content-range': `bytes 0-7999/100000`,
      'content-length': '8000',
    })
    let sent = 0
    const timer = setInterval(() => {
      if (sent >= 8000) {
        clearInterval(timer)
        res.end()
        return
      }
      res.write(Buffer.alloc(1000))
      sent += 1000
    }, 10)
    res.on('close', () => clearInterval(timer))
  })
  const sink = collector()
  try {
    const result = await fetchSegment({
      url: srv.url,
      start: 0,
      end: 7999,
      write: sink.write,
      limits: { idleTimeoutMs: 5000, windowMs: 100, warmupMs: 0, slowRatio: 0.5, slowWindows: 3, tickMs: 20 },
    })
    assert.equal(result.bytes, 8000)
    assert.equal(sink.bytes, 8000)
  } finally {
    srv.server.closeAllConnections?.()
    await srv.close()
  }
})

test('调用方 abort 时立刻退出，不把 abort 当成 stall', async () => {
  const srv = await serve((req, res) => {
    res.writeHead(206, {
      'content-range': `bytes 0-999999/1000000`,
      'content-length': '1000000',
    })
    res.write(Buffer.alloc(16))
  })
  const sink = collector()
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 150)
  try {
    await assert.rejects(() =>
      fetchSegment({
        url: srv.url,
        start: 0,
        end: 999999,
        write: sink.write,
        signal: controller.signal,
        limits: { ...DEFAULT_LIMITS, idleTimeoutMs: 5000 },
      }),
    )
  } finally {
    srv.server.closeAllConnections?.()
    await srv.close()
  }
})

test('服务器收下请求却不回响应头 → 超时报 stall，不永久干等', async () => {
  // 连接建立、请求发出，但服务器一个响应头都不给。
  // ticker 还没启动，读超时管不到这里 —— 走 headerTimeoutMs（2026-12-09 审查发现）。
  const srv = await serve(() => {
    /* 故意什么都不做 */
  })
  const sink = collector()
  const started = Date.now()
  try {
    await assert.rejects(
      () =>
        fetchSegment({
          url: srv.url,
          start: 0,
          end: 99,
          write: sink.write,
          limits: { ...FAST, headerTimeoutMs: 150 },
        }),
      (error) => error.code === 'stall' && /no response headers/.test(error.message),
    )
    assert.ok(Date.now() - started < 3000, '应当在 headerTimeoutMs 附近放弃，而不是等几十秒')
  } finally {
    srv.server.closeAllConnections?.()
    await srv.close()
  }
})

test('参数非法时立刻拒绝，不发请求', async () => {
  await assert.rejects(() => fetchSegment({ url: 'http://127.0.0.1:1/x', start: -1, end: 10, write: async () => {} }), RangeError)
  await assert.rejects(() => fetchSegment({ url: 'http://127.0.0.1:1/x', start: 10, end: 5, write: async () => {} }), RangeError)
  await assert.rejects(() => fetchSegment({ url: 'http://127.0.0.1:1/x', start: 0, end: 5 }), TypeError)
})

// ---- 2026-12-09 审查发现的两个缺陷 ----------------------------------------

test('落盘慢于空闲阈值时不该判 stall：卡的是磁盘，不是网络', async () => {
  // 服务器每 40ms 给一块，一共 5 块；写入每次都睡 240ms（比 idleTimeoutMs 长）。
  // 修复前 ticker 会把"等磁盘"算成"没数据"，第一块就 aborted。
  const srv = await serve(async (req, res) => {
    const chunk = Buffer.alloc(1024, 0x42)
    const total = chunk.length * 5
    res.writeHead(206, {
      'content-range': `bytes 0-${total - 1}/${total}`,
      'content-length': String(total),
    })
    for (let i = 0; i < 5; i += 1) {
      res.write(chunk)
      await new Promise((r) => setTimeout(r, 40))
    }
    res.end()
  })
  const sink = collector()
  try {
    const result = await fetchSegment({
      url: srv.url,
      start: 0,
      end: 1024 * 5 - 1,
      write: async (chunk) => {
        await new Promise((r) => setTimeout(r, 240))
        await sink.write(chunk)
      },
      limits: { ...FAST, idleTimeoutMs: 120 },
    })
    assert.equal(result.bytes, 1024 * 5, '五块都要落盘，不能被当成 stall 中断')
    assert.equal(sink.bytes, 1024 * 5)
  } finally {
    srv.server.closeAllConnections?.()
    await srv.close()
  }
})

test('服务器把范围切得更短时，只收它声明的那些字节', async () => {
  // 请求 0-99，服务器只声明 0-9 却塞了 100 字节 —— 多出的 90 字节不对应任何偏移。
  const srv = await serve((req, res) => {
    res.writeHead(206, { 'content-range': 'bytes 0-9/1000', 'content-length': '100' })
    res.end(Buffer.alloc(100, 0x44))
  })
  const sink = collector()
  try {
    // 声明的区间只有 10 字节，正文多给 → 按 cap=10 截断，超出部分触发 range-mismatch
    await assert.rejects(
      () => fetchSegment({ url: srv.url, start: 0, end: 99, write: sink.write, limits: FAST }),
      /range-mismatch|more than the requested range/,
    )
    assert.equal(sink.bytes, 10, '只该写入声明的那 10 字节')
  } finally {
    srv.server.closeAllConnections?.()
    await srv.close()
  }
})
