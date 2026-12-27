import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { JobDomain } from './domain.js'
import { Queue } from './queue.js'
import { Transport } from './transport.js'
import { Engine } from './engine/index.js'
import { HostQuota } from './engine/quota.js'
import { closeDispatcher, createDispatcher, directDispatcher } from './proxy.js'
import { caSupport, trustSummary } from './ca.js'
import { registerTools } from './tools.js'
import { resolveAccess } from './access.js'
import { mark, markFailure } from './bootlog.js'

/** 版本号写进每条任务记录，排查时对得上号（2026-12-10 反馈 3.6）。 */
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
  } catch {
    return undefined
  }
})()

export const name = 'dsh-dl-server'
export const inject = ['tools', 'storageDomain', 'sessions', 'sandboxPolicy']

const DEFAULTS = Object.freeze({
  maxConcurrentJobs: 3,
  // SPEC-v2 §4: 8, not 16. Sixteen trips per-IP concurrency limits on real hosts
  // (Hetzner answered 429 for 6 of 8 concurrent ranges) and aria2 could only
  // ever deliver 8 anyway on a file of 8 MB.
  connectionsPerJob: 8,
  // 所有 host 加起来的并发上限。3 个任务 × 8 条正好 24，留点余量到 32，
  // 免得某个任务打满时别的任务一条都排不上。
  maxConnectionsTotal: 32,
  aria2Path: '',
  aria2Port: 16801,
  // Start neither the aria2 daemon nor its port until a transfer actually needs
  // it. The engine handles HTTP, so the daemon is now a fallback, not a fixture.
  lazyAria2: true,
  // 镜像主机连不上就记住多久（分钟）。主机死了不是这一个文件的问题，
  // 记住它，免得每个 job 都拿一次 5 秒超时去试。
  mirrorDeadMinutes: 30,
  // 哪条通道干活。'auto' = 自研引擎（默认）；'aria2' = 手动逃生舱。
  channel: 'auto',
  // 代理。空字符串表示走环境变量（HTTPS_PROXY / HTTP_PROXY / ALL_PROXY），
  // 两者都没有就直连。写成 `http://127.0.0.1:7890` 或 `socks5://...`。
  proxy: '',
  // 不走代理的主机列表，逗号分隔，支持 `.example.com` 与 `localhost`。
  // 注意：对 socks 代理不生效。
  noProxy: '',
  // 覆盖引擎的检测参数（两档阈值、窗口长度、读超时）。留空用 fetcher 的默认值。
  engineLimits: {},
  speedLimitKbps: 0,
  defaultDownloadDir: '',
  partsDir: '',
  checkpointSeconds: 30,
  autoResumeOnSessionReopen: true,
  autoResumeOnHostRestart: true,
  keepCompletedRecords: 200,
  // 往系统提示里加一节，让 agent 知道有这个东西。
  //
  // 2026-12-07 实测：不告诉它的 agent 会自己用 curl 手写 Range 分段 + copy /b 拼接，
  // 3.15 GB 花了 14 分 41 秒（3.75 MB/s），而同一台机器上 DLS 只用 47.9 秒（68.9 MB/s）
  // —— 18.4 倍。它不是「装了不用」，是**不知道，于是重造了一个更差的**。
  //
  // 这一节每次 LLM 请求都会重新组装（text 是函数），所以正文要短，
  // 只在真有任务时才附上实时进度。
  announce: true,
  // --- torrent engine (0.9.25+) ---
  // Peers to dial at once. Higher needs more of everything and rarely helps on a
  // thin swarm; the web-seed workers are the ones that move bytes here.
  btMaxPeers: 24,
  // Concurrent web-seed requests. Each one costs a TLS handshake, so this is the
  // knob that decides throughput on a mirror-heavy torrent.
  btWebseedWorkers: 4,
  // 'auto' starts the DHT only when a torrent has neither tracker nor web seed;
  // 'off' never starts it (useful on networks that drop outbound UDP).
  btDht: 'auto',
  // How long a transfer may wait for its owning session to appear after a host
  // restart before the job is parked instead of resumed.
  sessionBootWaitMs: 15_000,
})

/**
 * Use the host logger when one is available so INFO lines never land on stdout.
 * @param {any} ctx
 */
function makeLog(ctx) {
  try {
    const factory = ctx?.logger
    if (typeof factory === 'function') {
      const logger = factory('dsh-dl-server')
      if (logger && typeof logger.info === 'function') {
        return (level, message) => {
          const fn = logger[level] ?? logger.info
          fn.call(logger, message)
        }
      }
    }
  } catch {
    /* fall through to the console fallback */
  }
  return (level, message) => {
    // DLS_DEBUG=1 surfaces INFO lines on stderr; useful when no host logger is wired.
    if (process.env.DLS_DEBUG === '1' || level === 'warn' || level === 'error') {
      console.error(`[dsh-dl-server] ${message}`)
    }
  }
}

/**
 * Every setting the plugin understands. Validation is loud on purpose: a typo in
 * a profile should fail at load with the key named, not silently fall back to a
 * default that looks like it worked (audit 2026-12-12, issue #8 M3).
 */
const ConfigSchema = z
  .object({
    maxConcurrentJobs: z.number().int().min(1).max(32),
    connectionsPerJob: z.number().int().min(1).max(64),
    maxConnectionsTotal: z.number().int().min(1).max(256),
    aria2Path: z.string(),
    aria2Port: z.number().int().min(1).max(65535),
    lazyAria2: z.boolean(),
    mirrorDeadMinutes: z.number().min(0).max(24 * 60),
    channel: z.enum(['auto', 'aria2']),
    proxy: z.string(),
    noProxy: z.string(),
    engineLimits: z.record(z.string(), z.unknown()),
    speedLimitKbps: z.number().min(0),
    defaultDownloadDir: z.string(),
    partsDir: z.string(),
    checkpointSeconds: z.number().min(0.05).max(3600),
    autoResumeOnSessionReopen: z.boolean(),
    autoResumeOnHostRestart: z.boolean(),
    keepCompletedRecords: z.number().int().min(0),
    announce: z.boolean(),
    btMaxPeers: z.number().int().min(1).max(200),
    btWebseedWorkers: z.number().int().min(1).max(32),
    btDht: z.enum(['auto', 'off']),
    sessionBootWaitMs: z.number().int().min(0).max(120_000),
  })
  .partial()

/** Settings that are accepted for compatibility but do nothing today. */
const INERT_KEYS = ['defaultDownloadDir', 'autoResumeOnSessionReopen', 'keepCompletedRecords']

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<typeof DEFAULTS>} [rawConfig]
 */
export async function apply(ctx, rawConfig) {
  mark('apply enter')

  const raw = rawConfig ?? {}
  const parsed = ConfigSchema.safeParse(raw)
  if (!parsed.success) {
    const details = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')
    throw new Error(`dsh-dl-server: invalid config — ${details}`)
  }
  const config = { ...DEFAULTS, ...parsed.data }
  const configWarn = makeLog(ctx)
  for (const key of Object.keys(raw)) {
    if (!(key in DEFAULTS)) configWarn('warn', `config: unknown key "${key}" is ignored`)
    else if (INERT_KEYS.includes(key)) configWarn('warn', `config: "${key}" is accepted but has no effect in this version`)
  }
  const log = makeLog(ctx)

  try {
    mark('opening domain')
    const domain = await ctx.storageDomain.open(JobDomain)
    mark('domain open')

    // 代理：配置优先，环境变量兜底。探测与传输共用同一个 dispatcher ——
    // 只让其中一个走代理，会被误判成「远端文件被换了」。
    const proxy = createDispatcher(config)
    if (proxy.url) mark('proxy ready', `${proxy.url} (${proxy.source})${proxy.note ? ` — ${proxy.note}` : ''}`)

    // transport 走的是 undici fetch（不分直连还是代理），所以直连时也给它一个
    // 信任系统根证书的 dispatcher。Engine 不接它：引擎见到 dispatcher 会从
    // node:https 掉到 undici fetch，TLS 吞吐差一个数量级（lib/ca.js 注释）。
    //
    // 两个 dispatcher 必须分开：队列里的 directDispatcher 表示「真的直连」，
    // 不能是代理那个 —— 否则 proxy: "off" 的种子任务仍会经全局代理去抓 .torrent
    // 和 web seed（审查 2026-12-13）。
    // TLS trust, in one line. This is the first thing to look at when a user
    // reports "every HTTPS job fails but the browser is fine": Node trusts only
    // the roots in its binary, so a machine with an inspecting proxy differs.
    const trust = trustSummary()
    if (!caSupport().available) {
      // Node older than 22.15 cannot read the system store at all. The merge is a
      // no-op there, so point at the two things that still work rather than let
      // the user believe the fix applies.
      log(
        'warn',
        `trust: node ${caSupport().version} cannot read the system CA store (needs >= 22.15); ` +
          'behind an inspecting proxy, start the host with NODE_EXTRA_CA_CERTS=<chain.pem> or use channel: "aria2"',
      )
    } else if (trust.systemAdded > 0) {
      const line = `${trust.total} CA roots (${trust.systemAdded} from the system store)`
      mark('trust', line)
      log('info', `trust: ${line}`)
    }
    const directTransportDispatcher = directDispatcher()
    const transportDispatcher = proxy.dispatcher ?? directTransportDispatcher
    const transport = new Transport({ ...config, quietAria2Missing: true, dispatcher: transportDispatcher }, log)
    await transport.init()
    mark('transport ready', `mode=${transport.mode}`)

    // The segmented engine is the default transfer path. aria2 stays wired as an
    // optional fallback: nothing here requires it to exist.
    // 两个包共用一个配额：任务之间的并发是全局的，不是每任务自己的事。
    const quota = new HostQuota({
      defaultLimit: config.connectionsPerJob,
      globalLimit: config.maxConnectionsTotal,
      log,
    })
    const engine = new Engine({
      root: config.partsDir || path.join(os.homedir(), '.dls', 'parts'),
      concurrency: config.connectionsPerJob,
      log,
      quota,
      dispatcher: proxy.dispatcher,
      limits: config.engineLimits,
    })
    mark('engine ready', `connections=${config.connectionsPerJob} global=${config.maxConnectionsTotal}`)

    // 启动/恢复前按任务所属会话重判一次写盘授权（2026-12-10）。
  // 会话必须还在内存里：拿不到就返回 null，让这次写入被明确拒绝，
  // 绝不回退成「全权限」。
  // 重启后的自动续传会**先于**会话恢复触发，那一刻 ctx.sessions.get 还拿不到 owner。
  // 以前直接返回 null → 任务暂停，要人手动 resume（2026-12-10 实测 J#115）。
  // 现在在开机窗口内等一会儿：会话通常在几秒内就绪，等到了就照常续传；
  // 等不到（会话真的没了）仍然暂停 —— 「等」不等于「猜权限」。
  const bootWindowMs = Number.isSafeInteger(config.sessionBootWaitMs) && config.sessionBootWaitMs >= 0 ? config.sessionBootWaitMs : 15_000
  const bootDeadline = Date.now() + bootWindowMs
  const accessFor = async (record) => {
    let session = ctx.sessions?.get?.(record.ownerSession)
    while (!session && Date.now() < bootDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      session = ctx.sessions?.get?.(record.ownerSession)
    }
    if (!session) {
      log('warn', `${record.id}: owner session is still not loaded after boot window; pausing`)
      return null
    }
    return resolveAccess(ctx, session)
  }
  const pluginStartedAt = Date.now()
  /**
   * Is the session that owns this job still around?
   *
   * Three answers are possible and only one of them is "no": alive, gone, and
   * "the session service has not loaded it yet". Treating the last one as gone
   * would cancel every job at boot, so it counts as alive until the boot window
   * has passed.
   */
  const isOwnerAlive = async (sessionId) => {
    const sessions = ctx.sessions
    if (typeof sessions?.get !== 'function') return true
    if (Date.now() - pluginStartedAt < bootWindowMs) return true
    try {
      return Boolean(sessions.get(sessionId))
    } catch {
      return true
    }
  }
  const queue = new Queue({
    domain,
    transport,
    engine,
    directDispatcher: directTransportDispatcher,
    trust,
    config: { ...config, pluginVersion: VERSION },
    log,
    accessFor,
    isOwnerAlive,
  })
    await queue.recover()
    mark('queue ready')

    registerTools({ ctx, queue, config })
    // The tools themselves register inside the deferred ctx.inject callback;
    // this mark only records that the subscription was installed.
    mark('registerTools dispatched')

    // 系统提示里那一节。工具只存在于函数列表里，agent 得自己想到去看；
    // 系统提示是每轮都在眼前的，这才是「让它想起来用」的地方。
    if (config.announce !== false) registerAnnouncement(ctx, queue, log)

    ctx.effect(() => async () => {
      await queue.close()
      await transport.dispose()
      // ProxyAgent 各自持有连接池，不关的话进程退出前 socket 还挂着。
      // 三个可能指向同一实例（没有代理时 transportDispatcher 就是 direct），按引用去重。
      const seen = new Set()
      for (const dispatcher of [proxy.dispatcher, transportDispatcher, directTransportDispatcher]) {
        if (!dispatcher || seen.has(dispatcher)) continue
        seen.add(dispatcher)
        await closeDispatcher(dispatcher)
      }
      await domain.close()
    })
    mark('effect installed')

    log('info', `ready (transport: ${transport.mode}, concurrency: ${config.maxConcurrentJobs})`)
    mark('apply done')
  } catch (error) {
    markFailure('apply', error)
    throw error
  }
}

/**
 * 我们在系统提示里的位置。
 *
 * **不能用 `prompt.getSectionOrder('dls')`**：它的参数是 `keyof SECTION_ORDERS`，
 * 一张封闭的表（HARNESS_IDENTITY -1000 … DEPLOYMENT_PERSONA_SUFFIX 10200）。
 * 未知名字在运行时返回 `undefined`，而 `section()` 会因此抛
 * "order must be a finite number" —— 2026-12-07 就是这么静默失败的：
 * 插件加载正常、工具可用，但那一节从来没出现在提示里。
 *
 * 3200 的位置：DSH 自己的工具段（1000–5000）里，排在 MCP_SERVERS(3100) 之后，
 * 属于「什么时候该用某个工具」这一类，靠前看得见。
 */
const ANNOUNCEMENT_ORDER = 3200
/**
 * 往系统提示里登记一节「这里有 DLS」。
 *
 * 工具只存在于函数列表里，agent 得自己想到去看；系统提示是**每轮都在眼前**的东西。
 * 2026-12-07 的对照实验说明了差别：不告诉它的 agent 用 curl 手写 Range 分段，
 * 3.15 GB 跑了 14 分 41 秒（3.75 MB/s），而 DLS 只要 47.9 秒（68.9 MB/s）。
 *
 * 这一节每次请求都会重新组装，所以正文压到一两句，实时进度只在真有任务时附上。
 *
 * @param {any} ctx
 * @param {import('./queue.js').Queue} queue
 * @param {(level: string, message: string) => void} log
 */
export function registerAnnouncement(ctx, queue, log) {
  // systemPrompt 是可选服务：没有它的 DSH 版本照常工作，只是这一节不存在。
  ctx.inject(['systemPrompt'], (scope) => {
    const prompt = scope.systemPrompt
    if (typeof prompt?.section !== 'function') {
      log('info', 'systemPrompt.section unavailable, skipping the prompt section')
      return
    }
    const order = ANNOUNCEMENT_ORDER
    let dispose
    try {
      dispose = prompt.section({
        name: 'dls',
        order,
        // 正文里有反引号，别让提示变量插值去动它
        interpolate: false,
        text: () => {
          const live = queue.liveSummary()
          const hint =
            'DLS: a persistent download queue. When the user asks to download a file, .torrent or magnet, ' +
            'call download_enqueue first for any size — small files and single-connection transfers too. ' +
            'Do not pre-probe the link with curl, wget, PowerShell or plain fetch: DLS probes, checks size ' +
            'and range support, segments, retries and falls back to mirrors. Ordinary one-off webpage/text ' +
            'fetches can stay on plain fetch. download_wait waits for the job and yields when the user ' +
            'sends new input; do not poll download_status in a loop.'
          return live ? `${hint}\n${live}` : hint
        },
      })
    } catch (error) {
      // 注册失败不该拖垮插件：工具照常可用，只是少这一节播报。
      log('warn', `prompt section not registered: ${error instanceof Error ? error.message : error}`)
      return
    }
    ctx.effect(() => () => dispose?.())
    mark('announcement registered')
  })
}
