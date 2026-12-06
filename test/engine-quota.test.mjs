// 每 host 连接预算。这一层是给「服务器按 IP 限并发」准备的：
// 实测 Hetzner 对 8 条并发区间回了 6 个 429，OVH 回了 5 个。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine } from '../lib/engine/index.js'
import { HostQuota, hostOf } from '../lib/engine/quota.js'

/** 把所有槽占满，返回释放函数数组。 */
async function fill(quota, host, n) {
  const releases = []
  for (let i = 0; i < n; i += 1) releases.push(await quota.acquire(host))
  return releases
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms))

test('hostOf 从 URL 取主机名，坏 URL 给空串', () => {
  assert.equal(hostOf('https://example.com/a.bin'), 'example.com')
  assert.equal(hostOf('http://127.0.0.1:8080/x'), '127.0.0.1')
  assert.equal(hostOf('not a url'), '')
})

test('同一 host 的并发被限制在上限内，多出来的会等待', async () => {
  const quota = new HostQuota({ defaultLimit: 2, globalLimit: 10 })
  const releases = await fill(quota, 'a.test', 2)

  let thirdAcquired = false
  const pending = quota.acquire('a.test').then((release) => {
    thirdAcquired = true
    return release
  })

  await tick(20)
  assert.equal(thirdAcquired, false, '第三条必须等着')
  assert.equal(quota.snapshot().hosts.find((h) => h.host === 'a.test').inUse, 2)

  releases[0]()
  const third = await pending
  assert.equal(thirdAcquired, true, '释放一个之后第三条才能进')

  third()
  releases[1]()
})

test('不同 host 各有各的额度，互不阻塞', async () => {
  const quota = new HostQuota({ defaultLimit: 1, globalLimit: 10 })
  const a = await quota.acquire('a.test')
  const b = await quota.acquire('b.test') // 立刻就拿到，因为额度是分 host 的
  assert.equal(quota.snapshot().globalInUse, 2)
  a()
  b()
})

test('全局上限压住总和，即使每个 host 都还有余量', async () => {
  const quota = new HostQuota({ defaultLimit: 5, globalLimit: 2 })
  const a = await quota.acquire('a.test')
  const b = await quota.acquire('b.test')

  let acquired = false
  const pending = quota.acquire('c.test').then((r) => {
    acquired = true
    return r
  })
  await tick(20)
  assert.equal(acquired, false, '全局只有 2 个槽，第三条得等')

  a()
  const c = await pending
  assert.equal(acquired, true)
  b()
  c()
})

test('被限流的 host 不会占着全局槽把别人饿死', async () => {
  // 全局只有 2 个槽；a.test 额度被降到 1 且有一个请求在排队
  const quota = new HostQuota({ defaultLimit: 2, globalLimit: 2, cooldownMs: 50 })
  quota.onLimited('a.test')
  assert.equal(quota.limitOf('a.test'), 1)

  const waiter = quota.acquire('a.test') // 占掉 a 唯一的槽
  const blockedByHost = quota.acquire('a.test') // 只能等 host，不能占全局
  await tick(10)

  // 别的 host 应该还能拿到全局槽
  const other = await quota.acquire('b.test')
  assert.ok(other, 'b.test 不该被 a.test 的排队者挡住')

  other()
  ;(await waiter)()
  ;(await blockedByHost)()
})

test('429 折半，且一个冷静期内只折一次 —— 一次开满会连着来好几个 429', async () => {
  const quota = new HostQuota({ defaultLimit: 8, globalLimit: 32, cooldownMs: 1000 })
  assert.equal(quota.limitOf('x.test'), 8)

  quota.onLimited('x.test')
  assert.equal(quota.limitOf('x.test'), 4)

  // 同一个冷静期里的后续 429 不能再折，否则 8 会一路掉到 1
  quota.onLimited('x.test')
  quota.onLimited('x.test')
  assert.equal(quota.limitOf('x.test'), 4, '冷静期内的重复 429 不该继续折半')
})

test('折半不会低于 1', async () => {
  const quota = new HostQuota({ defaultLimit: 8, cooldownMs: 10 })
  for (let i = 0; i < 10; i += 1) {
    quota.onLimited('y.test')
    await tick(15) // 让冷静期过去，允许下一次折半
  }
  assert.equal(quota.limitOf('y.test'), 1)
})

test('冷静期内不发请求 —— acquire 会等', async () => {
  const quota = new HostQuota({ defaultLimit: 4, cooldownMs: 120 })
  quota.onLimited('slow.test')

  const started = Date.now()
  const release = await quota.acquire('slow.test')
  const waited = Date.now() - started
  assert.ok(waited >= 100, `应当等满冷静期，实际只等了 ${waited}ms`)
  release()
})

test('Retry-After 覆盖默认冷静期', async () => {
  const quota = new HostQuota({ defaultLimit: 4, cooldownMs: 10 })
  quota.onLimited('r.test', 150)
  const started = Date.now()
  const release = await quota.acquire('r.test')
  assert.ok(Date.now() - started >= 130, '应当按服务器说的等')
  release()
})

test('成功之后逐步恢复：每过一个恢复窗口才加一格，不会一次加满', async () => {
  const quota = new HostQuota({ defaultLimit: 4, cooldownMs: 10, recoverAfterMs: 40 })
  quota.onLimited('z.test')
  assert.equal(quota.limitOf('z.test'), 2)

  quota.onOk('z.test')
  assert.equal(quota.limitOf('z.test'), 2, '还没过恢复窗口，不该加')

  await tick(60)
  quota.onOk('z.test')
  assert.equal(quota.limitOf('z.test'), 3, '过窗口后加一格')

  // 加完一格会重置窗口：紧接着再成功一次不能又加一格
  quota.onOk('z.test')
  assert.equal(quota.limitOf('z.test'), 3, '同一个恢复窗口里只加一格')

  await tick(60)
  quota.onOk('z.test')
  assert.equal(quota.limitOf('z.test'), 4, '最多回到默认值')

  await tick(60)
  quota.onOk('z.test')
  assert.equal(quota.limitOf('z.test'), 4, '不能超过默认值')
})

test('排队中被 abort 会抛 AbortError，不留悬空 waiter', async () => {
  const quota = new HostQuota({ defaultLimit: 1, globalLimit: 4 })
  const held = await quota.acquire('a.test')
  const controller = new AbortController()
  const pending = quota.acquire('a.test', { signal: controller.signal })
  await tick(10)
  controller.abort()
  await assert.rejects(() => pending, (error) => error.name === 'AbortError')
  held()
})

test('snapshot 只列有状况的 host，并给出 inUse 与冷静剩余', async () => {
  const quota = new HostQuota({ defaultLimit: 4, globalLimit: 8, cooldownMs: 500 })
  // 一个干净的 host：占着槽，要列出来
  const held = await quota.acquire('busy.test')
  // 一个被限流的 host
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
  const quota = new HostQuota({ defaultLimit: 2, globalLimit: 4 })
  const release = await quota.acquire('a.test')
  release()
  release()
  release()
  assert.equal(quota.snapshot().globalInUse, 0)
})

// ------------------------------------------------------------------ 端到端

test('端到端：服务器按并发回 429，引擎退档后仍然把文件下完', async () => {
  const SIZE = 2 * 1024 * 1024
  const body = Buffer.allocUnsafe(SIZE)
  for (let i = 0; i < SIZE; i += 1) body[i] = (i * 53) & 0xff
  const sha = createHash('sha256').update(body).digest('hex')

  const ALLOWED = 2 // 这条「host」只接受 2 条并发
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
    // close 和 finish 都会触发，只减一次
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

    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    const start = range ? Number(range[1]) : 0
    const end = range ? Math.min(Number(range[2]), SIZE - 1) : SIZE - 1
    const slice = body.subarray(start, end + 1)
    if (range) {
      res.writeHead(206, {
        'content-range': `bytes ${start}-${end}/${SIZE}`,
        'content-length': String(slice.length),
      })
    } else {
      res.writeHead(200, { 'content-length': String(SIZE) })
    }
    // 分两段吐，中间留一点时间：全速返回的话请求压根不会重叠，
    // 这条用例就测不到并发，也就测不到 429。
    const half = Math.ceil(slice.length / 2)
    res.write(slice.subarray(0, half))
    await new Promise((resolve) => setTimeout(resolve, 25))
    res.end(slice.subarray(half))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/f.bin`
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-quota-e2e-'))
  const out = path.join(dir, 'out.bin')

  try {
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

    // 一开始确实撞了限流（说明这组用例真的在测东西）
    assert.ok(rejected > 0, '服务器应当拒绝过一些请求，否则这条用例没测到限流')
    // 学到上限：从 8 退下来了
    const learned = quota.limitOf('127.0.0.1')
    assert.ok(learned < 8, `应当从 8 退档，实际 ${learned}`)
    // 退档之后不该继续开满：峰值并发要明显低于 8
    assert.ok(peak < 8, `退档前的峰值 ${peak} 应当小于 8 —— 不然就是没退`)

    // 结局是对的，过程是收敛的：没有被重试烧穿
    assert.ok(result.segments.every((n, i) => n === Math.floor(SIZE / 8) || n === SIZE - Math.floor(SIZE / 8) * 7))
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    await fs.rm(dir, { recursive: true, force: true })
  }
})
