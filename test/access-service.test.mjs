import assert from 'node:assert/strict'
import test from 'node:test'
import { readService, resolveAccess } from '../lib/access.js'

// Cordis 语义：未 inject 的服务属性读取会抛。这里用一个 getter 复现它。
const throwingCtx = {
  get sandboxPolicy() {
    throw new Error('cannot get property "sandboxPolicy" without inject')
  },
}

test('readService 吞掉 Cordis 的「未 inject」异常', () => {
  assert.equal(readService(throwingCtx, 'sandboxPolicy'), null)
  assert.equal(readService(undefined, 'sandboxPolicy'), null)
  assert.equal(readService({}, 'sandboxPolicy'), null)
})

test('resolveAccess 在服务读取抛异常时返回 null，而不是崩溃', () => {
  assert.equal(resolveAccess(throwingCtx, { id: 's1' }), null)
})
