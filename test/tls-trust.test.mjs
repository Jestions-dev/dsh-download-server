/**
 * 两个 issue #10 的回归测试。
 *
 * 1. 系统根证书必须并进信任列表（mitmproxy / Fiddler / 校园网关都会往系统库塞自签根证书，
 *    Node 默认只认自己打包的那份，于是所有 HTTPS 任务在握手阶段失败）。
 *    `ca` 是**替换**而非追加，所以断言的是「不丢默认根」这个不变量，不是「一定多出证书」。
 * 2. `download_status` / `download_enqueue` 的字符串参数不能被静默忽略。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import tls from 'node:tls'
import { trustedCertificates, withTrustedCa, connectOptions, tlsHint } from '../lib/ca.js'
import { normalizeLimit, sortNewestFirst } from '../lib/tools.js'

const read = (kind) => {
  try {
    return tls.getCACertificates?.(kind) ?? []
  } catch {
    return []
  }
}

test('ca: the merged list never drops a default root', () => {
  const baseline = [...read('default'), ...read('bundled')]
  const extra = [...read('system'), ...read('extra')]
  const merged = trustedCertificates()

  if (baseline.length === 0) {
    // Old Node without the API: staying out of the way is the only safe choice,
    // because an explicit `ca` replaces the defaults.
    assert.equal(merged, undefined)
    return
  }

  const wouldAdd = new Set([...baseline, ...extra]).size > new Set(baseline).size
  if (!wouldAdd) {
    // Nothing new on this machine (system roots are often already in the bundle):
    // not overriding Node is correct, and the test must not demand otherwise.
    assert.equal(merged, undefined)
    return
  }

  assert.ok(Array.isArray(merged), 'extra roots exist, so a merged list is expected')
  const present = new Set(merged)
  for (const pem of baseline) assert.ok(present.has(pem), 'a default root went missing')
  assert.equal(present.size, merged.length, 'the merged list must not contain duplicates')
})

test('ca: system roots are actually reachable through the helpers', () => {
  const merged = trustedCertificates()
  const request = withTrustedCa({ method: 'GET' })
  const connect = connectOptions()
  assert.equal(request.method, 'GET', 'other options survive')
  if (merged) {
    assert.deepEqual(request.ca, merged)
    assert.deepEqual(connect.ca, merged)
  } else {
    assert.equal(request.ca, undefined)
    assert.deepEqual(connect, {})
  }
})

test('ca: a certificate failure gets a sentence the caller can act on', () => {
  const wrap = (code) => {
    const error = new Error('fetch failed')
    const inner = new Error('inner failure')
    inner.code = code
    error.cause = inner
    return error
  }

  // undici hides the real code in `cause`; the hint has to walk the chain.
  assert.match(tlsHint(wrap('UNABLE_TO_VERIFY_LEAF_SIGNATURE')), /system roots|channel: "aria2"/i)
  assert.match(tlsHint(wrap('CERT_HAS_EXPIRED')), /expired/i)
  assert.match(tlsHint(wrap('ERR_TLS_CERT_ALTNAME_INVALID')), /host name/i)
  assert.equal(tlsHint(wrap('ECONNRESET')), '', 'unrelated failures must not get certificate advice')
})

test('status: limit accepts "3" as well as 3', () => {
  assert.equal(normalizeLimit(3), 3)
  assert.equal(normalizeLimit('3'), 3)
  assert.equal(normalizeLimit(0), undefined)
  assert.equal(normalizeLimit(-1), undefined)
  assert.equal(normalizeLimit('abc'), undefined)
  assert.equal(normalizeLimit(1.5), undefined)
  assert.equal(normalizeLimit(undefined), undefined)
})

test('status: newest first still holds with the string form', () => {
  const jobs = [{ id: 'J#2', seq: 2 }, { id: 'J#10', seq: 10 }, { id: 'J#3', seq: 3 }]
  assert.deepEqual(sortNewestFirst(jobs).map((j) => j.id), ['J#10', 'J#3', 'J#2'])
})
