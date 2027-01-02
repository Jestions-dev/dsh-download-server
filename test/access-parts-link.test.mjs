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
      get: (key) => table.get(key),
      put: async (key, value) => void table.set(key, value),
      delete: async (key) => table.delete(key),
    }),
    global: { _v: { nextSeq: 1 }, get() { return this._v }, async set(value) { this._v = value } },
  }
}

test('#8 H2：.dls-parts/j1 指向工作区外时，任务在引擎写任何东西之前暂停', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-parts-escape-'))
  t.after(() => fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const root = path.join(base, 'workspace')
  const outside = path.join(base, 'outside')
  await fs.mkdir(root)
  await fs.mkdir(outside)
  await fs.mkdir(path.join(root, '.dls-parts'))
  try {
    await fs.symlink(outside, path.join(root, '.dls-parts', 'j1'), 'junction')
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.skip(`cannot create a junction here: ${error.message}`)
      return
    }
    throw error
  }

  let engineRuns = 0
  const queue = new Queue({
    domain: memoryDomain(),
    transport: {},
    engine: {
      async run() {
        engineRuns += 1
        return { bytes: 1, total: 1, resumed: false, segments: [1], mode: 'segmented', sources: [] }
      },
      quota: { snapshot: () => ({ globalInUse: 0, globalLimit: 32, hosts: [] }) },
    },
    config: {
      maxConcurrentJobs: 1,
      connectionsPerJob: 1,
      speedLimitKbps: 0,
      checkpointSeconds: 999,
      autoResumeOnHostRestart: false,
    },
    log: () => {},
    accessFor: async () => ({ mode: 'workspace-write', roots: [root] }),
  })
  try {
    await queue.enqueue(
      { urls: ['https://example.test/x.bin'], destPath: path.join(root, 'x.bin') },
      { workspace: 'w', session: 's1' },
    )
    let view
    const deadline = Date.now() + 5000
    for (;;) {
      view = queue.get('J#1')
      if (view?.state === 'paused' || Date.now() > deadline) break
      await new Promise((resolve) => setTimeout(resolve, 20))
    }

    assert.equal(view.state, 'paused', JSON.stringify(view))
    assert.equal(view.pauseReason, 'sandbox')
    assert.match(String(view.lastError), /sandbox-path-denied/)
    assert.match(String(view.lastError), /\.dls-parts[/\\]j1/)
    assert.equal(engineRuns, 0, 'the engine must not start before the job parts directory is validated')
    assert.deepEqual(await fs.readdir(outside), [], 'nothing may be written through the junction')
    await assert.rejects(() => fs.stat(path.join(root, 'x.bin')), /ENOENT/)
  } finally {
    await queue.close()
  }
})
