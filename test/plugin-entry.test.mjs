// 插件入口的冒烟测试（2026-12-10）。
//
// 为什么要有这条：0.9.10 里 `lib/index.js` 用了 `resolveAccess` 却没 import，
// 单测全绿（它们直接调工具/队列，从不走 apply），真实宿主一入队就 ReferenceError，
// 而且那次异常落在队列的错误处理之外 —— 直接把 DSH 带走。
//
// 这条测试做两件事：
//   1. 真的调一次 apply()，用桩 ctx 把服务拼出来
//   2. 拿注册进来的 download_enqueue 跑一次，确认 accessFor 那条路是通的

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { apply } from '../lib/index.js'
import { JobDomain } from '../lib/domain.js'

/** 最小可用的宿主桩：只提供 apply() 真的会碰的那些服务。 */
function stubContext({ workspaceRoot, mode, sessionReadyAfter = 0 }) {
  let sessionCalls = 0
  const tools = new Map()
  const table = new Map()
  const domainStore = {
    table: () => ({
      entries: () => table.entries(),
      keys: () => table.keys(),
      get: (k) => table.get(k),
      put: async (k, v) => void table.set(k, v),
      delete: async (k) => table.delete(k),
    }),
    global: { _v: { nextSeq: 1 }, get() { return this._v }, async set(v) { this._v = v } },
  }

  const ctx = {
    storageDomain: { open: async () => domainStore },
    sessions: {
      get: (id) => {
        sessionCalls += 1
        if (sessionCalls <= sessionReadyAfter) return undefined
        return { id, header: { cwd: workspaceRoot } }
      },
    },
    sandboxPolicy: { resolve: () => ({ mode, workspaceRoot }) },
    tools: { register: (definition) => tools.set(definition.name, definition) },
    inject: (services, callback) => {
      // apply() 会 inject(['systemPrompt'])；把当前 ctx 当作 scope 交回去。
      callback(ctx)
    },
    logger: () => {},
    on: () => {},
    effect: (fn) => fn(),
  }
  return { ctx, tools }
}

test('apply() 能加载，并注册出七个工具', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'entry-'))
  try {
    const { ctx, tools } = stubContext({ workspaceRoot: dir, mode: 'workspace-write' })
    await apply(ctx, { partsDir: path.join(dir, '.parts'), maxConcurrentJobs: 1 })
    for (const name of ['download_enqueue', 'download_status', 'download_wait', 'download_pause', 'download_resume', 'download_cancel', 'download_cleanup']) {
      assert.ok(tools.has(name), `缺少工具 ${name}`)
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('经 apply() 注册的入队工具，在工作区内能过授权检查', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'entry-'))
  try {
    const { ctx, tools } = stubContext({ workspaceRoot: dir, mode: 'workspace-write' })
    await apply(ctx, { partsDir: path.join(dir, '.parts'), maxConcurrentJobs: 1 })
    const enqueue = tools.get('download_enqueue')
    // 不真的下载：URL 指向一个必定失败的主机，我们只关心入队这一步过不过授权。
    const result = await enqueue.execute(
      { urls: ['https://entry.invalid/x.bin'], dest: path.join(dir, 'ok.bin') },
      { agent: { sessionId: 's1', workspaceId: 'w1', session: { id: 's1', header: { cwd: dir } } } },
    )
    assert.equal(result.ok, true, `入队应当成功，实际：${JSON.stringify(result)}`)

    // 入队成功还不够 —— 0.9.10 的崩法是「入队成功、跑到 #run 才 ReferenceError」。
    // 等它走到终态，确认失败原因是网络，而不是「某个标识符未定义」。
    const status = tools.get('download_status')
    const deadline = Date.now() + 15000
    let view
    for (;;) {
      const listing = await status.execute({ id: result.jobId }, { agent: { sessionId: 's1', workspaceId: 'w1' } })
      view = Array.isArray(listing) ? listing[0] : (listing?.jobs?.[0] ?? listing)
      if (view && ['completed', 'failed', 'canceled'].includes(view.state)) break
      if (Date.now() > deadline) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.ok(view, '应当能读到任务状态')
    assert.equal(view.state, 'failed', `入口接线后应当走到网络失败终态：${JSON.stringify(view)}`)
    const lastError = String(view.lastError ?? '')
    assert.ok(lastError.length > 0, 'the failed job must explain the network failure')
    assert.doesNotMatch(lastError, /is not defined|is not a function/, `入口漏了 import：${lastError}`)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('经 apply() 注册的入队工具，工作区外被拒（而不是崩）', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'entry-'))
  try {
    const { ctx, tools } = stubContext({ workspaceRoot: dir, mode: 'workspace-write' })
    await apply(ctx, { partsDir: path.join(dir, '.parts'), maxConcurrentJobs: 1 })
    const enqueue = tools.get('download_enqueue')
    const outside = path.join(os.tmpdir(), 'entry-outside', 'x.bin')
    const result = await enqueue.execute(
      { urls: ['https://entry.invalid/x.bin'], dest: outside },
      { agent: { sessionId: 's1', workspaceId: 'w1', session: { id: 's1', header: { cwd: dir } } } },
    )
    assert.equal(result.ok, false)
    assert.equal(result.code, 'sandbox-path-denied')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// 重启后自动续传会先于会话恢复触发：那一刻 sessions.get 还拿不到 owner。
// 以前直接判定「权限上下文缺失」→ 暂停；现在等开机窗口，等到了就照常跑。
test('会话晚一点才加载时，任务等它而不是直接暂停', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'entry-'))
  try {
    // 前两次调用拿不到会话 —— 模拟「插件已启动、会话还没恢复」
    const { ctx, tools } = stubContext({ workspaceRoot: dir, mode: 'danger-full-access', sessionReadyAfter: 2 })
    await apply(ctx, { partsDir: path.join(dir, '.parts'), maxConcurrentJobs: 1 })
    const enqueue = tools.get('download_enqueue')
    const result = await enqueue.execute(
      { urls: ['https://entry.invalid/x.bin'], dest: path.join(dir, 'ok.bin') },
      { agent: { sessionId: 's1', workspaceId: 'w1', session: { id: 's1', header: { cwd: dir } } } },
    )
    assert.equal(result.ok, true)

    const status = tools.get('download_status')
    const deadline = Date.now() + 20000
    let view
    for (;;) {
      const listing = await status.execute({ id: result.jobId }, { agent: { sessionId: 's1', workspaceId: 'w1' } })
      view = Array.isArray(listing) ? listing[0] : (listing?.jobs?.[0] ?? listing)
      if (view && ['completed', 'failed', 'canceled'].includes(view.state)) break
      if (Date.now() > deadline) break
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    assert.ok(view, '应当能读到状态')
    assert.equal(view.state, 'failed', `应当通过网络失败终态，而不是卡住或权限暂停：${JSON.stringify(view)}`)
    const lastError = String(view.lastError ?? '')
    assert.ok(lastError.length > 0, 'the failed job must explain why it failed')
    assert.doesNotMatch(lastError, /sandbox-context-unavailable/, `不该因为会话晚到就判权限缺失：${lastError}`)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
