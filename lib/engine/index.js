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
import { once } from 'node:events'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { fetchSegment, SegmentError } from './fetcher.js'
import { HostQuota, hostOf } from './quota.js'
import { SegmentSet, planSegments } from './segments.js'
import { PartStore } from './store.js'

/** 默认并发。SPEC-v2 §4：默认 8 —— 16 太多，容易被按 IP 限并发。 */
export const DEFAULT_CONCURRENCY = 8

/** 一个段最多试几次（换源也算一次）。 */
export const DEFAULT_SEGMENT_ATTEMPTS = 4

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
 * @returns {Promise<{ total: number, etag?: string, lastModified?: string }>}
 */
export async function probeSource(url, headers = {}) {
  // `accept-encoding: identity` 必须一致：服务器压缩时 Content-Length 报的是压缩后
  // 长度（实测 raw.githubusercontent.com：gzip 222528 / identity 956452），
  // 而 Range 的分母也跟着变。两边不一致就会被误判成「远端换了文件」。
  const probeHeaders = { ...headers, 'accept-encoding': 'identity' }
  try {
    const head = await fetch(url, { method: 'HEAD', headers: probeHeaders })
    if (head.ok) {
      const length = Number(head.headers.get('content-length') ?? 0)
      const etag = head.headers.get('etag') ?? undefined
      const lastModified = head.headers.get('last-modified') ?? undefined
      await head.body?.cancel().catch(() => {})
      if (Number.isSafeInteger(length) && length > 0) {
        return { total: length, ...(etag ? { etag } : {}), ...(lastModified ? { lastModified } : {}) }
      }
    }
  } catch {
    /* 落下去试 Range */
  }
  try {
    const ranged = await fetch(url, { headers: { ...probeHeaders, range: 'bytes=0-0' } })
    const contentRange = ranged.headers.get('content-range')
    const etag = ranged.headers.get('etag') ?? undefined
    const lastModified = ranged.headers.get('last-modified') ?? undefined
    await ranged.body?.cancel().catch(() => {})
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

/** ETag 归一化：弱校验前缀和引号各服务器写法不同。 */
export function normalizeEtag(etag) {
  return (etag ?? '').trim().replace(/^W\//i, '').replace(/^"|"$/g, '').toLowerCase()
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
  constructor({ root, concurrency = DEFAULT_CONCURRENCY, segmentAttempts = DEFAULT_SEGMENT_ATTEMPTS, log = () => {}, fetchImpl = fetchSegment, quota }) {
    if (!root) throw new Error('root is required')
    this.root = path.resolve(root)
    this.concurrency = concurrency
    this.segmentAttempts = segmentAttempts
    this.log = log
    this.fetchImpl = fetchImpl
    // 每 host 的连接预算。不传就按 concurrency 建一个，调用方想共享配额
    // （多个 Engine 打同一批站点）可以自己传进来。
    this.quota = quota ?? new HostQuota({ defaultLimit: concurrency, log })
    /** @type {Map<string, { set: SegmentSet, count: number, lastError?: string }>} */
    this.active = new Map()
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
    const { jobKey, urls, destPath, headers = {}, expectSha256, signal, onProgress, onEvent } = job
    if (!Array.isArray(urls) || urls.length === 0) throw new EngineError('url-invalid', 'at least one URL is required')

    const known = Number.isSafeInteger(job.totalBytes) && job.totalBytes > 0 ? job.totalBytes : -1
    // 每次都探一次源头：校验值只有现探才知道，而续传门的判据正是「这次的源头和上次是不是同一个」。
    const probe = await probeSource(urls[0], headers)
    const total = known > 0 ? known : probe.total
    onEvent?.({ type: 'probed', total, etag: probe.etag, lastModified: probe.lastModified })

    // 续传门。比的是「这一次探到的」和「上一次记下的」，不是「和磁盘上的」——
    // 磁盘上的 part 是按 job 存的，它自己是哪个版本的文件说不出来。
    if (job.expected) {
      const verdict = sameSource(job.expected, probe)
      if (!verdict.same) {
        throw new EngineError('file-changed', `remote file changed: ${verdict.reason}`, { validator: probe })
      }
    }
    // Callers may keep each job's parts next to its destination instead of one
    // shared root; that keeps the partial data on the disk being filled.
    const store = new PartStore(job.root ?? this.root, jobKey)

    if (total <= 0) {
      // 拿不到总长就没法切段。单流兜底 —— 慢，但两套检测仍然生效，且会说清楚。
      this.log('warn', `${jobKey}: total size unknown, falling back to a single stream`)
      const bytes = await this.#singleStream({ urls, destPath, headers, signal, onProgress, onEvent })
      return { bytes, total: -1, resumed: false, segments: [bytes], mode: 'stream', validator: probe }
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
      const restored = SegmentSet.restore(
        { ...existing, parts: job.resume?.parts ?? [] },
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
      await this.#drain({ jobKey, urls, headers, store, set, sources, signal, report, onEvent })
      // An abort leaves segments half-done by design. Merging now would either
      // throw (good) or — worse — succeed on a file that happens to be complete
      // and hand back something nobody asked for. Stop here instead.
      if (signal?.aborted) throw abortError()
    }

    // ---- 拼接 ------------------------------------------------------------
    onEvent?.({ type: 'merging', done: set.doneBytes, total })
    await store.merge(destPath, set.plan, (done) => onProgress?.({ done, total, segments: set.parts.slice() }))
    report(true)

    // ---- 校验 ------------------------------------------------------------
    if (expectSha256) {
      const actual = await sha256File(destPath)
      if (actual.toLowerCase() !== expectSha256.toLowerCase()) {
        const error = new EngineError(
          'content-mismatch',
          `sha256 mismatch: expected ${expectSha256}, got ${actual}`,
          { segments: set.parts.slice() },
        )
        throw error
      }
    }

    this.active.delete(jobKey)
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
      // 下次续传要拿它比对。调用方负责落盘。
      validator: probe,
      // 每条 host 交付了多少、失败了几次 —— 出事时该怀疑谁就看这个。
      sources: [...sources.values()],
    }
  }

  /** 开一组 worker 把剩下的段拉完。 */
  async #drain({ jobKey, urls, headers, store, set, sources, signal, report, onEvent }) {
    /**
     * 被某个 worker 认领的段。
     * **没有这个，两个 worker 会同时看到「第 0 段还没下完」并一起取它** ——
     * 它们各写一份、各 advance 一次，簿记就会翻倍并越过段长。
     */
    const claimed = new Set()
    let fatal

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
        if (fatal || signal?.aborted) return
        const index = take()
        if (index === undefined) return

        const segment = set.plan[index]
        let done = false
        let lastError

        for (let attempt = 1; attempt <= this.segmentAttempts && !done; attempt += 1) {
          if (fatal || signal?.aborted) return
          const url = urls[(attempt - 1) % urls.length]
          const host = hostOf(url)
          let handle
          let release
          let attemptBytes = 0
          try {
            // 先占 host 槽再动手。占到位之前连 part 都不该打开 ——
            // 打开就是占着文件等请求，毫无意义。
            release = await this.quota.acquire(host, { signal })
            handle = await store.openAppend(index, set.parts[index], segment.length)
            const start = segment.start + set.parts[index]
            onEvent?.({ type: 'segment-start', index, start, end: segment.end, url, attempt })
            await this.fetchImpl({
              url,
              headers,
              start,
              end: segment.end,
              totalBytes: set.totalBytes,
              signal,
              write: async (chunk) => {
                // 背压必须尊重：忽略它，内存会随下载速度无限涨
                if (!handle.stream.write(chunk)) await once(handle.stream, 'drain')
                set.advance(index, chunk.length)
                attemptBytes += chunk.length
                report()
              },
              onProgress: () => {},
            })
            await handle.close()
            handle = undefined
            done = true
            this.quota.onOk(host)
            const entry = sourceOf(sources, host)
            entry.ok += 1
            entry.bytes += attemptBytes
            onEvent?.({ type: 'segment-done', index, attempts: attempt })
            report(true)
          } catch (error) {
            // 出错时句柄必须关掉，否则 fd 会随着重试次数一路漏下去
            await handle?.close().catch(() => {})
            handle = undefined
            lastError = error
            const code = error?.code ?? 'unknown'
            const entry = sourceOf(sources, host)
            entry.failed += 1
            entry.bytes += attemptBytes
            onEvent?.({ type: 'segment-error', index, code, attempt, message: error?.message })
            this.log('warn', `${jobKey}: segment ${index} attempt ${attempt} failed (${code}): ${error?.message}`)

            if (error?.status === 429) {
              // 服务器明确说「你开太多了」。按它说的 Retry-After 等，顺手把这条 host 降档。
              this.quota.onLimited(host, error.retryAfterMs)
            }

            if (error instanceof SegmentError && error.code === 'total-mismatch') {
              // 远端文件被换了。续传门在这里的最终判据：整份重来，不留旧段
              fatal = new EngineError('file-changed', 'remote file changed while downloading', { cause: error })
              return
            }
            if (
              error instanceof SegmentError &&
              (error.code === 'range-ignored' || error.code === 'range-mismatch')
            ) {
              // 这一段的数据不可信：清掉重来，下一次换源
              await fs.rm(store.partPath(index), { force: true }).catch(() => {})
              set.parts[index] = 0
            }
            if (signal?.aborted) return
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
          return
        }
      }
    }

    const workers = Array.from({ length: Math.min(this.concurrency, set.count) }, () => worker())
    await Promise.all(workers)
    if (fatal) throw fatal
  }

  /** 拿不到总长时的兜底：一路流到 `.part`，完成后改名。 */
  async #singleStream({ urls, destPath, headers, signal, onProgress, onEvent }) {
    const partPath = `${destPath}.part`
    await fs.mkdir(path.dirname(destPath), { recursive: true })
    let lastError
    for (const url of urls) {
      let handle
      try {
        await fs.rm(partPath, { force: true })
        handle = await fs.open(partPath, 'a')
        let written = 0
        const result = await this.fetchImpl({
          url,
          headers,
          start: 0,
          end: Number.MAX_SAFE_INTEGER,
          totalBytes: -1,
          signal,
          write: async (chunk) => {
            await handle.write(chunk)
            written += chunk.length
            onProgress?.({ done: written, total: -1, segments: [written] })
          },
          onProgress: () => {},
        })
        await handle.close()
        await fs.rename(partPath, destPath)
        onEvent?.({ type: 'completed', bytes: result.bytes, total: -1 })
        return result.bytes
      } catch (error) {
        lastError = error
        await handle?.close().catch(() => {})
        if (signal?.aborted) throw error
      }
    }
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
