/**
 * 每 host 的连接预算。
 *
 * 起因是实测：真实站点会按 IP 限制并发。Hetzner 对 8 条并发区间回了 6 个 429，
 * OVH 回了 5 个。无脑按 `connections` 开满，等于大部分请求白丢，还可能被当成滥用。
 *
 * 两级，结构照 wenxi 里 fork 版 gopeed 的 asterlink_policy.go：
 *
 *   全局信号量    N 个任务不能各自开满，否则 3 个任务 × 8 条 = 24 条打同一个源
 *   每 host 池    每条 host 一个上限，被 429 教过一次就记住
 *
 * **获取顺序是「先 host 槽、再全局槽」**，不能反过来：一个被限流的 host 上排队的
 * 请求如果先占着全局槽，它就会把别的站点饿死。
 *
 * 学到的上限**不持久化**：重启归零。临时故障不该变成永久拉黑 —— 和镜像冷却是同一个取舍。
 */

/** @param {number} ms @param {AbortSignal} [signal] */
function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(abortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function abortError() {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

/** @param {string} url */
export function hostOf(url) {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

const DEFAULT_OPTIONS = Object.freeze({
  /** 每个 host 初始允许的并发。等于 connectionsPerJob。 */
  defaultLimit: 8,
  /** 所有 host 加起来的并发上限。 */
  globalLimit: 32,
  /** 吃到 429 之后，该 host 冷静多久。 */
  cooldownMs: 30_000,
  /** 冷静期过后，多久内有成功请求就把上限往回收一格。 */
  recoverAfterMs: 60_000,
  now: Date.now,
  /**
   * 等待的实现。注入它是为了让测试用假时钟跑 —— 真实计时器在并行跑测试时
   * 会因为 CPU 争抢而抖动，那种 flaky 比没有测试更坏。
   */
  sleep,
})

export class HostQuota {
  /**
   * @param {Partial<typeof DEFAULT_OPTIONS> & { log?: (level: string, message: string) => void }} [options]
   */
  constructor(options = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options }
    this.log = options.log ?? (() => {})
    this.now = this.options.now
    this.sleep = this.options.sleep ?? sleep
    this.defaultLimit = Math.max(1, this.options.defaultLimit)
    this.globalLimit = Math.max(1, this.options.globalLimit)
    /** @type {Map<string, { limit: number, inUse: number, blockedUntil: number, lastLimitedAt: number, saw429: number }>} */
    this.hosts = new Map()
    this.globalInUse = 0
    /** @type {Set<() => void>} */
    this.waiters = new Set()
  }

  /** @param {string} host */
  #stateOf(host) {
    let state = this.hosts.get(host)
    if (!state) {
      state = { limit: this.defaultLimit, inUse: 0, blockedUntil: 0, lastLimitedAt: 0, saw429: 0, backoffMs: 0 }
      this.hosts.set(host, state)
    }
    return state
  }

  /** @param {string} host */
  limitOf(host) {
    return this.#stateOf(host).limit
  }

  /**
   * 调用方明确要求 N 条并发时，把这条 host 的上限至少抬到 N。
   *
   * 不这么做的话 `connections` 参数就是假的：host 上限默认等于配置里的
   * connectionsPerJob，请求 16 也只开出 8 —— 而且不报错，只是安静地少开。
   *
   * 会覆盖 429 学到的档位，这是有意的：显式请求表达的是「我知道这条源扛得住」，
   * 万一它扛不住，收到 429 之后会重新学下来，代价只是一轮。
   * @param {string} host
   * @param {number} wanted
   */
  ensureLimit(host, wanted) {
    if (!Number.isSafeInteger(wanted) || wanted <= 0) return
    const state = this.#stateOf(host)
    const target = Math.min(Math.max(1, wanted), this.globalLimit)
    if (target <= state.limit) return
    const before = state.limit
    state.limit = target
    // 重置学习周期：留着上一次的冷静期，紧接着的 429 会被「同窗口只折一次」挡掉，
    // 上限就卡在抬高后的值上不再下降 —— 那样反而更容易一直撞限流。
    state.blockedUntil = 0
    state.lastLimitedAt = 0
    this.log('info', `${host}: 显式请求 ${wanted} 条并发，上限 ${before} -> ${target}`)
  }

  /**
   * 占一个槽。返回的函数负责释放，重复调用无副作用。
   * @param {string} host
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<() => void>}
   */
  async acquire(host, { signal } = {}) {
    const state = this.#stateOf(host)

    // 先等冷静期。冷静期内根本不该发请求，否则只是再吃一个 429。
    for (;;) {
      if (signal?.aborted) throw abortError()
      const wait = state.blockedUntil - this.now()
      if (wait <= 0) break
      await this.sleep(Math.min(wait, 1000), signal)
    }

    for (;;) {
      if (signal?.aborted) throw abortError()
      // 冷静期要在**每一轮**都重查，不只是进这个函数的那一次。
      // 排队等槽的期间，另一个请求可能刚吃了一个 429 并把 blockedUntil 推后；
      // 只查计数的话，槽一空出来就立刻发请求，等于无视 Retry-After
      // （2026-12-09 审查发现）。
      const cooldown = state.blockedUntil - this.now()
      if (cooldown > 0) {
        await this.sleep(Math.min(cooldown, 1000), signal)
        continue
      }
      // host 优先：排队者不占全局槽
      if (state.inUse < state.limit && this.globalInUse < this.globalLimit) {
        state.inUse += 1
        this.globalInUse += 1
        let released = false
        return () => {
          if (released) return
          released = true
          state.inUse -= 1
          this.globalInUse -= 1
          this.#notify()
        }
      }
      await this.#waitForSlot(signal)
    }
  }

  /** @param {AbortSignal} [signal] */
  #waitForSlot(signal) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        this.waiters.delete(onReleased)
        signal?.removeEventListener('abort', onAbort)
      }
      const onReleased = () => {
        cleanup()
        resolve()
      }
      const onAbort = () => {
        cleanup()
        reject(abortError())
      }
      this.waiters.add(onReleased)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  #notify() {
    // 每次释放把所有人叫醒，让它们自己重新判条件。槽少人多时这比精确唤醒简单，
    // 而且不会出现「该醒的没醒」。
    const all = [...this.waiters]
    this.waiters.clear()
    for (const resolve of all) resolve()
  }

  /**
   * 这条 host 回了一个 429。
   *
   * 折半而不是减一：8 条并发全被拒时，要能从 8 快速退到能用的档位。
   * 但同一次冷静期内只折一次 —— 一次开满会同时收到好几个 429，
   * 如果每个都折，8 会一路掉到 1，比真实上限还低。
   * @param {string} host
   * @param {number} [retryAfterMs] 服务器通过 Retry-After 说的等待时长
   */
  onLimited(host, retryAfterMs) {
    const state = this.#stateOf(host)
    const stamp = this.now()
    const cooling = state.blockedUntil > stamp
    // 退避从短开始、每次翻倍，最后封顶在 cooldownMs。
    //
    // 为什么要这样：镜像回 429 通常只是嫌并发多，不是「封你 30 秒」。一上来就罚
    // 30 秒，一个 6 秒的采样窗口会整个落在冷静期里，看起来像「引擎死了」——
    // 实测中科大镜像就是这个现象。2 秒起步，连续撞才拉长。
    const base = state.backoffMs > 0 ? Math.min(state.backoffMs * 2, this.options.cooldownMs) : Math.min(2_000, this.options.cooldownMs)
    state.backoffMs = base
    state.blockedUntil = Math.max(state.blockedUntil, stamp + (retryAfterMs ?? base))
    state.lastLimitedAt = stamp
    state.saw429 += 1
    if (cooling) return // 同一个冷静期内的后续 429 不再折半

    const before = state.limit
    state.limit = Math.max(1, Math.ceil(state.limit / 2))
    if (state.limit !== before) {
      this.log('warn', `${host}: 429，并发上限 ${before} -> ${state.limit}，退避 ${Math.round(base / 1000)}s`)
    }
  }

  /**
   * 这条 host 成功了一次。
   *
   * 只有在上次被限流之后过了 recoverAfterMs 才往回加一格 —— 冷静期一过就立刻加满，
   * 会变成「撞限流 → 退 → 加满 → 再撞」的循环。
   * @param {string} host
   */
  onOk(host) {
    const state = this.#stateOf(host)
    // 这一轮完全没撞 429：退避回到起点，下次真撞了还是从 2 秒开始。
    state.backoffMs = 0
    if (state.limit >= this.defaultLimit) return
    if (state.lastLimitedAt === 0) return
    if (this.now() - state.lastLimitedAt < this.options.recoverAfterMs) return
    state.limit += 1
    state.lastLimitedAt = this.now()
    this.log('info', `${host}: 并发上限恢复到 ${state.limit}`)
  }

  /** 给 download_status 看的快照。只列有状况的 host。 */
  snapshot() {
    const stamp = this.now()
    const out = []
    for (const [host, state] of this.hosts) {
      const interesting = state.limit !== this.defaultLimit || state.blockedUntil > stamp || state.inUse > 0
      if (!interesting) continue
      out.push({
        host,
        limit: state.limit,
        inUse: state.inUse,
        ...(state.blockedUntil > stamp ? { coolingForMs: state.blockedUntil - stamp } : {}),
        ...(state.saw429 > 0 ? { saw429: state.saw429 } : {}),
      })
    }
    return { globalInUse: this.globalInUse, globalLimit: this.globalLimit, hosts: out }
  }

  /** 测试与关停用。 */
  reset() {
    this.hosts.clear()
    this.globalInUse = 0
    this.#notify()
  }
}
