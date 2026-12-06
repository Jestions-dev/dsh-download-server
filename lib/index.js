import os from 'node:os'
import path from 'node:path'
import { JobDomain } from './domain.js'
import { Queue } from './queue.js'
import { Transport } from './transport.js'
import { Engine } from './engine/index.js'
import { HostQuota } from './engine/quota.js'
import { closeDispatcher, createDispatcher } from './proxy.js'
import { registerTools } from './tools.js'
import { mark, markFailure } from './bootlog.js'

export const name = 'dsh-dl-server'
export const inject = ['tools', 'storageDomain']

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
  proxy: '',
  defaultDownloadDir: '',
  partsDir: '',
  checkpointSeconds: 30,
  autoResumeOnSessionReopen: true,
  autoResumeOnHostRestart: true,
  keepCompletedRecords: 200,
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
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {Partial<typeof DEFAULTS>} [rawConfig]
 */
export async function apply(ctx, rawConfig) {
  mark('apply enter')

  const config = { ...DEFAULTS, ...(rawConfig ?? {}) }
  const log = makeLog(ctx)

  try {
    mark('opening domain')
    const domain = await ctx.storageDomain.open(JobDomain)
    mark('domain open')

    // 代理：配置优先，环境变量兜底。探测与传输共用同一个 dispatcher ——
    // 只让其中一个走代理，会被误判成「远端文件被换了」。
    const proxy = createDispatcher(config)
    if (proxy.url) mark('proxy ready', `${proxy.url} (${proxy.source})${proxy.note ? ` — ${proxy.note}` : ''}`)

    const transport = new Transport({ ...config, quietAria2Missing: true, dispatcher: proxy.dispatcher }, log)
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

    const queue = new Queue({ domain, transport, engine, config, log })
    await queue.recover()
    mark('queue ready')

    registerTools({ ctx, queue, config })
    // The tools themselves register inside the deferred ctx.inject callback;
    // this mark only records that the subscription was installed.
    mark('registerTools dispatched')

    ctx.effect(() => async () => {
      await queue.close()
      await transport.dispose()
      // ProxyAgent 各自持有连接池，不关的话进程退出前 socket 还挂着
      await closeDispatcher(proxy.dispatcher)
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
