import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { randomBytes } from 'node:crypto'
import { hostOf, sameResource } from './mirrors.js'
import { fetch } from './http.js'
import { tlsHint } from './ca.js'
import { toAria2Headers } from './headers.js'

/**
 * Transport layer. Two channels: an aria2c JSON-RPC daemon when one is
 * available, and a plain Node fetch stream otherwise.
 *
 * The queue never talks to aria2 directly; it calls {@link Transport#transfer}.
 *
 * @typedef {object} TransferOptions
 * @property {string[]} urls            candidate sources, tried in order
 * @property {string} destPath          absolute final file path
 * @property {number} [connections]     aria2 split for a large file, default 16
 * @property {number} [connectionsCap]  upper bound when the size picks the count
 * @property {boolean} [preferDirect]   skip aria2 for this job
 * @property {number} [speedLimitKbps]  0 or absent means unlimited
 * @property {string} [proxy]           e.g. http://127.0.0.1:65532
 * @property {Record<string, string>} [headers]  custom HTTP headers sent with
 *                                      every attempt (probe, aria2, direct)
 * @property {(url: string, ok: boolean) => void} [onUrlResult]
 * @property {(done: number, total: number) => void} [onProgress]
 * @property {AbortSignal} [signal]
 *
 * @typedef {object} TransferResult
 * @property {number} bytes
 * @property {number} total             -1 when the server never reported one
 */

/** Below this, aria2's setup cost exceeds any segmentation gain. */
export const SMALL_FILE_BYTES = 1 * 1024 * 1024
/** From this size up, extra connections pay for themselves. */
export const LARGE_FILE_BYTES = 8 * 1024 * 1024

/** aria2 的 `--min-split-size` 是 1 MB：更小的片它不会切。 */
export const MIN_SPLIT_BYTES = 1 * 1024 * 1024

/**
 * Decide the channel and the number of connections from the file size.
 *
 * **Connections are derived from how many pieces actually exist, not from a size
 * tier.** The old rule promised 16 connections for anything over 8 MB, but aria2
 * cannot split below `min-split-size=1M`, so an 8 MB file yields 8 pieces and
 * asking for 16 quietly gets 8 — a number that cannot be delivered is worse than
 * a smaller one, because it makes the reported plan a lie.
 *
 * @param {number} sizeBytes
 * @param {number} [cap]
 * @returns {{ connections: number, direct: boolean }}
 */
export function planTransfer(sizeBytes, cap = 16) {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return { connections: Math.min(cap, 8), direct: false }
  if (sizeBytes < SMALL_FILE_BYTES) return { connections: 1, direct: true }
  const pieces = Math.floor(sizeBytes / MIN_SPLIT_BYTES)
  // One piece is not a split — take the single stream and skip aria2 entirely.
  if (pieces < 2) return { connections: 1, direct: true }
  return { connections: Math.max(1, Math.min(cap, pieces)), direct: false }
}


const IS_WIN = process.platform === 'win32'
const ARIA2_BIN = IS_WIN ? 'aria2c.exe' : 'aria2c'

/**
 * The command that installs aria2 on this platform.
 *
 * Missing aria2 is the single most common fresh-install problem: the queue keeps
 * working through the single-stream fallback, so nothing fails loudly and the
 * user just concludes that DLS is slow. Every surface that mentions the fallback
 * quotes this string, so the advice cannot drift from the detection code.
 *
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function aria2InstallHint(platform = process.platform) {
  switch (platform) {
    case 'win32':
      return 'winget install aria2.aria2 （或从 https://github.com/aria2/aria2/releases 下载）'
    case 'darwin':
      return 'brew install aria2'
    case 'linux':
      return 'sudo apt install aria2 （Fedora: sudo dnf install aria2，Arch: sudo pacman -S aria2）'
    default:
      return '安装 aria2 并把 aria2c 放进 PATH'
  }
}

/** Absolute locations worth checking beyond PATH. */
function extraCandidates() {
  if (IS_WIN) {
    const local = process.env.LOCALAPPDATA ?? ''
    const pf = process.env.ProgramFiles ?? 'C:\\Program Files'
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    return [
      path.join(pf, 'aria2', ARIA2_BIN),
      path.join(pf86, 'aria2', ARIA2_BIN),
      path.join(local, 'Programs', 'Motrix', 'resources', 'aria2', ARIA2_BIN),
      path.join(local, 'Motrix', 'resources', 'aria2', ARIA2_BIN),
    ]
  }
  return ['/usr/bin/aria2c', '/usr/local/bin/aria2c', '/opt/homebrew/bin/aria2c']
}

async function isExecutable(file) {
  try {
    await fs.access(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** @param {string} name */
async function findInPath(name) {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  for (const dir of dirs) {
    const candidate = path.join(dir, name)
    if (await isExecutable(candidate)) return candidate
  }
  return undefined
}

/**
 * Locate an aria2c binary.
 * Order: explicit config, environment, PATH, well-known install locations.
 *
 * `candidates` exists so a caller — in practice a test — can say "pretend this machine has
 * none of the usual install locations". Without it, a CI image that ships /usr/bin/aria2c
 * cannot be made to look like a machine without aria2, and the fallback path stays untested.
 *
 * @param {string} [configured]
 * @param {string[]} [candidates] absolute paths to probe beyond PATH
 * @returns {Promise<string | undefined>}
 */
export async function findAria2(configured, candidates = extraCandidates()) {
  if (configured) {
    try {
      await fs.access(configured, fs.constants.X_OK)
      return configured
    } catch {
      /* fall through */
    }
  }

  for (const key of ['DLS_ARIA2C_PATH', 'MT_ARIA2C_PATH', 'ARIA2C_PATH']) {
    const value = process.env[key]
    if (value) {
      try {
        await fs.access(value, fs.constants.X_OK)
        return value
      } catch {
        /* fall through */
      }
    }
  }

  const fromPath = await findInPath(ARIA2_BIN)
  if (fromPath) return fromPath

  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate
  }
  return undefined
}

/** Minimal JSON-RPC client for the aria2 daemon. */
class Aria2Rpc {
  /** @param {number} port @param {string} secret */
  constructor(port, secret) {
    this.port = port
    this.secret = secret
    this.url = `http://127.0.0.1:${port}/jsonrpc`
    this.nextId = 1
  }

  /** @param {string} method @param {unknown[]} params */
  async call(method, params = []) {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: this.nextId++,
      method,
      params: [`token:${this.secret}`, ...params],
    })
    const response = await fetch(this.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    const payload = await response.json()
    if (payload.error) {
      throw new Error(`aria2 ${method}: ${payload.error.message}`)
    }
    return payload.result
  }

  /** Poll until the daemon answers, or give up. */
  async waitReady(timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      try {
        await this.call('aria2.getVersion')
        return true
      } catch {
        await sleep(120)
      }
    }
    return false
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * The transport facade. One instance per plugin; the daemon is shared by every
 * concurrent job and torn down on dispose.
 */
export class Transport {
  /**
   * @param {{ aria2Path?: string, aria2Port?: number, connectionsPerJob?: number,
   *           speedLimitKbps?: number, proxy?: string }} config
   * @param {(level: string, message: string) => void} [log]
   */
  constructor(config = {}, log = () => {}) {
    this.config = config
    this.log = log
    this.mode = 'direct'
    this.aria2Missing = false
    this.aria2 = undefined
    this.rpc = undefined
    /**
     * 代理 dispatcher（undici 的 ProxyAgent / EnvHttpProxyAgent）。探测、直连兜底
     * 都要用它 —— 只让其中一个走代理，探测和传输就不是同一条线路了。
     */
    this.dispatcher = config.dispatcher
    /** 可注入的 fetch，默认是 undici 那个（见 lib/http.js）。测试用它替身，不去改全局。 */
    this.fetchImpl = config.fetchImpl ?? fetch
    /** @type {Map<string, { verified: string[], rejected: { url: string, reason: string }[] }>} */
    this.mirrorReports = new Map()
    /**
     * Mirrors whose host failed to answer at all, with the timestamp they may be
     * tried again. Keyed by host because "unreachable" is a property of the host,
     * not of one file on it — unlike a length mismatch, which is per URL.
     * @type {Map<string, number>}
     */
    this.deadMirrors = new Map()
    this.mirrorDeadMs = (config.mirrorDeadMinutes ?? 30) * 60_000
  }

  /**
   * Whether the aria2 channel is usable at all — the binary was found, whether or
   * not the daemon has been started yet (it starts on first use).
   * @returns {boolean}
   */
  hasAria2() {
    return Boolean(this.rpc || this.binary)
  }

  /**
   * Channel snapshot for `download_status`. When aria2 is missing the view
   * carries the install hint so an agent reading a slow transfer can tell the
   * user what to fix instead of guessing.
   */
  modeInfo() {
    if (this.aria2Missing) {
      return { mode: 'direct', aria2Missing: true, hint: aria2InstallHint() }
    }
    // Lazy startup: the binary is there but no daemon has been needed yet. Saying
    // so matters — "direct" alone reads like "aria2 is not installed".
    if (this.binary && !this.rpc) return { mode: this.mode, aria2Idle: true }
    return { mode: this.mode }
  }

  /** Detect aria2 and, unless lazy, start the daemon. Never throws. */
  async init() {
    const binary = await findAria2(this.config.aria2Path, this.config.aria2Candidates)
    if (!binary) {
      this.aria2Missing = true
      // warn, not info: with only these two channels this is the difference
      // between 136 MB/s and 13 MB/s, and the fallback is silent otherwise.
      // Callers that have their own engine pass quietAria2Missing and downgrade
      // this to info — losing aria2 then costs the fallback path, not the speed.
      this.log(
        this.config.quietAria2Missing ? 'info' : 'warn',
        `aria2c 未找到，回退到单流模式（速度约为并发的 1/10）。安装：${aria2InstallHint()}`,
      )
      return
    }

    this.binary = binary
    if (this.config.lazyAria2 !== false) {
      // The segmented engine handles transfers now, so spawning a daemon at
      // startup costs a process, a port and some RAM for something that will
      // probably never be asked for. Start it on the first aria2 transfer instead.
      this.log('info', `aria2c found at ${binary}; will start it on first use`)
      return
    }
    await this.#startAria2(binary)
  }

  /**
   * Start the daemon if it is not already running.
   * @returns {Promise<boolean>} whether JSON-RPC is usable
   */
  async #ensureAria2() {
    if (this.rpc) return true
    if (!this.binary) return false
    await this.#startAria2(this.binary)
    return Boolean(this.rpc)
  }

  /** @param {string} binary */
  async #startAria2(binary) {
    const port = this.config.aria2Port ?? 16801
    const secret = randomBytes(12).toString('hex')
    const args = [
      '--enable-rpc',
      `--rpc-listen-port=${port}`,
      '--rpc-listen-all=false',
      `--rpc-secret=${secret}`,
      '--continue=true',
      '--auto-file-renaming=false',
      '--allow-overwrite=true',
      '--log-level=warn',
      '--console-log-level=warn',
      '--summary-interval=0',
      '--disable-ipv6=true',
    ]
    // 任务级代理优先：下国内镜像时不希望绕代理，那是每个任务自己的决定。
    // 这里以前引用了一个不存在的绑定 `proxy`：整段 aria2 启动直接抛
    // ReferenceError，通道从未真正跑起来（2026-12-12 审查）。
    const effectiveProxy = this.config.proxy
    if (effectiveProxy) args.push(`--all-proxy=${effectiveProxy}`)

    try {
      this.aria2 = spawn(binary, args, { windowsHide: true, stdio: 'ignore' })
      this.aria2.unref()
      this.aria2.on('exit', () => {
        this.aria2 = undefined
        this.rpc = undefined
        this.mode = 'direct'
        // `this.binary` is kept: a later transfer may start it again.
      })

      const rpc = new Aria2Rpc(port, secret)
      if (await rpc.waitReady()) {
        this.rpc = rpc
        this.mode = 'aria2'
        this.log('info', `aria2c ready on port ${port} (${binary})`)
      } else {
        this.log('warn', 'aria2c started but never answered; falling back')
        this.aria2?.kill()
        this.aria2 = undefined
      }
    } catch (error) {
      this.log('warn', `aria2c failed to start: ${error.message}`)
      this.mode = 'direct'
      this.aria2 = undefined
    }
  }

  /** @param {TransferOptions} options @returns {Promise<TransferResult>} */
  async transfer(options) {
    const headers = options.headers
    const origin = await this.#probeHead(options.urls[0], options.signal, headers)
    const plan = planTransfer(origin.length, options.connectionsCap ?? options.connections ?? this.config.connectionsPerJob ?? 16)
    const connections = options.connections ?? plan.connections

    const urls = await this.#verifiedUrls(options.urls, origin, options.signal, headers)
    // With lazy startup `mode` is still 'direct' before the first aria2 transfer,
    // so availability — not current state — is what decides the channel here.
    const aria2Ready = Boolean(this.rpc || this.binary)
    const useAria2 = aria2Ready && !options.preferDirect && !plan.direct

    if (useAria2) {
      try {
        const result = await this.#transferAria2({ ...options, urls, connections })
        options.onUrlResult?.(urls[0], true)
        return result
      } catch (error) {
        if (options.signal?.aborted) throw error
        this.log('warn', `aria2 transfer failed, retrying single-stream: ${error.message}`)
      }
    }
    return this.#transferDirect({ ...options, urls, knownTotal: origin.length })
  }

  /**
   * Public wrapper over the mirror check, so a caller that does its own
   * transferring (the segmented engine) still gets the same proof of sameness
   * instead of trusting every candidate blindly.
   *
   * @param {string[]} urls
   * @param {Record<string, string>} [headers]
   * @param {AbortSignal} [signal]
   * @returns {Promise<string[]>}
   */
  async verifiedUrls(urls, headers, signal) {
    if (!Array.isArray(urls) || urls.length <= 1) return urls
    const origin = await this.#probeHead(urls[0], signal, headers)
    return this.#verifiedUrls(urls, origin, signal, headers)
  }

  /**
   * Keep only the mirrors that can be shown to serve the same bytes as the
   * origin. A mirror is a third party: it may hold an older build or answer with
   * an HTML error page, and `sha256` is the only proof of content. Length plus
   * ETag catches the common mistakes; the reasoning is documented in SPEC §11.2.
   * @param {string[]} urls
   * @param {{ length: number, etag?: string }} origin
   * @param {AbortSignal} [signal]
   * @param {Record<string, string>} [headers]
   */
  async #verifiedUrls(urls, origin, signal, headers) {
    if (urls.length <= 1) return urls

    const accepted = [urls[0]]
    /** @type {{ url: string, reason: string }[]} */
    const rejected = []

    for (const mirror of urls.slice(1)) {
      // A mirror that already failed to connect is remembered for a while. Probing
      // it again on every job costs a HEAD (up to 5 s on a host whose DNS lies) and
      // can never succeed — the host is not coming back inside this process's life.
      const host = hostOf(mirror)
      const until = this.deadMirrors.get(host) ?? 0
      if (until > Date.now()) {
        rejected.push({ url: mirror, reason: 'dead-cached' })
        continue
      }

      const head = await this.#probeHead(mirror, signal, headers)
      if (!head.reachable) {
        // Connection-level failure: unresolvable, refused, or timed out. That is a
        // property of the host, not of this file, so remember it by host.
        this.deadMirrors.set(host, Date.now() + this.mirrorDeadMs)
        rejected.push({ url: mirror, reason: 'unreachable' })
        this.log('warn', `mirror ${mirror} unreachable; skipping this host for ${Math.round(this.mirrorDeadMs / 60000)} min`)
        continue
      }

      const verdict = sameResource(origin, head)
      if (verdict.ok) {
        accepted.push(mirror)
        if (verdict.reason === 'origin-unknown') {
          this.log('warn', `mirror ${mirror} kept unverified: the origin did not report a length`)
        }
      } else {
        rejected.push({ url: mirror, reason: verdict.reason ?? 'unverified' })
        this.log('warn', `mirror ${mirror} rejected: ${verdict.reason}`)
      }
    }

    this.mirrorReports.set(urls[0], { verified: accepted.slice(1), rejected })
    return accepted
  }

  /**
   * Best-effort HEAD: the length and validator used for sizing and for proving a
   * mirror matches. A failure is not an error — unknown size only means the
   * planner stays conservative.
   * @param {string} url
   * @param {AbortSignal} [signal]
   * @param {Record<string, string>} [headers] needed for CDNs that 403 a bare HEAD
   * @returns {Promise<{ length: number, etag?: string }>}
   */
  async #probeHead(url, signal, headers) {
    if (!url) return { length: -1, reachable: false }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    timer.unref?.()
    const onAbort = () => controller.abort()
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      const response = await this.fetchImpl(url, {
        method: 'HEAD',
        // 长度要能和 Range 的分母比较，压缩会让两者不同（见 fetcher.js 的实测）
        headers: { ...headers, 'accept-encoding': 'identity' },
        signal: controller.signal,
        ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
      })
      // The host answered — that is the part worth remembering. A 404 here means
      // "this mirror does not have this file", not "this mirror is dead".
      if (!response.ok) return { length: -1, reachable: true }
      const length = Number(response.headers.get('content-length') ?? 0)
      const etag = response.headers.get('etag') ?? undefined
      return { length: Number.isFinite(length) && length > 0 ? length : -1, etag, reachable: true }
    } catch {
      return { length: -1, reachable: false }
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /** @param {TransferOptions} options */
  async #transferAria2({ urls, destPath, connections, speedLimitKbps, headers, onProgress, signal, proxy }) {
    if (!(await this.#ensureAria2())) {
      // No daemon after all — let transfer() fall through to the direct channel
      // instead of failing the job.
      throw new Error('aria2 daemon unavailable')
    }
    const rpc = this.rpc
    await fs.mkdir(path.dirname(destPath), { recursive: true })

    const options = {
      dir: path.dirname(destPath),
      out: path.basename(destPath),
      split: String(connections ?? this.config.connectionsPerJob ?? 16),
      'max-connection-per-server': String(connections ?? this.config.connectionsPerJob ?? 16),
      'min-split-size': '1M',
      continue: 'true',
      'auto-file-renaming': 'false',
      'allow-overwrite': 'true',
    }
    const limit = speedLimitKbps ?? this.config.speedLimitKbps ?? 0
    if (limit > 0) options['max-download-limit'] = `${limit}K`
    // aria2 wants one "Name: Value" string per `--header`; it applies them to
    // every URI of the download, which is what a mirror group needs.
    const headerList = toAria2Headers(headers)
    if (headerList) options.header = headerList

    const gid = await rpc.call('aria2.addUri', [urls, options])

    let aborted = false
    const onAbort = () => {
      aborted = true
      void rpc.call('aria2.remove', [gid]).catch(() => {})
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    try {
      for (;;) {
        if (aborted) throw new Error('canceled')
        const status = await rpc.call('aria2.tellStatus', [
          gid,
          ['status', 'totalLength', 'completedLength', 'errorMessage'],
        ])
        const done = Number(status.completedLength ?? 0)
        const total = status.totalLength === '0' ? -1 : Number(status.totalLength)
        onProgress?.(done, total)

        if (status.status === 'complete') return { bytes: done, total }
        if (status.status === 'error' || status.status === 'removed') {
          throw new Error(status.errorMessage || `aria2 status ${status.status}`)
        }
        if (status.status === 'paused') return { bytes: done, total }
        await sleep(400)
      }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  /** @param {TransferOptions & { knownTotal?: number }} options */
  async #transferDirect({ urls, destPath, knownTotal = -1, headers, onProgress, onUrlResult, signal }) {
    await fs.mkdir(path.dirname(destPath), { recursive: true })
    const partPath = `${destPath}.part`
    const metaPath = `${destPath}.part.meta`
    let lastError

    const clean = async () => {
      await fs.rm(partPath, { force: true }).catch(() => {})
      await fs.rm(metaPath, { force: true }).catch(() => {})
    }

    for (const url of urls) {
      let readOffset = true
      for (let pass = 0; pass < 3; pass += 1) {
        try {
          // The direct channel's partial data lives *only* in `.part`, so that file's
          // length is the only trustworthy offset. A byte count carried over from
          // somewhere else — an aria2 run (whose bytes are in the destination, not
          // here), a canceled job, a cache dir someone cleared — would make us ask
          // for `Range: bytes=<n>-` and append the tail onto a fresh file: a silently
          // truncated result that no length check would catch. Re-derive it every time.
          let offset = 0
          if (readOffset) {
            try {
              offset = (await fs.stat(partPath)).size
            } catch {
              offset = 0
            }
          }

          // A part file at or beyond the known total is either finished-but-not-renamed
          // or junk from a different body. Both are settled here rather than left to
          // produce a 416 on the next request.
          if (knownTotal > 0 && offset >= knownTotal) {
            if (offset === knownTotal) {
              await fs.rename(partPath, destPath)
              await fs.rm(metaPath, { force: true }).catch(() => {})
              onProgress?.(offset, knownTotal)
              onUrlResult?.(url, true)
              return { bytes: offset, total: knownTotal }
            }
            await clean()
            offset = 0
          }

          // Custom headers first, then `range` — resume owns that one, and
          // `normalizeHeaders` already rejects a caller-supplied Range.
          // `accept-encoding: identity` for the same reason as in the engine: a
          // compressed body makes Content-Range offsets meaningless (see
          // lib/engine/fetcher.js for the measurement).
          const requestHeaders = { ...headers, 'accept-encoding': 'identity' }
          if (offset > 0) requestHeaders.range = `bytes=${offset}-`

          const response = await this.fetchImpl(url, {
            headers: requestHeaders,
            signal,
            ...(this.dispatcher ? { dispatcher: this.dispatcher } : {}),
          })
          if (!response.ok) throw new Error(`HTTP ${response.status}`)

          const ranged = response.status === 206
          let start = 0
          let total = -1
          if (ranged) {
            // A 206 that does not start where we asked, or that hides the total
            // length, cannot be appended to and cannot be proven complete. Both
            // used to be accepted (review 2026-12-12, issue #7 H4/H6).
            const range = parseContentRange(response.headers.get('content-range'))
            if (!range) throw coded('range-invalid', '206 response without a parsable Content-Range')
            if (range.start !== offset) {
              throw coded('range-mismatch', `server answered from byte ${range.start}, asked for ${offset}`)
            }
            if (range.total === undefined) {
              throw coded('total-unknown', '206 response did not declare the total length')
            }
            start = range.start
            total = range.total
          } else {
            const declared = Number(response.headers.get('content-length') ?? 0)
            total = declared > 0 ? declared : -1
          }

          // Resume gate for this channel: equal length is not the same file. The
          // validators are compared against what the first response said, and any
          // change restarts from zero instead of gluing two versions together
          // (issue #7 H5).
          const etag = response.headers.get('etag') ?? undefined
          const lastModified = response.headers.get('last-modified') ?? undefined
          let meta
          try {
            meta = JSON.parse(await fs.readFile(metaPath, 'utf8'))
          } catch {
            meta = undefined
          }
          if (offset > 0 && meta) {
            if (meta.total > 0 && total > 0 && meta.total !== total) {
              throw coded('file-changed', 'remote length changed while resuming')
            }
            if (meta.etag && etag && meta.etag !== etag) {
              throw coded('file-changed', 'remote ETag changed while resuming')
            }
            if (meta.lastModified && lastModified && meta.lastModified !== lastModified) {
              throw coded('file-changed', 'remote Last-Modified changed while resuming')
            }
          }
          if (knownTotal > 0 && total > 0 && total !== knownTotal) {
            throw coded('file-changed', `remote length is ${total}, expected ${knownTotal}`)
          }
          await fs.writeFile(metaPath, JSON.stringify({ total, etag, lastModified }), 'utf8').catch(() => {})

          const sink = createWriteStream(partPath, { flags: ranged ? 'a' : 'w' })
          let written = start
          let lastTick = 0

          const source = Readable.fromWeb(response.body)
          source.on('data', (chunk) => {
            written += chunk.length
            const now = Date.now()
            if (now - lastTick > 400) {
              lastTick = now
              onProgress?.(written, total)
            }
          })

          await pipeline(source, sink)
          onProgress?.(written, total)

          // Trust the disk, not the counter: the file is what gets published.
          const onDisk = (await fs.stat(partPath)).size
          if (total > 0 && onDisk !== total) {
            throw coded('short-stream', `${onDisk} bytes on disk, expected ${total}`)
          }
          await fs.rename(partPath, destPath)
          await fs.rm(metaPath, { force: true }).catch(() => {})
          onUrlResult?.(url, true)
          return { bytes: onDisk, total }
        } catch (error) {
          if (error?.name === 'AbortError' || signal?.aborted) throw error
          if (error?.code === 'file-changed' || error?.code === 'range-mismatch') {
            // The partial bytes belong to a version that is gone. Start over on the
            // same source once; the next pass re-reads the offset (zero).
            await clean()
            readOffset = false
            if (pass < 2) continue
          }
          // Give certificate failures a sentence the caller can act on.
          const hint = tlsHint(error)
          if (hint && !String(error.message).includes(hint)) error.message = `${error.message}${hint}`
          lastError = error
          onUrlResult?.(url, false)
          break
        }
      }
    }
    throw lastError ?? new Error('no source available')
  }

  /** Stop the daemon. Safe to call twice. */
  async dispose() {
    try {
      await this.rpc?.call('aria2.shutdown')
    } catch {
      /* daemon already gone */
    }
    this.rpc = undefined
    this.mode = 'direct'
    try {
      this.aria2?.kill()
    } catch {
      /* ignore */
    }
    this.aria2 = undefined
  }
}

/** Exposed for tests: resolve a candidate without starting anything. */
export const _internal = { findInPath, extraCandidates, Aria2Rpc, sleep, homeDir: os.homedir }

/**
 * Parse `bytes <start>-<end>/<total|*>`.
 * @param {string | null} value
 * @returns {{ start: number, end: number, total?: number } | undefined}
 */
function parseContentRange(value) {
  const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value ?? '').trim())
  if (!match) return undefined
  const start = Number(match[1])
  const end = Number(match[2])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return undefined
  const total = match[3] === '*' ? undefined : Number(match[3])
  return { start, end, total }
}

/**
 * An error that survives the catch loop with a code the caller can act on.
 * @param {string} code
 * @param {string} message
 */
function coded(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}
