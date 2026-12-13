/**
 * 打开一条响应流。两个实现，能力不同，用途也不同。
 *
 * ## 为什么要有两个
 *
 * 实测（2026-12-06，寝室 500M 直连，清华 / 中科大镜像）：
 *
 * ```
 * 引擎（回环，无网络）        627 MB/s     机制本身没问题
 * undici  fetch（TLS）        4 MB/s      钉死，跟网络好坏无关
 * 引擎（明文 HTTP，undici）    35 MB/s     —— 明文就没事
 * node:https（TLS）           18–27 MB/s  跟 curl 一个量级
 * curl（Windows schannel）    27 MB/s
 * ```
 *
 * 也就是说：**undici 在 TLS 上做长时间字节搬运会被钉在 ~4 MB/s**，而 Node 自带的
 * `https` 不会。调 highWaterMark（解析层、socket 层都试过）、换 `request()` API，
 * 都没用。
 *
 * 但 undici 有 `node:https` 没有的能力：**代理 dispatcher**（CONNECT 隧道 / socks）。
 *
 * 所以按「这个任务要不要走代理」分流：
 *
 * ```
 * 不走代理   openViaNode    快，能吃满线路
 * 走代理     openViaUndici  慢，但能穿隧道
 * ```
 *
 * 两者的返回契约相同，`fetcher.js` 的校验与检测只有一份。
 */

import http from 'node:http'
import https from 'node:https'
import { fetch as undiciFetch } from '../http.js'
import { tlsHint, withTrustedCa } from '../ca.js'

/** abort 要长得像 abort，上层才能和真正的失败区分开。 */
function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/**
 * 默认 User-Agent。
 *
 * 不是礼貌问题，是**能不能下**的问题：`node:https` 默认不发 User-Agent，
 * 而中科大镜像对它直接回 403（undici 的 fetch 会自动加一个，所以以前没暴露）。
 * 调用方自己给了 User-Agent 时以调用方为准。
 */
export const DEFAULT_USER_AGENT = 'DLS/0.6 (+https://github.com/Jestions-dev/dsh-download-server)'

const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'proxy-authorization', 'www-authenticate'])

/**
 * Drop credentials from a header set before following a cross-origin redirect.
 * @param {Record<string,string>} headers
 * @returns {Record<string,string>}
 */
function stripSensitive(headers) {
  const out = {}
  for (const [name, value] of Object.entries(headers)) {
    if (!SENSITIVE_HEADERS.has(name.toLowerCase())) out[name] = value
  }
  return out
}

/** @param {Record<string,string>} headers */
function withDefaults(headers) {
  return { 'user-agent': DEFAULT_USER_AGENT, ...headers }
}

/** 要自己跟的跳转状态码。 */
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308])
const MAX_REDIRECTS = 5

/**
 * @typedef {object} OpenedResponse
 * @property {number} status
 * @property {{ get(name: string): string | null }} headers
 * @property {AsyncIterable<Uint8Array>} body
 * @property {() => void} close   立刻掐断，用于出错和 abort
 */

/**
 * Node 原生实现。没有代理时的快路径。
 *
 * @param {object} options
 * @param {string} options.url
 * @param {Record<string,string>} [options.headers]
 * @param {string} [options.method]   'GET'（默认）或 'HEAD'
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.redirects] 已跟随的跳转次数（内部用）
 * @returns {Promise<OpenedResponse>}
 */
export function openViaNode({ url, headers = {}, method = 'GET', signal, redirects = 0 }) {
  return new Promise((resolve, reject) => {
    let parsed
    try {
      parsed = new URL(url)
    } catch {
      reject(new TypeError(`invalid URL: ${url}`))
      return
    }
    const mod = parsed.protocol === 'http:' ? http : https
    if (signal?.aborted) {
      reject(abortError())
      return
    }

    const request = mod.request(
      parsed,
      // 系统根证书并进来：Node 的默认 CA 只管它自己打包的那份，不管操作系统信任库。
      // 装了 mitmproxy / Fiddler 一类自签根证书的机器上，不这么做**所有 HTTPS 任务**
      // 都会在握手阶段报 unable to verify the first certificate（issue #10）。
      withTrustedCa({ method, headers: withDefaults(headers) }),
      (response) => {
      const status = response.statusCode ?? 0
      const location = response.headers.location

      // 自己跟跳转。undici 的 fetch 自动跟，Node 的 http.request 不跟 ——
      // 不补这一手，GitHub Release 会拿到 301/302 的正文（它 302 到一个签名 URL
      // 落在 release-assets.githubusercontent.com），被当成 HTTP 错误重试到失败。
      // Range 头在 307/302 上继续带，GitHub 的签名地址接受它。
      if (REDIRECT_STATUS.has(status) && location && redirects < MAX_REDIRECTS) {
        cleanup()
        settled = true
        response.destroy()
        const next = new URL(location, url)
        openViaNode({
          url: next.href,
          // A redirect to another origin must not receive this origin's
          // credentials. Only same-origin hops keep the full header set.
          headers: next.origin === new URL(url).origin ? headers : stripSensitive(headers),
          method,
          signal,
          redirects: redirects + 1,
        })
          .then(resolve, reject)
        return
      }

      // 这里**不能** cleanup()。2026-12-09 的审查发现：以前一拿到响应头就把 abort
      // 监听摘掉，于是 fetcher 的 ticker 判 stall 时调 controller.abort() 打不到
      // socket 上 —— 服务器保持连接但不再吐字节的话，for await 会永远等下去，
      // 取消同样失效。监听留到正文关闭为止。
      live = response
      settled = true
      resolve({
        status,
        headers: { get: (name) => response.headers[name.toLowerCase()] ?? null },
        body: response,
        close: () => {
          cleanup()
          response.destroy()
          request.destroy()
        },
      })
    })

    /** 已经拿到、但还没读完的响应体；abort 时要一起销毁。 */
    let live = null
    let settled = false
    const onAbort = () => {
      request.destroy()
      live?.destroy()
      if (!settled) {
        settled = true
        reject(abortError())
      }
    }
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    request.on('error', (error) => {
      cleanup()
      if (settled) return
      settled = true
      // Same reason as in transport.js: name the fix, not just the symptom.
      const hint = tlsHint(error)
      if (hint && !String(error?.message ?? '').includes(hint)) error.message = `${error.message}${hint}`
      reject(signal?.aborted ? abortError() : error)
    })
    request.end()
  })
}

/**
 * undici 实现。走代理时才有用的那条路。
 *
 * @param {object} options
 * @param {string} options.url
 * @param {Record<string,string>} [options.headers]
 * @param {string} [options.method]
 * @param {AbortSignal} [options.signal]
 * @param {object} [options.dispatcher]
 * @returns {Promise<OpenedResponse>}
 */
export async function openViaUndici({ url, headers = {}, method = 'GET', signal, dispatcher }) {
  const response = await undiciFetch(url, {
    method,
    headers: withDefaults(headers),
    ...(signal ? { signal } : {}),
    ...(dispatcher ? { dispatcher } : {}),
  })
  return {
    status: response.status,
    headers: { get: (name) => response.headers.get(name) },
    // web stream 在 Node 里可以 for await，和 Node Readable 的用法一致
    body: response.body,
    close: () => {
      response.body?.cancel?.().catch(() => {})
    },
  }
}

/**
 * 这个任务该用哪个实现。
 *
 * 判据只有一条：**有没有代理 dispatcher**。这也是 per-job proxy 存在的理由 ——
 * 下国内镜像时不该绕美国节点，那时候既没必要，也把快的路换成慢的。
 *
 * @param {{ dispatcher?: object }} [options]
 * @returns {(options: object) => Promise<OpenedResponse>}
 */
export function pickOpener({ dispatcher } = {}) {
  return dispatcher ? openViaUndici : openViaNode
}
