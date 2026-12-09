/**
 * 单段取数。这一层负责「这一次 HTTP 请求字节放对了没有」，不负责调度和落盘。
 *
 * 它要挡的失败方式，每一条都能在 v1 或实测里找到出处：
 *
 *   服务器忽略 Range 回 200        → 若有已下数据，必须从头重来而不是追加（鱼的实测）
 *   服务器回的区间起点不对          → 拒绝（鱼的实测）
 *   Content-Range 的总长和期望不符  → 拒绝（鱼的实测；分块传输没有 Content-Length）
 *   连接还开着但一个字都不来        → 读超时（我自己写的探针在这里挂了 6 分钟）
 *   有字节但塌到基线的一小半        → 窗口速率检测（30 分钟长测：0.6 vs 基线 1.08，
 *                                    持续 13 分钟，20% 的崩塌阈值抓不到）
 *
 * **两套检测必须独立**：前者抓不到挂死，后者抓不到变慢。
 * 合并成一个「慢」的判断，就一定会漏掉其中一种 —— 那正是「看起来在跑」。
 *
 * 两档阈值是实测逼出来的：代理在 17.5 分钟 / 1.2 GB 处塌到 3%（20% 那档抓它），
 * 而「降到四成、一直不断」只能靠慢性降级那一档（60% + 持续时间）。
 */

import { fetch } from '../http.js'
import { openViaUndici } from './open.js'

/** 分段层的可判定错误。`code` 用来区分处置方式，不要靠 message 匹配。 */
export class SegmentError extends Error {
  /**
   * @param {'range-ignored'|'range-mismatch'|'total-mismatch'|'stall'|'collapsed'|'degraded'|'content-encoding'|'http'|'no-body'} code
   * @param {string} message
   * @param {{ status?: number, bytes?: number }} [detail]
   */
  constructor(code, message, detail = {}) {
    super(message)
    this.name = 'SegmentError'
    this.code = code
    Object.assign(this, detail)
  }
}

/** 默认的两套检测参数。全部可覆盖。 */
export const DEFAULT_LIMITS = Object.freeze({
  /** 多久没有新字节就判定挂死。绝对判据，不看速率。 */
  idleTimeoutMs: 30_000,
  /**
   * 等响应头的上限。连接建立了、请求发出去了，但服务器一直不回响应头 ——
   * 这一段以前**没有任何超时**（ticker 还没起来，读超时管不到），任务会永久零进度。
   * 2026-12-09 审查发现。
   */
  headerTimeoutMs: 30_000,
  /** 速率窗口长度。被代理的线路上单连接爬坡要 60 秒，窗口不能太短。 */
  windowMs: 30_000,
  /** 多久之后才开始记基线（跳过慢启动）。 */
  warmupMs: 60_000,
  /**
   * 崩塌：速率掉到基线的这个比例以下。
   *
   * 实测（`research/笔记-代理与并发实测.md`）：代理持续用约 17.5 分钟、1.2 GB 之后
   * 塌到 3%，而且**停滞窗口是 0** —— 字节一直在来，读超时永远不触发。
   * 这就是「看起来在跑」那一类，只能靠相对基线的速率抓。
   */
  collapseRatio: 0.2,
  /** 连续几个崩塌窗口就动手。一个窗口是 30 秒，掉到 3% 时一个窗口就够。 */
  collapseWindows: 1,
  /**
   * 慢性降级：掉到基线的这个比例以下，且持续时间够长才算。
   *
   * 单独一档是为了抓「降了一半」：它不触发崩塌阈值，但能持续几十分钟，
   * 最后总时长翻倍。阈值放宽、时间拉长，才不会把正常的抖动当成故障。
   */
  degradeRatio: 0.6,
  /** 慢性降级要持续多久才动手。 */
  degradeMs: 600_000,
  /** 检查读超时的轮询间隔。 */
  tickMs: 1_000,
})

/**
 * @param {string} value  `bytes 0-1023/1563406794`
 * @returns {{ start: number, end: number, total: number } | undefined}
 */
export function parseContentRange(value) {
  const matched = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec((value ?? '').trim())
  if (!matched) return undefined
  const start = Number(matched[1])
  const end = Number(matched[2])
  const total = matched[3] === '*' ? -1 : Number(matched[3])
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return undefined
  return { start, end, total }
}

/**
 * `Retry-After` 既可以是秒数，也可以是 HTTP 日期。两种都认，认不出就返回 undefined，
 * 让调用方用自己的默认冷静期。
 * @param {string | null} value
 * @returns {number | undefined} 毫秒
 */
export function parseRetryAfter(value) {
  const text = (value ?? '').trim()
  if (!text) return undefined
  if (/^\d+$/.test(text)) {
    const seconds = Number(text)
    return Number.isFinite(seconds) ? Math.min(seconds, 86_400) * 1000 : undefined
  }
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return undefined
  return Math.max(0, Math.min(at - Date.now(), 86_400_000))
}

/**
 * 拉一个区间，写进调用方给的 sink。
 *
 * @param {object} options
 * @param {string} options.url
 * @param {Record<string,string>} [options.headers]
 * @param {number} options.start               绝对文件偏移（= 段起点 + 段内已下字节）
 * @param {number} options.end                 段的绝对结束偏移（含）
 * @param {number} [options.totalBytes]        已知文件总长；-1 表示未知
 * @param {(chunk: Buffer) => Promise<void>} options.write  落盘
 * @param {AbortSignal} [options.signal]
 * @param {(bytesThisAttempt: number) => void} [options.onProgress]
 * @param {object} [options.dispatcher]        undici dispatcher（走代理时是 ProxyAgent）
 * @param {object} [options.limits]            覆盖 DEFAULT_LIMITS
 * @returns {Promise<{ bytes: number, total: number, status: number }>}
 * @throws {SegmentError}
 */
export async function fetchSegment(options) {
  const {
    url,
    headers = {},
    start,
    end,
    totalBytes = -1,
    write,
    signal,
    onProgress,
    open = openViaUndici,
    dispatcher,
    limits: overrides = {},
  } = options

  if (!Number.isSafeInteger(start) || start < 0) throw new RangeError(`bad start: ${start}`)
  if (!Number.isSafeInteger(end) || end < start) throw new RangeError(`bad end: ${end}`)
  if (typeof write !== 'function') throw new TypeError('write must be a function')

  const limits = { ...DEFAULT_LIMITS, ...overrides }
  const controller = new AbortController()
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal

  // `accept-encoding: identity` 不是可选项，是正确性要求。
  //
  // 服务器一旦压缩，`Content-Range` 的分母就变成**压缩后**的长度 —— 实测
  // raw.githubusercontent.com：
  //
  //   HEAD + gzip      → Content-Length: 222528, Content-Encoding: gzip
  //   HEAD + identity  → Content-Length: 956452
  //   Range + gzip     → Content-Range: bytes 0-99/222528
  //
  // 也就是说 Range 的偏移落在压缩流上。按偏移取回来再顺序拼接，
  // 得到的是一个普通文件名的 gzip 正文 —— 长度对、内容错，正是「静默损坏」。
  // 探测端（engine 的 probeSource、transport 的 #probeHead）也必须一致，
  // 否则两边算出的总长对不上，会误判成「远端换了文件」。
  const requestHeaders = { ...headers, range: `bytes=${start}-${end}`, 'accept-encoding': 'identity' }

  // 等响应头这一段要单独设超时：连接通了、请求发了、服务器不回话，
  // 下面的 ticker 还没启动，读超时管不到这里 —— 不加就会永久零进度。
  // 外层 signal（用户取消 / 任务中止）也要能打到这里。
  const headerController = new AbortController()
  const headerSignal = AbortSignal.any([combined, headerController.signal])
  const headerTimer = setTimeout(() => headerController.abort(), limits.headerTimeoutMs)
  let response
  try {
    response = await open({ url, headers: requestHeaders, signal: headerSignal, dispatcher })
  } catch (error) {
    if (headerController.signal.aborted && !signal?.aborted) {
      throw new SegmentError('stall', `no response headers within ${limits.headerTimeoutMs}ms`)
    }
    throw error
  } finally {
    clearTimeout(headerTimer)
  }

  // 就算我们要求了 identity，也要防服务器硬压：收到压缩正文就不能当真字节写。
  const encoding = (response.headers.get('content-encoding') ?? 'identity').toLowerCase()
  if (encoding !== 'identity') {
    response.close()
    throw new SegmentError('content-encoding', `server sent ${encoding} despite accept-encoding: identity`, {
      status: response.status,
    })
  }

  // ---- 状态码与区间守卫 ----------------------------------------------------
  let declaredTotal = totalBytes
  let declaredCap = 0 // 206 里声明的区间长度；0 = 未声明（走请求的那段）
  if (response.status === 200) {
    // 服务器无视了 Range。起点 > 0 时绝不能追加：那会拼出「长度对内容错」的文件。
    if (start > 0) {
      response.close()
      throw new SegmentError('range-ignored', `server answered 200 for range ${start}-${end}; partial data must be discarded`, {
        status: 200,
      })
    }
    const contentLength = Number(response.headers.get('content-length') ?? 0)
    if (declaredTotal <= 0 && contentLength > 0) declaredTotal = contentLength
  } else if (response.status === 206) {
    const range = parseContentRange(response.headers.get('content-range'))
    if (!range) {
      response.close()
      throw new SegmentError('range-mismatch', '206 without a parseable Content-Range')
    }
    if (range.start !== start) {
      response.close()
      throw new SegmentError(
        'range-mismatch',
        `Content-Range starts at ${range.start}, requested ${start}`,
        { status: 206 },
      )
    }
    // 终点**大于**请求范围不算错：服务器多给，前 cap 个字节仍然是我们请求的那段偏移，
    // 下面按 cap 截断并报"多给了"。真正危险的是反过来 —— 声明得比正文短，
    // 那种由 declaredCap 兜住。
    if (totalBytes > 0 && range.total > 0 && range.total !== totalBytes) {
      response.close()
      // 文件被换掉了（等长或不等长都可能）。续传门在协调器，这里只报告不一致。
      throw new SegmentError(
        'total-mismatch',
        `server total ${range.total} != expected ${totalBytes}`,
        { status: 206 },
      )
    }
    if (range.total > 0) declaredTotal = range.total
    // 服务器有时只给一段（比如它自己把范围切短了）。那种情况是合法的：
    // 正文只能是 range.start..range.end 这 declaredCap 个字节，多给的就是
    // 不对应任何偏移的垃圾，下面按 cap 截。
    declaredCap = range.end - range.start + 1
  } else if (response.status === 416) {
    response.close()
    throw new SegmentError('range-mismatch', `416 for range ${start}-${end}`, { status: 416 })
  } else {
    // 429 / 503 会带 Retry-After。把它捞出来，调用方才能按服务器说的等，
    // 而不是按我们猜的等。
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
    response.close()
    throw new SegmentError('http', `HTTP ${response.status}`, {
      status: response.status,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    })
  }

  if (!response.body) throw new SegmentError('no-body', 'response has no body')

  // ---- 读循环：两套检测各自独立 --------------------------------------------
  // 段长是硬边界；服务器声明得更短时，以它声明的为准 —— 超过声明长度的正文
  // 不对应任何偏移，收进来就是脏数据。
  const cap = declaredCap > 0 ? Math.min(end - start + 1, declaredCap) : end - start + 1
  let bytes = 0
  let lastChunkAt = Date.now()
  let windowStart = Date.now()
  let windowBytes = 0
  let windowWriteMs = 0 // 这一个窗口里花在落盘上的时间，算速率时要扣掉
  let writing = false // 正在 await write()：这期间不算"网络空闲"
  let baseline = 0
  let collapseStreak = 0
  let degradedSince = 0
  const beganAt = Date.now()

  let failure
  const ticker = setInterval(() => {
    if (failure) return
    // 落盘等待不是网络停滞。慢盘、SMB 目标、杀软扫描都能让一次 write 卡几十秒，
    // 而这时候连接是好的 —— 判 stall 会白扔已经到手的数据（2026-12-09 审查发现）。
    if (writing) return
    if (Date.now() - lastChunkAt > limits.idleTimeoutMs) {
      failure = new SegmentError(
        'stall',
        `no bytes for ${Math.round((Date.now() - lastChunkAt) / 1000)}s`,
        { bytes },
      )
      controller.abort()
    }
  }, limits.tickMs)
  ticker.unref?.()

  try {
    // 两个适配器都实现 AsyncIterable（Node Readable / web ReadableStream 在 Node 里都能
    // for await），所以这里不需要知道底下是谁。
    for await (const value of response.body) {
      if (failure) throw failure
      if (!value || value.length === 0) continue

      if (bytes + value.length > cap) {
        // 多给了。只收段长那么多，剩下的丢掉 —— 但记下来，这通常是服务器行为异常
        const room = cap - bytes
        if (room > 0) {
          await write(value.subarray(0, room))
          bytes += room
          windowBytes += room
          onProgress?.(bytes)
        }
        response.close()
        throw new SegmentError('range-mismatch', `server sent more than the requested range (cap ${cap})`, { bytes })
      }

      // 落盘期间把"网络空闲"的计时挂起：数据已经到了，卡的是磁盘。
      writing = true
      const writeBeganAt = Date.now()
      try {
        await write(value)
      } finally {
        const writeMs = Date.now() - writeBeganAt
        windowWriteMs += writeMs
        writing = false
        // 从写完的这一刻重新计时，等价于"这几十秒不算空闲"
        lastChunkAt = Date.now()
      }
      bytes += value.length
      windowBytes += value.length
      onProgress?.(bytes)

      // 窗口速率：只看「相对自己」的衰减，绝对阈值在不同时段差 5 倍。
      // 分母要扣掉落盘时间 —— 慢盘不该被读成"网络在退化"。
      const now = Date.now()
      if (now - windowStart >= limits.windowMs) {
        const netMs = Math.max(1, now - windowStart - windowWriteMs)
        const rate = windowBytes / 1e6 / (netMs / 1000)
        const warmed = now - beganAt >= limits.warmupMs
        if (warmed && rate > baseline) baseline = rate

        if (warmed && baseline > 0) {
          // 第一档：崩塌。掉到 20% 以下，一个窗口就动手 —— 实测从 100% 塌到 3%
          // 就是这么干脆，等下去只是干耗。
          if (rate < baseline * limits.collapseRatio) {
            collapseStreak += 1
            if (collapseStreak >= limits.collapseWindows) {
              controller.abort()
              throw new SegmentError(
                'collapsed',
                `rate collapsed to ${((rate / baseline) * 100).toFixed(0)}% of baseline ` +
                  `(${rate.toFixed(2)} vs ${baseline.toFixed(2)} MB/s)`,
                { bytes },
              )
            }
          } else {
            collapseStreak = 0
          }

          // 第二档：慢性降级。掉到 60% 以下并持续够久 —— 它不触发崩塌阈值，
          // 但能把总时长拖到两倍。
          if (rate < baseline * limits.degradeRatio) {
            if (degradedSince === 0) degradedSince = now
            if (now - degradedSince >= limits.degradeMs) {
              controller.abort()
              throw new SegmentError(
                'degraded',
                `rate below ${limits.degradeRatio * 100}% of baseline for ` +
                  `${Math.round((now - degradedSince) / 1000)}s ` +
                  `(${rate.toFixed(2)} vs ${baseline.toFixed(2)} MB/s)`,
                { bytes },
              )
            }
          } else {
            degradedSince = 0
          }
        }

        windowStart = now
        windowBytes = 0
        windowWriteMs = 0
      }
    }
  } catch (error) {
    // abort 之后迭代器抛的是 AbortError；要把真正的判定（stall / collapsed / degraded）
    // 还原出来，否则上层只会看到一句无意义的 "This operation was aborted"。
    if (failure) throw failure
    throw error
  } finally {
    clearInterval(ticker)
    // 无论正常结束还是出错，都让底层把连接放掉（Node 的 res 不 close 会挂到超时）
    response.close()
  }

  if (bytes === 0) throw new SegmentError('no-body', 'stream ended without any bytes')
  return { bytes, total: declaredTotal, status: response.status }
}
