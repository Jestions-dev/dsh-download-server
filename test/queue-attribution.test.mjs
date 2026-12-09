// 摘要失败时的归因规则（2026-12-09）。
//
// 只把「最后那条源」拉黑，等于拿运气当证据：混源下载里 8 条并发可能来自 3 个镜像，
// 谁撒的谎其实不知道。所以规则是——
//   · 只有一个源交付过字节 → 就是它，拉黑
//   · 多个源交付过字节     → 一个都不拉黑，改成「一次只用一条源」隔离着试
//   · 0 字节的源不算嫌犯   → 它连内容都没参与

import assert from 'node:assert/strict'
import test from 'node:test'
import { contentFailureAdvice } from '../lib/queue.js'

test('只有一个源交付过字节 → 能直接指认', () => {
  const advice = contentFailureAdvice([{ host: 'a.example', bytes: 1024 }])
  assert.equal(advice.multiSource, false)
  assert.equal(advice.contributors.length, 1)
})

test('多个源都交付过字节 → 无法指认，只能隔离', () => {
  const advice = contentFailureAdvice([
    { host: 'a.example', bytes: 1024 },
    { host: 'b.example', bytes: 2048 },
    { host: 'c.example', bytes: 512 },
  ])
  assert.equal(advice.multiSource, true)
  assert.deepEqual(
    advice.contributors.map((c) => c.host),
    ['a.example', 'b.example', 'c.example'],
  )
})

test('0 字节的源不算嫌犯', () => {
  const advice = contentFailureAdvice([
    { host: 'good.example', bytes: 4096 },
    { host: 'dead.example', bytes: 0 },
    { host: 'never-connected.example' },
  ])
  assert.equal(advice.multiSource, false, '只有一个源真的交付了字节')
  assert.deepEqual(
    advice.contributors.map((c) => c.host),
    ['good.example'],
  )
})

test('没有账本时按「无法指认」处理，不误伤任何源', () => {
  const advice = contentFailureAdvice(undefined)
  assert.equal(advice.multiSource, false)
  assert.deepEqual(advice.contributors, [])
})
