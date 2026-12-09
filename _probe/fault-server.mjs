// 故障注入服务器：一种「坏法」一个开关，用来手动验证下载器的状态机。
//
// 公共测试端点（httpbin / httpbingo / httpstat.us）只能测「我发的请求对不对」；
// 它们不会故意「声明 1000 却只给 100」，也不会「连上之后不说话」——
// 而这些正是下载器最容易出错的地方。
//
// 用法：
//   node fault-server.mjs --mode ok            --size 1048576 --port 18080
//   node fault-server.mjs --mode ignore-range  ...
//   node fault-server.mjs --mode short-range   ...
//   node fault-server.mjs --mode truncate      ...
//   node fault-server.mjs --mode stall         ...
//   node fault-server.mjs --mode flip-etag     ...
//   node fault-server.mjs --mode flip-content  --flip-every 3
//   node fault-server.mjs --mode 429-retry-after
//   node fault-server.mjs --mode compress-gzip
//   node fault-server.mjs --mode loop-redirect
//
// 启动后它会打印一条可直接下载的 URL。每个请求都打一行日志（方法、Range、回什么），
// 方便对照「服务器做了什么 / 客户端该做什么」。
import http from 'node:http'
import { gzipSync } from 'node:zlib'

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  const next = index >= 0 ? process.argv[index + 1] : undefined
  return next && !next.startsWith('--') ? next : fallback
}

const MODE = arg('mode', 'ok')
const SIZE = Number(arg('size', 1024 * 1024))
const PORT = Number(arg('port', 18080))
const FLIP_EVERY = Number(arg('flip-every', 3))
// 每块之间延迟多少毫秒。用来把「传输途中换版」这种时序真的造出来 ——
// 没有它，回环上几毫秒就下完了，翻转永远落在窗口之外。
const SLOW_MS = Number(arg('slow', 0))
const CHUNK = 64 * 1024

/** 内容由 seed 决定：同一个 seed 出同一份字节，换 seed 就是「另一个版本」。 */
function body(seed) {
  const buf = Buffer.alloc(SIZE)
  for (let i = 0; i < SIZE; i += 1) buf[i] = (i * 31 + seed * 17) & 0xff
  return buf
}

let seed = 1
let etagCounter = 0
let requestCount = 0
const startedAt = Date.now()

// flip-content：每隔 flipEvery 秒换一个版本，长度不变
const currentSeed = () => (MODE === 'flip-content' ? 1 + Math.floor((Date.now() - startedAt) / (FLIP_EVERY * 1000)) : seed)

const log = (...parts) => console.log(`  [${new Date().toISOString().slice(11, 19)}] ${parts.join(' ')}`)

const server = http.createServer((req, res) => {
  requestCount += 1
  const range = req.headers.range ?? '-'
  const enc = req.headers['accept-encoding'] ?? '-'
  const data = body(currentSeed())

  // 每次请求换 ETag
  if (MODE === 'flip-etag') etagCounter += 1
  const etagSeed = MODE === 'flip-etag' ? etagCounter : currentSeed()
  const etag = `"v${etagSeed}"`

  const reply = (status, headers, payload) => {
    log(`${req.method} range=${range} enc=${enc} -> ${status} ${payload ? payload.length : 0}B etag=${etag}`)
    res.writeHead(status, { etag, ...headers })
    if (req.method === 'HEAD') res.end()
    else res.end(payload)
  }

  if (MODE === 'loop-redirect') {
    reply(302, { location: '/' })
    return
  }

  if (MODE === '429-retry-after') {
    // 前 4 次限流，之后放行 —— 用来观察退档与恢复
    if (requestCount <= 4) {
      reply(429, { 'retry-after': '2' })
      return
    }
  }

  const common = { 'accept-ranges': 'bytes' }

  if (MODE === 'ignore-range' || !range || range === '-') {
    if (MODE === 'compress-gzip') {
      const gz = gzipSync(data)
      reply(200, { ...common, 'content-length': String(gz.length), 'content-encoding': 'gzip' }, gz)
      return
    }
    reply(200, { ...common, 'content-length': String(data.length) }, data)
    return
  }

  const matched = /^bytes=(\d+)-(\d*)$/.exec(range)
  if (!matched) {
    reply(200, { ...common, 'content-length': String(data.length) }, data)
    return
  }
  let start = Number(matched[1])
  let end = matched[2] ? Math.min(Number(matched[2]), SIZE - 1) : SIZE - 1

  if (MODE === 'short-range') {
    // 合法地少给：声明区间只有请求的 1/8
    const want = end - start + 1
    const give = Math.max(1, Math.floor(want / 8))
    end = Math.min(end, start + give - 1)
  }

  if (start >= SIZE) {
    reply(416, { 'content-range': `bytes */${SIZE}` })
    return
  }

  const slice = data.subarray(start, end + 1)

  if (MODE === 'truncate') {
    // 声明整段，实际只发一半就断
    log(`${req.method} range=${range} -> 206 声明 ${slice.length}B，实际发一半后断开（truncate）`)
    res.writeHead(206, {
      etag,
      ...common,
      'content-range': `bytes ${start}-${end}/${SIZE}`,
      'content-length': String(slice.length),
    })
    res.write(slice.subarray(0, Math.floor(slice.length / 2)))
    setTimeout(() => res.destroy(), 50)
    return
  }

  if (MODE === 'stall') {
    // 发一小段，然后挂着不说话 —— 测读超时和取消
    log(`${req.method} range=${range} -> 206 发 16KB 后挂住（stall）`)
    res.writeHead(206, {
      etag,
      ...common,
      'content-range': `bytes ${start}-${end}/${SIZE}`,
      'content-length': String(slice.length),
    })
    res.write(slice.subarray(0, Math.min(16 * 1024, slice.length)))
    return
  }

  if (SLOW_MS > 0) {
    // 每块之间睡一下。没有这个，回环上几毫秒就下完了，
    // 「传输途中换版」这种时序根本落不进窗口里。
    log(`${req.method} range=${range} -> 206 慢速 ${SLOW_MS}ms/${CHUNK}B`)
    res.writeHead(206, {
      etag,
      ...common,
      'content-range': `bytes ${start}-${end}/${SIZE}`,
      'content-length': String(slice.length),
    })
    let at = 0
    const pump = () => {
      if (at >= slice.length) {
        res.end()
        return
      }
      res.write(slice.subarray(at, at + CHUNK))
      at += CHUNK
      setTimeout(pump, SLOW_MS)
    }
    pump()
    return
  }

  reply(206, { ...common, 'content-range': `bytes ${start}-${end}/${SIZE}`, 'content-length': String(slice.length) }, slice)
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`\n  模式      ${MODE}`)
  console.log(`  大小      ${SIZE} 字节`)
  console.log(`  URL       http://127.0.0.1:${PORT}/file.bin`)
  if (MODE === 'flip-content') console.log(`  换版      每 ${FLIP_EVERY} 秒换一份等长内容`)
  console.log('  日志      每个请求一行；Ctrl+C 退出\n')
})
