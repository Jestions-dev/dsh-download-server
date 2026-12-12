/**
 * Config is validated at load (audit 2026-12-12, issue #8 M3). A typo in a
 * profile must fail with the key named, not silently become a default.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../lib/index.js'

/** Minimal cordis context: enough for apply() to reach config parsing. */
function fakeContext() {
  const warns = []
  const ctx = {
    inject: () => {},
    logger: () => ({ info() {}, warn: (message) => warns.push(message), error() {} }),
    on: () => {},
    warns,
  }
  return ctx
}

test('config: an unknown key is reported, not swallowed', async () => {
  const ctx = fakeContext()
  await apply(ctx, { madeUpSetting: 1 }).catch(() => {})
  assert.ok(
    ctx.warns.some((message) => message.includes('madeUpSetting')),
    `expected a warning naming the key, got: ${ctx.warns.join(' | ')}`,
  )
})

test('config: a value of the wrong type fails loudly with the key named', async () => {
  await assert.rejects(
    () => apply(fakeContext(), { connectionsPerJob: 'many' }),
    (error) => /connectionsPerJob/.test(error.message),
  )
})

test('config: an out-of-range value fails loudly', async () => {
  await assert.rejects(
    () => apply(fakeContext(), { checkpointSeconds: 0 }),
    (error) => /checkpointSeconds/.test(error.message),
  )
  await assert.rejects(
    () => apply(fakeContext(), { btDht: 'yes' }),
    (error) => /btDht/.test(error.message),
  )
})

test('config: an inert key is accepted but called out', async () => {
  const ctx = fakeContext()
  await apply(ctx, { keepCompletedRecords: 50 }).catch(() => {})
  assert.ok(ctx.warns.some((message) => message.includes('keepCompletedRecords')))
})
