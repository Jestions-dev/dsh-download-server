// 权限不足时的处置（2026-12-10 实测发现的缺陷）。
//
// 场景：任务在工作区外下到 98.7%，DSH 重启后会话权限收紧成 workspace-write。
// 旧行为：启动前的授权检查抛错 → 走 #fail → 计一次失败 → 三次后判 failed。
//         于是「等一下把权限放回去就能继续」的 783 MB 被说成失败。
// 新行为：授权类错误直接暂停（pauseReason: 'sandbox'），分片留着，权限恢复后 resume 接着下。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Queue } from '../lib/queue.js'

function memoryDomain() {
  const table = new Map()
  return {
    table: () => ({
      entries: () => table.entries(),
      keys: () => table.keys(),
      get: (k) => table.get(k),
      put: async (k, v) => void table.set(k, v),
      delete: async (k) => table.delete(k),
    }),
    global: {
      _v: { nextSeq: 1 },
      get() {
        return this._v
      },
      async set(v) {
        this._v = v
      },
    },
  }
}

const caller = { workspace: 'w', session: 's1' }

test('恢复时权限不足 → 暂停，不算失败、不烧重试', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pause-sandbox-'))
  let mode = 'danger-full-access'
  const queue = new Queue({
    domain: memoryDomain(),
    transport: { transfer: async () => ({ bytes: 1, total: 1 }) },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 1, speedLimitKbps: 0, checkpointSeconds: 999 },
    log: () => {},
    accessFor: () => ({ mode, roots: [dir] }),
  })
  try {
    const dest = path.join(os.tmpdir(), 'pause-outside', 'x.bin')
    const job = await queue.enqueue({ urls: ['https://a.invalid/x'], destPath: dest }, caller)

    // 排队期间权限被收紧
    mode = 'workspace-write'
    await queue.pause(job.id, caller).catch(() => {})
    await queue.resume(job.id, caller)
    await new Promise((resolve) => setTimeout(resolve, 300))

    const view = queue.get(job.id)
    assert.equal(view.state, 'paused', `应当是 paused，实际 ${view.state}`)
    assert.equal(view.pauseReason, 'sandbox')
    assert.equal(view.attempts, 0, '权限问题不该计入网络失败次数')
    assert.match(String(view.lastError), /^paused \(sandbox-/, '消息要写明是暂停，不是失败')
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('权限恢复后 resume 能把同一个任务接着跑完', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'resume-after-'))
  let mode = 'workspace-write'
  const queue = new Queue({
    domain: memoryDomain(),
    transport: { transfer: async () => ({ bytes: 5, total: 5 }) },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 1, speedLimitKbps: 0, checkpointSeconds: 999 },
    log: () => {},
    accessFor: () => ({ mode, roots: [dir] }),
  })
  try {
    const dest = path.join(os.tmpdir(), 'resume-outside', 'y.bin')
    const job = await queue.enqueue({ urls: ['https://a.invalid/y'], destPath: dest }, caller).catch((error) => error)
    // 入队就被拒 → 这是预期的拒绝形状，不是任务
    assert.equal(job.code, 'sandbox-path-denied')

    // 换成允许的路径入队，然后真正切走权限、暂停，最后放回权限恢复
    const inside = path.join(dir, 'y.bin')
    const job2 = await queue.enqueue({ urls: ['https://a.invalid/y'], destPath: inside }, caller)
    await queue.pause(job2.id, caller)
    mode = 'read-only'
    await queue.resume(job2.id, caller)
    let view
    for (let i = 0; i < 200; i += 1) {
      view = queue.get(job2.id)
      if (view && ['completed', 'failed', 'canceled', 'paused'].includes(view.state)) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(view.state, 'paused', `read-only must pause instead of downloading: ${JSON.stringify(view)}`)
    assert.equal(view.pauseReason, 'sandbox')
    assert.equal(view.attempts, 0)

    mode = 'workspace-write'
    await queue.resume(job2.id, caller)
    for (let i = 0; i < 200; i += 1) {
      view = queue.get(job2.id)
      if (view && ['completed', 'failed', 'canceled', 'paused'].includes(view.state)) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.equal(view.state, 'completed', `restored permission should finish the same job: ${JSON.stringify(view)}`)
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
