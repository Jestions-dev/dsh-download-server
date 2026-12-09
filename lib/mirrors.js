/**
 * Mirror expansion for well-known hosts.
 *
 * Pure functions only: no network, no state. The point is to turn one URL into
 * a small ordered list so the transport can fall back when the origin is slow or
 * blocked — the original URL always stays first.
 *
 * What this deliberately does NOT do: prove that a mirror serves the same bytes.
 * A third-party mirror can return an older build, an HTML error page, or worse.
 * Only `expectSha256` can prove that, and it is checked after the download. The
 * mitigation here is `#verifiedUrls` in `transport.js` (HEAD + length/ETag match)
 * plus the dead-mirror memory there, and the cooldown in `queue.js`.
 *
 * ## Who may go in this table
 *
 * **Institutional mirrors only: universities, well-known companies, community
 * projects with an owner who is not a single hobbyist.** No personal free
 * proxies — they are the ones that die.
 *
 * Evidence, 2026-12-06: two rules were removed because their hosts were gone
 * (no A record at the authoritative nameservers, not just local DNS pollution):
 *
 *   ghproxy.net        personal reverse proxy  → domain gone
 *   raw.gitmirror.com  personal reverse proxy  → domain gone (gitmirror.com too)
 *
 * Both survived less than a year. `gh-proxy.com` and `ghfast.top` are the same
 * kind of service and are deliberately **not** used here even though they
 * resolve today — swapping one hobby proxy for another just resets the clock.
 *
 * That leaves GitHub Releases and `raw.githubusercontent.com` with **no mirror**,
 * which is the honest outcome:
 *
 *   - TUNA/USTC do mirror GitHub releases, but their directories are keyed by the
 *     release *title* ("Ventoy 1.1.19 release"), not the tag (`v1.1.19`). The tag
 *     is all a download URL carries, so the rewrite cannot be done mechanically.
 *     Reaching for `LatestRelease/` instead would hand back a different version
 *     whenever the newest release moved — and a wrong-length mirror is worse than
 *     no mirror, because the resume gate reads it as "the file changed".
 *   - Nothing institutional mirrors raw.githubusercontent.com.
 *
 * Reaching GitHub from a blocked network is a proxy problem, not a mirror
 * problem; it is scheduled for v2.1 rather than patched here with a dead link.
 */

/** @typedef {{ from: string, to: string, rule: string }} MirrorApplication */

const RULES = [
  {
    name: 'huggingface',
    test: (u) => u.hostname === 'huggingface.co',
    rewrite: (u) => {
      const out = new URL(u.href)
      out.hostname = 'hf-mirror.com'
      return out.href
    },
  },
  {
    name: 'pythonhosted',
    test: (u) => u.hostname === 'files.pythonhosted.org',
    rewrite: (u) => {
      const out = new URL(u.href)
      out.hostname = 'pypi.tuna.tsinghua.edu.cn'
      return out.href
    },
  },
]

/** Hosts we already treat as mirrors; expanding them again would recurse. */
const ALREADY_MIRROR = new Set(['hf-mirror.com', 'pypi.tuna.tsinghua.edu.cn'])

/**
 * @param {string[]} urls
 * @returns {{ urls: string[], applied: MirrorApplication[] }}
 */
export function expandMirrors(urls) {
  const out = []
  const seen = new Set()
  /** @type {MirrorApplication[]} */
  const applied = []

  const push = (url) => {
    if (seen.has(url)) return
    seen.add(url)
    out.push(url)
  }

  for (const url of urls) {
    push(url)

    let parsed
    try {
      parsed = new URL(url)
    } catch {
      continue
    }
    if (ALREADY_MIRROR.has(parsed.hostname)) continue

    for (const rule of RULES) {
      if (!rule.test(parsed)) continue
      const mirror = rule.rewrite(parsed)
      if (seen.has(mirror)) continue
      push(mirror)
      applied.push({ from: url, to: mirror, rule: rule.name })
      break
    }
  }

  return { urls: out, applied }
}

/** Hostname of a URL, or `undefined` when it does not parse. */
export function hostOf(url) {
  try {
    return new URL(url).hostname
  } catch {
    return undefined
  }
}

/** ETag 归一化：只去掉弱校验前缀和引号。
 *
 * 不统一大小写 —— ETag 是不透明标识，RFC 9110 明确它是区分大小写的。
 * 这里本来还会拿它和镜像的 ETag 比长度，属于弱判据；既然内容真伪交给 sha256，
 * 就更不该用一个会丢掉信息的归一化。
 */
export function normalizeEtag(etag) {
  if (typeof etag !== 'string') return ''
  return etag.trim().replace(/^W\//i, '').replace(/^"|"$/g, '')
}

/**
 * Can `candidate` be accepted as the same bytes the origin would serve?
 *
 * This is a heuristic, not a proof: an ETag is whatever the mirror declares.
 * It catches the common failures — a mirror caching an older build, or answering
 * with an HTML error page — and nothing more. Only `expectSha256` proves content.
 *
 * @param {{ length?: number, etag?: string }} origin
 * @param {{ length?: number, etag?: string }} candidate
 * @returns {{ ok: boolean, reason?: string }}
 */
export function sameResource(origin, candidate) {
  const originLength = Number(origin?.length ?? -1)
  const candidateLength = Number(candidate?.length ?? -1)

  // No baseline (the origin probe failed): we cannot prove anything, and the
  // mirror exists precisely for the case where the origin is unreachable.
  if (!(originLength > 0)) return { ok: true, reason: 'origin-unknown' }

  if (!(candidateLength > 0)) return { ok: false, reason: 'mirror did not report a length' }
  if (candidateLength !== originLength) {
    return { ok: false, reason: `length ${candidateLength} != ${originLength}` }
  }

  // ETag 是**源站**自己生成的，镜像重新应答时会生成另一个（nginx 用 mtime+size，
  // 对象存储用内容哈希），所以跨主机比 ETag 必然经常不等。
  //
  // 2026-12-07 在 Linux 上实测到了这个代价：pythonhosted → tuna 的镜像长度一致、
  // 内容一致，只因为 ETag 不同被拒，于是回退到慢源 —— 21 MB 用了 37.5 秒（0.57 MB/s），
  // 而同一条镜像直接下只要 1.85 秒（8.3 MB/s）。「有镜像但永远用不上」比没有镜像更糟。
  //
  // 所以长度相等就是这一层的判据。内容真伪由 `expectSha256` 负责；想更强只能比
  // 前缀哈希，那要额外往返，不该由一个「判明显不同」的挡板来付。
  const originEtag = normalizeEtag(origin?.etag)
  if (originEtag) {
    const candidateEtag = normalizeEtag(candidate?.etag)
    // 只在两边都给得出 ETag 且确实不同时记一笔，值不值得用由调用方决定 —— 不拦。
    if (candidateEtag && candidateEtag !== originEtag) return { ok: true, reason: 'etag-differs' }
  }

  return { ok: true }
}
