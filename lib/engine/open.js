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

/** @param {Record<string,string>} headers */
function withDefaults(headers) {
  return { 'user-agent': DEFAULT_USER_AGENT, ...headers }
}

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
 * @returns {Promise<OpenedResponse>}
 */
export function openViaNode({ url, headers = {}, method = 'GET', signal }) {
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

    const request = mod.request(parsed, { method, headers: withDefaults(headers) }, (response) => {
      cleanup()
      resolve({
        status: response.statusCode ?? 0,
        headers: { get: (name) => response.headers[name.toLowerCase()] ?? null },
        body: response,
        close: () => {
          response.destroy()
          request.destroy()
        },
      })
    })

    const onAbort = () => {
      request.destroy()
      reject(abortError())
    }
    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    request.on('error', (error) => {
      cleanup()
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
