// part 落盘。测的重点是「磁盘是唯一可信来源」，以及拼接绝不产出半成品。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Readable } from 'node:stream'
import { PartStore } from '../lib/engine/store.js'
import { SegmentSet } from '../lib/engine/segments.js'

const scratch = () => fs.mkdtemp(path.join(os.tmpdir(), 'dls-store-'))

async function exists(file) {
  try {
    await fs.stat(file)
    return true
  } catch {
    return false
  }
}

/** 造一条确定内容的 Readable。 */
function bytes(...sizes) {
  return Readable.from(sizes.map((size) => Buffer.alloc(size, 0x41)))
}

// ------------------------------------------------------------------ 布局

test('prepare 建目录并原子写入布局，不留 .tmp 残骸', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:1000:4', totalBytes: 1000, count: 4 })

    const layout = await store.loadLayout()
    assert.deepEqual(layout, { layout: 'v1:1000:4', totalBytes: 1000, count: 4 })
    assert.equal(await exists(`${store.layoutPath}.tmp`), false, '临时文件必须已经 rename 掉')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('没有布局时 loadLayout 返回 undefined，而不是抛错', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    assert.equal(await store.loadLayout(), undefined)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('布局文件被写坏时不装懂，当作没有布局', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:1000:4', totalBytes: 1000, count: 4 })
    await fs.writeFile(store.layoutPath, '{不是 JSON', 'utf8')
    assert.equal(await store.loadLayout(), undefined)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('jobKey 必须是路径安全的，带 # 的 job id 不能直接用', () => {
  assert.throws(() => new PartStore('D:/x', 'J#1042'), /path-safe/)
  assert.throws(() => new PartStore('D:/x', 'a/b'), /path-safe/)
  assert.doesNotThrow(() => new PartStore('D:/x', 'j1042'))
})

// ------------------------------------------------------------------ 长度

test('lengths 把缺失的 part 报成 0，不抛错', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:1000:4', totalBytes: 1000, count: 4 })
    await fs.mkdir(store.dir, { recursive: true })
    await fs.writeFile(store.partPath(0), Buffer.alloc(100))
    await fs.writeFile(store.partPath(2), Buffer.alloc(7))

    assert.deepEqual(await store.lengths(4), [100, 0, 7, 0])
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('lengths 如实报告超长，不在这里「修正」—— 判垃圾是 SegmentSet 的事', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:1000:4', totalBytes: 1000, count: 4 })
    await fs.mkdir(store.dir, { recursive: true })
    await fs.writeFile(store.partPath(1), Buffer.alloc(999))

    const lengths = await store.lengths(4)
    assert.equal(lengths[1], 999)

    const set = SegmentSet.create(1000, 4)
    assert.deepEqual(set.adoptDiskLengths(lengths), [1], '超过段长的段应当被指认为垃圾')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------------------ 追加

test('openAppend 在偏移对不上时拒绝 —— 这是缺头文件那类事的第一道闸', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:1000:1', totalBytes: 1000, count: 1 })
    await fs.mkdir(store.dir, { recursive: true })
    await fs.writeFile(store.partPath(0), Buffer.alloc(100))

    // 簿记以为是 0，磁盘上是 100 → 拒绝，绝不从头覆盖或追加错位
    await assert.rejects(() => store.openAppend(0, 0, 1000), /diverged/)
    // 簿记对了就能开
    const handle = await store.openAppend(0, 100, 1000)
    await handle.close()
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('consume 追加写入，字节数逐块累加', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:600:1', totalBytes: 600, count: 1 })

    const handle = await store.openAppend(0, 0, 600)
    const written = await handle.consume(bytes(100, 200, 300))
    assert.equal(written, 600)
    assert.equal(await store.size(0), 600, '磁盘上必须正好 600 字节')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('consume 超过段长立刻中止，不静默截断', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:500:1', totalBytes: 500, count: 1 })

    const handle = await store.openAppend(0, 0, 500)
    await assert.rejects(() => handle.consume(bytes(300, 300)), /overshoot/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('续写：第二次 openAppend 从已有长度接着写', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:600:1', totalBytes: 600, count: 1 })

    const first = await store.openAppend(0, 0, 600)
    await first.consume(bytes(200))
    assert.equal(await store.size(0), 200)

    const second = await store.openAppend(0, 200, 600)
    await second.consume(bytes(150))
    assert.equal(await store.size(0), 350)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------------------ 拼接

test('merge 按段序拼成成品，最终路径在成功前不存在', async () => {
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const store = new PartStore(dir, 'j1')
    const set = SegmentSet.create(600, 3) // 每段 200
    await store.prepare({ layout: set.layout, totalBytes: 600, count: 3 })

    for (const segment of set.plan) {
      const handle = await store.openAppend(segment.index, 0, segment.length)
      // 每段内容不同，便于确认顺序
      await handle.consume(Readable.from([Buffer.alloc(segment.length, 0x30 + segment.index)]))
    }

    assert.equal(await exists(out), false, '拼接完成前不能有成品')
    // 新契约：merge 只写暂存，发布由调用方在（可能的）校验之后做。
    // 这样「摘要不符的字节」永远不会出现在最终路径上（2026-12-09）。
    const { total, staged } = await store.merge(out, set.plan)
    assert.equal(total, 600)
    assert.equal(await exists(out), false, 'merge 之后、publish 之前仍然不能有成品')
    assert.equal(await exists(staged), true, '暂存文件应当存在')
    await store.publish(staged, out)

    const data = await fs.readFile(out)
    assert.equal(data.length, 600)
    assert.equal(data[0], 0x30, '第一段在最前')
    assert.equal(data[399], 0x31, '第二段在中间')
    assert.equal(data[599], 0x32, '第三段在最后')
    assert.equal(await exists(`${out}.merging`), false, '发布之后暂存文件必须消失')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('merge 发现缺段直接拒绝，且不留中间产物', async () => {
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const store = new PartStore(dir, 'j1')
    const set = SegmentSet.create(600, 3)
    await store.prepare({ layout: set.layout, totalBytes: 600, count: 3 })

    // 只下完前两段
    for (const index of [0, 1]) {
      const handle = await store.openAppend(index, 0, 200)
      await handle.consume(bytes(200))
    }

    await assert.rejects(() => store.merge(out, set.plan), /refusing to merge a partial file/)
    assert.equal(await exists(out), false)
    assert.equal(await exists(`${out}.merging`), false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('merge 拒绝「长度对但内容没写完」的段（长度必须精确等于段长）', async () => {
  const dir = await scratch()
  const out = path.join(dir, 'out.bin')
  try {
    const store = new PartStore(dir, 'j1')
    const set = SegmentSet.create(600, 3)
    await store.prepare({ layout: set.layout, totalBytes: 600, count: 3 })

    for (const index of [0, 1, 2]) {
      const handle = await store.openAppend(index, 0, 200)
      await handle.consume(bytes(index === 2 ? 199 : 200))
    }

    await assert.rejects(() => store.merge(out, set.plan), /199 bytes on disk, expected 200/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------------------------------ 清理

test('discard 删掉整个 job 目录', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:100:1', totalBytes: 100, count: 1 })
    assert.equal(await exists(store.dir), true)
    await store.discard()
    assert.equal(await exists(store.dir), false)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('discardParts 清掉所有 .part，包括段数变少后多出来的旧文件', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:1000:8', totalBytes: 1000, count: 8 })
    for (let index = 0; index < 8; index += 1) {
      await fs.writeFile(store.partPath(index), Buffer.alloc(10))
    }

    const removed = await store.discardParts()
    assert.equal(removed, 8)
    assert.equal((await store.lengths(8)).some((n) => n > 0), false)
    // 布局文件要留着
    assert.notEqual(await store.loadLayout(), undefined)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// -------------------------------------------------- 端到端：磁盘是唯一来源

test('端到端：账本说全下完，磁盘只有一半 → 恢复后必须从头补，不能算完成', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    const ledger = SegmentSet.create(600, 3)
    for (let i = 0; i < 3; i += 1) ledger.finish(i)
    await store.prepare({ layout: ledger.layout, totalBytes: 600, count: 3 })

    // 磁盘上只有第 0 段和第 1 段的一半
    await fs.writeFile(store.partPath(0), Buffer.alloc(200))
    await fs.writeFile(store.partPath(1), Buffer.alloc(100))

    const layout = await store.loadLayout()
    // layout.json 只有切法；「每段多少」在 job 记录里。恢复时把两份合成一条记录。
    const { set, reset } = SegmentSet.restore({ ...layout, parts: ledger.parts })
    assert.equal(reset, false, '布局没变，不该整份作废')

    set.adoptDiskLengths(await store.lengths(3))
    assert.equal(set.complete, false, '账本说完成了，磁盘说没完成 —— 听磁盘的')
    assert.equal(set.doneBytes, 300)

    const next = set.next()
    assert.equal(next.index, 1, '回到没下完的那一段')
    assert.equal(next.start, 300, '从段起点 200 再加已下的 100')
    assert.equal(next.remaining, 100)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// -------------------------------------------------- 写流打开失败 / 背压（#7 H10）

test(
  'openAppend 等写入流真正打开：打开失败就拒绝，而不是交出一条已死的流',
  // Windows 上 libuv 允许按目录路径打开写流（fd 有效），这里构造不出「打开失败」。
  { skip: process.platform === 'win32' ? 'Windows opens a directory path as a file descriptor' : false },
  async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:1000:1', totalBytes: 1000, count: 1 })
    await fs.mkdir(store.dir, { recursive: true })
    // 目标路径是个目录：createWriteStream 打开必然失败（EISDIR）
    await fs.mkdir(store.partPath(0))
    await assert.rejects(() => store.openAppend(0, 0, 1000), /EISDIR|illegal operation|directory/i)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  },
)

test('写流坏掉后 handle.write 会拒绝，而不是永远等一个不会来的 drain', async () => {
  const dir = await scratch()
  try {
    const store = new PartStore(dir, 'j1')
    await store.prepare({ layout: 'v1:4000:1', totalBytes: 4000, count: 1 })
    const handle = await store.openAppend(0, 0, 4000)
    handle.stream.destroy(new Error('injected write failure'))
    await new Promise((resolve) => setImmediate(resolve))
    await assert.rejects(() => handle.write(Buffer.alloc(1024 * 1024)), /injected write failure|closed/i)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
