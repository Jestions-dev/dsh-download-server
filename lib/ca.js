/**
 * 系统证书。
 *
 * Node 的默认根证书是**打包在二进制里**的那一份，不含操作系统信任库。于是同一个 URL：
 *
 *   Invoke-WebRequest（Windows 证书库）    200
 *   node https（默认 CA）                  UNABLE_TO_VERIFY_LEAF_SIGNATURE
 *   node --use-system-ca（系统 CA）        200
 *
 * 这不是罕见配置：mitmproxy / Fiddler / 部分安全软件 / 校园或公司网关都会往系统库塞自签根证书。
 * 出问题的机器上**所有 HTTPS 任务都在 TLS 握手失败**，而错误信息只让人去加命令行参数 ——
 * 在插件里跑的用户根本没有那个命令行（issue #10，2026-12-13 实测）。
 *
 * 关键事实：`ca` 选项是**替换**默认信任列表，不是追加（实测 `ca: []` 立刻
 * UNABLE_TO_GET_ISSUER_CERT_LOCALLY）。所以合并时必须把默认那份也算进去。
 */

import tls from 'node:tls'

/** @type {string[] | undefined | null} null = 还没算过 */
let cached = null

const read = (kind) => {
  try {
    return tls.getCACertificates?.(kind) ?? []
  } catch {
    return []
  }
}

/**
 * @returns {string[] | undefined} undefined 表示「和默认一样，别覆盖」
 */
export function trustedCertificates() {
  if (cached !== null) return cached ?? undefined

  // 不用我们时 Node 会用的那份。'default' 可能被宿主的
  // tls.setDefaultCACertificates() 改过，那是绝不能丢的；'bundled' 是二进制里
  // 自带的 Mozilla 集合。
  const baseline = [...read('default'), ...read('bundled')]
  if (baseline.length === 0) {
    // 老 Node 没这些 API：宁可什么都不做，也不要塞一个残缺列表。
    cached = undefined
    return undefined
  }

  const extra = [...read('system'), ...read('extra')]
  const merged = [...new Set([...baseline, ...extra])]
  // Compare unique against unique: `default` and `bundled` overlap almost fully, so
  // `merged.length > baseline.length` compares 194 against 290 and never fires.
  const baselineUnique = new Set(baseline).size
  // 没有新东西就不覆盖：更快，也更不容易出意外。
  cached = merged.length > baselineUnique ? merged : undefined
  return cached
}

/**
 * `https.request` 的选项：把系统根证书并进去。
 * @param {Record<string, any>} [options]
 * @returns {Record<string, any>}
 */
export function withTrustedCa(options = {}) {
  const ca = trustedCertificates()
  return ca ? { ...options, ca } : options
}

/**
 * undici agent 的 TLS 选项。用在 `connect`（直连与 CONNECT 目标）、
 * `requestTls`（socks 的目标）、`proxyTls`（https 代理自己）。
 * @returns {{ ca?: string[] }}
 */
export function connectOptions() {
  const ca = trustedCertificates()
  return ca ? { ca } : {}
}

/** 诊断用：现在到底信多少条。 */
export function trustSummary() {
  const ca = trustedCertificates()
  // Count unique: `default` and `bundled` are almost the same list, and summing
  // both produced a baseline larger than the merged result (negative "added").
  const baseline = new Set([...read('default'), ...read('bundled')]).size
  return {
    baseline,
    total: ca?.length ?? baseline,
    systemAdded: ca ? ca.length - baseline : 0,
  }
}

/**
 * Can this runtime read the system store at all?
 *
 * `tls.getCACertificates` arrived in Node 22.15. Older runtimes (and some Electron
 * builds) simply do not have it, and then the merge is a no-op — which is safe but
 * does not fix anything. Say so out loud instead of pretending.
 *
 * @returns {{ available: boolean, version: string }}
 */
export function caSupport() {
  const available = typeof tls.getCACertificates === 'function'
  return { available, version: process.versions.node }
}

const TRUST_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'CERT_UNTRUSTED',
])

/**
 * 给 TLS 类错误补一句能照做的话。不是错误码翻译，是「下一步做什么」。
 *
 * 要沿着 `cause` 链找：undici 把证书错误包成 `fetch failed`，真正的 code
 * 在 `error.cause` 里（审查指出：只看顶层等于永远不生效）。
 * 也不能把所有证书问题都归因于系统根：过期和域名不匹配是另一回事。
 *
 * @param {any} error
 * @returns {string} 不需要补时返回空串
 */
export function tlsHint(error) {
  const chain = []
  let node = error
  for (let depth = 0; node && depth < 5; depth += 1) {
    chain.push(node)
    node = node?.cause
  }
  const codes = chain.map((item) => item?.code).filter(Boolean)
  const joined = codes.join(' ')

  if (codes.some((code) => TRUST_CODES.has(code))) {
    return (
      ' — this machine trusts a root certificate that Node does not (mitmproxy / Fiddler / ' +
      'corporate or campus proxy). DLS merges the system roots now, so restart DSH to pick that up; ' +
      'until then pass channel: "aria2" for this job, which uses its own TLS stack.'
    )
  }
  if (/CERT_HAS_EXPIRED|CERT_NOT_YET_VALID/.test(joined)) {
    return ' — the server certificate is expired or not valid yet, so retrying will not help.'
  }
  if (/ERR_TLS_CERT_ALTNAME_INVALID/.test(joined)) {
    return ' — the certificate does not cover this host name; the source is misconfigured or intercepted.'
  }
  return ''
}
