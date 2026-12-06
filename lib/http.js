/**
 * 全项目共用同一个 `fetch`。
 *
 * **必须是 undici 导出的那一个，不能用全局 `fetch`。**
 *
 * Node 把 undici 编译进内核，那是**另一份** undici；而代理要的 dispatcher
 * （`ProxyAgent` / `EnvHttpProxyAgent`）只能从 npm 上的 undici 构造。两份的 handler
 * 接口不兼容，实测把用户态 dispatcher 传给全局 fetch 会得到：
 *
 *   TypeError: fetch failed
 *     cause: invalid onRequestStart method
 *
 * 所以凡是要走代理的请求，都得用 undici 自己的 fetch。集中在这里，是为了不让
 * 某处又悄悄用回全局的那个 —— 那种错误只在「配了代理」时才出现，平时看不出来。
 */

import { fetch as undiciFetch } from 'undici'

/** 与全局 fetch 同签名，额外支持 `dispatcher`。 */
export const fetch = undiciFetch
