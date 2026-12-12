import test from 'node:test'
import assert from 'node:assert/strict'
import { sortNewestFirst } from '../lib/tools.js'

test('status orders newest first, with an id fallback for old records', () => {
  const withSeq = [{ id: 'J#10', seq: 10 }, { id: 'J#117', seq: 117 }, { id: 'J#100', seq: 100 }]
  assert.deepEqual(sortNewestFirst(withSeq).map((j) => j.id), ['J#117', 'J#100', 'J#10'])
  const withoutSeq = [{ id: 'J#9' }, { id: 'J#118' }, { id: 'J#30' }]
  assert.deepEqual(sortNewestFirst(withoutSeq).map((j) => j.id), ['J#118', 'J#30', 'J#9'])
  assert.deepEqual(sortNewestFirst([]), [])
})
