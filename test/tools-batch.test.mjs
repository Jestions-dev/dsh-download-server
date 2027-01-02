// 批量入队。
//
// 11-23 的使用报告里，agent 要下 80 个分片，发现 `urls` 是「同一个文件的多条候选源」
// 而不是「多个文件」，于是调了两次就放弃、改用 `aria2c -i urls.txt`。
// 一个 80 文件的任务不该需要 80 次工具调用 —— 这是 agent 用不用你的分水岭。

import assert from 'node:assert/strict'
import test from 'node:test'
import { registerTools } from '../lib/tools.js'

/** 抓取注册进来的工具定义，同时记下每次入队的 spec。 */
function harness() {
  const tools = new Map()
  const queued = []
  let nextSeq = 1
  const queue = {
    enqueue: async (spec, caller) => {
      queued.push({ spec, caller })
      return { id: `J#${nextSeq++}`, dest: spec.destPath, state: 'queued' }
    },
  }
  const ctx = {
    inject(_services, callback) {
      callback({ tools: { register: (definition) => tools.set(definition.name, definition) } })
    },
    // 真实的宿主一定挂了这个服务；没有它 DLS 会拒绝入队（拿不到写盘授权）。
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: '/tmp' }) },
  }
  registerTools({ ctx, queue, config: {} })
  return { tools, queued, enqueue: tools.get('download_enqueue') }
}

const exec = { agent: { sessionId: 's1', workspaceId: 'w1', session: { id: 's1', header: { cwd: '/tmp' } } } }

test('一次调用入队多个文件，每个一条记录', async () => {
  const { enqueue, queued } = harness()
  const result = await enqueue.execute(
    {
      items: [
        { urls: ['https://example.test/a.bin'], dest: '/tmp/a.bin' },
        { urls: ['https://example.test/b.bin', 'https://mirror.test/b.bin'], dest: '/tmp/b.bin' },
      ],
    },
    exec,
  )
  assert.equal(result.ok, true)
  assert.equal(result.count, 2)
  assert.deepEqual(
    result.jobs.map((job) => job.dest),
    ['/tmp/a.bin', '/tmp/b.bin'],
  )
  assert.equal(queued.length, 2)
  // 第二条的候选源顺序要原样带到队列里
  assert.deepEqual(queued[1].spec.urls, ['https://example.test/b.bin', 'https://mirror.test/b.bin'])
})

test('顶层参数是默认值，单条可以覆盖', async () => {
  const { enqueue, queued } = harness()
  await enqueue.execute(
    {
      connections: 8,
      proxy: 'off',
      items: [
        { urls: ['https://example.test/a.bin'], dest: '/tmp/a.bin' },
        { urls: ['https://example.test/b.bin'], dest: '/tmp/b.bin', connections: 2 },
      ],
    },
    exec,
  )
  assert.equal(queued[0].spec.connections, 8, '没写就继承顶层')
  assert.equal(queued[1].spec.connections, 2, '写了就用单条的')
  assert.equal(queued[0].spec.proxy, 'off')
})

test('有一条不合法就一条都不入队（不做半个批量）', async () => {
  const { enqueue, queued } = harness()
  const result = await enqueue.execute(
    {
      items: [
        { urls: ['https://example.test/a.bin'], dest: '/tmp/a.bin' },
        { urls: [], dest: '/tmp/b.bin' },
        { urls: ['https://example.test/c.bin'] },
      ],
    },
    exec,
  )
  assert.equal(result.ok, false)
  assert.equal(result.code, 'bad-argument')
  assert.match(result.message, /#1/)
  assert.match(result.message, /#2/)
  assert.equal(queued.length, 0, '校验不过时不该已经入队了一半')
})

test('单文件的老写法仍然工作（向后兼容）', async () => {
  const { enqueue, queued } = harness()
  const result = await enqueue.execute({ urls: ['https://example.test/a.bin'], dest: '/tmp/a.bin' }, exec)
  assert.equal(result.ok, true)
  assert.equal(typeof result.jobId, 'string')
  assert.equal(queued.length, 1)
})

test('什么都不给：明确的错误，不是崩掉', async () => {
  const { enqueue } = harness()
  const result = await enqueue.execute({}, exec)
  assert.equal(result.ok, false)
  assert.equal(result.code, 'bad-argument')
})

test('schema 表达两种合法形状，运行时也拒绝混用或空 items', async () => {
  const { enqueue, queued } = harness()
  assert.deepEqual(enqueue.parameters.oneOf, [
    { required: ['urls', 'dest'] },
    { required: ['items'] },
  ])
  assert.equal(enqueue.parameters.properties.items.minItems, 1)

  const both = await enqueue.execute(
    {
      urls: ['https://example.test/single.bin'],
      dest: '/tmp/single.bin',
      items: [{ urls: ['https://example.test/a.bin'], dest: '/tmp/a.bin' }],
    },
    exec,
  )
  assert.equal(both.ok, false)
  assert.equal(both.code, 'bad-argument')
  assert.match(both.message, /not both/)

  const empty = await enqueue.execute({ items: [] }, exec)
  assert.equal(empty.ok, false)
  assert.equal(empty.code, 'bad-argument')
  assert.match(empty.message, /non-empty array/)

  const noDest = await enqueue.execute({ urls: ['https://example.test/a.bin'] }, exec)
  assert.equal(noDest.ok, false)
  assert.equal(noDest.code, 'bad-argument')

  assert.equal(queued.length, 0, '被拒绝的调用不该入队')
})

test('部分入队失败时，成功的仍然报告，失败的列出来', async () => {
  const tools = new Map()
  let seq = 1
  const queue = {
    enqueue: async (spec) => {
      if (spec.destPath.includes('dupe')) {
        const error = new Error('already queued')
        error.code = 'duplicate-dest'
        throw error
      }
      return { id: `J#${seq++}`, dest: spec.destPath, state: 'queued' }
    },
  }
  const ctx = {
    inject: (_s, cb) => cb({ tools: { register: (d) => tools.set(d.name, d) } }),
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: '/tmp' }) },
  }
  registerTools({ ctx, queue, config: {} })

  const result = await tools.get('download_enqueue').execute(
    {
      items: [
        { urls: ['https://example.test/a.bin'], dest: '/tmp/a.bin' },
        { urls: ['https://example.test/d.bin'], dest: '/tmp/dupe.bin' },
      ],
    },
    exec,
  )
  assert.equal(result.ok, true)
  assert.equal(result.count, 1)
  assert.equal(result.failed.length, 1)
  assert.equal(result.failed[0].index, 1)
  assert.equal(result.failed[0].code, 'duplicate-dest')
})
