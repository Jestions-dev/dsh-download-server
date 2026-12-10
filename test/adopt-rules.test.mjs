// 跨任务接管分片的判定（2026-12-10 设计评审）。
//
// 触发场景是实测出来的：758 MB 下到 98.7%，中断后任务 failed，749 MB 分片留在盘上；
// 同一个 dest 重新入队时，旧代码从零重下。
//
// 判定刻意保守：**新任务必须带可信 sha256**。ETag、Last-Modified、长度都能排除一部分错，
// 但证明不了磁盘上那 749 MB 是对的；而接管后一旦交付混合内容，就是静默损坏。

import assert from 'node:assert/strict'
import test from 'node:test'
import { canAdoptParts } from '../lib/adopt.js'

const NOW = 1_796_900_000_000

/** @returns {any} */
const job = (over = {}) => ({
  id: 'J#200',
  state: 'failed',
  urls: ['https://mirror.test/f.iso'],
  destPath: 'D:\\dl\\f.iso',
  expectSha256: 'a'.repeat(64),
  validator: { total: 1000, etag: '"v1"' },
  progress: { parts: [500, 0] },
  partsRetainedUntil: NOW + 60_000,
  connections: 2,
  bytesTotal: 1000,
  ...over,
})

const context = { now: NOW, dirExists: true }
const check = (next, previous, ctx = context) => canAdoptParts(next, previous, ctx)

test('条件齐了 → 可以接管', () => {
  assert.equal(check(job({ id: 'J#201' }), job()).ok, true)
})

test('新任务没有摘要 → 拒绝（这是硬门槛）', () => {
  const verdict = check(job({ id: 'J#201', expectSha256: undefined }), job())
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /no digest/)
})

test('旧任务不是 failed（还在跑 / 已成功）→ 拒绝', () => {
  assert.equal(check(job({ id: 'J#201' }), job({ state: 'paused' })).ok, false)
  assert.equal(check(job({ id: 'J#201' }), job({ state: 'completed' })).ok, false)
})

test('分片已被别人接管 → 拒绝', () => {
  assert.equal(check(job({ id: 'J#201' }), job({ partsAdoptedBy: 'J#199' })).ok, false)
})

test('保留期过了 → 拒绝', () => {
  const old = job({ partsRetainedUntil: NOW - 1 })
  const verdict = check(job({ id: 'J#201' }), old)
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /expired/)
})

test('盘上没有分片目录 → 拒绝', () => {
  assert.equal(check(job({ id: 'J#201' }), job(), { now: NOW, dirExists: false }).ok, false)
})

test('旧任务一点字节都没写 → 拒绝（没什么可接）', () => {
  assert.equal(check(job({ id: 'J#201' }), job({ progress: { parts: [0, 0] } })).ok, false)
})

test('总长不一致 → 拒绝（远端换了版本）', () => {
  const previous = job({ validator: { total: 999 } })
  assert.equal(check(job({ id: 'J#201' }), previous).ok, false)
})

test('段数不一致 → 拒绝（不重切分）', () => {
  const previous = job({ progress: { parts: [300, 300, 300] } })
  const verdict = check(job({ id: 'J#201', connections: 2 }), previous)
  assert.equal(verdict.ok, false)
  assert.match(verdict.reason, /segment count/)
})

test('既没有共同 URL、摘要也不同 → 拒绝（同 dest 不代表同文件）', () => {
  const previous = job({ urls: ['https://other.test/f.iso'], expectSha256: 'b'.repeat(64) })
  assert.equal(check(job({ id: 'J#201' }), previous).ok, false)
})

test('换了源但摘要相同 → 允许（摘要先于来源）', () => {
  const previous = job({ urls: ['https://other.test/f.iso'] })
  assert.equal(check(job({ id: 'J#201' }), previous).ok, true)
})

test('两边都报 ETag 且不一致 → 拒绝', () => {
  const previous = job({ validator: { total: 1000, etag: '"v0"' } })
  const next = job({ id: 'J#201', validator: { total: 1000, etag: '"v1"' } })
  assert.equal(check(next, previous).ok, false)
})

test('一边没报校验头 → 不构成冲突，靠摘要兜底', () => {
  const previous = job({ validator: { total: 1000 } })
  const next = job({ id: 'J#201', validator: { total: 1000, etag: '"v1"' } })
  assert.equal(check(next, previous).ok, true)
})
