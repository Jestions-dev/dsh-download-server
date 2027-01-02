// per-job 代理，以及它带来的开流器选择。
//
// 走不走代理决定用哪个 HTTP 实现，这不是「快一点慢一点」的细节：
// 实测（2026-12-06，寝室 500M，中科大镜像）
//
//   直连 node:https   14.8 MB/s（和 curl 齐平）
//   走代理 undici      4.2 MB/s（TLS 上被钉死）
//
// 所以下国内镜像时用 'off' 不只是省一跳，是把快的那条路拿回来。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { openViaNode, openViaUndici, pickOpener } from '../lib/engine/open.js'
import { resolveJobProxy } from '../lib/proxy.js'
import { Queue } from '../lib/queue.js'

// ------------------------------------------------------------------ 解析

test('任务级 off / 显式 url / auto 三态', () => {
  const config = { proxy: 'http://config:7890' }
  const env = {}

  assert.deepEqual(resolveJobProxy('off', config, env), { url: '', source: 'job:off' })
  assert.deepEqual(resolveJobProxy('http://job:1234', config, env), {
    url: 'http://job:1234',
    source: 'job:explicit',
  })
  // auto / 空 / 不传 → 跟配置
  assert.equal(resolveJobProxy('auto', config, env).url, 'http://config:7890')
  assert.equal(resolveJobProxy('', config, env).url, 'http://config:7890')
  assert.equal(resolveJobProxy(undefined, config, env).url, 'http://config:7890')
})

test('没有配置时 auto 退到环境变量，off 仍然直连', () => {
  const env = { HTTPS_PROXY: 'http://env:8888' }
  assert.equal(resolveJobProxy('auto', {}, env).url, 'http://env:8888')
  assert.equal(resolveJobProxy('off', {}, env).url, '', 'off 不受环境变量影响')
})

test('省略协议的任务级代理会补成 http://', () => {
  assert.equal(resolveJobProxy('127.0.0.1:7890', {}, {}).url, 'http://127.0.0.1:7890')
})

// ------------------------------------------------------------------ 开流器

test('有代理用 undici，没有代理用 node —— 这就是「快路子 / 慢路子」的分叉', () => {
  assert.equal(pickOpener({}), openViaNode, '没有 dispatcher 时必须是 node 实现')
  assert.equal(pickOpener({ dispatcher: {} }), openViaUndici, '有 dispatcher 时必须走 undici')
  assert.equal(pickOpener(), openViaNode)
})

test('node 开流器能真的读到字节，并带上默认 User-Agent', async () => {
  const http = await import('node:http')
  let seenUa
  const server = http.createServer((req, res) => {
    seenUa = req.headers['user-agent']
    res.writeHead(200, { 'content-length': '5' })
    res.end('hello')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  try {
    const response = await openViaNode({ url: `http://127.0.0.1:${server.address().port}/f` })
    const chunks = []
    for await (const chunk of response.body) chunks.push(Buffer.from(chunk))
    assert.equal(Buffer.concat(chunks).toString(), 'hello')
    // 默认 UA 不是礼貌问题：中科大镜像对没有 UA 的请求直接 403
    assert.match(seenUa ?? '', /^DLS\//)
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

// ------------------------------------------------------------------ 队列

function domain() {
  const table = new Map()
  return {
    table: () => ({
      entries: () => table.entries(),
      keys: () => table.keys(),
      get: (k) => table.get(k),
      put: async (k, v) => void table.set(k, v),
      delete: async (k) => void table.delete(k),
    }),
    global: { _v: { nextSeq: 1 }, get() { return this._v }, async set(v) { this._v = v } },
  }
}

/** 一个只记录「拿到的是哪个开流器」的引擎替身。 */
function fakeEngine(seen) {
  return {
    async run(job) {
      seen.push({ open: job.open, dispatcher: job.dispatcher })
      return { bytes: 1, total: 1, resumed: false, segments: [1], mode: 'segmented', sources: [] }
    },
    quota: { snapshot: () => ({ globalInUse: 0, globalLimit: 32, hosts: [] }) },
  }
}

function makeQueue({ config = {}, env = {}, seen }) {
  return new Queue({
    domain: domain(),
    transport: { mirrorReports: new Map(), async verifiedUrls(u) { return u }, async transfer() { return { bytes: 1, total: 1 } } },
    engine: fakeEngine(seen),
    config: { maxConcurrentJobs: 1, connectionsPerJob: 2, speedLimitKbps: 0, checkpointSeconds: 0.01, autoResumeOnHostRestart: false, ...config },
    log: () => {},
    env,
  })
}

async function runJob(queue, spec) {
  await queue.recover()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-proxy-job-'))
  try {
    const job = await queue.enqueue({ urls: ['https://example.test/f'], destPath: path.join(dir, 'f.bin'), ...spec }, { workspace: 'w', session: 's1' })
    const deadline = Date.now() + 15000
    for (;;) {
      const view = queue.get(job.id)
      if (['completed', 'failed', 'canceled'].includes(view.state) || Date.now() > deadline) return view
      await new Promise((r) => setTimeout(r, 20))
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}

test('任务说 off，就算配了代理也不建 dispatcher —— 走 node 的快路子', async () => {
  const seen = []
  const queue = makeQueue({ seen, config: { proxy: 'http://127.0.0.1:65532' } })
  try {
    const view = await runJob(queue, { proxy: 'off' })
    assert.equal(view.state, 'completed')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].dispatcher, undefined, 'off 不该有 dispatcher')
    assert.equal(seen[0].open, openViaNode, 'off 应当用 node 实现')
    assert.equal(queue.dispatchers.size, 0, '不该为 off 建连接池')
  } finally {
    await queue.close()
  }
})

test('任务给了代理 url，就为它建 dispatcher 并走 undici', async () => {
  const seen = []
  const queue = makeQueue({ seen })
  try {
    const view = await runJob(queue, { proxy: 'http://127.0.0.1:65532' })
    assert.equal(view.state, 'completed')
    assert.ok(seen[0].dispatcher, '应当有 dispatcher')
    assert.equal(seen[0].open, openViaUndici)
    assert.equal(queue.dispatchers.size, 1)
  } finally {
    await queue.close()
  }
})

test('任务不指定时跟随配置', async () => {
  const seen = []
  const queue = makeQueue({ seen, config: { proxy: 'http://127.0.0.1:65532' } })
  try {
    await runJob(queue, {})
    assert.ok(seen[0].dispatcher, 'auto 应当跟配置走代理')
  } finally {
    await queue.close()
  }
})

test('同一个代理地址只建一个 dispatcher（不为每个任务各持一池）', async () => {
  const seen = []
  const queue = makeQueue({ seen })
  try {
    await runJob(queue, { proxy: 'http://127.0.0.1:65532' })
    await runJob(queue, { proxy: 'http://127.0.0.1:65532' })
    assert.equal(queue.dispatchers.size, 1)
  } finally {
    await queue.close()
  }
})
