// 分段模型。这里测的每一条都对应一个具体的失败方式，不是覆盖率凑数。

import assert from 'node:assert/strict'
import test from 'node:test'
import { LAYOUT_VERSION, SegmentSet, layoutSignature, planSegments } from '../lib/engine/segments.js'

// ------------------------------------------------------------------ 切段

test('均分切段：首尾相接、无空洞、无重叠、覆盖整个文件', () => {
  const total = 1000
  const count = 7
  const plan = planSegments(total, count)

  assert.equal(plan.length, count)
  assert.equal(plan[0].start, 0)
  assert.equal(plan[count - 1].end, total - 1, '最后一段必须收到文件末尾')

  let covered = 0
  for (let i = 0; i < count; i += 1) {
    covered += plan[i].length
    if (i > 0) assert.equal(plan[i].start, plan[i - 1].end + 1, `第 ${i} 段必须紧接上一段`)
  }
  assert.equal(covered, total, '所有段加起来必须等于文件长度')
})

test('除不尽的余数由最后一段吃掉，不是均摊到每一段', () => {
  const plan = planSegments(10, 3) // 10 = 3 + 3 + 4
  assert.deepEqual(
    plan.map((s) => s.length),
    [3, 3, 4],
  )
})

test('段数等于文件大小时每段 1 字节，段数超过则拒绝', () => {
  assert.deepEqual(
    planSegments(3, 3).map((s) => s.length),
    [1, 1, 1],
  )
  assert.throws(() => planSegments(3, 4), RangeError)
})

test('非法参数一律拒绝，不做"尽力而为"', () => {
  assert.throws(() => planSegments(0, 1), RangeError)
  assert.throws(() => planSegments(100, 0), RangeError)
  assert.throws(() => planSegments(100.5, 2), RangeError)
  assert.throws(() => planSegments(100, -2), RangeError)
})

// ------------------------------------------------------------------ 布局签名

test('布局签名随总长或段数任一变化而变', () => {
  assert.equal(layoutSignature(1000, 8), `v${LAYOUT_VERSION}:1000:8`)
  assert.notEqual(layoutSignature(1000, 8), layoutSignature(1001, 8))
  assert.notEqual(layoutSignature(1000, 8), layoutSignature(1000, 9))
})

// ------------------------------------------------------------------ 进度

test('新建的集合什么都没下，next() 从第一段的开头开始', () => {
  const set = SegmentSet.create(1000, 4)
  assert.equal(set.doneBytes, 0)
  assert.equal(set.complete, false)
  assert.equal(set.remaining, 4)

  const next = set.next()
  assert.equal(next.index, 0)
  assert.equal(next.start, 0)
  assert.equal(next.end, 249)
  assert.equal(next.remaining, 250)
})

test('next() 给出的是**该段的剩余区间**，不是整段 —— 断点续传就体现在这里', () => {
  const set = SegmentSet.create(1000, 4)
  set.advance(0, 100)

  const next = set.next()
  assert.equal(next.index, 0, '第一段还没完，仍然从它继续')
  assert.equal(next.start, 100, '起点必须是已下字节处，而不是段的开头')
  assert.equal(next.remaining, 150)
})

test('一段满了就跳过它，处理下一段', () => {
  const set = SegmentSet.create(1000, 4)
  set.finish(0)
  const next = set.next()
  assert.equal(next.index, 1)
  assert.equal(next.start, 250)
})

test('全部完成后 next() 返回 undefined，complete 为真', () => {
  const set = SegmentSet.create(1000, 4)
  for (let i = 0; i < 4; i += 1) set.finish(i)
  assert.equal(set.complete, true)
  assert.equal(set.remaining, 0)
  assert.equal(set.doneBytes, 1000)
  assert.equal(set.next(), undefined)
})

test('越界写入被拒 —— 簿记绝不能超过真实段长', () => {
  const set = SegmentSet.create(1000, 4) // 每段 250
  assert.throws(() => set.advance(0, 251), RangeError, '超过段长')
  assert.throws(() => set.advance(0, 0), RangeError)
  assert.throws(() => set.advance(0, -1), RangeError)
  assert.throws(() => set.advance(4, 1), RangeError, '段索引越界')
  set.advance(0, 250) // 正好满，允许
  assert.equal(set.complete, false)
})

test('doneBytes 是所有段的和，不是最大段的偏移', () => {
  const set = SegmentSet.create(1000, 4)
  set.advance(0, 250)
  set.advance(2, 10)
  assert.equal(set.doneBytes, 260)
})

// ------------------------------------------------------------------ 恢复

test('恢复：布局一致时原样接上', () => {
  const original = SegmentSet.create(1000, 4)
  original.advance(0, 100)
  original.finish(1)
  const record = original.toRecord()

  const { set, reset } = SegmentSet.restore(record)
  assert.equal(reset, false)
  assert.deepEqual(set.parts, original.parts)
  assert.equal(set.next().index, 0)
  assert.equal(set.next().start, 100)
})

test('恢复：段数变了（布局不符）→ 整份作废，绝不"尽量复用"', () => {
  const record = { ...SegmentSet.create(1000, 4).toRecord(), count: 8, parts: new Array(8).fill(0) }
  record.layout = layoutSignature(1000, 4) // 签名还是旧的
  const { set, reset, reason } = SegmentSet.restore(record, 8, 1000)
  assert.equal(reset, true)
  assert.match(reason, /layout mismatch/)
  assert.equal(set.count, 8)
  assert.equal(set.doneBytes, 0)
})

test('恢复：记录坏了（parts 长度对不上）→ 也是整份作废', () => {
  const record = { layout: layoutSignature(1000, 4), totalBytes: 1000, count: 4, parts: [1, 2] }
  const { set, reset, reason } = SegmentSet.restore(record, 4, 1000)
  assert.equal(reset, true)
  assert.match(reason, /unusable/)
  assert.equal(set.doneBytes, 0)
})

test('恢复：某段声称超过段长 → 拒绝重建，不当它是"快完成了"', () => {
  const record = { layout: layoutSignature(1000, 4), totalBytes: 1000, count: 4, parts: [999, 0, 0, 0] }
  const { reset } = SegmentSet.restore(record, 4, 1000)
  assert.equal(reset, true, '超过段长必须整份作废，否则 complete 会说谎')
})

// ------------------------------------------------------- 以磁盘为准（底线之一）

test('adoptDiskLengths：磁盘长度覆盖簿记，并指出哪些段是垃圾', () => {
  const set = SegmentSet.create(1000, 4) // 每段 250
  const junk = set.adoptDiskLengths([250, 0, 260, 30])
  // 第 2 段磁盘上有 260 > 250 —— 是别的资源的残留，按 0 处理并报出来
  assert.deepEqual(junk, [2])
  assert.deepEqual(set.parts, [250, 0, 0, 30])
  assert.equal(set.remaining, 3, '第 0 段满了，剩下 1/2/3 三段都没完')
})

test('adoptDiskLengths：长度为负数或非整数同样视为垃圾', () => {
  const set = SegmentSet.create(1000, 4)
  const junk = set.adoptDiskLengths([-1, 1.5, 250, 0])
  assert.deepEqual(junk, [0, 1])
  assert.deepEqual(set.parts, [0, 0, 250, 0])
})

test('恢复之后 complete 一定与磁盘一致 —— 账本不能比磁盘超前', () => {
  const set = SegmentSet.create(1000, 4)
  for (let i = 0; i < 4; i += 1) set.finish(i) // 账本说全下完了
  assert.equal(set.complete, true)

  // 但磁盘上第 3 段只有 100 字节
  set.adoptDiskLengths([250, 250, 250, 100])
  assert.equal(set.complete, false, '磁盘没到齐就不能算完成')
  assert.equal(set.next().index, 3)
  assert.equal(set.next().start, 750 + 100)
})
