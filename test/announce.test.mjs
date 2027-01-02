// 系统提示里那一节。
//
// 为什么这条要测：它是「agent 到底知不知道有 DLS」的唯一常驻渠道。
// 2026-12-07 的对照实验里，没被告诉的 agent 用 curl 手写 Range 分段，3.15 GB 跑了
// 14 分 41 秒（3.75 MB/s）；同一台机器上 DLS 只要 47.9 秒（68.9 MB/s）。
//
// 这一节每轮请求都会重新组装，所以两件事要守住：
//   ① 没任务时只有一句话（成本低）
//   ② 有任务时自动带上实时进度（agent 不用轮询）

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { registerAnnouncement } from '../lib/index.js'
import { Queue } from '../lib/queue.js'

/** 抓 section 注册、effect、disposer。 */
function fakeCtx({ withService = true } = {}) {
  const captured = { section: undefined, effects: [] }
  const prompt = {
    getSectionOrder: () => 40,
    section: (definition) => {
      captured.section = definition
      captured.disposeCalls = 0
      return () => {
        captured.disposeCalls += 1
      }
    },
  }
  return {
    captured,
    ctx: {
      inject(services, callback) {
        if (withService) callback({ systemPrompt: prompt })
      },
      effect(factory) {
        captured.effects.push(factory())
      },
    },
  }
}

test('登记的 section 有一句常驻提示，名字和顺序都对', () => {
  const { ctx, captured } = fakeCtx()
  registerAnnouncement(ctx, { liveSummary: () => '' }, () => {})
  assert.ok(captured.section, '应当注册了一节')
  assert.equal(captured.section.name, 'dls')
  // 这个数字是硬编码的，不是 getSectionOrder 查出来的 ——
  // 那张表是封闭的 keyof 联合，传未知名字会返回 undefined，
  // 然后 section() 抛 "order must be a finite number"（2026-12-07 真的踩过）。
  assert.equal(Number.isFinite(captured.section.order), true, 'order 必须是有限数字')
  assert.equal(captured.section.order, 3200)
  assert.equal(captured.section.interpolate, false, '正文里有反引号，不能被插值')

  const text = captured.section.text()
  assert.match(text, /download_enqueue/)
  assert.match(text, /first for any size/i)
  assert.match(text, /small files and single-connection/i)
  assert.match(text, /Do not pre-probe/i)
  assert.match(text, /yields when the user sends new input/i)
  assert.match(text, /download_wait/)
  assert.doesNotMatch(text, /For large or slow downloads/i)
  assert.ok(text.split('\n').length === 1, '没任务时只该有一行，成本要低')
})

test('section() 抛错时不拖垮插件，只记一条 warn', () => {
  const logged = []
  const ctx = {
    inject(services, callback) {
      callback({
        systemPrompt: {
          section() {
            throw new TypeError('prompt section "dls" order must be a finite number')
          },
        },
      })
    },
    effect() {
      throw new Error('不该走到这里：注册失败就不该装 effect')
    },
  }
  assert.doesNotThrow(() => registerAnnouncement(ctx, { liveSummary: () => '' }, (level, message) => logged.push([level, message])))
  assert.equal(logged[0][0], 'warn')
  assert.match(logged[0][1], /prompt section not registered/)
})

test('有任务时自动附上实时进度 —— agent 不用轮询', () => {
  const { ctx, captured } = fakeCtx()
  const live = 'In flight: J#96 ubuntu.iso 327 MB/3.08 GB 68 MB/s'
  registerAnnouncement(ctx, { liveSummary: () => live }, () => {})
  const text = captured.section.text()
  assert.ok(text.includes(live), '应当带上实时摘要')
  assert.equal(text.split('\n').length, 2)
})

test('卸载时摘掉这一节', () => {
  const { ctx, captured } = fakeCtx()
  registerAnnouncement(ctx, { liveSummary: () => '' }, () => {})
  assert.equal(captured.effects.length, 1, '应当装了一个 effect')
  captured.effects[0]()
  assert.equal(captured.disposeCalls, 1)
})

test('没有 systemPrompt 服务的 DSH 版本：安静跳过，不抛错', () => {
  const { ctx, captured } = fakeCtx({ withService: false })
  assert.doesNotThrow(() => registerAnnouncement(ctx, { liveSummary: () => '' }, () => {}))
  assert.equal(captured.section, undefined)
})

// ------------------------------------------------------------------ liveSummary

function makeQueue() {
  const table = new Map()
  return new Queue({
    domain: {
      table: () => ({
        entries: () => table.entries(),
        keys: () => table.keys(),
        get: (key) => table.get(key),
        put: async (key, value) => void table.set(key, value),
        delete: async (key) => void table.delete(key),
      }),
      global: {
        _v: { nextSeq: 1 },
        async get() { return this._v },
        async set(value) { this._v = value },
      },
    },
    transport: { mirrorReports: new Map(), async verifiedUrls(u) { return u }, async transfer() { return {} } },
    engine: {
      async run(job) {
        job.onProgress?.({ done: 327_285_251, total: 3_303_444_480, segments: [1, 2], sources: [] })
        await new Promise((resolve) => {
          if (job.signal?.aborted) resolve()
          job.signal?.addEventListener('abort', resolve, { once: true })
        })
      },
      quota: { snapshot: () => ({ globalInUse: 0, globalLimit: 32, hosts: [] }) },
    },
    config: {
      maxConcurrentJobs: 2,
      connectionsPerJob: 2,
      speedLimitKbps: 0,
      checkpointSeconds: 30,
      autoResumeOnHostRestart: false,
    },
    log: () => {},
    env: {},
  })
}

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) return true
    if (Date.now() > deadline) return false
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('liveSummary：空闲时是空字符串，有任务时给 id / 文件名 / 进度', async () => {
  const queue = makeQueue()
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-ann-'))
  try {
    await queue.recover()
    assert.equal(queue.liveSummary(), '', '什么都没跑就不该占系统提示')

    const caller = { workspace: 'w', session: 's1' }
    const job = await queue.enqueue(
      { urls: ['https://example.test/ubuntu.iso'], destPath: path.join(dir, 'ubuntu.iso'), connections: 2 },
      caller,
    )
    assert.ok(await waitFor(() => (queue.get(job.id)?.bytesDone ?? 0) > 0))

    const line = queue.liveSummary()
    assert.match(line, /^In flight: /)
    assert.ok(line.includes(job.id), '要带 job id')
    assert.ok(line.includes('ubuntu.iso'), '要带文件名')
    assert.ok(/MB\/3\.08 GB/.test(line), `要带已下/总量，实际：${line}`)
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
