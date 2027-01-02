import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine } from '../lib/engine/index.js'

// 发布前那道门：字节齐了，但「允许写到这儿」在传输期间被收回 → 不发布
test('beforePublish 拒绝时，成品路径上不出现文件', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'prepub-'))
  const dest = path.join(dir, 'x.bin')
  const engine = new Engine({
    root: dir,
    concurrency: 1,
    log: () => {},
    fetchImpl: async ({ start, end, write }) => {
      const slice = Buffer.alloc(end - start + 1, 0x41)
      await write(slice)
      return { bytes: slice.length, total: null, status: 206 }
    },
  })
  try {
    await assert.rejects(
      () => engine.run({
        jobKey: 'k', urls: ['http://example.invalid/x'], destPath: dest,
        totalBytes: 2048, segmentCount: 1,
        beforePublish: async () => { throw new Error('revoked') },
      }),
      /revoked/,
    )
    await assert.rejects(() => fs.readFile(dest), /ENOENT/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
