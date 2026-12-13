/**
 * 代理。
 *
 * 为什么不能让 Node 自己搞定：`fetch` 不读环境变量里的代理。Node 22.23 有
 * `--use-env-proxy`（以及等价的 `NODE_USE_ENV_PROXY=1`），但那是**进程级开关**，
 * 而 DLS 是一个插件，跑在宿主的进程里 —— 加不了命令行参数，也不该去改宿主的环境。
 *
 * 所以自己构造 undici 的 dispatcher。选 `EnvHttpProxyAgent` 而不是裸 `ProxyAgent`，
 * 是因为它同时管三件事：显式给的地址、环境变量兜底、以及每条请求按 `NO_PROXY` 决定
 * 走不走代理 —— 最后这件自己写很容易写错（`.example.com` 与 `example.com` 的语义不同）。
 *
 * **探测和传输必须用同一个 dispatcher。** 只让其中一个走代理，会因为「探测拿到 A 的
 * 长度、传输从 B 拿字节」而误判成文件被换掉 —— 压缩那次就是这么伪装的。
 */

import { Agent, EnvHttpProxyAgent, Socks5ProxyAgent } from 'undici'
import { connectOptions } from './ca.js'

/** 顺序与 curl 一致：先 https，再 http，最后 all。大小写两种写法都认。 */
const ENV_KEYS = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY']

/**
 * 这次到底走不走代理、走哪条。
 *
 * 单独拎出来是为了诊断：`download_status` 要能回答「这个慢，是不是代理没生效」。
 *
 * @param {{ proxy?: string, noProxy?: string }} [config]
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ url: string, source: string }}
 */
export function resolveProxy(config = {}, env = process.env) {
  const explicit = (config.proxy ?? '').trim()
  if (explicit) return { url: normalize(explicit), source: 'config' }
  for (const key of ENV_KEYS) {
    const value = (env[key] ?? '').trim()
    if (value) return { url: normalize(value), source: `env:${key}` }
  }
  return { url: '', source: 'none' }
}

/** `127.0.0.1:7890` 这种省略协议的写法很常见，补上 http:// */
export function normalize(url) {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`
}

/**
 * 单个任务该走哪条代理。
 *
 * 任务级取值有三种：
 *   'auto'（或不填）  跟随配置 / 环境变量
 *   'off'            强制直连 —— 下国内镜像时用，别绕一圈美国节点
 *   'http://…'       这一条任务用指定的代理
 *
 * 为什么要有 per-job：走不走代理不只是「快一点慢一点」，它决定了用哪个 HTTP 实现
 * （见 lib/engine/open.js）。直连能用能吃满线路的 node:https，代理只能用 undici。
 *
 * @param {string} [spec]
 * @param {{ proxy?: string, noProxy?: string }} [config]
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ url: string, source: string }}
 */
export function resolveJobProxy(spec, config = {}, env = process.env) {
  const value = (spec ?? '').trim()
  if (value === 'off') return { url: '', source: 'job:off' }
  if (value && value !== 'auto') return { url: normalize(value), source: 'job:explicit' }
  return resolveProxy(config, env)
}

/** @param {string} url */
function isSocks(url) {
  return /^socks[45h]?:\/\//i.test(url)
}

/**
 * 只按 url 建一个 dispatcher（不做 config/env 解析）。给 per-job 复用。
 * @param {string} url
 * @param {string} [noProxy]
 * @returns {import('undici').Dispatcher | undefined}
 */
export function dispatcherForUrl(url, noProxy = '') {
  if (!url) return undefined
  // Socks5ProxyAgent's `connect` is a connector *function*. Its TLS options are
  // `requestTls` (the target). Passing an object here broke every SOCKS download.
  if (isSocks(url)) return new Socks5ProxyAgent(url, { requestTls: connectOptions() })
  return new EnvHttpProxyAgent({
    httpProxy: url,
    httpsProxy: url,
    ...(noProxy.trim() ? { noProxy: noProxy.trim() } : {}),
    // connect: direct + CONNECTed target; proxyTls: an https:// proxy itself.
    connect: connectOptions(),
    proxyTls: connectOptions(),
  })
}

/**
 * 建一个 dispatcher。没有代理时返回 undefined —— 调用方据此保持直连，
 * 而不是塞一个空壳进去。
 *
 * @param {{ proxy?: string, noProxy?: string }} [config]
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ dispatcher: import('undici').Dispatcher | undefined, url: string, source: string, note?: string }}
 */
export function createDispatcher(config = {}, env = process.env) {
  const { url, source } = resolveProxy(config, env)
  const noProxy = (config.noProxy ?? env.no_proxy ?? env.NO_PROXY ?? '').trim()

  if (!url) {
    // 没有代理但还是要把 NO_PROXY 记下来：环境里可能只有 NO_PROXY，那不影响直连。
    return { dispatcher: undefined, url: '', source: 'none' }
  }

  if (isSocks(url)) {
    // socks 走不了 EnvHttpProxyAgent（它只会 CONNECT 到 HTTP 代理）。
    // 代价是 NO_PROXY 对 socks 不生效 —— 单独说清楚，别让人以为它管用。
    return {
      dispatcher: new Socks5ProxyAgent(url, { requestTls: connectOptions() }),
      url,
      source,
      ...(noProxy ? { note: 'NO_PROXY 对 socks 代理不生效' } : {}),
    }
  }

  const dispatcher = new EnvHttpProxyAgent({
    httpProxy: url,
    httpsProxy: url,
    ...(noProxy ? { noProxy } : {}),
    connect: connectOptions(),
    proxyTls: connectOptions(),
  })
  return { dispatcher, url, source }
}

/**
 * 关掉它。ProxyAgent 会各自持有连接池，不关的话进程退出前 socket 还挂着。
 * @param {import('undici').Dispatcher} [dispatcher]
 */
export async function closeDispatcher(dispatcher) {
  if (!dispatcher) return
  await dispatcher.close().catch(() => {})
}

/**
 * 没有代理时，给走 undici 的那条通道（transport 的直连）一个信任系统根证书的
 * dispatcher。返回 undefined 表示「和 Node 默认一样」，此时不塞空壳。
 *
 * 注意：**不要把这个交给 Engine**。引擎见到 dispatcher 就会从 node:https 换成
 * undici fetch，而两者在 TLS 上的吞吐差一个数量级（18-47 MB/s → ~4 MB/s）。
 *
 * @returns {import('undici').Dispatcher | undefined}
 */
export function directDispatcher() {
  const connect = connectOptions()
  if (!connect.ca) return undefined
  return new Agent({ connect })
}
