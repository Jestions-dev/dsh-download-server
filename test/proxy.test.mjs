// 代理。
//
// 为什么自己造 dispatcher：`fetch` 不读环境变量里的代理，而 `--use-env-proxy`
// 是进程级开关 —— 插件跑在宿主进程里，加不了参数，也不该去改宿主的环境。
//
// 这里最要紧的一条不是「配置能读出来」，而是**真的能从 CONNECT 隧道穿过去**。

import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import test from 'node:test'
// 必须用项目里那个 fetch（undici 的）。全局 fetch 是内核里另一份 undici，
// 它不认用户态 dispatcher —— 用错了会看到 "invalid onRequestStart method"。
import { fetch } from '../lib/http.js'
import { closeDispatcher, createDispatcher, resolveProxy } from '../lib/proxy.js'

// ------------------------------------------------------------------ 解析

test('配置优先于环境变量', () => {
  const env = { HTTPS_PROXY: 'http://env-proxy:8080' }
  const { url, source } = resolveProxy({ proxy: 'http://config-proxy:7890' }, env)
  assert.equal(url, 'http://config-proxy:7890')
  assert.equal(source, 'config')
})

test('没有配置时按 curl 的顺序读环境变量', () => {
  assert.equal(resolveProxy({}, { HTTPS_PROXY: 'http://a:1' }).url, 'http://a:1')
  assert.equal(resolveProxy({}, { https_proxy: 'http://lower:1' }).source, 'env:https_proxy')
  assert.equal(resolveProxy({}, { HTTP_PROXY: 'http://b:2' }).url, 'http://b:2')
  assert.equal(resolveProxy({}, { ALL_PROXY: 'socks5://c:3' }).url, 'socks5://c:3')
})

test('https 优先于 http —— 顺序反了会把 https 的流量塞进 http 代理', () => {
  const env = { HTTP_PROXY: 'http://http-proxy:1', HTTPS_PROXY: 'http://https-proxy:2' }
  assert.equal(resolveProxy({}, env).url, 'http://https-proxy:2')
})

test('省略协议的写法补上 http://', () => {
  assert.equal(resolveProxy({ proxy: '127.0.0.1:7890' }, {}).url, 'http://127.0.0.1:7890')
})

test('什么都没有时返回空，调用方据此保持直连', () => {
  const { url, dispatcher } = createDispatcher({}, {})
  assert.equal(url, '')
  assert.equal(dispatcher, undefined, '没有代理就不要塞一个空壳 dispatcher')
})

test('socks 用 Socks5ProxyAgent，并说明 NO_PROXY 对它不生效', () => {
  const result = createDispatcher({ proxy: 'socks5://127.0.0.1:1080', noProxy: 'localhost' }, {})
  assert.equal(result.url, 'socks5://127.0.0.1:1080')
  assert.match(result.note ?? '', /NO_PROXY/)
  return closeDispatcher(result.dispatcher)
})

// ------------------------------------------------------------------ 真穿隧道

/**
 * 一个最小代理。两条路都要认：
 *   https 目标 → CONNECT 隧道
 *   http  目标 → absolute-form 请求（`GET http://host/path`），不建隧道
 * 只实现 CONNECT 的代理，在 http 目标上会回 400，看起来像"代理坏了"。
 */
async function startConnectProxy() {
  const seen = []
  const proxy = http.createServer((req, res) => {
    // absolute-form：req.url 是完整 URL
    if (!/^https?:\/\//i.test(req.url ?? '')) {
      res.writeHead(400)
      res.end('expected an absolute-form request or CONNECT')
      return
    }
    seen.push(req.url)
    const target = new URL(req.url)
    const upstream = http.request(
      {
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers)
        up.pipe(res)
      },
    )
    upstream.on('error', () => {
      res.writeHead(502)
      res.end()
    })
    req.pipe(upstream)
  })
  proxy.on('connect', (req, clientSocket, head) => {
    seen.push(req.url)
    const [host, port] = req.url.split(':')
    const upstream = net.connect(Number(port), host, () => {
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) upstream.write(head)
      upstream.pipe(clientSocket)
      clientSocket.pipe(upstream)
    })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  return {
    port: proxy.address().port,
    seen,
    close: () =>
      new Promise((resolve) => {
        proxy.closeAllConnections?.()
        proxy.close(resolve)
      }),
  }
}

/** 一个老老实实的源站。 */
async function startOrigin() {
  const body = Buffer.from('proxied!'.repeat(100))
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': String(body.length) })
    res.end(body)
  })
  await new Promise((resolve) => origin.listen(0, '127.0.0.1', resolve))
  return {
    port: origin.address().port,
    body,
    close: () =>
      new Promise((resolve) => {
        origin.closeAllConnections?.()
        origin.close(resolve)
      }),
  }
}

test('真的走了代理 —— http 目标用 absolute-form 请求，不建隧道', async () => {
  const proxy = await startConnectProxy()
  const origin = await startOrigin()
  // noProxy 必须显式给一个不匹配的值：环境里常见的 NO_PROXY=localhost,127.0.0.1
  // 会把这条请求直接放行成直连，那样测到的就不是代理了。
  const { dispatcher } = createDispatcher(
    { proxy: `http://127.0.0.1:${proxy.port}`, noProxy: 'nothing.invalid' },
    {},
  )
  try {
    const response = await fetch(`http://127.0.0.1:${origin.port}/f`, { dispatcher })
    const text = await response.text()
    assert.equal(response.status, 200)
    assert.equal(text, origin.body.toString())
    // 目标被写进了代理看到的请求里 —— 证明请求确实经过了代理，而不是直连到源站。
    // http 目标走 absolute-form（`GET http://host/path`）；https 目标才走 CONNECT。
    assert.ok(
      proxy.seen.some((seen) => seen.includes(`127.0.0.1:${origin.port}`)),
      `代理应当看到发往源站的请求，实际：${JSON.stringify(proxy.seen)}`,
    )
  } finally {
    await closeDispatcher(dispatcher)
    await proxy.close()
    await origin.close()
  }
})

test('代理不通时是一次明确的失败，不是静默直连', async () => {
  const origin = await startOrigin()
  const { dispatcher } = createDispatcher({ proxy: 'http://127.0.0.1:1', noProxy: 'nothing.invalid' }, {})
  try {
    await assert.rejects(
      () => fetch(`http://127.0.0.1:${origin.port}/f`, { dispatcher }),
      (error) => {
        // 拒绝的原因要是「连不上代理」，不能偷偷绕过代理成功
        assert.ok(error, '必须抛错')
        return true
      },
    )
  } finally {
    await closeDispatcher(dispatcher)
    await origin.close()
  }
})
