// 第二批的两条：段完成判据怎么算。
//
// ⑦ 服务器合法缩短 Range（206 的区间比请求的短）时，不能把「收到一些字节」当成段完成；
//    要继续要余量，直到段真的写满。以前会停在短长度上，直到合并才报错。
// ⑧ 最后一块写满后又撞上 collapsed/degraded 时，不能再去发一次 Range ——
//    那会算出 start = end + 1 这种非法区间，把一个已经完整的段烧成失败。
//
// 两条都用注入的 fetchImpl 精确构造，不依赖网络时序。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Engine, EngineError } from '../lib/engine/index.js'

const SIZE = 4096
const BODY = Buffer.alloc(SIZE, 0x37)

/** 让 store 认为这是一次「已知总长、要分段」的下载。 */
function makeEngine(dir, fetchImpl) {
  return new Engine({ root: dir, concurrency: 1, log: () => {}, fetchImpl })
}

test('⑦ 服务器只给一段时要继续要余量，直到段写满', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-topup-'))
  const dest = path.join(dir, 'f.bin')
  const calls = []
  try {
    const engine = makeEngine(dir, async ({ start, end, write }) => {
      calls.push({ start, end })
      // 第一次只给 1000 字节（合法但短），之后老实按请求给
      const wantEnd = calls.length === 1 ? Math.min(start + 999, end) : end
      const slice = BODY.subarray(start, wantEnd + 1)
      await write(slice)
      return { bytes: slice.length, total: SIZE, status: 206 }
    })

    await engine.run({
      jobKey: 'topup',
      urls: ['http://example.invalid/f.bin'],
      destPath: dest,
      totalBytes: SIZE,
      segmentCount: 1,
    })

    const written = await fs.readFile(dest)
    assert.equal(written.length, SIZE, '段必须补齐到完整长度')
    assert.ok(written.equals(BODY), '内容必须是原件')
    assert.ok(calls.length >= 2, `第一次短了就该再来一次，实际调用 ${calls.length} 次`)
    assert.equal(calls[1].start, 1000, '第二次应当从 1000 接着要')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('⑧ 段已经写满后才报崩塌：直接完成，不再发 Range', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-full-'))
  const dest = path.join(dir, 'f.bin')
  const calls = []
  try {
    const engine = makeEngine(dir, async ({ start, end, write }) => {
      calls.push({ start, end })
      // 一次把整段写完，然后抛 collapsed —— 模拟「写满的同时判定崩塌」
      const slice = BODY.subarray(start, end + 1)
      await write(slice)
      throw new EngineError('collapsed', 'rate collapsed right after the last byte')
    })

    await engine.run({
      jobKey: 'full',
      urls: ['http://example.invalid/f.bin'],
      destPath: dest,
      totalBytes: SIZE,
      segmentCount: 1,
    })

    assert.equal(calls.length, 1, `段已经满了，不该再发请求（实际 ${calls.length} 次）`)
    const written = await fs.readFile(dest)
    assert.equal(written.length, SIZE)
    assert.ok(written.equals(BODY))
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
