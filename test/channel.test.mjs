// 通道选择：默认走自研引擎，'aria2' 是手动逃生舱。
//
// 这条之所以要测，是因为之前 aria2 根本不可达 —— transfer() 只在没有引擎时
// 才被调用，而插件永远构造引擎。于是 README 承诺的「aria2 作为懒启动兜底」
// 是假的：装上也没有任何东西会用到它。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Queue } from '../lib/queue.js'

const scratch = () => fs.mkdtemp(path.join(os.tmpdir(), 'dls-channel-'))
const caller = (session) => ({ workspace: 'w', session })

/** 一个只记录调用、立刻成功的假的 domain。 */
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

/**
 * @param {object} options
 * @param {boolean} options.hasAria2
 * @param {string} [options.configChannel]
 */
function makeQueue({ hasAria2, configChannel = 'auto' }) {
  const calls = { engine: 0, transport: 0 }
  const engine = {
    async run() {
      calls.engine += 1
      return { bytes: 100, total: 100, resumed: false, segments: [100], mode: 'segmented', sources: [] }
    },
    quota: { snapshot: () => ({ globalInUse: 0, globalLimit: 32, hosts: [] }) },
  }
  const transport = {
    mirrorReports: new Map(),
    hasAria2: () => hasAria2,
    async verifiedUrls(urls) {
      return urls
    },
    async transfer() {
      calls.transport += 1
      return { bytes: 100, total: 100 }
    },
  }
  const queue = new Queue({
    domain: domain(),
    transport,
    engine,
    config: {
      maxConcurrentJobs: 1,
      connectionsPerJob: 2,
      speedLimitKbps: 0,
      checkpointSeconds: 0.01,
      autoResumeOnHostRestart: false,
      channel: configChannel,
    },
    log: () => {},
  })
  return { queue, calls }
}

/** 入队并等它到终态。 */
async function runJob(queue, spec) {
  await queue.recover()
  const job = await queue.enqueue({ urls: ['https://example.com/f.bin'], destPath: spec.dest, ...spec.extra }, caller('s1'))
  const deadline = Date.now() + 15000
  for (;;) {
    const view = queue.get(job.id)
    if (['completed', 'failed', 'canceled'].includes(view.state) || Date.now() > deadline) return view
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('默认走引擎，aria2 一次都不碰', async () => {
  const dir = await scratch()
  const { queue, calls } = makeQueue({ hasAria2: true })
  try {
    const view = await runJob(queue, { dest: path.join(dir, 'a.bin') })
    assert.equal(view.state, 'completed')
    assert.equal(calls.engine, 1)
    assert.equal(calls.transport, 0, '默认不该走 aria2')
    await queue.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('作业里显式要 aria2，就走 transport —— 这才是「装了 aria2 真用得上」', async () => {
  const dir = await scratch()
  const { queue, calls } = makeQueue({ hasAria2: true })
  try {
    const view = await runJob(queue, { dest: path.join(dir, 'b.bin'), extra: { channel: 'aria2' } })
    assert.equal(view.state, 'completed')
    assert.equal(calls.transport, 1, '应当走 transport')
    assert.equal(calls.engine, 0, '不该再走引擎')
    assert.equal(view.channel, 'aria2', 'status 里要看得出这条作业走的哪条通道')
    await queue.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('配置级 channel=aria2 也生效', async () => {
  const dir = await scratch()
  const { queue, calls } = makeQueue({ hasAria2: true, configChannel: 'aria2' })
  try {
    const view = await runJob(queue, { dest: path.join(dir, 'c.bin') })
    assert.equal(view.state, 'completed')
    assert.equal(calls.transport, 1)
    await queue.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('要了 aria2 但机器上没有，退回引擎而不是失败', async () => {
  const dir = await scratch()
  const { queue, calls } = makeQueue({ hasAria2: false })
  try {
    const view = await runJob(queue, { dest: path.join(dir, 'd.bin'), extra: { channel: 'aria2' } })
    assert.equal(view.state, 'completed', '没有 aria2 不该让作业失败')
    assert.equal(calls.engine, 1, '应当退回引擎')
    assert.equal(calls.transport, 0)
    await queue.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('显式 channel:"auto" 能覆盖全局 aria2，让这一条作业走自研引擎', async () => {
  const dir = await scratch()
  const { queue, calls } = makeQueue({ hasAria2: true, configChannel: 'aria2' })
  try {
    const view = await runJob(queue, {
      dest: path.join(dir, 'e.bin'),
      extra: { channel: 'auto' },
    })
    assert.equal(view.state, 'completed')
    assert.equal(view.channel, 'auto', 'the explicit override must survive in the record/view')
    assert.equal(calls.engine, 1, 'channel:"auto" must not fall back to config-level aria2')
    assert.equal(calls.transport, 0)
    await queue.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('queue.enqueue 直接调用也拒绝非法 channel，不静默忽略', async () => {
  const dir = await scratch()
  const { queue } = makeQueue({ hasAria2: true })
  try {
    await assert.rejects(
      () =>
        queue.enqueue(
          { urls: ['https://example.com/f.bin'], destPath: path.join(dir, 'f.bin'), channel: 'curl' },
          caller('s1'),
        ),
      (error) => error.code === 'bad-argument' && /channel/.test(error.message),
    )
    await queue.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
