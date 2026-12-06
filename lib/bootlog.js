import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/**
 * 启动轨迹。默认**不写**，只有显式打开才写。
 *
 * 它是 v1 排查「插件挂不上、服务全 pending」时加的：那时插件在宿主里静默失败，
 * 没有轨迹就只能猜。那个问题早修好了（storage-domain 从 dependencies 挪到
 * peerDependencies），但这段代码一直无条件地每次启动都往用户临时目录扔一个文件。
 *
 * 打开方式（在宿主进程的环境里，然后重启 DSH）：
 *
 *     Windows   setx DSH_DL_BOOTLOG 1        （新开终端才生效）
 *     macOS/Linux   export DSH_DL_BOOTLOG=1
 *
 * 打开后文件是 `<tmpdir>/dls-boot.log`，每次启动覆盖重写，始终描述最近一次启动。
 * 支持报告就是「把 %TEMP%/dls-boot.log 发我」。
 *
 * 注意：这个开关是**运行时**判断的，静态扫描器看不到它 —— 在这个文件里它仍然
 * 会看到 fs.writeFileSync / fs.appendFileSync 两处。
 */
export const BOOT_LOG = path.join(os.tmpdir(), 'dls-boot.log')

/** 每次调用现读环境变量：测试要能开关它，而且没有热路径成本。 */
function enabled() {
  return /^(1|true|yes|on)$/i.test((process.env.DSH_DL_BOOTLOG ?? '').trim())
}

let started = false

/** @param {string} step @param {string} [detail] */
export function mark(step, detail) {
  if (!enabled()) return
  try {
    if (!started) {
      fs.writeFileSync(BOOT_LOG, `dsh-dl-server boot trace\n`)
      started = true
    }
    const line = `${new Date().toISOString()}  ${step}${detail ? `  ${detail}` : ''}`
    fs.appendFileSync(BOOT_LOG, `${line}\n`)
  } catch {
    /* tracing must never break the plugin */
  }
}

/** @param {string} step @param {unknown} error */
export function markFailure(step, error) {
  if (!enabled()) return
  const stack = error instanceof Error ? (error.stack ?? error.message) : String(error)
  mark(`FAILED at ${step}`, stack.split('\n').slice(0, 6).join(' | '))
}
