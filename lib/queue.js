import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { expandMirrors, hostOf } from './mirrors.js'
import { dispatcherForUrl, normalize, resolveJobProxy } from './proxy.js'
import { pickOpener } from './engine/open.js'

/**
 * 任务的代理取值归一化。'auto' 与空都记成 undefined（= 跟随配置）。
 * @param {unknown} value
 * @returns {string | undefined}
 */
function normalizeProxySpec(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '' || trimmed === 'auto') return undefined
  if (trimmed === 'off') return 'off'
  return normalize(trimmed)
}
import { headerNames, normalizeHeaders } from './headers.js'
import { formatJobId, isTerminal, parseJobId } from './types.js'
import { checkWrite, targetsFor } from './access.js'
import { canAdoptParts } from './adopt.js'
import { redactText, redactUrl, redactUrls } from './redact.js'
import { resolveTorrent, runTorrent } from './bt/transfer.js'
import { parseMagnet } from './bt/metainfo.js'
import { newPeerId } from './bt/wire.js'

/** How many times one job may fail before it is parked as `failed`. */
export const MAX_ATTEMPTS = 3

/** Safe default for `download_cleanup`. */
export const DEFAULT_SCOPE = 'allWithoutFiles'

export const CLEANUP_SCOPES = ['records', 'cache', 'allWithoutFiles', 'all']

/** Free space always kept in reserve, on top of what queued jobs will consume. */
const MIN_FREE_BYTES = 512 * 1024 * 1024

/** Assumed size of a queued job whose total is not known yet. */
const UNKNOWN_SIZE_RESERVE = 256 * 1024 * 1024

/** A mirror host that fails this many times in a row is skipped for COOLDOWN_MS. */
const MIRROR_FAIL_THRESHOLD = 2
const MIRROR_COOLDOWN_MS = 10 * 60 * 1000

/** Drop undefined properties: the tool registry requires lossless JSON. */
/**
 * Drop undefined at every depth.
 *
 * The shallow version was enough while the view was flat. A torrent job adds a
 * nested `torrent` block whose fields are undefined until the metadata arrives,
 * and the host rejects tool output that cannot round-trip through JSON: an
 * `undefined` value disappears on stringify, so the value is not lossless
 * (2026-12-12, found by calling download_status on a fresh torrent job).
 *
 * @param {any} value
 * @returns {any}
 */
function compact(value) {
  if (value === undefined) return undefined
  if (value === null) return null
  if (Array.isArray(value)) {
    return value.map((item) => compact(item)).filter((item) => item !== undefined)
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value !== 'object') return value
  if (Buffer.isBuffer(value)) return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    const sealed = compact(item)
    if (sealed !== undefined) out[key] = sealed
  }
  return out
}

/** `J#1042` → `j1042`: the path-safe key used by the per-record storage layout. */
/**
 * Does this http(s) URL point at a .torrent file?
 *
 * Only the path counts: a query string that happens to contain ".torrent" is
 * not a torrent, and an unescaped dot in a regex would match "filextorrent"
 * (review 2026-12-12).
 * @param {string} url
 */
function isTorrentFileUrl(url) {
  let parsed
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return parsed.pathname.toLowerCase().endsWith('.torrent')
}

function storageKeyOf(id) {
  const seq = parseJobId(id)
  return seq === undefined ? id : `j${seq}`
}

/**
 * Comparison key for a destination path. Windows folds case and accepts both
 * separators, so `D:\A\b.bin` and `d:/a/B.bin` are the same file there.
 * @param {string} destPath
 */
function destKeyOf(destPath) {
  const resolved = path.resolve(destPath).replace(/[\\/]+$/, '')
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * The same comparison key, but through the filesystem: resolve the deepest
 * existing ancestor to its real path so that a junction / symlink alias of the
 * same destination compares equal (issue #6 H3). Falls back to destKeyOf when
 * nothing on the path exists yet.
 * @param {string} destPath
 */
async function realDestKey(destPath) {
  let current = path.resolve(destPath)
  const tail = []
  for (;;) {
    try {
      const real = await fs.realpath(current)
      const full = tail.length > 0 ? path.join(real, ...tail.reverse()) : real
      return destKeyOf(full)
    } catch {
      const parent = path.dirname(current)
      if (parent === current) return destKeyOf(destPath)
      tail.push(path.basename(current))
      current = parent
    }
  }
}

/** Is the destination key `candidate` strictly inside the directory key `dir`? */
function insideDir(dir, candidate) {
  const prefix = dir.endsWith(path.sep) ? dir : dir + path.sep
  return candidate.startsWith(prefix)
}

/** Accept integer 1..64 (and numeric strings), same contract as the tool layer (#8 M5). */
function normalizeConnections(value) {
  const raw = typeof value === 'string' ? Number(value) : value
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 && raw <= 64 ? raw : undefined
}

/** @param {string} file */
async function fileExists(file) {
  try {
    const info = await fs.stat(file)
    return info.isFile() && info.size > 0
  } catch {
    return false
  }
}

/** 写盘授权类错误：它们不是「这次下载失败了」，是「现在不能写」。 */
const SANDBOX_CODES = new Set(['sandbox-path-denied', 'sandbox-read-only', 'sandbox-context-unavailable'])
function isSandboxError(error) {
  return SANDBOX_CODES.has(error?.code)
}

/** 失败任务保留分片多久：够一次「改完权限 / 换完源再下」，又不至于永久占盘。 */
const PARTS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export class QueueError extends Error {
  /** @param {string} code @param {string} message */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/**
 * @typedef {object} Caller
 * @property {string} workspace  WorkspaceId
 * @property {string} session    SessionId of the parent session
 * @property {string} [origin]   subagent name, when the call came from one
 */

/**
 * The queue engine. Owns scheduling, state transitions and checkpoints; the
 * transport owns bytes and the domain owns durability.
 */
export class Queue {
  /**
   * @param {object} deps
   * @param {any} deps.domain                         opened DLS domain
   * @param {import('./transport.js').Transport} deps.transport
   * @param {object} deps.config
   * @param {(level: string, message: string) => void} [deps.log]
   * @param {() => number} [deps.now]
   * @param {(sessionId: string) => boolean | Promise<boolean>} [deps.isOwnerAlive]
   */
  constructor({
    domain,
    transport,
    engine,
    config,
    log = () => {},
    now = Date.now,
    isOwnerAlive,
    env = process.env,
    accessFor,
    directDispatcher,
    trust,
  }) {
    // Per-record keys must match /^[a-zA-Z0-9_-]+$/ while the public id is
    // `J#1042`; translate at the storage boundary so callers stay on job ids.
    const rawJobs = domain.table('jobs')
    this.jobs = {
      entries: () => rawJobs.entries(),
      get: (id) => rawJobs.get(storageKeyOf(id)),
      put: (id, record) => rawJobs.put(storageKeyOf(id), record),
      // `deleteMany` only exists from 0.2.2; loop over `delete` so the plugin
      // also runs on 0.2.1 profiles.
      deleteMany: async (ids) => {
        let removed = 0
        for (const id of ids) {
          if (await rawJobs.delete(storageKeyOf(id))) removed += 1
        }
        return removed
      },
    }
    this.domain = domain
    this.transport = transport
    /**
     * Segmented engine. When present it is the primary transfer path; the
     * transport stays as the aria2 fallback for callers without it.
     * @type {import('./engine/index.js').Engine | undefined}
     */
    this.engine = engine
    // 写盘授权解析：由插件注入（它才有 ctx.sandboxPolicy）。没注入就跳过检查 ——
    // 单元测试和 SDK 直接调 Queue 时不带会话上下文，不该因此卡死。
    this.accessFor = typeof accessFor === 'function' ? accessFor : undefined
    // 版本号用于排查对齐（2026-12-10 反馈 3.6）；拿不到就不写。
    this.pluginVersion = config?.pluginVersion
    /** 环境变量快照（代理兜底用）。测试可以传一个假的进来。 */
    this.env = env
    /**
     * 按 url 复用 dispatcher。每个任务自己决定走不走代理，这里只负责别为每个任务
     * 都新建一个 ProxyAgent —— 那会各自持有一池连接。
     * @type {Map<string, import('undici').Dispatcher>}
     */
    this.dispatchers = new Map()
    // Handed in by the plugin entry: a dispatcher that trusts the system roots and
    // **never goes through a proxy**. Used for the HTTPS side of a torrent whose job
    // explicitly asked for a direct route (proxy: "off").
    this.directDispatcher = directDispatcher
    /** { baseline, total, systemAdded } from lib/ca.js, or undefined when Node is enough. */
    this.trust = trust
    this.config = config
    this.log = (level, message) => log(level, redactText(message))
    this.now = now
    this.isOwnerAlive = isOwnerAlive

    /** @type {Map<string, { controller: AbortController, startedAt: number }>} */
    this.active = new Map()
    /** Serialises id allocation: read-modify-write across an await is a race. */
    this.seqChain = Promise.resolve()
    /** Lazy BEP 5 node: created on the first torrent job, reused, stopped on close. */
    this.dhtNode = undefined
    /** @type {Map<string, { done: number, total: number, speed: number, lastDone: number, lastAt: number }>} */
    this.progress = new Map()
    this.closed = false
    this.timer = undefined
    this.checkpointTimer = undefined
    /** Session served last, so the next pass starts with a different one. */
    this.lastServed = undefined

    /** @type {{ errors: number, lastError?: string, lastAt?: number }} */
    this.storage = { errors: 0 }
    /** @type {Map<string, { fails: number, cooldownUntil: number }>} */
    this.mirrorHealth = new Map()
    /** Per-destination chain: conflict check → registration is one critical section (#6 H3). */
    this.destChains = new Map()
    /** Job ids whose persisted checkpoint has not been re-read from disk by this process (#6 M4). */
    this.unverified = new Set()
  }

  // ---------------------------------------------------------------- lifecycle

  /** Reconcile persisted state with reality. Call once before serving. */
  async recover() {
    const resumable = []

    for (const [, record] of this.jobs.entries()) {
      if (!isTerminal(record.state) && (record.progress || record.bytesCheckpoint > 0 || record.btPieces?.length)) {
        // This checkpoint is from the last process. Until this process compares
        // it with the parts on disk it is not a live number (issue #6 M4).
        this.unverified.add(record.id)
      }
      if (record.state === 'running') {
        record.state = 'paused'
        record.pauseReason = 'host_restart'
        record.updatedAt = this.now()
        await this.jobs.put(record.id, record)
        resumable.push(record)
      } else if (record.state === 'paused' && record.pauseReason === 'host_restart') {
        // A previous shutdown may persist the pause before the process exits; such a
        // record still deserves the same resume treatment as a freshly paused one.
        resumable.push(record)
      }
    }

    if (resumable.length > 0) {
      this.log('info', `${resumable.length} job(s) interrupted by a restart -> paused(host_restart)`)
    }

    if (this.config.autoResumeOnHostRestart) {
      for (const record of resumable) {
        await this.resume(record.id, { workspace: record.ownerWorkspace, session: record.ownerSession }, { internal: true })
      }
    }

    await this.#cancelOrphans()
    await this.#sweepRetainedParts()

    this.checkpointTimer = setInterval(() => void this.#checkpointAll(), this.config.checkpointSeconds * 1000)
    this.checkpointTimer.unref?.()
    this.#schedule()
  }

  /**
   * 按代理地址复用 dispatcher，别为每个任务新建一个（各持一池连接）。
   * @param {string} url
   */
  #dispatcherFor(url) {
    let dispatcher = this.dispatchers.get(url)
    if (!dispatcher) {
      dispatcher = dispatcherForUrl(url, this.config.noProxy)
      if (dispatcher) this.dispatchers.set(url, dispatcher)
    }
    return dispatcher
  }

  async close() {
    this.dhtNode?.stop?.()
    this.dhtNode = undefined
    this.closed = true
    clearTimeout(this.timer)
    if (this.checkpointTimer) clearInterval(this.checkpointTimer)

    // Abort first, wait for the runs to unwind, and only then close the pools
    // they were using. The other order can park a transfer inside a closing
    // dispatcher, and the caller would close storage underneath it (issue #6 M3).
    const pending = []
    const runs = []
    for (const [id, entry] of this.active) {
      entry.controller.abort()
      pending.push(this.#stopAs(id, 'host_restart'))
      if (entry.runDone) runs.push(entry.runDone)
    }
    // Bounded: a transfer that ignores its abort must not keep the process (or
    // the host shutting down) waiting forever.
    let closeTimer
    await Promise.race([
      Promise.allSettled([...pending, ...runs]),
      new Promise((resolve) => {
        closeTimer = setTimeout(resolve, 3000)
      }),
    ])
    clearTimeout(closeTimer)
    // Every run writes its final state; nothing touches storage after this.
    for (const dispatcher of this.dispatchers.values()) {
      await dispatcher.close?.().catch(() => {})
    }
    this.dispatchers.clear()
  }

  // ------------------------------------------------------------------- reading

  /** Every session sees every job. */
  /**
   * @param {{ includeSuperseded?: boolean }} [options]
   *   默认折叠「已被同 dest 的新任务取代」的失败记录，避免列表被历史里同一路径的旧失败堆满；
   *   但它们仍然存在 —— 明确要的时候能给出来（2026-12-10）。
   */
  list(options = {}) {
    const include = options.includeSuperseded === true
    return [...this.jobs.entries()]
      .map(([, record]) => record)
      .filter((record) => include || record.supersededBy === undefined)
      .map((record) => this.#view(record))
  }


  /**
   * 找一条可以接管分片的旧任务。判定条件全在 lib/adopt.js 里（纯函数，可单测）。
   * @param {import('./types.js').JobRecord} record
   */
  async #findAdoptionCandidate(record) {
    if (!record.expectSha256) return undefined
    const key = destKeyOf(record.destPath)
    const container = path.join(path.dirname(record.destPath), '.dls-parts')
    for (const [, previous] of this.jobs.entries()) {
      if (previous.id === record.id) continue
      if (destKeyOf(previous.destPath) !== key) continue
      if (previous.state !== 'failed') continue
      const dir = path.join(container, storageKeyOf(previous.id))
      const exists = await fs.stat(dir).then((s) => s.isDirectory()).catch(() => false)
      const verdict = canAdoptParts(record, previous, { now: this.now(), dirExists: exists })
      if (verdict.ok) {
        this.log('info', `${record.id}: candidate ${previous.id} has adoptable parts`)
        return previous.id
      }
      if (exists && previous.progress?.parts?.some((b) => b > 0)) {
        this.log('debug', `${record.id}: not adopting ${previous.id} — ${verdict.reason}`)
      }
    }
    return undefined
  }

  /**
   * 把候选的分片目录改名成自己的，并继承进度与校验值。
   * 只改目录名、不复制 —— 749 MB 复制一次就是白等。
   * 任何一步不成立就放弃接管，按普通新任务从零下（不覆盖、不合并）。
   * @param {import('./types.js').JobRecord} record
   */
  async #adoptParts(record) {
    const previous = this.jobs.get(record.adoptFrom)
    if (!previous) return false
    const container = path.join(path.dirname(record.destPath), '.dls-parts')
    const from = path.join(container, storageKeyOf(previous.id))
    const to = path.join(container, storageKeyOf(record.id))
    try {
      const exists = await fs.stat(from).then((s) => s.isDirectory()).catch(() => false)
      const verdict = canAdoptParts(record, previous, { now: this.now(), dirExists: exists })
      if (!verdict.ok) {
        this.log('warn', `${record.id}: adoption skipped — ${verdict.reason}`)
        return false
      }
      // 目标目录已经存在说明这个 jobKey 有东西，绝不合并两套目录
      const taken = await fs.stat(to).then(() => true).catch(() => false)
      if (taken) {
        this.log('warn', `${record.id}: adoption skipped — target parts directory already exists`)
        return false
      }
      await fs.rename(from, to)
      record.progress = { parts: previous.progress.parts.slice() }
      record.validator = previous.validator ? { ...previous.validator } : undefined
      record.bytesCheckpoint = previous.progress.parts.reduce((sum, bytes) => sum + bytes, 0)
      record.bytesTotal = previous.validator?.total ?? record.bytesTotal
      previous.partsAdoptedBy = record.id
      previous.updatedAt = this.now()
      await this.jobs.put(previous.id, previous).catch(() => {})
      this.log(
        'info',
        `${record.id}: adopting ${record.bytesCheckpoint} bytes of parts from ${previous.id}; ` +
          'the digest still has to match before anything is published',
      )
      return true
    } catch (error) {
      this.log('warn', `${record.id}: adoption failed (${error?.message}); downloading from zero`)
      return false
    }
  }

  /** @param {string} id */
  get(id) {
    const record = this.jobs.get(id)
    return record ? this.#view(record) : undefined
  }

  /**
   * Block until a job reaches a terminal state, the timeout expires, or the
   * optional signal aborts. An aborted wait returns the current view and does
   * not touch the job — the caller decides whether to surface interruption.
   * @param {string} id
   * @param {number} timeoutMs
   * @param {AbortSignal} [signal]
   */
  async wait(id, timeoutMs = 60_000, signal = undefined) {
    const deadline = this.now() + timeoutMs
    for (;;) {
      const record = this.jobs.get(id)
      if (!record) throw new QueueError('not-found', `job ${id} does not exist`)
      if (isTerminal(record.state)) return this.#view(record)
      if (signal?.aborted) return this.#view(record)
      if (this.now() >= deadline) return this.#view(record)
      const remaining = Math.max(0, deadline - this.now())
      await new Promise((resolve) => {
        const onAbort = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(() => {
          signal?.removeEventListener('abort', onAbort)
          resolve()
        }, Math.min(200, remaining))
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
  }

  // ------------------------------------------------------------------- writing

  /**
   * Add a job. Returns immediately; the scheduler picks it up.
   * @param {{ urls: string[], destPath: string, expectSha256?: string, expectedBytes?: number, headers?: Record<string, string>, connections?: number }} spec
   * @param {Caller} caller
   */
  async enqueue(spec, caller, options = {}) {
    if (!Array.isArray(spec.urls) || spec.urls.length === 0) {
      throw new QueueError('url-invalid', 'at least one URL is required')
    }
    // 三种来源：http(s) 文件、http(s) 的 .torrent、magnet。后两种走 BT 引擎
    // （SPEC-v2 §3 第 14 项）。kind 可以由调用方显式指定，否则看 URL 形状 ——
    // 一个以 .torrent 结尾的地址几乎总是「请下这个种子」，而不是「请把这个
    // 种子文件当普通文件存下来」。
    if (spec.kind !== undefined && spec.kind !== 'file' && spec.kind !== 'torrent') {
      throw new QueueError('bad-argument', `kind must be "file" or "torrent", got ${String(spec.kind)}`)
    }
    let torrentKind = false
    for (const url of spec.urls) {
      if (typeof url !== 'string') throw new QueueError('url-invalid', `not a URL: ${String(url)}`)
      if (url.startsWith('magnet:')) {
        try {
          parseMagnet(url)
        } catch (error) {
          throw new QueueError('url-invalid', error.message)
        }
        torrentKind = true
        continue
      }
      try {
        const parsed = new URL(url)
        if (!/^https?:$/.test(parsed.protocol)) throw new Error('scheme')
      } catch {
        throw new QueueError('url-invalid', `not an http(s) URL: ${url}`)
      }
      if (spec.kind === 'torrent') torrentKind = true
      else if (spec.kind === undefined && isTorrentFileUrl(url)) torrentKind = true
    }
    if (spec.kind === 'torrent') torrentKind = true

    // Bad headers must fail here, at enqueue time, not halfway through a
    // transfer with three mirrors already tried.
    let requestHeaders
    try {
      requestHeaders = normalizeHeaders(spec.headers)
    } catch (error) {
      throw new QueueError(error.code ?? 'header-invalid', error.message)
    }
    // queue.enqueue is also called directly (not only through the tool layer);
    // never silently drop a connections value the caller asked for (issue #8 M5).
    if (spec.connections !== undefined && normalizeConnections(spec.connections) === undefined) {
      throw new QueueError('bad-argument', 'connections must be an integer between 1 and 64')
    }
    if (spec.channel !== undefined && spec.channel !== 'auto' && spec.channel !== 'aria2') {
      throw new QueueError('bad-argument', 'channel must be "auto" or "aria2"')
    }

    const expanded = expandMirrors(spec.urls)
    const destPath = path.resolve(spec.destPath)
    const key = await realDestKey(destPath)

    // Two enqueues can read the same conflict snapshot before either registers
    // its job (they await permission, disk space and the id counter in between).
    // Per destination, the conflict check + id allocation + registration are one
    // critical section now (issue #6 H3).
    return await this.#withDestLock(key, async () => {
      const records = [...this.jobs.entries()].map(([, record]) => record)
      /** Every record that could collide with this destination, however its path is spelled. */
      const related = []
      for (const record of records) {
        const entry = await this.#destFacts(record)
        const touches =
          entry.key === key ||
          entry.keys.some((other) => other === key) ||
          (entry.isTorrent && entry.keys.some((other) => insideDir(other, key))) ||
          (torrentKind && insideDir(key, entry.key))
        if (touches) related.push({ ...entry, record })
      }

      const sameDest = related.filter((entry) => entry.key === key).map((entry) => entry.record)
      const sameKind = (record) => (record.kind === 'torrent') === torrentKind

      // A job already writing here — of either kind — is a conflict. Only the
      // exact same request (same kind, same dest, same first URL) is reused.
      const active = related.find(({ record }) => !isTerminal(record.state))
      if (active) {
        if (sameKind(active.record) && active.key === key && active.record.urls[0] === expanded.urls[0]) {
          this.log('info', `${active.record.id} reused by ${caller.session.slice(0, 8)} (same destination and source)`)
          return { ...this.#view(active.record), deduplicated: true }
        }
        const record = active.record
        throw new QueueError(
          'dest-in-use',
          `${destPath} is already being downloaded as ${record.id} from ${record.urls[0]} (${record.kind ?? 'file'} job); cancel it first or choose another destination`,
        )
      }

      // A finished job for the same file is what the caller wants far more often
      // than a second download. Only reuse it while the file is still on disk —
      // a deleted file must be fetched again.
      const finished = related.find(
        ({ record, key: entryKey }) =>
          record.state === 'completed' && sameKind(record) && entryKey === key && record.urls[0] === expanded.urls[0],
      )
      // A completed job of the *other* kind already owns (part of) this path.
      // Quietly overwriting would make one of the two results a lie.
      if (!finished) {
        const other = related.find(({ record }) => record.state === 'completed' && !sameKind(record))
        if (other) {
          const record = other.record
          throw new QueueError(
            'dest-in-use',
            `${destPath} already holds the completed result of ${record.id} (${record.kind ?? 'file'} job); ` +
              'choose another destination or clean that job up first',
          )
        }
      }
      if (finished && (await fileExists(finished.record.destPath))) {
        this.log('info', `${finished.record.id} reused by ${caller.session.slice(0, 8)} (already downloaded)`)
        return { ...this.#view(finished.record), deduplicated: true }
      }

      // 同一个 dest 上躺着的失败记录，重下一次就顺手清掉（2026-12-10 反馈 3.4）。
      // 只清自己会话的：别人的历史不能用「你重下一次」当理由抹掉。
      const stale = sameDest.filter(
        (record) =>
          record.state === 'failed' &&
          record.ownerWorkspace === caller.workspace &&
          record.ownerSession === caller.session,
      )
      // 不删。删掉等于把「这个地址以前失败过」这条证据抹了 —— 别的会话查不到，
      // 就会以为从来没人试过（2026-12-10 用户指出）。
      // 改成标记 supersededBy：默认列表折叠，但记录还在，明确要的时候能看见。

      // 没有授权来源时连 await 都不要走 —— 多一个微任务会打乱并发调度（实测踩到）
      if (this.accessFor || options?.access !== undefined) {
        await this.#gateAccess(destPath, caller.session, options?.access)
      }
      await this.#assertDestWritable(destPath)
      await this.#assertDiskSpace(destPath, spec.expectedBytes)

      const seq = await this.#nextSeq()
      const id = formatJobId(seq)
      const stamp = this.now()

      /** @type {import('./types.js').JobRecord} */
      const record = {
        id,
        seq,
        ownerWorkspace: caller.workspace,
        ownerSession: caller.session,
        origin: caller.origin,
        urls: expanded.urls,
        mirrors: expanded.applied.length > 0 ? expanded.applied : undefined,
        destPath,
        // Persisted so a resume after a DSH restart still sends them: a signed
        // URL is worthless without its Referer. Already validated above.
        headers: Object.keys(requestHeaders).length > 0 ? requestHeaders : undefined,
        state: 'queued',
        createdAt: stamp,
        updatedAt: stamp,
        bytesTotal: -1,
        bytesCheckpoint: 0,
        attempts: 0,
        expectSha256: spec.expectSha256,
        // 排查时对得上号：这条任务是谁排队列的（2026-12-10 反馈 3.6）
        pluginVersion: this.pluginVersion,
        // Explicit segment count from the caller. Absent means "let the engine
        // derive it from the file size and the configured ceiling".
        connections: normalizeConnections(spec.connections),
        // 走哪条通道。默认跟随配置（auto = 自研引擎）；'aria2' 是手动逃生舱，
        // 只有在真装了 aria2 时才会被采纳，否则退回引擎。
        // Keep an explicit 'auto' on the record: it must override a global
        // channel=aria2 for this one job, not fall back into that default.
        channel: spec.channel,
        // 'auto'（跟随配置/env）| 'off'（强制直连）| 一个代理 url。
        // 不给就按 auto；'auto' 本身不落盘，省得把默认值写成记录的一部分。
        proxy: normalizeProxySpec(spec.proxy),
      }

      // 走哪条引擎。没有这个字段的老记录 = HTTP 分段引擎，原样可读。
      if (torrentKind) record.kind = 'torrent'

      await this.jobs.put(id, record)
      // 有没有可以接管的旧分片（2026-12-10）。这里只登记候选，不搬目录 ——
      // 探测还没做，权限和远端都可能变；真正的搬运在 #run 里。
      record.adoptFrom = await this.#findAdoptionCandidate(record)

      // 同一个 dest 上先前的失败记录：不删，标记它被这条取代。
      // 删掉会抹掉「这个地址以前失败过」—— 别的会话就查不到了（2026-12-10 用户指出）。
      if (stale.length > 0) {
        for (const previous of stale) {
          previous.supersededBy = id
          previous.updatedAt = this.now()
          await this.jobs.put(previous.id, previous).catch(() => {})
        }
        this.log('info', `${stale.length} failed record(s) for the same destination superseded by ${id}`)
      }
      this.log('info', `${id} enqueued by ${caller.workspace}#${caller.session.slice(0, 8)}`)
      this.#schedule()
      return this.#view(record)
    })
  }

  /** @param {string} id @param {Caller} caller */
  async pause(id, caller) {
    const record = this.#writable(id, caller)
    if (record.state !== 'running' && record.state !== 'queued') {
      throw new QueueError('bad-state', `${id} is ${record.state}, cannot pause`)
    }
    if (record.state === 'queued') {
      record.state = 'paused'
      record.pauseReason = 'user'
      record.updatedAt = this.now()
      await this.jobs.put(id, record)
      return this.#view(record)
    }
    this.active.get(id)?.controller.abort()
    await this.#stopAs(id, 'user')
    return this.#view(this.jobs.get(id))
  }

  /** @param {string} id @param {Caller} caller @param {{ internal?: boolean }} [options] */
  async resume(id, caller, options = {}) {
    const record = options.internal ? this.#must(id) : this.#writable(id, caller)
    if (record.state !== 'paused' && record.state !== 'queued') {
      throw new QueueError('bad-state', `${id} is ${record.state}, cannot resume`)
    }
    record.state = 'queued'
    delete record.pauseReason
    record.updatedAt = this.now()
    await this.jobs.put(id, record)
    this.#schedule()
    return this.#view(record)
  }

  /** @param {string} id @param {Caller} caller */
  async cancel(id, caller) {
    const record = this.#must(id)
    if (!this.#canWrite(record, caller)) {
      throw new QueueError('not-owner', `${id} belongs to another session`)
    }
    if (isTerminal(record.state)) {
      throw new QueueError('bad-state', `${id} is already ${record.state}`)
    }

    // 取消前先把**实时**进度写进记录。
    //
    // 打点每 30 秒一次（checkpointSeconds），所以「下了 300 MB 后取消」完全可能
    // 落在两次打点之间 —— 那时记录里还是 `bytesTotal: -1 / bytesDone: 0`，
    // 而这两个数字描述的是一场根本没发生的下载。已经下下来的字节是既成事实，
    // 不该因为打点还没轮到就丢掉。
    const live = this.progress.get(id)
    const active = this.active.get(id)
    const controller = active?.controller
    controller?.abort()
    // Wait for the transfer to unwind before touching its files: the writer may
    // still hold a handle or be about to create one. Bounded, so a stuck engine
    // cannot make cancel hang forever.
    if (active?.runDone) {
      let timer
      await Promise.race([
        active.runDone,
        new Promise((resolve) => {
          timer = setTimeout(resolve, 15_000)
        }),
      ])
      // Leaving this timer armed keeps the process (and the test runner) alive
      // for fifteen seconds after a cancel.
      clearTimeout(timer)
    }

    record.state = 'canceled'
    record.updatedAt = this.now()
    if (live) {
      if (typeof live.done === 'number') record.bytesCheckpoint = live.done
      if (live.total > 0) record.bytesTotal = live.total
    }
    // part 马上要被删掉，段账本留着会让人以为还能续传 —— 但不能因此丢掉「当时切成了几段、
    // 每段下到哪」这个描述事实的东西，所以移到 lastSegments 里，只给 view 看。
    record.lastSegments = live?.parts?.slice() ?? record.progress?.parts?.slice()
    record.progress = undefined
    // 分片目录马上要被删掉，piece 账本跟着作废 —— 留着会让人以为还能续传。
    delete record.btPieces
    await this.jobs.put(id, record)
    this.progress.delete(id)

    await this.#dropPartialFiles(record)
    const kept = await this.#deleteTargets(
      record,
      [
        ...(record.publishedFiles ?? []),
        ...(record.published === true ? [record.destPath] : []),
        `${record.destPath}.part`,
        `${record.destPath}.aria2`,
        `${record.destPath}.dls-stage`,
        `${record.destPath}.dls-new`,
      ].filter(Boolean),
    )
    if (kept.length > 0) {
      record.cleanupDenied = kept
      await this.jobs.put(id, record).catch(() => {})
      this.log('warn', `${id} canceled; ${kept.length} path(s) kept for lack of write permission`)
    }
    this.log('info', `${id} canceled`)
    return this.#view(record)
  }

  /**
   * @param {string} scope
   * @param {Caller} caller
   */
  async cleanup(scope, caller) {
    if (!CLEANUP_SCOPES.includes(scope)) {
      throw new QueueError('bad-state', `unknown scope: ${scope}`)
    }

    const mine = [...this.jobs.entries()]
      .map(([, record]) => record)
      .filter((record) => record.ownerWorkspace === caller.workspace && record.ownerSession === caller.session)

    let removedRecords = 0
    let removedCacheFiles = 0
    let removedFiles = 0
    let freedBytes = 0
    const touch = async (file) => {
      try {
        const info = await fs.stat(file)
        await fs.rm(file, { force: true })
        return info.size
      } catch {
        return undefined
      }
    }

    if (scope === 'records' || scope === 'allWithoutFiles' || scope === 'all') {
      const removable = mine.filter((record) => isTerminal(record.state)).map((record) => record.id)
      if (removable.length > 0) {
        removedRecords = await this.jobs.deleteMany(removable)
      }
    }

    if (scope === 'cache' || scope === 'allWithoutFiles' || scope === 'all') {
      for (const record of mine) {
        // A running or paused job's part files are its resume state. Deleting
        // them while it is alive is how "cleanup the cache" destroyed progress
        // (issue #6 H6).
        if (!isTerminal(record.state) || this.active.has(record.id)) continue
        for (const file of [`${record.destPath}.part`, `${record.destPath}.aria2`]) {
          const freed = await touch(file)
          if (freed !== undefined) removedCacheFiles += 1
          freedBytes += freed ?? 0
        }
        // The segmented engine keeps its pieces in a per-job directory next to
        // the destination. It is the biggest leftover of all, so it belongs here.
        const partsDir = record.partsDir ?? path.join(path.dirname(record.destPath), '.dls-parts', storageKeyOf(record.id))
        const partsFreed = await dirBytes(partsDir)
        if (partsFreed !== undefined && (await this.#mayDelete(partsDir, record.ownerSession))) {
          await fs.rm(partsDir, { recursive: true, force: true }).catch(() => {})
          removedCacheFiles += 1
          freedBytes += partsFreed
        }
      }
    }

    if (scope === 'all') {
      for (const record of mine) {
        if (!isTerminal(record.state)) continue
        // A multi-file torrent publishes a set of files, not one path. Delete
        // exactly what was published — never recurse into the user's directory.
        const targets = record.publishedFiles?.length ? record.publishedFiles : [record.destPath]
        for (const target of targets) {
          const freed = await touch(target)
          if (freed !== undefined) removedFiles += 1
          freedBytes += freed ?? 0
        }
        if (record.publishedFiles?.length) {
          await fs.rmdir(record.destPath).catch(() => {})
        }
      }
    }

    // `jobsConsidered` 是这次清理**看过**几个 job —— 只算自己会话的。
    // 没有这个数字时，`removedRecords: 9` 和 status 里那 16 条别人的 job
    // 摆在一起会像是"漏清了"，其实是清理范围本来就只有自己的。
    return { scope, jobsConsidered: mine.length, removedRecords, removedCacheFiles, removedFiles, freedBytes }
  }

  /**
   * 给系统提示用的一行实时摘要。没有在跑的任务就返回空字符串。
   *
   * 为什么要它：agent 不用每轮去轮询 download_status —— 系统提示每轮都会重新组装，
   * 把「J#96 还在跑 / 已完成」放在那里，比任何通知机制都省事。这也是「完成通知」
   * 最便宜的一半：进度自己会出现在它眼前。
   *
   * @param {number} limit
   */
  liveSummary(limit = 3) {
    const live = [...this.jobs.entries()]
      .map(([, record]) => record)
      .filter((record) => record.state === 'running' || record.state === 'queued')
    if (live.length === 0) return ''
    const describe = (record) => {
      const name = path.basename(record.destPath)
      if (record.state === 'queued') return `${record.id} ${name} queued`
      const stats = this.progress.get(record.id)
      const done = stats?.done ?? record.bytesCheckpoint ?? 0
      const total = stats?.total > 0 ? stats.total : record.bytesTotal
      const speed = stats?.speed ?? 0
      const size = total > 0 ? `${formatBytes(done)}/${formatBytes(total)}` : formatBytes(done)
      return `${record.id} ${name} ${size}${speed > 0 ? ` ${Math.round(speed / 1e6)} MB/s` : ''}`
    }
    const shown = live.slice(0, limit).map(describe)
    const more = live.length > limit ? ` (+${live.length - limit} more)` : ''
    return `In flight: ${shown.join(' · ')}${more}`
  }

  // ------------------------------------------------------------------ internals

  /** @param {string} id */
  #must(id) {
    const record = this.jobs.get(id)
    if (!record) throw new QueueError('not-found', `job ${id} does not exist`)
    return record
  }

  /** @param {string} id @param {Caller} caller */
  #writable(id, caller) {
    const record = this.#must(id)
    if (!this.#canWrite(record, caller)) {
      throw new QueueError('not-owner', `${id} belongs to another session`)
    }
    return record
  }

  /** @param {import('./types.js').JobRecord} record @param {Caller} caller */
  #canWrite(record, caller) {
    if (isTerminal(record.state)) return true
    return record.ownerWorkspace === caller.workspace && record.ownerSession === caller.session
  }

  async #nextSeq() {
    // The whole read-increment-persist has to be one critical section. The
    // storage layer only updates its in-memory counter after the write lands, so
    // two overlapping calls both see the same value and mint the same J# id.
    const allocation = this.seqChain.then(async () => {
      const state = this.domain.global.get()
      const seq = state.nextSeq
      await this.domain.global.set({ nextSeq: seq + 1 })
      return seq
    })
    // Keep the chain alive after a failure; the caller still sees the rejection.
    this.seqChain = allocation.then(
      () => undefined,
      () => undefined,
    )
    return allocation
  }

  /**
   * Run `run` with exclusive ownership of one destination key.
   * @template T
   * @param {string} key
   * @param {() => Promise<T>} run
   * @returns {Promise<T>}
   */
  async #withDestLock(key, run) {
    const previous = this.destChains.get(key) ?? Promise.resolve()
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const chained = previous.then(() => gate)
    this.destChains.set(key, chained)
    await previous.catch(() => {})
    try {
      return await run()
    } finally {
      release()
      if (this.destChains.get(key) === chained) this.destChains.delete(key)
    }
  }

  /**
   * Where one record can put bytes, as real-path keys: its destination plus
   * what it already published, plus — when the metadata is known — each file
   * of a multi-file torrent (issue #6 M1).
   * @param {import('./types.js').JobRecord} record
   * @returns {Promise<{ key: string, keys: string[], isTorrent: boolean }>}
   */
  async #destFacts(record) {
    const key = await realDestKey(record.destPath)
    const keys = new Set([key])
    for (const file of record.publishedFiles ?? []) keys.add(await realDestKey(file))
    if (record.kind === 'torrent' && Array.isArray(record.torrentFiles)) {
      for (const relative of record.torrentFiles) {
        keys.add(await realDestKey(path.join(record.destPath, ...relative.split('/'))))
      }
    }
    return { key, keys: [...keys], isTorrent: record.kind === 'torrent' }
  }

  /** @param {import('./types.js').JobRecord} record */
  #view(record) {
    const live = this.progress.get(record.id)
    const total = live?.total && live.total > 0 ? live.total : record.bytesTotal
    const done = isTerminal(record.state)
      ? (record.finalBytes ?? record.bytesCheckpoint)
      : (live?.done ?? record.bytesCheckpoint)
    // How the file was split and how far each piece got. This is what makes a
    // stalled transfer visible: a single byte counter can sit still for reasons
    // the caller cannot see.
    const segments = live?.parts ?? record.progress?.parts ?? record.lastSegments
    /**
     * 半截数据还在不在盘上。
     *
     * 取消会删掉 parts（取消就是不要了），所以 `bytesDone` 描述的是「发生过多少」，
     * 而 `partialRetained: false` 告诉调用方「那些字节已经不在盘上了，别去 resume」。
     * 没有这个字段的时候，只能从 bytesDone 猜，猜错就会去 resume 一个已经空了的 job。
     */
    const partialRetained =
      record.state === 'canceled' ? false : record.state === 'paused' ? true : undefined
    // 哪条源真的在交付。分段并发时这不是「看得出来」的事，得记。
    const sources = live?.sources ?? record.sources
    // 失败按错误码归类：429 多说明被限流，stall 多说明线路静默掉，各修各的。
    const failures = live?.failures ?? record.failures
    const lastFailure = live?.lastFailure ?? record.lastFailure

    return compact({
      id: record.id,
      // The ordinal behind the id. Callers sort by it, and it is the only stable
      // ordering across a restart; it carries no information about the file.
      seq: record.seq,
      state: record.state,
      pauseReason: record.pauseReason,
      owner: { workspace: record.ownerWorkspace, session: record.ownerSession },
      origin: record.origin,
      // urls is the one field that can carry a credential (signed query,
      // userinfo, tracker passkey). Any session on this machine can read this
      // view, so it gets the redacted form (issue #8 H4).
      urls: redactUrls(record.urls),
      mirrors: this.#mirrorView(record),
      // Names only. A header value may be a session cookie or an API token, and
      // this view is what every session and every model gets to read.
      requestHeaders: headerNames(record.headers),
      dest: record.destPath,
      bytesTotal: total,
      bytesDone: done,
      speedBps: live?.speed ?? 0,
      // `etaSeconds` 只在真能算的时候给：速度未知（刚入队、刚停）就不该给 0，
      // 那会让调用方以为「马上就完」，而它其实什么都不知道。
      etaSeconds:
        live && live.speed > 0 && total > 0 && total > done
          ? Math.max(1, Math.round((total - done) / live.speed))
          : undefined,
      // 多久没有新字节了。判断「卡住还是正常」用这个，别用 ETA ——
      // 一个连不上任何源的 job 也可能算出一个漂亮的 ETA。
      idleSeconds: live ? Math.max(0, Math.round((this.now() - live.lastAt) / 1000)) : undefined,
      attempts: record.attempts,
      lastError: record.lastError === undefined ? undefined : redactText(record.lastError),
      segments: segments ? segments.slice() : undefined,
      partialRetained,
      // 重启后、本进程第一次真正对过分片之前，bytesDone / segments 只是上次的
      // 检查点，可能和磁盘对不上（#6 M4）。别把它当实时进度。
      checkpointUnverified: !isTerminal(record.state) && this.unverified.has(record.id) ? true : undefined,
      sources: sources ? sources.map((entry) => ({ ...entry })) : undefined,
      // 契约：completed 有两种含义，必须分开告诉调用方。
      //   contentVerified: true   有可信 sha256 且校验通过 —— 拿到的是「那个文件」
      //   contentVerified: false  只承诺字节传完了；源在传输中换成等长版本看不出来
      // 叫 contentVerified 而不是 verified：后者在 health() 里已经指「镜像自证通过」。
      contentVerified: record.verified === true,
      // 协议层的证据（种子的每块 SHA-1 都对上）。和 contentVerified 分开：
      // 后者回答「拿到的就是用户要的那份内容吗」，前者回答「字节经得起协议校验吗」。
      ...(record.kind === 'torrent' ? { pieceVerified: record.pieceVerified === true } : {}),
      // 「没校验」和「校验失败」是两件事，别让 false 一个字段背两个含义（2026-12-10 反馈）：
      //   matched       给了摘要且对上了
      //   not-supplied  没给摘要，只承诺传输完成
      //   mismatched    给了但对不上（正常走失败分支，不会出现在 completed 上）
      // 不再「有摘要就推 mismatched」—— 暂停/失败的任务根本没验过（2026-12-10 实测：
      // 一个 paused 的任务被报成 mismatched）。只有真的验过或真的不符才写这两个值。
      sha256Result:
        record.sha256Result ?? (record.verified === true ? 'matched' : 'not-supplied'),
      // 这个任务是哪一版排进来的（2026-12-10 反馈 3.6）。只在有值时出现，
      // 老记录（0.9.13 之前排的）没有这个字段，不要伪造。
      ...(record.pluginVersion ? { pluginVersion: record.pluginVersion } : {}),
      // 这条失败记录被同 dest 的新任务取代了。记录还在（默认折叠），
      // 但别的会话查历史时能看见「它后来被 J#107 取代」（2026-12-10）。
      ...(record.supersededBy ? { supersededBy: record.supersededBy } : {}),
      failures: failures && Object.keys(failures).length > 0 ? { ...failures } : undefined,
      lastFailure: lastFailure ? { ...lastFailure } : undefined,
      connections: record.connections,
      channel: record.channel,
      // 种子的形状和 HTTP 不一样：源不是「一条 URL」，而是「swarm + webseed」，
      // 进度是 piece 集合。只报能作数的那几个数字。
      ...(record.kind === 'torrent'
        ? {
            kind: 'torrent',
            torrent: {
              infoHash: record.infoHash,
              name: record.torrentName,
              pieces: {
                done: live?.btPiecesDone ?? record.btPieces?.length ?? 0,
                total: record.btPieceCount ?? 0,
              },
              peers: live?.peers ?? 0,
              webSeeds: record.webSeeds?.length ?? 0,
            },
          }
        : {}),
      // Which candidates were caught serving the wrong bytes. Visible because a
      // caller that supplied mirrors deserves to know one of them lied.
      badSources: record.badUrls?.length ? redactUrls(record.badUrls) : undefined,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    })
  }

  /** Storage-write, transport channel and mirror health, surfaced through `download_status`. */
  health() {
    const mirrors = this.mirrorStatus()
    return compact({
      storage: this.storage.errors > 0 ? { ...this.storage } : { errors: 0 },
      transport: this.transport?.modeInfo?.(),
      // 学到的每 host 并发上限。429 之后这里能看出退到几档，不用猜。
      quota: this.engine?.quota?.snapshot?.(),
      dht: this.dhtNode?.stats?.(),
      // Only when the system store contributes something: otherwise this is noise
      // on every status call. When it is present, it explains TLS failures.
      trust: this.trust && this.trust.systemAdded > 0 ? this.trust : undefined,
      mirrorHealth: mirrors.length > 0 ? mirrors : undefined,
    })
  }

  /**
   * Candidates were recorded at enqueue time; the transport only learns which of
   * them actually proved to serve the same bytes once the transfer starts.
   * @param {import('./types.js').JobRecord} record
   */
  #mirrorView(record) {
    if (!record.mirrors) return undefined
    const report = this.transport?.mirrorReports?.get(record.urls[0])
    // Derived from the original URL, so it can carry the same credentials.
    return {
      candidates: record.mirrors.map((entry) => ({ ...entry, from: redactUrl(entry.from), to: redactUrl(entry.to) })),
      verified: (report?.verified ?? []).map(redactUrl),
      rejected: (report?.rejected ?? []).map(redactUrl),
    }
  }

  #schedule() {
    if (this.closed || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.#pump()
    }, 0)
    this.timer.unref?.()
  }

  async #pump() {
    if (this.closed) return
    const queued = [...this.jobs.entries()]
      .map(([, record]) => record)
      .filter((record) => record.state === 'queued')
      .sort((a, b) => a.seq - b.seq)

    if (queued.length === 0) return

    // One session hogging every slot starves the others. Only enforce a cap
    // when at least two sessions are actually competing: a lone session keeps
    // the full concurrency it would get anyway.
    const sessionKeyOf = (record) => `${record.ownerWorkspace}::${record.ownerSession}`
    const sessions = new Set(queued.map(sessionKeyOf))
    const cap = sessions.size >= 2 ? Math.max(1, Math.floor(this.config.maxConcurrentJobs / 2)) : Infinity

    /** @type {Map<string, number>} */
    const running = new Map()
    for (const [id] of this.active) {
      const record = this.jobs.get(id)
      if (!record) continue
      const key = sessionKeyOf(record)
      running.set(key, (running.get(key) ?? 0) + 1)
    }

    /** @type {Map<string, import('./types.js').JobRecord[]>} */
    const bySession = new Map()
    for (const record of queued) {
      const key = sessionKeyOf(record)
      const list = bySession.get(key)
      if (list) list.push(record)
      else bySession.set(key, [record])
    }

    // Start each pass after the session that was served last, otherwise the
    // first session in iteration order wins every tie and round-robin is a lie.
    const order = [...bySession.keys()]
    const startAt = this.lastServed && order.includes(this.lastServed) ? (order.indexOf(this.lastServed) + 1) % order.length : 0
    const rotated = [...order.slice(startAt), ...order.slice(0, startAt)]

    let progressed = true
    while (progressed && this.active.size < this.config.maxConcurrentJobs) {
      progressed = false
      for (const key of rotated) {
        if (this.active.size >= this.config.maxConcurrentJobs) break
        const list = bySession.get(key)
        if (!list || list.length === 0) continue
        if ((running.get(key) ?? 0) >= cap) continue
        const record = list.shift()
        if (this.active.has(record.id)) continue
        running.set(key, (running.get(key) ?? 0) + 1)
        this.lastServed = key
        void this.#run(record)
        progressed = true
      }
    }
  }

  /** @param {import('./types.js').JobRecord} record */
  async #run(record) {
    const id = record.id
    const controller = new AbortController()
    // The promise of this run, so cancel can wait for the writer to stop instead
    // of deleting files underneath it (issue #6 H5).
    let releaseRun
    const runDone = new Promise((resolve) => {
      releaseRun = resolve
    })
    this.active.set(id, { controller, startedAt: this.now(), runDone })

    try {
      // 启动/恢复前按规定再判一次：排队期间会话权限可能被改过，
      // 「上次允许」不能当这次允许的凭据（2026-12-10）。
      // Check this job's own parts directory, not just the .dls-parts parent:
      // a junction at .dls-parts/j1 could otherwise redirect every part write
      // outside the workspace (issue #8 H2).
      const partsDir = record.partsDir ?? path.join(path.dirname(record.destPath), '.dls-parts', storageKeyOf(id))
      if (this.accessFor) await this.#gateAccess(record.destPath, record.ownerSession, undefined, partsDir)
      // 接管旧任务的分片（2026-12-10）。失败不影响正常下载 —— 从零下而已。
      if (record.adoptFrom) await this.#adoptParts(record)
      if (controller.signal.aborted || record.state !== 'queued') return
      record.state = 'running'
      record.updatedAt = this.now()
      await this.#persist(id, record)

      const stats = { done: record.bytesCheckpoint, total: record.bytesTotal, speed: 0, lastDone: record.bytesCheckpoint, lastAt: this.now() }
      this.progress.set(id, stats)

      const urls = this.#orderUrls(record)
      // 隔离模式：这一轮只会用这一条源，记下来，下一轮换下一条（2026-12-09）
      if (record.isolateSources && urls.length === 1) {
        record.isolatedTried = [...new Set([...(record.isolatedTried ?? []), urls[0]])]
      }
      /** Which candidate actually delivered the bytes — needed to blame the right source. */
      let servedBy

      // 通道选择。'aria2' 是手动逃生舱：只有真装了 aria2 才采纳，否则退回引擎并说一声 ——
      // 静默降级会让用户以为自己用的是 aria2。
      const wanted = record.channel ?? this.config.channel ?? 'auto'
      const aria2Ready = Boolean(this.transport?.hasAria2?.())
      const useAria2 = wanted === 'aria2' && aria2Ready
      if (wanted === 'aria2' && !aria2Ready && this.engine) {
        this.log('warn', `${id}: 请求 aria2 通道但本机没有可用的 aria2c，改用自研引擎`)
      }

      const useTransport = record.kind !== 'torrent' && (useAria2 || !this.engine)
      // The transport writes into this job's private parts directory. A fixed
      // <dest>.dls-stage would collide with another job whose real destination
      // has that name (issue #7 H7). The queue publishes only after its checks.
      const stagedPath = path.join(partsDir, 'transport.stage')
      if (useTransport) await fs.mkdir(partsDir, { recursive: true })
      const result =
        record.kind === 'torrent'
          ? await this.#transferViaTorrent(record, stats, controller.signal, urls)
          : useTransport
          ? await this.transport.transfer({
        urls,
        destPath: stagedPath,
        headers: record.headers,
        connectionsCap: this.config.connectionsPerJob,
        speedLimitKbps: this.config.speedLimitKbps,
        // aria2 的 --all-proxy 是按 job 传的，语义和引擎那条通道一致
        proxy: resolveJobProxy(record.proxy, this.config, this.env).url,
        signal: controller.signal,
        onUrlResult: (url, ok) => {
          if (ok) {
            servedBy = url
            this.noteUrlSuccess(url)
          } else {
            this.noteUrlFailure(url)
          }
        },
        onProgress: (done, total) => {
          const stamp = this.now()
          const elapsed = (stamp - stats.lastAt) / 1000
          if (elapsed >= 0.4) {
            stats.speed = Math.max(0, (done - stats.lastDone) / elapsed)
            stats.lastDone = done
            stats.lastAt = stamp
          }
          stats.done = done
          if (total > 0) stats.total = total
        },
      })
          : await this.#transferViaEngine(record, urls, stats, controller.signal, (url) => {
              servedBy = url
            })

      // The transport channel finished into a staging file. Everything that can
      // still say "no" runs now, while the destination is untouched.
      let digestChecked = false
      const stagedExists = useTransport
        ? await fs.stat(stagedPath).then(() => true).catch(() => false)
        : false
      if (useTransport && !stagedExists) {
        // The channel wrote the destination itself (an older transport path, or a
        // caller that ignores the staged path). Nothing to publish, but it did
        // write there — so a digest failure may clean it up, and the checks below
        // still run against the destination.
        record.published = true
        await this.#dropPartsDir(record)
      }
      if (useTransport && stagedExists) {
        if (this.accessFor) await this.#gateAccess(record.destPath, record.ownerSession, undefined, partsDir)
        if (record.expectSha256) {
          const actual = await sha256File(stagedPath)
          if (actual.toLowerCase() !== record.expectSha256.toLowerCase()) {
            await fs.rm(stagedPath, { force: true }).catch(() => {})
            const error = new QueueError(
              'content-mismatch',
              `sha256 mismatch: expected ${record.expectSha256}, got ${actual}` +
                (servedBy ? ` (served by ${servedBy})` : ''),
            )
            error.contentFailure = true
            error.url = servedBy
            throw error
          }
          digestChecked = true
        }
        await fs.rename(stagedPath, record.destPath).catch(async (error) => {
          if (error.code !== 'EXDEV') throw error
          await fs.copyFile(stagedPath, record.destPath)
          await fs.rm(stagedPath, { force: true })
        })
        await this.#dropPartsDir(record)
      }

      // Everything after this point may delete destPath on a content failure, and
      // everything before it must not: the transfer had not published yet, so a
      // pre-existing file at that path is not ours (issue #6 H2).
      record.published = true

      if (record.expectSha256 && record.kind !== 'torrent' && !digestChecked) {
        const actual = await sha256File(record.destPath)
        if (actual.toLowerCase() !== record.expectSha256.toLowerCase()) {
          const error = new QueueError(
            'content-mismatch',
            `sha256 mismatch: expected ${record.expectSha256}, got ${actual}` +
              (servedBy ? ` (served by ${servedBy})` : ''),
          )
          // Marks this as a content failure so `#fail` discards the artifact and
          // retries from a different source instead of retrying the same bytes.
          error.contentFailure = true
          error.url = servedBy
          throw error
        }
      }

      await this.#finish(id, 'completed', {
        bytesTotal: result.total > 0 ? result.total : stats.total,
        bytesCheckpoint: result.bytes,
        finalBytes: result.bytes,
      })
    } catch (error) {
      const aborted = controller.signal.aborted
      if (aborted) {
        // pause / cancel / close already recorded the target state. Only park it
        // here when nobody else transitioned the job — a resume that landed
        // while this transfer was unwinding must not be undone.
        if (record.state === 'running') {
          await this.#stopAs(id, 'host_restart')
        }
      } else if (isSandboxError(error)) {
        // 权限不足不是网络抖动，重试三次没有意义，还会把「等一下就能继续」的任务判死
        // （2026-12-10 实测：下到 98.7%，重启后权限收紧 → 被判 failed）。
        // 正确处置是暂停：分片都在盘上，权限恢复后 resume 接着下。
        record.state = 'paused'
        record.pauseReason = 'sandbox'
        // 状态是 paused，消息也要说 paused —— 否则读的人以为是失败（2026-12-10 实测）
        record.lastError = `paused (` + error.code + `): ` + error.message
        record.updatedAt = this.now()
        const live = this.progress.get(id)
        if (live?.parts) record.progress = { parts: live.parts.slice() }
        await this.#persist(id, record)
        this.log('warn', `${id} paused: ${error.code} — ${error.message}`)
      } else {
        await this.#fail(id, error)
      }
    } finally {
      this.active.delete(id)
      this.progress.delete(id)
      releaseRun()
      this.#schedule()
    }
  }

  /**
   * Run one job through the segmented engine.
   *
   * The split of responsibility is deliberate: the engine says what went wrong
   * with which segment, the queue decides what that means for the job — a
   * content failure discards and switches source, a transient one retries, and a
   * file that changed underneath us restarts the whole job.
   *
   * @param {import('./types.js').JobRecord} record
   * @param {string[]} urls
   * @param {{ done: number, total: number, parts?: number[] }} stats
   * @param {AbortSignal} signal
   * @param {(url: string) => void} noteServedBy
   * @returns {Promise<{ bytes: number, total: number }>}
   */
  async #transferViaEngine(record, urls, stats, signal, noteServedBy) {
    const id = record.id
    const jobKey = storageKeyOf(id)
    // Parts sit next to the destination so they land on the same disk the user
    // is filling; a separate drive would double-count free space.
    const partsRoot = path.join(path.dirname(record.destPath), '.dls-parts')
    const partsDir = path.join(partsRoot, jobKey)

    // The same proof of sameness the transport applies. Without it the engine
    // would happily pull from a mirror that serves a different file.
    const candidates =
      typeof this.transport?.verifiedUrls === 'function'
        ? await this.transport.verifiedUrls(urls, record.headers, signal)
        : urls

    // 这个任务走不走代理，是它自己的决定（'auto' / 'off' / 一个 url）。
    // 走不走决定了用哪个 HTTP 实现：直连用 node:https（能跑满），
    // 代理用 undici（能穿隧道，但 TLS 上慢很多，见 lib/engine/open.js）。
    const proxy = resolveJobProxy(record.proxy, this.config, this.env)
    const dispatcher = proxy.url ? this.#dispatcherFor(proxy.url) : undefined
    const open = pickOpener({ dispatcher })

    const result = await this.engine.run({
      root: partsRoot,
      jobKey,
      urls: candidates,
      destPath: record.destPath,
      headers: record.headers,
      // -1 means "ask the server"; the engine probes and falls back to a single
      // stream when nothing reports a length.
      totalBytes: record.bytesTotal > 0 ? record.bytesTotal : -1,
      segmentCount: record.connections,
      resume: record.progress,
      // 续传门：拿上一次探到的校验值比对。第一次没有，引擎会探一份回来。
      expected: record.validator,
      // 交付门：必须传进去，否则引擎跳过校验直接把成品发布出来，
      // 只剩下面那道「事后」检查 —— 而那时坏文件已经在最终路径上了（2026-12-09 复审发现）。
      expectSha256: record.expectSha256,
      dispatcher,
      open,
      signal,
      // 字节齐了但发布前再过一次授权：传输期间权限可能被收回（2026-12-10）。
      beforePublish: this.accessFor
        ? () => this.#gateAccess(record.destPath, record.ownerSession, undefined, partsDir)
        : undefined,
      onProgress: ({ done, total, segments, sources }) => {
        this.unverified.delete(id)
        const stamp = this.now()
        const elapsed = (stamp - stats.lastAt) / 1000
        if (elapsed >= 0.4) {
          stats.speed = Math.max(0, (done - stats.lastDone) / elapsed)
          stats.lastDone = done
          stats.lastAt = stamp
        }
        stats.done = done
        if (total > 0) stats.total = total
        stats.parts = segments
        if (sources) stats.sources = sources
      },
      onEvent: (event) => {
        if (event.type === 'segment-start') noteServedBy(event.url)
        if (event.type === 'probed') {
          // 一探到就落盘：万一这一轮中途挂了，下一轮才有东西可比。
          record.validator = {
            ...(event.total > 0 ? { total: event.total } : {}),
            ...(event.etag ? { etag: event.etag } : {}),
            ...(event.lastModified ? { lastModified: event.lastModified } : {}),
          }
          void this.#persist(record.id, record)
        }
        if (event.type === 'segment-error') {
          // 失败原因别只写进日志。调用方看不到日志，但看得到 status，
          // 而「为什么慢/为什么没动」正是它最需要知道的事。
          const code = event.code ?? 'unknown'
          stats.failures = { ...(stats.failures ?? {}) }
          stats.failures[code] = (stats.failures[code] ?? 0) + 1
          stats.lastFailure = {
            code,
            segment: event.index,
            attempt: event.attempt,
            message: event.message,
          }
          this.log('warn', `${id}: segment ${event.index} ${code}: ${event.message}`)
        }
      },
    })

    // Parts are as large as the file itself. Keeping them after a successful
    // merge would double the disk cost of every download for nothing.
    await this.#dropPartsDir(record)
    record.progress = undefined
    // 成功路径也要落一次归因与失败统计：checkpoint 是 30 秒一次，短下载根本赶不上。
    // 成功路径也要落一次归因与失败统计：checkpoint 是 30 秒一次，短下载根本赶不上。
    //
    // 2026-12-07 的现场反馈：「换源后 completed 但没有 sources，bytesTotal 还是 -1」。
    // 原因就是归因账本只靠打点落盘 —— 一次下完只要十几秒，那条路径永远走不到。
    if (result.total > 0) record.bytesTotal = result.total
    if (stats.sources) record.sources = stats.sources.map((entry) => ({ ...entry }))
    if (Array.isArray(result.sources)) record.sources = result.sources.map((entry) => ({ ...entry }))
    if (stats.failures) record.failures = { ...stats.failures }
    if (stats.lastFailure) record.lastFailure = { ...stats.lastFailure }
    // 契约（2026-12-09）：有可信摘要才算「内容已验证」；没有就只是「字节传完了」。
    // 这个字段必须一路带到 download_status —— 用户有权知道拿到的是哪一种完成。
    record.verified = result.verified === true
    // 只有真的验过才写 matched。之前靠「有 expectSha256 就推 mismatched」，
    // 把「文件哈希完全正确」的任务报成了校验失败（2026-12-10 实测）。
    record.sha256Result = result.verified === true ? 'matched' : 'not-supplied'
    return { bytes: result.bytes, total: result.total, verified: result.verified === true }
  }

  /**
   * Run one job through the BitTorrent engine.
   *
   * The deal with the queue is identical to the HTTP path: the engine owns a part
   * file, only verified bytes count, and the finished artefact appears in one
   * step. What the queue has to learn here is that a torrent's progress is a set
   * (see progress.btPieces), not a prefix length.
   *
   * @param {import('./types.js').JobRecord} record
   * @param {{ done: number, total: number }} stats
   * @param {AbortSignal} signal
   */
  /**
   * The DHT is created on demand. Booting it costs one UDP bind and a few
   * bootstrap queries; a machine whose network drops UDP simply gets no peers
   * from it, which is why nothing else depends on it being reachable.
   */
  async #ensureDht() {
    if (this.config.btDht === 'off' || this.config.btDht === false) return undefined
    if (this.dhtNode) return this.dhtNode
    const { Dht } = await import('./bt/dht.js')
    const node = new Dht({
      timeoutMs: 4000,
      log: (level, message) => this.log(level, `dht: ${message}`),
    })
    this.dhtNode = node
    await Promise.race([
      node.start().catch((error) => this.log('warn', `dht unavailable: ${error.message}`)),
      new Promise((resolve) => setTimeout(resolve, 6000)),
    ])
    return node
  }

  async #transferViaTorrent(record, stats, signal, urls) {
    const id = record.id
    // One decision, persisted immediately: the destination is rewritten below
    // when the torrent announces its own file name.
    if (!record.partsDir) {
      const partsRoot = path.join(path.dirname(record.destPath), '.dls-parts')
      record.partsDir = path.join(partsRoot, storageKeyOf(id))
    }
    const dir = record.partsDir

    this.btPeerId ??= newPeerId()
    if (record.proxy && record.proxy !== 'off' && record.proxy !== 'auto') {
      // Honest limitation: the option reaches the HTTP side of a torrent (the
      // .torrent file and web seeds), but peer connections are raw TCP.
      this.log('warn', `${id}: proxy applies to web seeds and .torrent fetches; peer connections are direct`)
    }
    // Lazy: starting the node costs a bind and up to a few seconds of bootstrap.
    // Torrents with web seeds finish without a single peer, so they never pay it.
    const dht = () => this.#ensureDht()
    // Every HTTPS exit in this job should trust the same roots. Peers are raw TCP
    // and unaffected; the .torrent fetch and the web seeds are HTTP and do need it.
    const btProxy = resolveJobProxy(record.proxy, this.config, this.env)
    const btDispatcher = btProxy.url ? this.#dispatcherFor(btProxy.url) : this.directDispatcher
    const torrent = await resolveTorrent({
      // The filtered list, not every URL ever given: after a content failure the
      // queue isolates or bans sources, and the BT path has to obey that.
      sources: urls ?? record.urls,
      cachePath: path.join(dir, 'info.bencode'),
      peerId: this.btPeerId,
      headers: record.headers,
      dht,
      dispatcher: btDispatcher,
      log: (level, message) => this.log(level, `${id}: ${message}`),
      signal,
    })

    if (record.expectSha256 && torrent.files.length !== 1) {
      throw new QueueError(
        'bad-argument',
        'expectSha256 describes one file; this torrent holds ' + torrent.files.length + ' files, so there is nothing to compare it against',
      )
    }
    record.infoHash = torrent.infoHashHex
    record.torrentName = torrent.name
    record.btPieceCount = torrent.pieceCount
    record.bytesTotal = torrent.totalLength
    record.webSeeds = torrent.urlList

    // 单文件种子写成调用方给的那个路径；多文件种子写成目录。
    // 记住调用方**原始**的意图：重试时不能拿已解析的路径再拼一次种子名。
    record.destRequested ??= record.destPath
    const destPath =
      torrent.files.length === 1 ? await this.#torrentTarget(record.destRequested, torrent) : record.destRequested
    record.destPath = destPath
    // 真正落盘的路径可能是解析元数据之后才知道的，所以这里再判一次授权 ——
    // 入队时判的是另一个路径。
    if (this.accessFor) await this.#gateAccess(destPath, record.ownerSession, undefined, record.partsDir)
    await this.#assertDestWritable(destPath)

    // The destination is only known after the metadata arrived, and a multi-file
    // torrent writes every file below it. Compare the whole final-path set — and
    // do not ignore completed jobs of another kind (issue #6 M1). The enqueue-time
    // check could only see the requested root path.
    record.torrentFiles = torrent.files.length === 1 ? undefined : torrent.files.map((file) => file.path)
    const finalKeys = await Promise.all(
      torrent.files.map((file) =>
        torrent.files.length === 1 ? realDestKey(destPath) : realDestKey(path.join(destPath, ...file.path.split('/'))),
      ),
    )
    const rootKey = await realDestKey(destPath)
    let clash
    for (const [, other] of this.jobs.entries()) {
      if (other.id === id) continue
      const facts = await this.#destFacts(other)
      const overlaps =
        finalKeys.some((k) => facts.keys.includes(k)) ||
        (facts.isTorrent && finalKeys.some((k) => insideDir(facts.key, k))) ||
        insideDir(rootKey, facts.key)
      if (!overlaps) continue
      const live = !isTerminal(other.state)
      const completedOtherKind = other.state === 'completed' && other.kind !== 'torrent'
      if (live || completedOtherKind) {
        clash = other
        break
      }
    }
    if (clash) {
      throw new QueueError(
        'dest-in-use',
        `${destPath} is already being written by ${clash.id} (${clash.kind ?? 'file'} job); cancel it or choose another destination`,
      )
    }

    record.publishTarget = torrent.files.length === 1 ? undefined : destPath

    const result = await runTorrent({
      torrent,
      blobPath: path.join(dir, 'blob'),
      destPath,
      ledger: record.btPieces,
      headers: record.headers,
      dht,
      maxPeers: record.connections ?? this.config.btMaxPeers,
      webseedWorkers: this.config.btWebseedWorkers,
      dispatcher: btDispatcher,
      signal,
      log: (level, message) => this.log(level, `${id}: ${message}`),
      beforePublish: async () => {
        // Permission can be revoked while the pieces arrive; the check at start
        // time is not a licence to publish an hour later.
        if (this.accessFor) await this.#gateAccess(destPath, record.ownerSession, undefined, record.partsDir)
        if (record.expectSha256) {
          const actual = await sha256File(path.join(dir, 'blob'))
          if (actual.toLowerCase() !== record.expectSha256.toLowerCase()) {
            const error = new QueueError('content-mismatch', `sha256 mismatch: expected ${record.expectSha256}, got ${actual} (torrent pieces all matched)`)
            error.contentFailure = true
            error.url = torrent.sourceUrl
            throw error
          }
        }
      },
      onCheckpoint: (pieces) => {
        stats.btPieces = pieces
      },
      onProgress: (progress) => {
        this.unverified.delete(id)
        const stamp = this.now()
        const elapsed = (stamp - stats.lastAt) / 1000
        if (elapsed >= 0.4) {
          stats.speed = Math.max(0, (progress.done - stats.lastDone) / elapsed)
          stats.lastDone = progress.done
          stats.lastAt = stamp
        }
        stats.done = progress.done
        if (progress.total > 0) stats.total = progress.total
        stats.peers = progress.peers
        stats.btPiecesDone = progress.pieces
      },
      onEvent: (event) => {
        if (event.type === 'peers') stats.peers = event.count
      },
    })

    record.btPieces = result.verifiedPieces
    record.bytesTotal = result.total
    stats.done = result.bytes
    stats.total = result.total
    // 每一块都对着元数据里的 SHA-1 验过，所以「这个任务的字节是对的」有证据。
    // 但这不等于「sha256 对上了」：用户没给摘要时不能写 matched（0.9.19 的规则）。
    record.pieceVerified = true
    record.verified = true
    // 用户给了摘要 → matched（在 beforePublish 里验过）；没给 → not-supplied。
    // 「每块都验过」是另一个字段（pieceVerified），不能借 sha256Result 表达。
    record.sha256Result = record.expectSha256 ? 'matched' : 'not-supplied'
    record.published = true
    record.publishedFiles = result.files
    // 发布完之后 blob 已经没有意义了（单文件 rename 走了，多文件复制完了）。
    await this.#dropPartsDir(record)
    return { bytes: result.bytes, total: result.total, verified: true }
  }

  /**
   * Where a single-file torrent lands. A caller that hands us a directory
   * (existing, or ending in a separator) means "put it in here".
   * @param {string} destPath
   * @param {ReturnType<typeof resolveTorrent> extends Promise<infer T> ? any : any} torrent
   */
  async #torrentTarget(requested, torrent) {
    // "Directory" is decided by the filesystem and a trailing separator, never by
    // the absence of an extension: a caller asking for `D:/out/LICENSE` means a
    // file, and appending the torrent name would put it somewhere else.
    let isDirectory = /[\\/]$/.test(requested)
    if (!isDirectory) {
      const stat = await fs.stat(requested).catch(() => undefined)
      isDirectory = Boolean(stat?.isDirectory())
    }
    return isDirectory ? path.join(requested, torrent.name) : requested
  }

  /** @param {string} id @param {Error & { contentFailure?: boolean, url?: string }} error */
  async #fail(id, error) {
    const record = this.jobs.get(id)
    if (!record || isTerminal(record.state)) return

    // 引擎的交付门在发布前就抛 content-mismatch；队列自己那道事后检查抛的是
    // 同一个 code。两者都必须按「内容失败」处置（换源重下），而不是当网络失败重试。
    if (error?.code === 'content-mismatch') {
      error.contentFailure = true
      record.sha256Result = 'mismatched'
      // The bytes were proven correct by the torrent's own hashes, but they are
      // not the bytes the caller asked for — "verified" must not survive that.
      record.verified = false
    }

    // 接管来的字节摘要不对：先判定「接管内容失败」，丢掉继承的分片、禁止再次认领，
    // 从零重下一次 —— 不能因此把这次补齐用的镜像拉黑（评审 2026-12-10 特别指出）。
    if (error?.code === 'content-mismatch' && record.adoptFrom !== undefined) {
      const source = record.adoptFrom
      record.adoptFrom = undefined
      record.progress = undefined
      record.validator = undefined
      record.bytesCheckpoint = 0
      await this.#dropPartsDir(record)
      record.state = 'queued'
      delete record.pauseReason
      record.lastError = `adopted parts from ${source} did not match the expected digest; restarting from zero`
      record.updatedAt = this.now()
      this.log('warn', `${id}: ${record.lastError}`)
      await this.#persist(id, record)
      return
    }
    if (error?.contentFailure) {
      await this.#failOnContent(id, record, error)
      return
    }

    // 远端换了文件。这不是网络失败，重试同一个断点没有意义 ——
    // 旧 part 属于上一个版本，必须整份作废重下，而且不算一次失败。
    if (error?.code === 'file-changed') {
      await this.#dropPartialFiles(record)
      record.bytesCheckpoint = 0
      record.bytesTotal = -1
      record.progress = undefined
      record.validator = undefined
      record.lastError = error.message
      record.state = 'queued'
      delete record.pauseReason
      record.updatedAt = this.now()
      this.log('warn', `${id} source changed on the remote side, restarting from zero: ${error.message}`)
      await this.#persist(id, record)
      return
    }

    // The pieces on disk are still good; keep the ledger so the retry resumes
    // instead of starting from zero. Unconditional: "must not shrink" was wrong
    // (a re-check can shrink it) and "must exist" dropped the first failure's
    // ledger entirely (issue #6 H10).
    const livePieces = this.progress.get(id)?.btPieces
    if (Array.isArray(livePieces)) record.btPieces = livePieces.slice()

    // Anything could have happened during the awaits above (cancel, pause,
    // another failure). Writing a retry state over one of those loses it.
    if (record.state === 'canceled' || record.state === 'paused') return

    record.attempts += 1
    record.lastError = error?.message ?? String(error)
    record.updatedAt = this.now()

    if (record.attempts < MAX_ATTEMPTS) {
      record.state = 'queued'
      record.pauseReason = undefined
      this.log('warn', `${id} failed (attempt ${record.attempts}/${MAX_ATTEMPTS}), retrying: ${record.lastError}`)
    } else {
      record.state = 'failed'
      this.log('warn', `${id} failed permanently: ${record.lastError}`)
      // 网络类失败没有证明内容有错 —— 分片留着，等同一个 dest 的新任务来接管
      // （2026-12-10 设计评审：删掉等于把「下次能接着下」的字节扔了）。
      // 但也不能永久占盘：保留 7 天，无人认领就回收。
      record.partsRetainedUntil = this.now() + PARTS_RETENTION_MS
      this.log('info', `${id}: parts kept for 7 days in case the same destination is queued again`)
    }
    await this.#persist(id, record)
  }

  /**
   * A digest mismatch is not a network failure: the transfer succeeded and the
   * bytes are wrong. Retrying the same source can only get the same bytes back —
   * and because the checkpoint already claims "everything is here", the retry
   * would ask for `Range: bytes=<total>-`, collect a 416 and never re-fetch a
   * single byte. So: discard the artifact, forget the progress, ban this source
   * for the rest of this job, and start over from whatever candidates are left.
   *
   * @param {string} id
   * @param {import('./types.js').JobRecord} record
   * @param {Error & { url?: string }} error
   */
  async #failOnContent(id, record, error) {
    await this.#discardArtifact(record)
    record.bytesCheckpoint = 0
    record.bytesTotal = -1
    record.contentFailures = (record.contentFailures ?? 0) + 1
    record.lastError = error.message
    record.updatedAt = this.now()

    // 谁交付过字节？摘要失败时这是唯一能用来指认的账本。
    //
    // 注意：`record.sources` 只在成功路径和 30 秒断点落盘 —— 内容失败时它往往是空的。
    // 内存里的 progress 有最新的那份，先拿它兜底，否则账本为空就会「一个都不拉黑」
    // 然后无限重试（2026-12-09 复审时踩到）。
    // 三处来源，按可信度排：
    //   1. record.sources    —— 引擎上报的归因账本（生产路径一定有）
    //   2. progress.sources  —— 同样的账本，但还没落盘
    //   3. error.url         —— transport（aria2 / 老直连）路径不报 sources，
    //                           但它在 onUrlResult 里说过哪条 URL 成功了，那是真交付
    const fromRecord = record.sources?.length ? record.sources : (this.progress.get(id)?.sources ?? [])
    const ledger = fromRecord.length > 0
      ? fromRecord
      : error.url
        ? [{ host: hostOf(error.url), ok: 1, failed: 0, bytes: 1 }]
        : []

    const { contributors, multiSource } = contentFailureAdvice(ledger)

    if (multiSource) {
      // 多个源都供过字节，说不出是谁的错。别拉黑任何人，转成「一次只用一条源」
      // 把归因问出来（2026-12-09）。这是有界的：候选有限，每轮至少排除一条。
      record.isolateSources = true
      record.suspectSources = contributors.map((entry) => entry.host)
      this.log(
        'warn',
        `${id} content mismatch after mixing ${contributors.length} sources ` +
          `(${record.suspectSources.join(', ')}); isolating one source at a time`,
      )
    } else if (contributors.length === 1) {
      // 只有一个源真的交付过字节 —— 那就是它。
      // 不要用 error.url：那是「最后启动请求」的 URL，不代表它交付了字节
      // （2026-12-09 复审发现）。按 host 找出对应的候选。
      const guiltyHost = contributors[0].host
      // 先按完整 URL 精确匹配：同一台机器上的两个端口算同一个 host，
      // 光按 host 匹配会把无辜的那条一起拉黑（2026-12-09 实测）。
      const exact = error.url ? record.urls.filter((url) => url === error.url) : []
      const byHost = record.urls.filter((url) => hostOf(url) === guiltyHost)
      const guilty = exact.length > 0 ? exact : byHost
      const targets = guilty.length > 0 ? guilty : error.url ? [error.url] : []
      for (const url of targets) {
        if (!record.badUrls?.includes(url)) record.badUrls = [...(record.badUrls ?? []), url]
        this.noteUrlContentFailure(url)
      }
      if (record.isolateSources) record.isolatedTried = [...(record.isolatedTried ?? []), ...targets]
    } else if (contributors.length === 0) {
      // 账本里没人交付过字节（不该走到内容失败）。只有一个候选时没有歧义；
      // 多个候选时分不清是谁，转隔离，别靠猜拉黑。
      if (record.urls.length === 1) {
        const only = record.urls[0]
        record.badUrls = [...(record.badUrls ?? []), only]
        this.noteUrlContentFailure(only)
      } else {
        record.isolateSources = true
        this.log('warn', `${id}: content mismatch with no delivery ledger; isolating sources instead of guessing`)
      }
    }

    const left = record.urls.filter((url) => !(record.badUrls ?? []).includes(url))
    const stillIsolating =
      record.isolateSources && (record.isolatedTried ?? []).length < record.urls.length

    if (left.length === 0) {
      record.state = 'failed'
      record.lastError = `${error.message}; every candidate source returned the wrong bytes`
      this.log('error', `${id} failed: no candidate source produced the expected content`)
    } else {
      record.state = 'queued'
      delete record.pauseReason
      this.log(
        'warn',
        `${id} content mismatch${record.isolateSources ? ' (isolating sources)' : ''}; ` +
          `restarting from zero, ${left.length} source(s) left`,
      )
    }
    if (!stillIsolating) delete record.isolateSources
    await this.#persist(id, record)
  }

  /**
   * Remove what a rejected transfer left behind: the finished-but-wrong file and
   * its partial-state siblings.
   * @param {import('./types.js').JobRecord} record
   */
  async #discardArtifact(record) {
    // Only remove a destination this job actually published. A digest failure
    // before publishing never touched destPath — and destPath may be a file the
    // user already had there (review 2026-12-12, issue #6 H2).
    if (record.published === true) {
      await fs.rm(record.destPath, { force: true }).catch(() => {})
    }
    await this.#dropPartialFiles(record)
  }

  /** @param {string} id @param {'user'|'session_closed'|'host_restart'} reason */
  async #stopAs(id, reason) {
    const record = this.jobs.get(id)
    if (!record || isTerminal(record.state)) return
    // Only an in-flight job may be stopped. A pause already parked it, and a
    // resume may have re-queued it while the aborted transfer was still
    // unwinding — overwriting that would leave the job stuck in `paused`.
    if (record.state !== 'running' && record.state !== 'queued') return
    const stats = this.progress.get(id)
    record.state = 'paused'
    record.pauseReason = reason
    if (stats) {
      record.bytesCheckpoint = stats.done
      // Persist the segment ledger too: without it a resume can only start over,
      // even though every part is still sitting on disk.
      if (stats.parts) record.progress = { parts: stats.parts.slice() }
      // BT 的进度是 piece 集合，不是前缀长度：留一个前缀数字给 resume 只会
      // 让下一次从零开始（研究笔记 1.5）。账本存索引表，重启后逐块重验。
      if (stats.btPieces) record.btPieces = stats.btPieces.slice()
    }
    record.updatedAt = this.now()
    await this.#persist(id, record)
  }

  /**
   * @param {string} id
   * @param {'completed'} state
   * @param {Partial<import('./types.js').JobRecord>} patch
   */
  async #finish(id, state, patch) {
    const record = this.jobs.get(id)
    if (!record) return
    // A pause or cancel may have landed while the transfer was publishing. The
    // last writer must not be the promise that happens to finish last (issue #6 H4).
    if (record.state !== 'running' && record.state !== 'queued') return
    Object.assign(record, patch, { state, updatedAt: this.now() })
    delete record.pauseReason
    await this.#persist(id, record)
    this.log('info', `${id} ${state} (${record.finalBytes ?? record.bytesCheckpoint} bytes)`)
  }

  async #checkpointAll() {
    for (const [id] of this.active) {
      const stats = this.progress.get(id)
      const record = this.jobs.get(id)
      if (!stats || !record || record.state !== 'running') continue
      const piecesChanged = Array.isArray(stats.btPieces) && stats.btPieces.length !== (record.btPieces?.length ?? -1)
      if (stats.done <= record.bytesCheckpoint && !piecesChanged) continue
      record.bytesCheckpoint = Math.max(record.bytesCheckpoint, stats.done)
      record.bytesTotal = stats.total > 0 ? stats.total : record.bytesTotal
      // The segment ledger is what a resume actually needs: without it the next
      // attempt can only start from zero.
      if (stats.parts) record.progress = { parts: stats.parts.slice() }
      // 哪条源交付了多少。重启之后还留着，事后能回答「这个文件是从哪来的」。
      if (stats.sources) record.sources = stats.sources.map((entry) => ({ ...entry }))
      if (stats.failures) record.failures = { ...stats.failures }
      if (stats.lastFailure) record.lastFailure = { ...stats.lastFailure }
      record.updatedAt = this.now()
      try {
        await this.#persist(id, record)
      } catch (error) {
        // A failed checkpoint means the next resume restarts from a stale
        // offset, which corrupts the file. Report it instead of swallowing it.
        this.#noteStorageFailure(id, error)
      }
    }
    await this.#sweepRetainedParts()
  }

  /**
   * Failed jobs keep their parts for a week so a re-queue can adopt them. Nothing
   * ever reclaimed them once that window passed (issue #6 M5). Sweep on the
   * checkpoint tick: terminal, inactive, not adopted; deletion still goes
   * through the owning session's current write permission.
   */
  async #sweepRetainedParts() {
    const now = this.now()
    for (const [, record] of this.jobs.entries()) {
      if (!record.partsRetainedUntil || record.partsRetainedUntil > now) continue
      if (!isTerminal(record.state) || this.active.has(record.id)) continue
      if (record.partsAdoptedBy) {
        delete record.partsRetainedUntil
        record.updatedAt = now
        await this.#persist(record.id, record)
        continue
      }
      const partsDir =
        record.partsDir ?? path.join(path.dirname(record.destPath), '.dls-parts', storageKeyOf(record.id))
      if (!(await this.#mayDelete(partsDir, record.ownerSession))) continue
      await fs.rm(partsDir, { recursive: true, force: true }).catch(() => {})
      await fs.rmdir(path.dirname(partsDir)).catch(() => {})
      record.progress = undefined
      delete record.btPieces
      delete record.partsDir
      delete record.partsRetainedUntil
      record.updatedAt = now
      await this.#persist(record.id, record)
      this.log('info', `${record.id}: retained parts expired and were reclaimed`)
    }
  }

  /** @param {string} id @param {unknown} error */
  #noteStorageFailure(id, error) {
    const message = error instanceof Error ? error.message : String(error)
    this.storage.errors += 1
    this.storage.lastError = `${id}: ${message}`
    this.storage.lastAt = this.now()
    if (this.storage.errors === 3) {
      this.log('error', `checkpoint writes are failing (${message}); resume offsets may be stale`)
    }
  }

  /**
   * Persist a lifecycle transition. Unlike the user-facing mutations, these run
   * on the scheduler and during shutdown: a broken storage must not turn into an
   * unhandled rejection that takes the whole plugin down with it.
   * @param {string} id @param {import('./types.js').JobRecord} record
   */
  async #persist(id, record) {
    try {
      await this.jobs.put(id, record)
      return true
    } catch (error) {
      this.#noteStorageFailure(id, error)
      return false
    }
  }

  /**
   * Remove whatever partial state a job left behind.
   *
   * That is now two things, not one: the legacy `<dest>.part` / `.aria2`
   * leftovers, and the engine's per-job parts directory. The parts directory
   * matters because it is keyed by job id — a new job never reuses an old one's
   * pieces, so leaving them behind is pure waste until a cleanup runs.
   *
   * @param {import('./types.js').JobRecord} record
   */
  /**
   * Delete the paths this job owns, skipping any the session may no longer write.
   * Returns the ones that were kept so the record can say so.
   *
   * @param {string} record
   * @param {{ ownerSession: string }} owner
   * @param {string[]} targets
   * @returns {Promise<string[]>} targets that were not deleted
   */
  async #deleteTargets(owner, targets) {
    const kept = []
    for (const target of targets) {
      if (!target) continue
      if (!(await this.#mayDelete(target, owner.ownerSession))) {
        kept.push(target)
        continue
      }
      await fs.rm(target, { recursive: true, force: true }).catch(() => {})
    }
    return kept
  }

  async #dropPartialFiles(record) {
    for (const file of [
      `${record.destPath}.part`,
      `${record.destPath}.aria2`,
      `${record.destPath}.dls-stage`,
      `${record.destPath}.dls-new`,
    ]) {
      await fs.rm(file, { force: true }).catch(() => {})
    }
    await this.#dropPartsDir(record)
  }

  /**
   * Delete one job's parts directory, then the container if it is now empty.
   * An empty `.dls-parts` left next to the user's download is untidy for no
   * reason — but rmdir only succeeds when nothing else is using it, so concurrent
   * jobs sharing the container are unaffected.
   * @param {import('./types.js').JobRecord} record
   */
  async #dropPartsDir(record) {
    // A torrent job records where its blob actually lives, because resolving the
    // metadata rewrites destPath and the derived path would point elsewhere.
    if (record.partsDir) {
      const dir = record.partsDir
      record.partsDir = undefined
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
      await fs.rmdir(path.dirname(dir)).catch(() => {})
      return
    }
    const container = path.join(path.dirname(record.destPath), '.dls-parts')
    await fs.rm(path.join(container, storageKeyOf(record.id)), { recursive: true, force: true }).catch(() => {})
    await fs.rmdir(container).catch(() => {})
  }

  async #cancelOrphans() {
    if (!this.isOwnerAlive) {
      this.log('info', 'orphan scan skipped (no session probe wired in yet)')
      return
    }
    for (const [, record] of [...this.jobs.entries()]) {
      if (isTerminal(record.state)) continue
      if (await this.isOwnerAlive(record.ownerSession)) continue
      record.state = 'canceled'
      record.lastError = 'owner session no longer exists'
      record.updatedAt = this.now()
      await this.#persist(record.id, record)
      // 「这是我以前建的」不等于「现在我还有权删」（2026-12-10）。
      // 授权判定不通过就只改状态，把残留留给用户处置。
      let mayDelete = true
      if (this.accessFor) {
        try {
          const partsDir = record.partsDir ?? path.join(path.dirname(record.destPath), '.dls-parts', storageKeyOf(record.id))
          await this.#gateAccess(record.destPath, record.ownerSession, undefined, partsDir)
        } catch (error) {
          mayDelete = false
          this.log('warn', `${record.id}: leftover files kept (${error?.code ?? 'no access'})`)
        }
      }
      if (mayDelete) await this.#dropPartialFiles(record)
      this.log('info', `${record.id} canceled: owner session is gone`)
    }
  }

  /**
   * Refuse a destination whose directory we cannot write to, before the download
   * starts. A sandbox can make a path readable but not writable; discovering that
   * at the first byte wastes the whole queue slot.
   * @param {string} destPath
   */
  /**
   * 写盘授权判定（2026-12-10）。
   *
   * 检查成品、合并暂存、单流临时文件，以及它们旁边的 `.dls-parts` 分片目录 ——
   * 只放行 dest 挡不住「dest 合法、旁支越界」。
   *
   * 入队时用调用方那一刻的会话策略（显式传入）；启动/恢复时按 record.ownerSession
   * 重新算 —— 权限可能在排队期间被收紧。
   *
   * @param {string} destPath
   * @param {string} ownerSession
   * @param {{ mode: string, roots: string[] } | null} [access] 已解析的策略
   * @param {string} [partsDir] 实际任务分片目录；省略时只检查 .dls-parts 根
   */
  async #gateAccess(destPath, ownerSession, access, partsDir) {
    if (!this.accessFor && access === undefined) return
    const resolved = access !== undefined ? access : await this.accessFor({ destPath, ownerSession })
    // 没有授权来源（测试、SDK 直连）时不拦；插件侧一定会注入 accessFor
    if (resolved === undefined) return
    const targets = targetsFor(destPath, partsDir ?? path.join(path.dirname(destPath), '.dls-parts'))
    const verdict = await checkWrite(resolved, targets)
    if (verdict.ok) return
    const error = new QueueError(verdict.code, verdict.message)
    error.mode = verdict.mode
    error.target = verdict.target
    error.allowedRoots = verdict.allowedRoots
    throw error
  }
  /**
   * May the owning session delete this path right now?
   *
   * Deleting is a write. A job created while the session was writable must not
   * become a delete primitive for it after the session was narrowed to
   * read-only (review 2026-12-12, issue #6 H7 / issue #8 H1).
   *
   * @param {string} target
   * @param {string} ownerSession
   * @returns {Promise<boolean>}
   */
  async #mayDelete(target, ownerSession) {
    if (!this.accessFor) return true
    const resolved = await this.accessFor({ destPath: target, ownerSession })
    if (resolved === undefined) return true
    const verdict = await checkWrite(resolved, targetsFor(target, path.dirname(target)))
    return verdict.ok
  }

  async #assertDestWritable(destPath) {
    let dir = path.dirname(destPath)
    // Walk up to the nearest directory that exists: an absent leaf is fine,
    // it gets created at transfer time.
    for (;;) {
      try {
        await fs.access(dir, fs.constants?.W_OK ?? 2)
        return
      } catch (error) {
        const code = error?.code
        if (code === 'ENOENT') {
          const parent = path.dirname(dir)
          if (parent === dir) return
          dir = parent
          continue
        }
        if (code === 'EACCES' || code === 'EPERM') {
          throw new QueueError('permission-denied', `cannot write to ${path.dirname(destPath)} (${code})`)
        }
        // Anything else (e.g. an exotic filesystem) is not a reason to block.
        return
      }
    }
  }

  /**
   * Cheap guard against enqueueing onto a full disk. Sums what already-queued
   * jobs are expected to consume, so twenty small enqueues cannot add up to a
   * full disk one "looks fine" at a time.
   * @param {string} destPath
   * @param {number} [expectedBytes]
   */
  async #assertDiskSpace(destPath, expectedBytes) {
    const committed = [...this.jobs.entries()]
      .map(([, record]) => record)
      .filter((record) => !isTerminal(record.state))
      .reduce((sum, record) => {
        const remaining = record.bytesTotal > 0 ? record.bytesTotal - record.bytesCheckpoint : UNKNOWN_SIZE_RESERVE
        return sum + Math.max(0, remaining)
      }, 0)

    const reserve = Number.isFinite(expectedBytes) && expectedBytes > 0 ? expectedBytes : UNKNOWN_SIZE_RESERVE
    const needed = MIN_FREE_BYTES + committed + reserve

    try {
      const stats = await fs.statfs(path.dirname(destPath))
      const free = Number(stats.bavail) * Number(stats.bsize)
      if (Number.isFinite(free) && free < needed) {
        const shortfall = needed - free
        throw new QueueError(
          'disk-full',
          `need ${Math.ceil(needed / 1048576)} MB free for ${path.dirname(destPath)} ` +
            `(512 MB reserve + ${Math.ceil(committed / 1048576)} MB queued + ${Math.ceil(reserve / 1048576)} MB this job), ` +
            `only ${Math.floor(free / 1048576)} MB available, short by ${Math.ceil(shortfall / 1048576)} MB`,
        )
      }
    } catch (error) {
      if (error instanceof QueueError) throw error
      /* statfs is unavailable on some platforms; do not block the enqueue */
    }
  }

  // ------------------------------------------------------------------- mirrors

  /**
   * Mark a URL host as failed. Two consecutive failures park it for a while so a
   * dead mirror is not retried on every job; the cooldown is in memory only, so
   * a restart clears it rather than turning a blip into a permanent ban.
   * @param {string} url
   */
  noteUrlFailure(url) {
    const host = hostOf(url)
    if (!host) return
    const entry = this.mirrorHealth.get(host) ?? { fails: 0, cooldownUntil: 0 }
    entry.fails += 1
    if (entry.fails >= MIRROR_FAIL_THRESHOLD) {
      entry.cooldownUntil = this.now() + MIRROR_COOLDOWN_MS
      this.log('warn', `mirror ${host} cooling down for ${MIRROR_COOLDOWN_MS / 60000} min after ${entry.fails} failures`)
    }
    this.mirrorHealth.set(host, entry)
  }

  /** @param {string} url */
  noteUrlSuccess(url) {
    const host = hostOf(url)
    if (!host) return
    this.mirrorHealth.delete(host)
  }

  /**
   * A source that returned bytes failing verification is worse than one that is
   * merely down: it looks successful right up to the digest check, so the usual
   * "two strikes" rule is too generous. Cooldown on the first offence; `#orderUrls`
   * then pushes it behind every healthy candidate.
   * @param {string} url
   */
  noteUrlContentFailure(url) {
    const host = hostOf(url)
    if (!host) return
    this.mirrorHealth.set(host, {
      fails: Math.max(MIRROR_FAIL_THRESHOLD, this.mirrorHealth.get(host)?.fails ?? 0),
      cooldownUntil: this.now() + MIRROR_COOLDOWN_MS,
    })
    this.log('warn', `mirror ${host} cooled down immediately: it served content that failed verification`)
  }

  /** Hosts currently in cooldown, for `download_status`. */
  mirrorStatus() {
    const out = []
    for (const [host, entry] of this.mirrorHealth) {
      if (entry.cooldownUntil > this.now()) {
        out.push({ host, fails: entry.fails, cooldownUntil: entry.cooldownUntil })
      }
    }
    return out
  }

  /**
   * Candidate order for the next attempt. Sources this job already caught serving
   * the wrong bytes are dropped first — they are not slow, they are wrong — then
   * hosts in cooldown are pushed last. Something is always returned: if every
   * source has been disqualified, they are all retried rather than attempting an
   * empty list.
   * @param {import('./types.js').JobRecord} record
   */
  #orderUrls(record) {
    const bad = new Set(record.badUrls ?? [])
    const live = record.urls.filter((url) => !bad.has(url))
    const urls = live.length > 0 ? live : record.urls

    // 摘要失败过一次、而且当时有多个源同时供过字节 —— 那时候**不知道是谁撒的谎**
    // （2026-12-09）。只把「最后那个」拉黑，等于拿运气当证据：好源会被冤枉，
    // 坏源下次照样混进来。
    //
    // 所以改成隔离：接下来一次只用一条源。它单独跑出来还是错，那它就有罪；
    // 跑对了，至少排除一个。候选是有限个，所以这个循环会结束。
    if (record.isolateSources && urls.length > 1) {
      const tried = new Set(record.isolatedTried ?? [])
      const next = urls.find((url) => !tried.has(url))
      if (next !== undefined) return [next]
    }

    const stamp = this.now()
    const warm = []
    const cold = []
    for (const url of urls) {
      const host = hostOf(url)
      const entry = host ? this.mirrorHealth.get(host) : undefined
      if (entry && entry.cooldownUntil > stamp) cold.push(url)
      else warm.push(url)
    }
    return cold.length === 0 ? urls : [...warm, ...cold]
  }
}

/**
 * Total size of a directory tree, or undefined when it does not exist.
 * @param {string} dir
 * @returns {Promise<number | undefined>}
 */
async function dirBytes(dir) {
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
  let total = 0
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      total += (await dirBytes(full)) ?? 0
    } else {
      try {
        total += (await fs.stat(full)).size
      } catch {
        /* a file that vanished mid-scan is simply not counted */
      }
    }
  }
  return total
}

/** @param {string} file */
async function sha256File(file) {
  const hash = createHash('sha256')
  await new Promise((resolve, reject) => {
    createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('end', resolve)
      .on('error', reject)
  })
  return hash.digest('hex')
}

/** 人类可读的字节数，给系统提示那一行用。 */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '?'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(0)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}
/**
 * 摘要失败时能指认谁？（2026-12-09）
 *
 * 只有「真的交付过字节」的源才算嫌犯：一条只连上、0 字节就失败了的源不可能是
 * 内容错的原因。返回的 multiSource 决定归因策略 ——
 * 多个源同时供过字节时，谁也说不清是谁撒的谎，只能隔离着试。
 *
 * @param {{ host?: string, bytes?: number }[]} [sources]
 * @returns {{ contributors: { host?: string, bytes?: number }[], multiSource: boolean }}
 */
export function contentFailureAdvice(sources) {
  const contributors = (sources ?? []).filter((entry) => Number(entry?.bytes) > 0)
  return { contributors, multiSource: contributors.length > 1 }
}
