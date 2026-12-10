import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Queue } from '../lib/queue.js'

function memoryDomain() {
  const table = new Map()
  return {
    table: () => ({ entries: () => table.entries(), keys: () => table.keys(), get: (k) => table.get(k), put: async (k, v) => void table.set(k, v), delete: async (k) => table.delete(k) }),
    global: { _v: { nextSeq: 1 }, get() { return this._v }, async set(v) { this._v = v } },
  }
}

test('同一个 dest 重下时，清掉自己那条失败记录', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sweep-'))
  const queue = new Queue({
    domain: memoryDomain(),
    transport: { transfer: async () => { const e = new Error('boom'); throw e } },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 1, speedLimitKbps: 0, checkpointSeconds: 999 },
    log: () => {},
  })
  const caller = { workspace: 'w', session: 's1' }
  try {
    const dest = path.join(dir, 'x.bin')
    const first = await queue.enqueue({ urls: ['https://a.invalid/x'], destPath: dest }, caller)
    // 等它失败（transport 直接抛）
    for (let i = 0; i < 200; i += 1) {
      const view = queue.get(first.id)
      if (view && view.state === 'failed') break
      await new Promise((r) => setTimeout(r, 25))
    }
    assert.equal(queue.get(first.id).state, 'failed')

    const second = await queue.enqueue({ urls: ['https://b.invalid/x'], destPath: dest }, caller)
    assert.notEqual(second.id, first.id, '应当是新任务')
    assert.equal(queue.get(first.id), undefined, '旧的失败记录应当被清掉')
  } finally {
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true })
  }
})
