import os from 'node:os'
import path from 'node:path'
import { JobDomain } from './domain.js'
import { Queue } from './queue.js'
import { Transport } from './transport.js'
import { Engine } from './engine/index.js'
import { HostQuota } from './engine/quota.js'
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

    const transport = new Transport({ ...config, quietAria2Missing: true }, log)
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
