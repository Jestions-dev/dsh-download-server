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

test('#7 H7：transport 写入任务私有暂存，不碰同名的 <dest>.dls-stage，再由队列发布', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-transport-stage-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const dest = path.join(dir, 'ready.bin')
  const lookalike = `${dest}.dls-stage`
  const payload = Buffer.from('fresh transport bytes')
  await fs.writeFile(lookalike, 'another file that merely looks like old staging')
  let seen
  const queue = new Queue({
    domain: memoryDomain(),
    transport: {
      mirrorReports: new Map(),
      async transfer(options) {
        seen = options.destPath
        await fs.mkdir(path.dirname(seen), { recursive: true })
        await fs.writeFile(seen, payload)
        return { bytes: payload.length, total: payload.length }
      },
    },
    config: {
      maxConcurrentJobs: 1,
      connectionsPerJob: 2,
      speedLimitKbps: 0,
      checkpointSeconds: 0.01,
      autoResumeOnHostRestart: false,
    },
    log: () => {},
  })
  try {
    await queue.recover()
    const job = await queue.enqueue(
      { urls: ['https://example.test/f.bin'], destPath: dest },
      { workspace: 'w', session: 's1' },
    )
    const done = await queue.wait(job.id, 5000)
    assert.equal(done.state, 'completed', JSON.stringify(done))
    const expectedStage = path.join(dir, '.dls-parts', 'j1', 'transport.stage')
    assert.equal(seen, expectedStage, 'transport must receive this job\'s private staging path')
    assert.notEqual(seen, lookalike)
    assert.deepEqual(await fs.readFile(dest), payload, 'the queue publishes the verified staged bytes at dest')
    assert.equal(
      await fs.readFile(lookalike, 'utf8'),
      'another file that merely looks like old staging',
      'a real file with the old staging suffix must not be touched or cleaned as our temporary',
    )
    await assert.rejects(() => fs.stat(path.dirname(expectedStage)), /ENOENT/, 'empty parts directory is removed after publish')
  } finally {
    await queue.close()
  }
})
