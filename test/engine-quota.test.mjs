// 每 host 连接预算。这一层是给「服务器按 IP 限并发」准备的：
// 实测 Hetzner 对 8 条并发区间回了 6 个 429，OVH 回了 5 个。
//
// 所有涉及时间的用例都走假时钟（注入 now + sleep），不用真实 setTimeout：
// node --test 并行跑文件时，真实计时器会被 CPU 争抢拖出几十毫秒，
// 那种抖动会让这组用例时绿时红 —— flaky 比没有测试更坏。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine } from '../lib/engine/index.js'
import { HostQuota, hostOf } from '../lib/engine/quota.js'

/** 假时钟：sleep 直接把时间往前拨，不真的等。 */
function fakeClock() {
  let t = 1_000_000
  return {
    now: () => t,
    sleep: async (ms) => {
      t += ms
    },
    advance: (ms) => {
      t += ms
    },
  }
}

/** @param {object} [options] 覆盖默认值，时钟自动接上 */
function makeQuota(options = {}) {
  const clock = fakeClock()
  const quota = new HostQuota({ ...options, now: clock.now, sleep: clock.sleep })
  return { quota, clock }
}

/** 把所有槽占满。 */
async function fill(quota, host, n) {
  const releases = []
  for (let i = 0; i < n; i += 1) releases.push(await quota.acquire(host))
  return releases
}

/** 只让微任务与 promise 链跑完，不引入真实延时。 */
const flush = () => new Promise((r) => setImmediate(r))

test('hostOf 从 URL 取主机名，坏 URL 给空串', () => {
  assert.equal(hostOf('https://example.com/a.bin'), 'example.com')
  assert.equal(hostOf('http://127.0.0.1:8080/x'), '127.0.0.1')
  assert.equal(hostOf('not a url'), '')
})

test('同一 host 的并发被限制在上限内，多出来的会等待', async () => {
  const { quota } = makeQuota({ defaultLimit: 2, globalLimit: 10 })
  const releases = await fill(quota, 'a.test', 2)

  let thirdAcquired = false
  const pending = quota.acquire('a.test').then((release) => {
    thirdAcquired = true
    return release
  })

  await flush()
  assert.equal(thirdAcquired, false, '第三条必须等着')
  assert.equal(quota.snapshot().hosts.find((h) => h.host === 'a.test').inUse, 2)

  releases[0]()
  const third = await pending
  assert.equal(thirdAcquired, true, '释放一个之后第三条才能进')

  third()
  releases[1]()
})

test('不同 host 各有各的额度，互不阻塞', async () => {
  const { quota } = makeQuota({ defaultLimit: 1, globalLimit: 10 })
  const a = await quota.acquire('a.test')
  const b = await quota.acquire('b.test') // 额度是分 host 的，立刻拿到
  assert.equal(quota.snapshot().globalInUse, 2)
  a()
  b()
})

test('全局上限压住总和，即使每个 host 都还有余量', async () => {
  const { quota } = makeQuota({ defaultLimit: 5, globalLimit: 2 })
  const a = await quota.acquire('a.test')
  const b = await quota.acquire('b.test')

  let acquired = false
  const pending = quota.acquire('c.test').then((r) => {
    acquired = true
    return r
  })
  await flush()
  assert.equal(acquired, false, '全局只有 2 个槽，第三条得等')

  a()
  const c = await pending
  assert.equal(acquired, true)
  b()
  c()
})

test('被限流的 host 不会占着全局槽把别人饿死', async () => {
  const { quota } = makeQuota({ defaultLimit: 2, globalLimit: 2, cooldownMs: 50 })
  quota.onLimited('a.test')
  assert.equal(quota.limitOf('a.test'), 1)

  const held = await quota.acquire('a.test') // 占掉 a 唯一的槽
  const blockedByHost = quota.acquire('a.test') // 只能等 host，不能占全局
  await flush()

  const other = await quota.acquire('b.test')
  assert.ok(other, 'b.test 不该被 a.test 的排队者挡住')

  other()
  held()
  ;(await blockedByHost)()
})

test('429 折半，且一个冷静期内只折一次 —— 一次开满会连着来好几个 429', () => {
  const { quota } = makeQuota({ defaultLimit: 8, globalLimit: 32, cooldownMs: 1000 })
  assert.equal(quota.limitOf('x.test'), 8)

  quota.onLimited('x.test')
  assert.equal(quota.limitOf('x.test'), 4)

  quota.onLimited('x.test')
  quota.onLimited('x.test')
  assert.equal(quota.limitOf('x.test'), 4, '冷静期内的重复 429 不该继续折半')
})

test('折半不会低于 1', () => {
  const { quota, clock } = makeQuota({ defaultLimit: 8, cooldownMs: 10 })
  for (let i = 0; i < 10; i += 1) {
    quota.onLimited('y.test')
    clock.advance(15) // 让冷静期过去，允许下一次折半
  }
  assert.equal(quota.limitOf('y.test'), 1)
})

test('冷静期内不发请求 —— acquire 会把时间推满冷静期', async () => {
  const { quota, clock } = makeQuota({ defaultLimit: 4, cooldownMs: 120 })
  const before = clock.now()
  quota.onLimited('slow.test')

  const release = await quota.acquire('slow.test')
  assert.ok(clock.now() - before >= 120, `应当等满冷静期，实际推进 ${clock.now() - before}ms`)
  release()
})

test('Retry-After 覆盖默认冷静期', async () => {
  const { quota, clock } = makeQuota({ defaultLimit: 4, cooldownMs: 10 })
  const before = clock.now()
  quota.onLimited('r.test', 150)
  const release = await quota.acquire('r.test')
  assert.ok(clock.now() - before >= 150, '应当按服务器说的等')
  release()
})

test('成功之后逐步恢复：每过一个恢复窗口才加一格，不会一次加满', () => {
  const { quota, clock } = makeQuota({ defaultLimit: 4, cooldownMs: 10, recoverAfterMs: 40 })
  quota.onLimited('z.test')
  assert.equal(quota.limitOf('z.test'), 2)

  quota.onOk('z.test')
  assert.equal(quota.limitOf('z.test'), 2, '还没过恢复窗口，不该加')

  clock.advance(60)
  quota.onOk('z.test')
  assert.equal(quota.limitOf('z.test'), 3, '过窗口后加一格')

  quota.onOk('z.test')
  assert.equal(quota.limitOf('z.test'), 3, '同一个恢复窗口里只加一格')

  clock.advance(60)
  quota.onOk('z.test')
  assert.equal(quota.limitOf('z.test'), 4, '最多回到默认值')

  clock.advance(60)
  quota.onOk('z.test')
  assert.equal(quota.limitOf('z.test'), 4, '不能超过默认值')
})

test('排队中被 abort 会抛 AbortError，不留悬空 waiter', async () => {
  const { quota } = makeQuota({ defaultLimit: 1, globalLimit: 4 })
  const held = await quota.acquire('a.test')
  const controller = new AbortController()
  const pending = quota.acquire('a.test', { signal: controller.signal })
  await flush()
  controller.abort()
  await assert.rejects(() => pending, (error) => error.name === 'AbortError')
  held()
})

test('snapshot 只列有状况的 host，并给出 inUse 与冷静剩余', async () => {
  const { quota } = makeQuota({ defaultLimit: 4, globalLimit: 8, cooldownMs: 500 })
  const held = await quota.acquire('busy.test')
  quota.onLimited('bad.test')

  const snap = quota.snapshot()
  const busy = snap.hosts.find((h) => h.host === 'busy.test')
  const bad = snap.hosts.find((h) => h.host === 'bad.test')
  assert.ok(busy && busy.inUse === 1)
  assert.ok(bad && bad.limit === 2 && bad.coolingForMs > 0 && bad.saw429 === 1)
  assert.equal(snap.globalLimit, 8)
  held()
})

test('release 重复调用无副作用', async () => {
  const { quota } = makeQuota({ defaultLimit: 2, globalLimit: 4 })
  const release = await quota.acquire('a.test')
  release()
  release()
  release()
  assert.equal(quota.snapshot().globalInUse, 0)
})

test('显式请求能把 host 上限抬上去 —— 否则 connections 参数是假的', async () => {
  const { quota } = makeQuota({ defaultLimit: 8, globalLimit: 32 })
  assert.equal(quota.limitOf('a.test'), 8)

  quota.ensureLimit('a.test', 16)
  assert.equal(quota.limitOf('a.test'), 16, '请求 16 就该真开到 16')

  // 但不能突破全局上限
  quota.ensureLimit('a.test', 999)
  assert.equal(quota.limitOf('a.test'), 32, '不得超过 globalLimit')

  // 比现有上限小的时候不动它
  quota.ensureLimit('a.test', 4)
  assert.equal(quota.limitOf('a.test'), 32, '不会因为请求小而缩水')
})

test('显式请求覆盖 429 学到的档位（之后会重新学）', async () => {
  const { quota } = makeQuota({ defaultLimit: 8, globalLimit: 32, cooldownMs: 1000 })
  quota.onLimited('b.test')
  assert.equal(quota.limitOf('b.test'), 4)

  quota.ensureLimit('b.test', 12)
  assert.equal(quota.limitOf('b.test'), 12, '显式请求优先')

  // 再吃一个 429，重新降下来
  quota.onLimited('b.test')
  assert.equal(quota.limitOf('b.test'), 6)
})

test('端到端：connections 真要得到那么多段', async () => {
  const SIZE = 4 * 1024 * 1024
  const body = Buffer.alloc(SIZE, 0x5a)
  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(SIZE), 'accept-ranges': 'bytes' })
      res.end()
      return
    }
    const matched = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    const start = matched ? Number(matched[1]) : 0
    const end = matched ? Math.min(Number(matched[2]), SIZE - 1) : SIZE - 1
    const slice = body.subarray(start, end + 1)
    if (matched) {
      res.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${SIZE}`,
        'content-length': String(slice.length),
      })
    } else {
      res.writeHead(200, { 'content-length': String(SIZE) })
    }
    res.end(slice)
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-quota-conn-'))
  try {
    // 配额默认只给 8，但这次明确要 16
    const quota = new HostQuota({ defaultLimit: 8, globalLimit: 32 })
    const engine = new Engine({ root: dir, concurrency: 8, log: () => {}, quota })
    const result = await engine.run({
      jobKey: 'c16',
      urls: [`http://127.0.0.1:${server.address().port}/f.bin`],
      destPath: path.join(dir, 'out.bin'),
      segmentCount: 16,
    })
    assert.equal(result.segments.length, 16, '要 16 段就得建 16 段')
    assert.equal(result.bytes, SIZE)
    assert.equal(quota.limitOf('127.0.0.1'), 16, 'host 上限也应当被抬到 16')
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------------------ 端到端

test('端到端：服务器按并发回 429，引擎退档后仍然把文件下完', async () => {
  const SIZE = 2 * 1024 * 1024
  const body = Buffer.allocUnsafe(SIZE)
  for (let i = 0; i < SIZE; i += 1) body[i] = (i * 53) & 0xff
  const sha = createHash('sha256').update(body).digest('hex')

  const ALLOWED = 2
  let concurrent = 0
  let rejected = 0
  let peak = 0

  const server = http.createServer(async (req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(SIZE), 'accept-ranges': 'bytes' })
      res.end()
      return
    }
    concurrent += 1
    peak = Math.max(peak, concurrent)
    let accounted = false
    const done = () => {
      if (accounted) return
      accounted = true
      concurrent -= 1
    }
    res.on('close', done)
    res.on('finish', done)

    if (concurrent > ALLOWED) {
      rejected += 1
      res.writeHead(429, { 'retry-after': '0' })
      res.end()
      return
    }

    const matched = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    const start = matched ? Number(matched[1]) : 0
    const end = matched ? Math.min(Number(matched[2]), SIZE - 1) : SIZE - 1
    const slice = body.subarray(start, end + 1)
    if (matched) {
      res.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${SIZE}`,
        'content-length': String(slice.length),
      })
    } else {
      res.writeHead(200, { 'content-length': String(SIZE) })
    }
    // 分两段吐，中间留一点时间：全速返回的话请求压根不会重叠，也就测不到 429。
    const half = Math.ceil(slice.length / 2)
    res.write(slice.subarray(0, half))
    await new Promise((r) => setTimeout(r, 25))
    res.end(slice.subarray(half))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/f.bin`
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-quota-e2e-'))
  const out = path.join(dir, 'out.bin')

  try {
    // 这条用真实时间：它测的是引擎和真实服务器之间的交互，假时钟没意义。
    const quota = new HostQuota({ defaultLimit: 8, globalLimit: 32, cooldownMs: 120, recoverAfterMs: 5000 })
    const engine = new Engine({ root: dir, concurrency: 8, log: () => {}, quota })
    const result = await engine.run({
      jobKey: 'q1',
      urls: [url],
      destPath: out,
      segmentCount: 8,
      expectSha256: sha,
    })

    assert.equal(result.bytes, SIZE)
    assert.ok((await fs.readFile(out)).equals(body), '退档之后仍然必须下对')
    assert.ok(rejected > 0, '服务器应当拒绝过一些请求，否则这条用例没测到限流')

    const learned = quota.limitOf('127.0.0.1')
    assert.ok(learned < 8, `应当从 8 退档，实际 ${learned}`)
    assert.ok(peak < 8, `退档前的峰值 ${peak} 应当小于 8 —— 不然就是没退`)
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
