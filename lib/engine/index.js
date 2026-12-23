/**
 * 引擎协调器 —— 把「一个 job」翻译成「一组段的取数、重试、拼接、校验」。
 *
 * 职责边界很清楚：
 *   fetcher.js  一次请求对不对          （不碰磁盘、不碰调度）
 *   store.js    字节放哪、拼接          （不碰网络）
 *   本文件      谁先谁后、失败了怎么办    （不碰字节细节）
 *
 * 三条底线在这里落地：
 *   不静默损坏   完成判据来自 part 文件长度；校验失败整份重来并归因到源
 *   看起来在跑   每个段都有 stall/slow 两套检测；进度以「段」为单位上报
 *   我们改不动   没有外部进程，全部是本地模块
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { fetch } from '../http.js'
import { fetchSegment, SegmentError } from './fetcher.js'
import { openViaUndici, pickOpener } from './open.js'
import { HostQuota, hostOf } from './quota.js'
import { SegmentSet, planSegments } from './segments.js'
import { PartStore } from './store.js'

/** 默认并发。SPEC-v2 §4：默认 8 —— 16 太多，容易被按 IP 限并发。 */
export const DEFAULT_CONCURRENCY = 8

/** 一个段最多试几次（换源也算一次）。 */
export const DEFAULT_SEGMENT_ATTEMPTS = 4

/**
 * 单流兜底遇到这些错误不该换源重试：一个候选源解决不了（#7 H13）。
 * 权限拒绝是会话级的，摘要不符 / 本地写失败也不是「换一个源」能救的。
 * 码值与 lib/access.js 的 ACCESS_* 相同 —— 写在这里而不是 import：引擎会单独
 * 打成 dsh-dl-engine.tgz，pack-engine 只带 lib/engine + http.js + ca.js。
 */
const SINGLE_STREAM_FATAL = new Set([
  'sandbox-path-denied',
  'sandbox-read-only',
  'sandbox-context-unavailable',
  'content-mismatch',
  'disk',
])

/**
 * 探源头：总长 + 校验值。
 *
 * 校验值是「还是同一个文件吗」这个问题的唯一依据。只比长度会漏掉等长替换，
 * 只比 ETag 又会因为镜像不吐 ETag 而永远判不出来 —— 三者都拿到、能比的时候才比。
 *
 * 先 HEAD，再退到 `Range: bytes=0-0`（有些源只对 GET 回 Content-Range）。
 * 全探不到就给 total: -1 —— 那会走单流兜底，而不是猜一个数。
 *
 * @param {string} url
 * @param {Record<string,string>} [headers]
 * @param {(options: object) => Promise<any>} [open] 开响应流的实现（见 open.js）。
 *        **探测必须和传输用同一个** —— 走不同线路时两边算出的总长可能不同，
 *        会被误判成「远端换了文件」。
 * @param {object} [dispatcher] 走代理时要用它（配合 openViaUndici）
 * @param {AbortSignal} [signal] 任务信号。探测也要能被取消 —— 服务器收下请求
 *        却一直不回响应头时，用户按取消必须真的停下来，而不是等 TCP 自己超时。
 * @param {number} [headerTimeoutMs] 单次探测请求的上限。**探测也要有超时**：
 *        光有 signal 只能等人按取消，自动放弃还得靠这个（2026-12-09 审查补的）。
 * @returns {Promise<{ total: number, etag?: string, lastModified?: string }>}
 */
export async function probeSource(
  url,
  headers = {},
  open = openViaUndici,
  dispatcher,
  signal,
  headerTimeoutMs = 30_000,
) {
  /** 带超时的打开：超时用独立的 controller，和外层 signal 合并。 */
  const openOnce = async (options) => {
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), headerTimeoutMs)
    const merged = options.signal
      ? AbortSignal.any([options.signal, timeout.signal])
      : timeout.signal
    try {
      return await open({ ...options, signal: merged })
    } finally {
      clearTimeout(timer)
    }
  }
  // `accept-encoding: identity` 必须一致：服务器压缩时 Content-Length 报的是压缩后
  // 长度（实测 raw.githubusercontent.com：gzip 222528 / identity 956452），
  // 而 Range 的分母也跟着变。两边不一致就会被误判成「远端换了文件」。
  const probeHeaders = { ...headers, 'accept-encoding': 'identity' }
  try {
    const head = await openOnce({ url, method: 'HEAD', headers: probeHeaders, dispatcher, signal })
    const ok = head.status >= 200 && head.status < 300
    if (ok) {
      const length = Number(head.headers.get('content-length') ?? 0)
      const etag = head.headers.get('etag') ?? undefined
      const lastModified = head.headers.get('last-modified') ?? undefined
      head.close()
      if (Number.isSafeInteger(length) && length > 0) {
        return { total: length, ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) }
      }
    } else {
      head.close()
    }
  } catch {
    /* 落下去试 Range */
  }
  try {
    const ranged = await openOnce({ url, headers: { ...probeHeaders, range: 'bytes=0-0' }, dispatcher, signal })
    const contentRange = ranged.headers.get('content-range')
    const etag = ranged.headers.get('etag') ?? undefined
    const lastModified = ranged.headers.get('last-modified') ?? undefined
    ranged.close()
    const matched = /\/(\d+)$/.exec(contentRange ?? '')
    if (matched) {
      const total = Number(matched[1])
      if (Number.isSafeInteger(total) && total > 0) {
        return { total, ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) }
      }
    }
  } catch {
    /* 未知就未知 */
  }
  return { total: -1 }
}

/**
 * @param {string} url
 * @param {Record<string,string>} [headers]
 * @returns {Promise<number>}
 */
export async function probeTotal(url, headers = {}) {
  return (await probeSource(url, headers)).total
}

/** ETag 归一化：只去掉弱校验前缀和引号。
 *
 * **不要统一大小写。** ETag 按 RFC 9110 是**区分大小写的不透明标识**，
 * `"Ab"` 和 `"aB"` 是两个不同的版本。以前这里 toLowerCase 会把它们判成同一个，
 * 于是「等长换版 + Last-Modified 没变」时续传门会放行，把两个版本拼在一起
 * （2026-12-09 审查发现）。弱校验前缀 `W/` 和引号是语法层面的，去掉没问题。
 */
export function normalizeEtag(etag) {
  return (etag ?? '').trim().replace(/^W\//i, '').replace(/^"|"$/g, '')
}

/**
 * 这次探到的源头，和上一次记下的校验值，是不是同一个文件。
 *
 * **只在两边都比得出来的时候才判。** 镜像常常不吐 ETag，缺一边就放行 ——
 * 宁可放过一个可能换过的源，也不要因为对方少给一个头就把好源判死。
 *
 * 长度是硬判据，但等长替换它抓不到；那种只有 sha256 能证明（那是调用方的事）。
 *
 * @param {{ total?: number, etag?: string, lastModified?: string }} expected
 * @param {{ total: number, etag?: string, lastModified?: string }} observed
 * @returns {{ same: boolean, reason?: string }}
 */
export function sameSource(expected, observed) {
  if (!expected) return { same: true }

  if (expected.total > 0 && observed.total > 0 && expected.total !== observed.total) {
    return { same: false, reason: `length ${expected.total} -> ${observed.total}` }
  }

  const before = normalizeEtag(expected.etag)
  const after = normalizeEtag(observed.etag)
  if (before && after && before !== after) {
    return { same: false, reason: `etag ${before} -> ${after}` }
  }

  if (expected.lastModified && observed.lastModified && expected.lastModified !== observed.lastModified) {
    return { same: false, reason: `last-modified ${expected.lastModified} -> ${observed.lastModified}` }
  }

  return { same: true }
}

/**
 * 段数决策。**按段长反推，不按文件大小分档** ——
 * 分档的问题是「8 MB 给 8 条」在 8 MB 时每条只有 1 MB，而 aria2 的
 * `--piece-length` 下限正是 1 MB（见 research 笔记），档位一改就兑现不了。
 * @param {number} totalBytes
 * @param {number} concurrency
 */
export function decideCount(totalBytes, concurrency = DEFAULT_CONCURRENCY) {
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0) return 1
  const minSegment = 1024 * 1024 // 1 MB：比这更小的段，请求开销吃掉收益
  const byLength = Math.floor(totalBytes / minSegment)
  return Math.max(1, Math.min(concurrency, byLength || 1))
}

/** 会话级错误：不值得重试的那些。 */
export class EngineError extends Error {
  /** @param {string} code @param {string} message @param {object} [detail] */
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'EngineError'
    this.code = code
    Object.assign(this, detail)
  }
}

/** An abort that looks like one, so callers can tell it apart from a failure. */
function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/**
 * 取（或建）一条 host 的归因账目。
 * @param {Map<string, { host: string, ok: number, failed: number, bytes: number }>} map
 * @param {string} host
 */
function sourceOf(map, host) {
  let entry = map.get(host)
  if (!entry) {
    entry = { host, ok: 0, failed: 0, bytes: 0 }
    map.set(host, entry)
  }
  return entry
}

export class Engine {
  /**
   * @param {object} options
   * @param {string} options.root                part 目录的父目录
   * @param {number} [options.concurrency]
   * @param {number} [options.segmentAttempts]
   * @param {(level: string, message: string) => void} [options.log]
   * @param {typeof fetchSegment} [options.fetchImpl]  测试注入
   */
  constructor({ root, concurrency = DEFAULT_CONCURRENCY, segmentAttempts = DEFAULT_SEGMENT_ATTEMPTS, maxReconnects = 50, log = () => {}, fetchImpl = fetchSegment, quota, dispatcher, open, limits }) {
    if (!root) throw new Error('root is required')
    this.root = path.resolve(root)
    this.concurrency = concurrency
    this.segmentAttempts = segmentAttempts
    /**
     * 崩塌重连的次数上限。它与 `segmentAttempts` 是两回事：
     * 后者是「真的出错了还能试几次」，前者是「线路抽风还能接几次」。
     * 代理实测 17.5 分钟塌一次，两小时的下载接个七八次很正常，不能算失败。
     */
    this.maxReconnects = maxReconnects
    this.log = log
    this.fetchImpl = fetchImpl
    /**
     * 开响应流的实现。默认按「有没有代理」选：没有代理走 node:https（能跑满线路），
     * 有代理走 undici（能穿隧道，但 TLS 上只有 ~4 MB/s，见 open.js 的实测）。
     * 任务级可以覆盖（job.open），因为走不走代理是每个任务自己的决定。
     */
    this.open = open ?? pickOpener({ dispatcher })
    /**
     * 代理。传进来的是 undici 的 dispatcher（`ProxyAgent`）；不传就走直连。
     * 探测与传输都必须用它 —— 只有其中一个走代理，会因为「探测拿到 A 的长度、
     * 传输从 B 拿到字节」而误判成文件被换。
     */
    this.dispatcher = dispatcher
    /** 覆盖 fetcher 的检测参数（两档阈值、窗口长度、读超时）。 */
    this.limits = limits ?? {}
    // 每 host 的连接预算。不传就按 concurrency 建一个，调用方想共享配额
    // （多个 Engine 打同一批站点）可以自己传进来。
    this.quota = quota ?? new HostQuota({ defaultLimit: concurrency, log })
    /** @type {Map<string, { set: SegmentSet, count: number, lastError?: string }>} */
    this.active = new Map()
  }

  /**
   * 可中断的等待。用于重连前的退避 —— 立刻重连往往还是同一条烂路径。
   * @param {number} ms
   * @param {AbortSignal} [signal]
   */
  #pause(ms, signal) {
    if (ms <= 0) return Promise.resolve()
    return new Promise((resolve) => {
      // 不要 unref：这是「作业正在等」的真实等待，unref 之后进程可能在
      // 退避期间认为无事可做而退出，作业就永远停在半路。
      const timer = setTimeout(done, ms)
      const onAbort = () => done()
      function done() {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /**
   * 跑一个 job。
   *
   * @param {object} job
   * @param {string} job.jobKey                路径安全的键
   * @param {string[]} job.urls
   * @param {string} job.destPath
   * @param {Record<string,string>} [job.headers]
   * @param {string} [job.expectSha256]
   * @param {number} [job.totalBytes]          已知总长，未知传 -1 或省略
   * @param {number} [job.segmentCount]        显式指定段数（工具层的 connections 参数走到这里）
   * @param {string} [job.root]                本 job 的 part 目录父目录，覆盖构造时给的
   * @param {{ total?: number, etag?: string, lastModified?: string }} [job.expected]
   *        上一次探到的源头校验值。给了就会比对，不一致直接 file-changed —— 这是续传门
   * @param {AbortSignal} [job.signal]
   * @param {(progress: { done: number, total: number, segments: number[] }) => void} [job.onProgress]
   * @param {(info: object) => void} [job.onEvent]
   * @returns {Promise<{ bytes: number, total: number, resumed: boolean, segments: number[], mode: string }>}
   */
  async run(job) {
    const { jobKey, urls, destPath, headers = {}, expectSha256, signal, onProgress, onEvent, beforePublish } = job
    if (!Array.isArray(urls) || urls.length === 0) throw new EngineError('url-invalid', 'at least one URL is required')

    const known = Number.isSafeInteger(job.totalBytes) && job.totalBytes > 0 ? job.totalBytes : -1
    // 每次都探一次源头：校验值只有现探才知道，而续传门的判据正是「这次的源头和上次是不是同一个」。
    // 任务级覆盖：走不走代理是这个任务自己的决定，开流器跟着它走。
    const dispatcher = job.dispatcher ?? this.dispatcher
    const open = job.open ?? pickOpener({ dispatcher })
    // 探测也要带上任务信号：取消必须能打断「服务器收下请求但不回响应头」。
    const probe = await probeSource(urls[0], headers, open, dispatcher, signal, this.limits.headerTimeoutMs)
    const total = known > 0 ? known : probe.total

    // 续传门。比的是「这一次探到的」和「上一次记下的」，不是「和磁盘上的」——
    // 磁盘上的 part 是按 job 存的，它自己是哪个版本的文件说不出来。
    if (job.expected) {
      const verdict = sameSource(job.expected, probe)
      if (!verdict.same) {
        throw new EngineError('file-changed', `remote file changed: ${verdict.reason}`, { validator: probe })
      }
    }
    // 只有过了续传门才把新 validator 交给调用方落盘。以前先发 probed 再比，
    // 崩溃窗口里旧 part 会配上新 validator，续传门放行后拼出混合文件（#7 H9）。
    onEvent?.({ type: 'probed', total, etag: probe.etag, lastModified: probe.lastModified })
    // Callers may keep each job's parts next to its destination instead of one
    // shared root; that keeps the partial data on the disk being filled.
    const store = new PartStore(job.root ?? this.root, jobKey)

    if (total <= 0) {
      // 拿不到总长就没法切段。单流兜底 —— 慢，但两套检测仍然生效，且会说清楚。
      this.log('warn', `${jobKey}: total size unknown, falling back to a single stream`)
      const bytes = await this.#singleStream({
        urls, destPath, headers, signal, onProgress, onEvent, open, dispatcher, expectSha256, beforePublish,
      })
      return {
        bytes,
        total: -1,
        resumed: false,
        segments: [bytes],
        mode: 'stream',
        validator: probe,
        // 契约：给了可信摘要才算「内容已验证」（2026-12-09）。
        verified: Boolean(expectSha256),
      }
    }

    const count =
      Number.isSafeInteger(job.segmentCount) && job.segmentCount > 0
        ? Math.min(job.segmentCount, total)
        : decideCount(total, this.concurrency)
    const expected = SegmentSet.create(total, count)

    // ---- 恢复：磁盘是唯一可信来源 ----------------------------------------
    const existing = await store.loadLayout()
    let set
    let reset = false
    if (existing && existing.layout === expected.layout) {
      // 账本只在第一次 checkpoint 才落盘（5 秒后）。在那之前崩掉，磁盘上
      // layout 与 part 都是好的，只是 job.resume 还没写。磁盘长度才是唯一
      // 可信来源，读它恢复，而不是因为「没账本」把整份删掉重下（#7 M2）。
      const resumeParts =
        Array.isArray(job.resume?.parts) && job.resume.parts.length === count
          ? job.resume.parts
          : await store.lengths(count)
      const restored = SegmentSet.restore(
        { ...existing, parts: resumeParts },
        count,
        total,
      )
      set = restored.set
      reset = restored.reset
    } else {
      set = expected
      reset = true
    }

    if (reset) {
      await store.discard() // 布局变了或记录不可用：整份作废，绝不「尽量复用」
      await store.prepare({ layout: set.layout, totalBytes: total, count })
      this.log('info', `${jobKey}: fresh start (${count} segments, ${total} bytes)`)
    } else {
      const junk = set.adoptDiskLengths(await store.lengths(count))
      for (const index of junk) await fs.rm(store.partPath(index), { force: true }).catch(() => {})
      if (junk.length > 0) this.log('warn', `${jobKey}: discarded ${junk.length} junk part(s)`)
      await store.prepare({ layout: set.layout, totalBytes: total, count })
      this.log('info', `${jobKey}: resumed at ${set.doneBytes}/${total} bytes (${count} segments)`)
    }

    this.active.set(jobKey, { set, count })
    // 失败、取消、拼接失败、摘要不符都会从下面抛出去；active 记录必须跟着清掉，
    // 否则长期运行的引擎会攒一堆「已经不在跑」的 job（2026-12-09 审查发现）。
    try {
      const startedAt = Date.now()
      // 调用方明确要了 N 条，就得让它真开到 N —— 否则 connections 参数形同虚设。
      if (Number.isSafeInteger(job.segmentCount) && job.segmentCount > 0) {
        for (const url of urls) this.quota.ensureLimit(hostOf(url), job.segmentCount)
      }
      let lastReport = 0
      /**
       * 每条 host 实际交付了多少。分段下载时「哪条源在干活」不是看得出来就能知道的：
       * 8 条并发可能来自 3 个镜像，其中一条只贡献了几百 KB，最后出事时你总得知道该怀疑谁。
       */
      const sources = new Map()
      const report = (force = false) => {
        const now = Date.now()
        if (!force && now - lastReport < 300) return
        lastReport = now
        onProgress?.({
          done: set.doneBytes,
          total,
          segments: set.parts.slice(),
          sources: [...sources.values()],
        })
      }
      report(true)

      // ---- 段队列 ----------------------------------------------------------
      if (!set.complete) {
        try {
          await this.#drain({
            jobKey,
            urls,
            headers,
            store,
            set,
            sources,
            signal,
            report,
            onEvent,
            open,
            dispatcher,
            requestedSegments: job.segmentCount,
          })
        } catch (error) {
          if (error?.code !== 'range-unsupported') throw error
          // 这个源不认 Range（连续两次回 200）。它其实能整份 GET 下来，
          // 所以别把任务判死：清掉分段布局，整文件单流一次（2026-12-09 审查）。
          this.log('warn', `${jobKey}: source ignores Range, downgrading to a single stream`)
          onEvent?.({ type: 'range-unsupported', files: urls.length })
          await store.discard()
          // 校验交给 #singleStream：它会在 rename 之前把摘要挡掉（交付门）
          const bytes = await this.#singleStream({
            urls,
            destPath,
            headers,
            signal,
            onProgress,
            onEvent,
            open,
            dispatcher,
            expectSha256,
            beforePublish,
          })
          return {
            bytes,
            total: -1,
            resumed: false,
            segments: [bytes],
            mode: 'stream',
            validator: probe,
            verified: Boolean(expectSha256),
            sources: [...sources.values()],
          }
        }
        // An abort leaves segments half-done by design. Merging now would either
        // throw (good) or — worse — succeed on a file that happens to be complete
        // and hand back something nobody asked for. Stop here instead.
        if (signal?.aborted) throw abortError()
      }

      // ---- 拼接（暂存，不发布）----------------------------------------------
      // A long merge or hash is exactly when a user pauses a 4 GB download. The
      // abort has to be re-checked at every boundary, not only before the merge.
      if (signal?.aborted) throw abortError()
      onEvent?.({ type: 'merging', done: set.doneBytes, total })
      const { staged } = await store.merge(destPath, set.plan, (done) =>
        onProgress?.({ done, total, segments: set.parts.slice() }),
      )
      report(true)

      if (signal?.aborted) {
        await fs.rm(staged, { force: true }).catch(() => {})
        throw abortError()
      }

      // ---- 校验（在发布之前）------------------------------------------------
      // 这是交付门：不通过的字节永远不会出现在 destPath 上。
      if (expectSha256) {
        const actual = await sha256File(staged)
        if (actual.toLowerCase() !== expectSha256.toLowerCase()) {
          // 坏字节不留在暂存里：下一轮重试从零开始，而不是把它当成品再拼一次
          await fs.rm(staged, { force: true }).catch(() => {})
          throw new EngineError(
            'content-mismatch',
            `sha256 mismatch: expected ${expectSha256}, got ${actual}`,
            { segments: set.parts.slice() },
          )
        }
      }

      // ---- 发布 ------------------------------------------------------------
      // 最后一道门：字节已经齐了，但「允许写到这儿」可能在传输期间被收回了。
      // 拿不到授权就不发布 —— 成品路径上什么都不留（2026-12-10）。
      if (signal?.aborted) {
        await fs.rm(staged, { force: true }).catch(() => {})
        throw abortError()
      }
      if (beforePublish) await beforePublish()
      // The gate above may have taken a while (a digest read, a policy lookup).
      if (signal?.aborted) {
        await fs.rm(staged, { force: true }).catch(() => {})
        throw abortError()
      }
      await store.publish(staged, destPath)

      onEvent?.({
        type: 'completed',
        bytes: set.doneBytes,
        total,
        seconds: Math.round((Date.now() - startedAt) / 1000),
      })
      return {
        bytes: set.doneBytes,
        total,
        resumed: !reset,
        segments: set.parts.slice(),
        mode: 'segmented',
      // 契约：没有摘要就只是「传输完成」，不是「内容已验证」。
      verified: Boolean(expectSha256),
        // 下次续传要拿它比对。调用方负责落盘。
        validator: probe,
        // 每条 host 交付了多少、失败了几次 —— 出事时该怀疑谁就看这个。
        sources: [...sources.values()],
      }
    } finally {
      this.active.delete(jobKey)
    }
  }

  /** 开一组 worker 把剩下的段拉完。 */
  async #drain({ jobKey, urls, headers, store, set, sources, signal, report, onEvent, open, dispatcher, requestedSegments }) {
    /**
     * 被某个 worker 认领的段。
     * **没有这个，两个 worker 会同时看到「第 0 段还没下完」并一起取它** ——
     * 它们各写一份、各 advance 一次，簿记就会翻倍并越过段长。
     */
    const claimed = new Set()
    let fatal
    // 「**同一个源连续**几次无视 Range」。按 host 计数，成功一次就清零 ——
    // 之前是一个任务级的累计数：两个 worker 各撞一次、中间还成功过，也会触发降级，
    // 和发布说明写的「连续两次」对不上（2026-12-09 复审发现）。
    const rangeIgnored = new Map()
    // 内部取消：第一个 fatal 就要让其他 worker 停下来。以前只设一个变量，
    // Promise.all 得等它们把大段下完、甚至等完一天的 Retry-After 才把错误交上去
    // （2026-12-09 审查发现）。
    const stop = new AbortController()
    const linked = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal

    const take = () => {
      for (let index = 0; index < set.count; index += 1) {
        if (claimed.has(index)) continue
        if (set.parts[index] >= set.plan[index].length) continue
        claimed.add(index)
        return index
      }
      return undefined
    }

    const worker = async () => {
      for (;;) {
        if (fatal || linked.aborted) return
        const index = take()
        if (index === undefined) return

        const segment = set.plan[index]
        let done = false
        let lastError
        // 失败与重连分开计数。崩塌不是错误，是代理线路的常态 ——
        // 把它算进 segmentAttempts，一个两小时的代理下载会在第 5 次崩塌时直接失败。
        let failures = 0
        let reconnects = 0
        let urlIndex = 0
        // 429 gets its own budget: it is backpressure, not a broken segment.
        let rateLimited = 0
        const MAX_RATE_LIMIT_WAITS = 8

        for (;;) {
          // 注意 break 与 return 的区别：这一段做完了是 break（交给 worker 去领下一段），
          // 只有 fatal 或 abort 才 return（整个 worker 退出）。用反了会让剩下的段没人领。
          if (fatal || linked.aborted) return
          if (done) break
          if (failures >= this.segmentAttempts) break
          if (reconnects > this.maxReconnects) {
            this.log('warn', `${jobKey}: segment ${index} 连续重连 ${reconnects - 1} 次仍无起色，放弃`)
            break
          }
          const url = urls[urlIndex % urls.length]
          const host = hostOf(url)
          const attempt = failures + 1
          let handle
          let release
          let attemptBytes = 0
          try {
            // 先占 host 槽再动手。占到位之前连 part 都不该打开 ——
            // 打开就是占着文件等请求，毫无意义。
            release = await this.quota.acquire(host, { signal: linked })
            handle = await store.openAppend(index, set.parts[index], segment.length)
            const start = segment.start + set.parts[index]
            onEvent?.({ type: 'segment-start', index, start, end: segment.end, url, attempt, reconnect: reconnects })
            await this.fetchImpl({
              url,
              headers,
              start,
              end: segment.end,
              totalBytes: set.totalBytes,
              signal: linked,
              open,
              dispatcher,
              limits: this.limits,
              write: async (chunk) => {
                // 背压与「流已经挂了」都交给句柄自己处理（#7 H10）。
                await handle.write(chunk)
                set.advance(index, chunk.length)
                attemptBytes += chunk.length
                report()
              },
              onProgress: () => {},
            })
            await handle.close()
            handle = undefined

            // ⑦ 服务器可能合法地只给一段（206 的区间比请求的短）。
            // 以前这里无条件 done = true，那段就永远停在短的长度上，
            // 直到合并时才被拒，报错位置离现场很远。现在按真实段长判：
            // 还差就继续要余量（不算失败）；一点都没推进才计入失败次数。
            if (set.parts[index] < segment.length) {
              if (attemptBytes === 0) {
                failures += 1
                lastError = new EngineError(
                  'short-segment',
                  `segment ${index} ended at ${set.parts[index]}/${segment.length} bytes without progress`,
                )
                this.log('warn', `${jobKey}: segment ${index} ended short with no progress, retrying`)
                continue
              }
              onEvent?.({
                type: 'segment-topup',
                index,
                have: set.parts[index],
                need: segment.length,
              })
              continue
            }

            // ⑧ 最后一块写满后又撞上 collapsed/degraded 时会走到 catch 并重连；
            // 那种情况这一段其实已经完整，再发一次 Range 只会拿到 start = end + 1
            // 这种非法区间。写满了就直接完成。
            done = true
            this.quota.onOk(host)
            rangeIgnored.delete(host) // 这个源这一段交付了，之前的 strike 清零
            const entry = sourceOf(sources, host)
            entry.ok += 1
            entry.bytes += attemptBytes
            onEvent?.({ type: 'segment-done', index, attempts: attempt, reconnects })
            report(true)
          } catch (error) {
            // 出错时句柄必须关掉，否则 fd 会随着重试次数一路漏下去
            await handle?.close().catch(() => {})
            handle = undefined
            lastError = error
            const code = error?.code ?? 'unknown'
            const entry = sourceOf(sources, host)
            entry.bytes += attemptBytes

            // ---- 崩塌 / 慢性降级：重连，不换源、不烧重试次数 ----------------
            // 已下的字节留在 part 文件里，下一轮 openAppend 从那个偏移接着来 ——
            // 这就是「断开 → Range 续上」，不需要额外机制。
            if (code === 'collapsed' || code === 'degraded') {
              reconnects += 1
              entry.failed += 1
              onEvent?.({ type: 'segment-reconnect', index, code, reconnects, message: error?.message })
              this.log(
                'warn',
                `${jobKey}: segment ${index} ${code} (${error?.message}); reconnecting from ${set.parts[index]} B`,
              )
              // 退一步再连：立刻重连往往还是那条烂路径。
              // 但如果这一段在报崩塌之前已经写满了，就不该再发请求 ——
              // 下一轮的 start 会算成 end + 1，是一个非法区间（2026-12-09 审查发现）。
              if (set.parts[index] >= segment.length) {
                done = true
                this.quota.onOk(host)
                entry.ok += 1
                entry.bytes += attemptBytes
                onEvent?.({ type: 'segment-done', index, attempts: attempt, reconnects })
                report(true)
                break
              }
              await this.#pause(Math.min(1000 * reconnects, 5000), linked)
              continue
            }

            // 服务器硬压（无视 accept-encoding: identity）是**这条源的属性**：
            // 换同一源重试只会再拿到 gzip。以前烧满 4 次然后报成 segment-exhausted，
            // 把「这个源不能用」说成了「这段下不下来」（2026-12-09 用 httpbin/gzip 实测）。
            // 现在直接换源；换完了还有压缩，就是整份都不可用。
            //
            // 注意顺序：这个分支必须在 `failures += 1` **之前**。否则说好了「不烧失败
            // 次数」，实际上换几条源之后还是会撞上 segmentAttempts（2026-12-09 复审发现）。
            if (error?.code === 'content-encoding') {
              entry.failed += 1
              onEvent?.({ type: 'segment-error', index, code, attempt, message: error?.message })
              this.log('warn', `${jobKey}: segment ${index} switching source (${code}): ${error?.message}`)
              urlIndex += 1
              if (urlIndex >= urls.length) {
                fatal = new EngineError(
                  'content-encoding',
                  'every candidate source compresses the body despite accept-encoding: identity',
                  { cause: error },
                )
                stop.abort()
                return
              }
              this.log('warn', `${jobKey}: segment ${index} switching source (compressed body)`)
              continue
            }

            if (error?.status === 429) {
              // Rate limiting is the host's rule, not evidence that this segment
              // cannot be fetched. Wait, drop this host's concurrency, and (when
              // there is another candidate) rotate away from it — without spending
              // the segment's retry budget. Only a host that keeps saying 429 after
              // every wait counts as a failure, so the loop still terminates.
              rateLimited += 1
              entry.failed += 1
              this.quota.onLimited(host, error.retryAfterMs)
              onEvent?.({ type: 'segment-error', index, code: 'rate-limited', attempt, message: error?.message })
              this.log('warn', `${jobKey}: segment ${index} rate limited by ${host} (wait ${rateLimited})`)
              if (rateLimited > MAX_RATE_LIMIT_WAITS) {
                failures += 1
                continue
              }
              if (urls.length > 1) urlIndex += 1
              await this.#pause(Math.min(error.retryAfterMs ?? 2000, 5000), linked)
              continue
            }

            failures += 1
            entry.failed += 1
            onEvent?.({ type: 'segment-error', index, code, attempt, message: error?.message })
            this.log('warn', `${jobKey}: segment ${index} attempt ${attempt} failed (${code}): ${error?.message}`)

            if (error instanceof SegmentError && error.code === 'total-mismatch') {
              // 远端文件被换了。续传门在这里的最终判据：整份重来，不留旧段
              fatal = new EngineError('file-changed', 'remote file changed while downloading', { cause: error })
              stop.abort()
              return
            }
            if (
              error instanceof SegmentError &&
              (error.code === 'range-ignored' || error.code === 'range-mismatch')
            ) {
              // 这一段的数据不可信：清掉重来
              await fs.rm(store.partPath(index), { force: true }).catch(() => {})
              set.parts[index] = 0
              if (error.code === 'range-ignored') {
                // 服务器干脆不认 Range（回了 200）。偶发一次可能是 CDN 节点抽风，
                // 但连续两次就说明这个源没有分段能力 —— 再试下去只会把失败次数烧光，
                // 而它其实能整份 GET 下来。升级成任务级降级（2026-12-09 审查）。
                const strikes = (rangeIgnored.get(host) ?? 0) + 1
                rangeIgnored.set(host, strikes)
                if (strikes >= 2) {
                  fatal = new EngineError(
                    'range-unsupported',
                    'source keeps ignoring Range; falling back to a single stream',
                    { cause: error },
                  )
                  stop.abort()
                  return
                }
              }
            }
            // 换源的判据：只有「根本连不上」和「读超时」才换。
            // 服务器回了状态码说明它还活着；崩塌是同一个源自己的问题，换源没意义。
            if (!(error instanceof SegmentError) || code === 'stall' || code === 'no-body') urlIndex += 1
            if (linked.aborted) return
          } finally {
            release?.()
          }
        }

        if (!done) {
          fatal = new EngineError(
            'segment-exhausted',
            `segment ${index} failed ${this.segmentAttempts} times, last ${lastError?.code ?? 'unknown'}: ${lastError?.message}`,
            { segment: index },
          )
          // 已注定失败：让其他 worker 立刻停手，别再占用连接、写盘、等 Retry-After
          stop.abort()
          return
        }
      }
    }

    // 显式 connections 也要开得出这么多 worker —— 只拆段不加 worker 等于
    // 参数空转（#7 M3）。
    const wanted =
      Number.isSafeInteger(requestedSegments) && requestedSegments > 0
        ? Math.max(this.concurrency, requestedSegments)
        : this.concurrency
    const workers = Array.from({ length: Math.min(wanted, set.count) }, () => worker())
    await Promise.all(workers)
    if (fatal) throw fatal
  }

  /** 拿不到总长时的兜底：一路流到 `.part`，完成后改名。
   *
   * 2026-12-09 审查发现的坑：这条路以前是「一次 GET，成功就改名」。
   * 服务器如果回 `206 bytes 0-99/1000`，或者 200 但提前关连接，
   * 只下到 100 字节也会被当成整文件 —— **静默交付截断文件**。
   *
   * 现在的规矩：
   *   · 一旦从响应里拿到总长，就按 Range 把余下的补齐，补齐了才算完成
   *   · 补不齐（或者总长一直拿不到但流提前结束）就报错，绝不改名
   */
  async #singleStream({ urls, destPath, headers, signal, onProgress, onEvent, open, dispatcher, expectSha256, beforePublish }) {
    const partPath = `${destPath}.part`
    await fs.mkdir(path.dirname(destPath), { recursive: true })
    let lastError
    for (const url of urls) {
      let handle
      let release
      const host = hostOf(url)
      try {
        // 单流也是传输：遵守同一条 host 预算与冷静期（#7 M1）。
        release = await this.quota.acquire(host, { signal })
        await fs.rm(partPath, { force: true })
        handle = await fs.open(partPath, 'a')
        let written = 0
        let total = -1
        // 每一轮要么推进 written，要么就结束；给个上限防止服务器一直骗我们
        for (let round = 0; round < 64; round += 1) {
          const before = written
          const result = await this.fetchImpl({
            url,
            headers,
            start: written,
            end: total > 0 ? total - 1 : Number.MAX_SAFE_INTEGER,
            totalBytes: total,
            signal,
            open,
            dispatcher,
            limits: this.limits,
            write: async (chunk) => {
              // A short write is a write of part of the chunk. Counting the whole
              // chunk would leave a hole and still publish at the expected length.
              let offset = 0
              while (offset < chunk.length) {
                const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset)
                if (bytesWritten <= 0) throw new EngineError('disk', 'short write while streaming')
                offset += bytesWritten
              }
              written += chunk.length
              onProgress?.({ done: written, total, segments: [written] })
            },
            onProgress: () => {},
          })
          if (total < 0 && result.total > 0) total = result.total
          if (total > 0 && written < total) {
            if (written === before) throw new EngineError('short-stream', `stream stalled at ${written}/${total}`)
            continue
          }
          break
        }
        await handle.close()
        if (total > 0 && written !== total) {
          throw new EngineError('short-stream', `stream ended at ${written}/${total} bytes`)
        }
        // 交付门：摘要不通过的字节不许改名到最终路径（2026-12-09，按审查建议）。
        // 以前这条路径在校验之前就 return —— 单流根本没被摘要管过。
        if (expectSha256) {
          const actual = await sha256File(partPath)
          if (actual.toLowerCase() !== expectSha256.toLowerCase()) {
            await fs.rm(partPath, { force: true }).catch(() => {})
            throw new EngineError('content-mismatch', `sha256 mismatch: expected ${expectSha256}, got ${actual}`)
          }
        }
        if (beforePublish) await beforePublish()
        await fs.rename(partPath, destPath)
        this.quota.onOk(host)
        onEvent?.({ type: 'completed', bytes: written, total })
        return written
      } catch (error) {
        lastError = error
        if (error?.status === 429) this.quota.onLimited(host, error.retryAfterMs)
        await handle?.close().catch(() => {})
        if (signal?.aborted) throw error
        // 会话级错误、发布门 / 摘要拒绝不能包成 stream-failed：队列靠 code
        // 分辨「该暂停」还是「内容失败」（#7 H13）。只有可换源的传输错误
        // 才继续试下一个候选。
        if (error?.name === 'AbortError' || SINGLE_STREAM_FATAL.has(error?.code)) throw error
      } finally {
        release?.()
      }
    }
    // 全部候选都失败。单流模式的 `<dest>.part` 是这一轮自己建的（每次尝试开头都会先删），
    // 留着没有任何续传价值，只会让用户在一个失败的任务目录里看见一个 0 字节文件。
    await fs.rm(partPath, { force: true }).catch(() => {})
    throw new EngineError('stream-failed', `single stream failed: ${lastError?.message}`, { cause: lastError })
  }
}

/** @param {string} file */
export async function sha256File(file) {
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', resolve)
      .on('error', reject)
  })
  return hash.digest('hex')
}

/** 暴露给测试。 */
export const _internal = { planSegments }
