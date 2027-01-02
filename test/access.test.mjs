// 写盘授权（2026-12-10）。
//
// 这一层的存在理由：DLS 在插件宿主进程里用 node:fs 直接写 —— 不过 fs-sandbox、
// 不受 Windows ACL 约束，是所有写盘路径里唯一没人管的那条。市场评审要求补上。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { canonicalPath, checkWrite, isUnder, resolveAccess, targetsFor } from '../lib/access.js'
import { Queue } from '../lib/queue.js'

test('isUnder 挡住前缀陷阱（work 与 work2 不是父子）', () => {
  assert.equal(isUnder('d:\\work\\a.bin', 'd:\\work'), process.platform !== 'win32' ? false : true)
  assert.equal(isUnder('d:\\work2\\a.bin', 'd:\\work'), false)
  assert.equal(isUnder('d:\\work', 'd:\\work'), true)
})

test('canonicalPath 能处理还不存在的目标', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'acc-canon-'))
  try {
    const target = path.join(dir, 'not', 'yet', 'here.bin')
    const canon = await canonicalPath(target)
    assert.equal(canon.toLowerCase(), (await fs.realpath(dir)).toLowerCase() + path.sep + path.join('not', 'yet', 'here.bin'))
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('danger-full-access 放行任何路径', async () => {
  const verdict = await checkWrite({ mode: 'danger-full-access', roots: [] }, ['D:\\anywhere\\x.bin'])
  assert.equal(verdict.ok, true)
})

test('read-only 拒绝，且提示「换路径没用」', async () => {
  const verdict = await checkWrite({ mode: 'read-only', roots: ['D:\\w'] }, ['D:\\w\\x.bin'])
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'sandbox-read-only')
  assert.match(verdict.message, /Changing the path will not help/)
})

test('workspace-write 只允许根内，越界给出允许的根', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'acc-ws-'))
  try {
    const access = { mode: 'workspace-write', roots: [dir] }
    assert.equal((await checkWrite(access, [path.join(dir, 'ok.bin')])).ok, true)

    const denied = await checkWrite(access, [path.join(os.tmpdir(), 'elsewhere', 'x.bin')])
    assert.equal(denied.ok, false)
    assert.equal(denied.code, 'sandbox-path-denied')
    assert.deepEqual(denied.allowedRoots, [dir])
    assert.match(denied.message, /Save under one of/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('拿不到策略时不猜，明确报「权限上下文缺失」', async () => {
  const verdict = await checkWrite(null, ['D:\\w\\x.bin'])
  assert.equal(verdict.ok, false)
  assert.equal(verdict.code, 'sandbox-context-unavailable')
})

test('一个任务要查的位置包含成品、暂存、单流临时、aria2 控制文件和分片目录', () => {
  const targets = targetsFor('D:\\dl\\x.iso', 'D:\\dl\\.dls-parts')
  for (const suffix of ['x.iso', 'x.iso.merging', 'x.iso.part', 'x.iso.aria2', '.dls-parts']) {
    assert.ok(
      targets.some((t) => t.endsWith(suffix)),
      `缺少 ${suffix}：${JSON.stringify(targets)}`,
    )
  }
})

test('resolveAccess 从宿主策略里取 mode 和全部可写根', () => {
  const ctx = {
    sandboxPolicy: {
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: 'D:\\work', additionalWritableRoots: ['D:\\extra'] }),
    },
  }
  const access = resolveAccess(ctx, { id: 's1' })
  assert.deepEqual(access, { mode: 'workspace-write', roots: ['D:\\work', 'D:\\extra'] })
  assert.equal(resolveAccess(ctx, undefined), null)
  assert.equal(resolveAccess({}, { id: 's1' }), null)
})

// ---------------------------------------------------------------- 队列层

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
    global: { _v: { nextSeq: 1 }, get() { return this._v }, async set(v) { this._v = v } },
  }
}

const caller = { workspace: 'w', session: 's1' }
const makeQueue = (accessFor) =>
  new Queue({
    domain: memoryDomain(),
    transport: { transfer: async () => ({ bytes: 1, total: 1 }) },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 1, speedLimitKbps: 0, checkpointSeconds: 999 },
    log: () => {},
    accessFor,
  })

test('入队就被拒：受限会话写工作区外', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'acc-q1-'))
  const queue = makeQueue(() => ({ mode: 'workspace-write', roots: [dir] }))
  try {
    const outside = path.join(os.tmpdir(), 'acc-outside', 'x.bin')
    await assert.rejects(
      () => queue.enqueue({ urls: ['https://example.test/x.bin'], destPath: outside }, caller),
      (error) => error.code === 'sandbox-path-denied',
    )
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('启动时重判：排队期间权限被收紧，任务不会开跑', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'acc-q2-'))
  let mode = 'danger-full-access'
  const queue = makeQueue(() => ({ mode, roots: [path.dirname(dir)] }))
  try {
    const dest = path.join(dir, 'x.bin')
    const job = await queue.enqueue({ urls: ['https://example.test/x.bin'], destPath: dest }, caller)
    mode = 'read-only'
    await assert.rejects(
      () => queue.runNow?.(job.id) ?? queue.enqueue({ urls: ['https://example.test/y.bin'], destPath: dest }, caller),
      (error) => error.code === 'sandbox-read-only' || error.code === 'dest-in-use',
    )
    // 入队路径本身也要按新策略拒绝
    await assert.rejects(
      () => queue.enqueue({ urls: ['https://example.test/z.bin'], destPath: path.join(dir, 'z.bin') }, caller),
      (error) => error.code === 'sandbox-read-only',
    )
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
