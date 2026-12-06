// 镜像的「探活 + 记住死的」。
//
// 背景：镜像表里曾有两条个人免费反代（ghproxy.net / raw.gitmirror.com），
// 一个月内两个域名都没了。死镜像本身的代价不大 —— 每次撞一下而已 ——
// 但如果主机是「能解析但不响应」，那就是每次 5 秒超时。所以：
//
//   探活     用 HEAD（已有 5 秒超时），和源比长度/ETag
//   记忆     连不上的按 **host** 记住，后续 job 直接跳过
//   不记忆   返回 404 的只是「这个镜像没这个文件」，不能判这个 host 死了

import assert from 'node:assert/strict'
import test from 'node:test'
import { Transport } from '../lib/transport.js'

/**
 * 造一个替身 fetch，按 url 决定行为，并记录每次调用。
 * 用注入而不是替换 globalThis：transport 用的是 undici 的 fetch（lib/http.js），
 * 替换全局对它是无效的 —— 那会让测试假装通过了。
 * @param {(url: string) => Response | Promise<Response>} handler
 */
function stubFetch(handler) {
  const calls = []
  const impl = async (url) => {
    calls.push(String(url))
    return handler(String(url))
  }
  return { calls, impl }
}

const okHead = (length = 100) =>
  new Response(null, { status: 200, headers: { 'content-length': String(length), etag: '"v1"' } })

const URLS = ['https://origin.test/f.bin', 'https://mirror.test/f.bin']

test('连不上的镜像会被丢掉，并按 host 记住 —— 后续 job 不再探它', async () => {
  const stub = stubFetch((url) => {
    if (url.includes('mirror.test')) throw new TypeError('fetch failed')
    return okHead()
  })
  try {
    const transport = new Transport({ mirrorDeadMinutes: 30, fetchImpl: stub.impl }, () => {})

    const first = await transport.verifiedUrls(URLS)
    assert.deepEqual(first, ['https://origin.test/f.bin'], '连不上的镜像不能进候选')
    assert.equal(stub.calls.filter((u) => u.includes('mirror.test')).length, 1, '第一次探了一次')
    assert.ok(transport.deadMirrors.has('mirror.test'), '应当记住这个 host')

    const second = await transport.verifiedUrls(URLS)
    assert.deepEqual(second, ['https://origin.test/f.bin'])
    assert.equal(
      stub.calls.filter((u) => u.includes('mirror.test')).length,
      1,
      '第二次不该再探已知死掉的 host',
    )
  } finally {
  }
})

test('过期的「死」记录会重新探一次', async () => {
  const stub = stubFetch((url) => {
    if (url.includes('mirror.test')) throw new TypeError('fetch failed')
    return okHead()
  })
  try {
    const transport = new Transport({ mirrorDeadMinutes: 0, fetchImpl: stub.impl }, () => {})
    await transport.verifiedUrls(URLS)
    await transport.verifiedUrls(URLS)
    assert.equal(
      stub.calls.filter((u) => u.includes('mirror.test')).length,
      2,
      'TTL 为 0 时每次都要重新探',
    )
  } finally {
  }
})

test('镜像返回 404 不算 host 死了 —— 只是这个镜像没这个文件', async () => {
  const stub = stubFetch((url) => {
    if (url.includes('mirror.test')) return new Response(null, { status: 404 })
    return okHead()
  })
  try {
    const transport = new Transport({ mirrorDeadMinutes: 30, fetchImpl: stub.impl }, () => {})
    const urls = await transport.verifiedUrls(URLS)
    assert.deepEqual(urls, ['https://origin.test/f.bin'], '长度对不上，不能进候选')
    assert.equal(transport.deadMirrors.has('mirror.test'), false, '404 不能判成 host 死了')

    // 下一次仍然会探它 —— 也许那个文件后来同步过来了
    await transport.verifiedUrls(URLS)
    assert.equal(stub.calls.filter((u) => u.includes('mirror.test')).length, 2)
  } finally {
  }
})

test('长度和 ETag 都对得上的镜像会被保留', async () => {
  const stub = stubFetch(() => okHead(100))
  try {
    const transport = new Transport({ fetchImpl: stub.impl }, () => {})
    const urls = await transport.verifiedUrls(URLS)
    assert.deepEqual(urls, URLS, '同源校验通过就该用')
  } finally {
  }
})
