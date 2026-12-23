/**
 * Part store — 字节放哪，以及为什么「文件长度」是唯一可信的进度。
 *
 * 每个 job 一个目录：
 *
 *   <root>/<jobKey>/
 *     layout.json        { layout, totalBytes, count }   原子写（.tmp → rename）
 *     0000.part 0001.part …                             每段一个文件
 *     <dest>.merging                                    收尾拼接时的临时名
 *
 * 恢复时只信两样：layout.json 里的签名，和每个 part 文件的真实长度。
 * 账本（SegmentSet）在这一层永远是**被覆盖**的一方，不是被相信的一方 ——
 * 这是「不静默损坏」那条底线的地基。
 *
 * 为什么是 part 文件而不是预分配单文件（见 SPEC-v2 §4）：
 *   part 的长度是唯一不可伪造的完成判据。预分配之后 stat.size 恒等于总长，
 *   完成判据就变成了恒真（ollamadou 的实现就是这么坏掉的）。
 */

import { createReadStream, createWriteStream } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'

const LAYOUT_FILE = 'layout.json'

/** @param {number} index */
function partName(index) {
  return `${String(index).padStart(4, '0')}.part`
}

export class PartStore {
  /**
   * @param {string} root   job 目录的父目录
   * @param {string} jobKey 目录安全的键（不是 `J#1042`，那个带 #）
   */
  constructor(root, jobKey) {
    if (!root) throw new Error('root is required')
    if (!/^[A-Za-z0-9_-]+$/.test(jobKey ?? '')) {
      throw new Error(`jobKey must be path-safe, got ${jobKey}`)
    }
    this.root = path.resolve(root)
    this.jobKey = jobKey
    this.dir = path.join(this.root, jobKey)
  }

  /** @param {number} index */
  partPath(index) {
    return path.join(this.dir, partName(index))
  }

  get layoutPath() {
    return path.join(this.dir, LAYOUT_FILE)
  }

  /** 建目录并原子写入布局。签名变了不在这里判断 —— 那由调用方决定要不要作废。 */
  async prepare({ layout, totalBytes, count }) {
    await fs.mkdir(this.dir, { recursive: true })
    await this.#writeLayout({ layout, totalBytes, count })
  }

  /** @returns {Promise<{ layout: string, totalBytes: number, count: number } | undefined>} */
  async loadLayout() {
    try {
      const parsed = JSON.parse(await fs.readFile(this.layoutPath, 'utf8'))
      if (typeof parsed?.layout !== 'string') return undefined
      return parsed
    } catch {
      // 读不到或不合法都算「没有布局」：调用方会重建，并把旧 part 当垃圾
      return undefined
    }
  }

  /**
   * 每个 part 的磁盘长度。缺失算 0。
   * 不在这里判「是不是垃圾」—— 只如实报告，让 SegmentSet 去判（它还知道段长）。
   * @param {number} count
   * @returns {Promise<number[]>}
   */
  async lengths(count) {
    const out = new Array(count).fill(0)
    for (let index = 0; index < count; index += 1) {
      out[index] = await this.size(index)
    }
    return out
  }

  /** @param {number} index */
  async size(index) {
    try {
      const info = await fs.stat(this.partPath(index))
      return info.isFile() ? info.size : 0
    } catch {
      return 0
    }
  }

  /**
   * 以追加方式打开某段。**打开前核对当前长度等于调用方以为的偏移** ——
   * 不等就拒绝，因为那意味着簿记和磁盘已经分叉，继续写会产出位置错乱的文件。
   * @param {number} index
   * @param {number} expectOffset 调用方以为的已写字节数
   * @param {number} limit        该段总长，超过即拒绝
   */
  async openAppend(index, expectOffset, limit) {
    const actual = await this.size(index)
    if (actual !== expectOffset) {
      throw new Error(
        `part ${index}: on disk ${actual} bytes but expected ${expectOffset} — bookkeeping and disk diverged`,
      )
    }
    if (actual > limit) throw new Error(`part ${index}: ${actual} already exceeds segment length ${limit}`)

    await fs.mkdir(this.dir, { recursive: true })
    const stream = createWriteStream(this.partPath(index), { flags: 'a' })
    let written = actual
    let closed = false
    // 常驻 error 监听。写流是 EventEmitter：没有监听者的 'error' 会直接抛到
    // process 上，把整个进程带走。open 是异步的（磁盘、网络盘、杀软都可能失败），
    // 而那时候 pipeline 还没接上 —— 2026-12-09 审查发现这个空窗期。
    // 收下错误，交给 consume / close / 调用方决定怎么处置。
    let streamError = null
    const onStreamError = (error) => {
      streamError ??= error
    }
    stream.on('error', onStreamError)

    // 打开是异步的。打开失败时流已被销毁，write() 会返回 false 而 'drain'
    // 永远不会来（上一次审查漏掉的那条挂死路径，#7 H10）。等到真正打开
    // 成功（或凭错误拒绝）再交出去。
    await new Promise((resolve, reject) => {
      const onOpen = () => {
        stream.off('open', onOpen)
        stream.off('error', onError)
        resolve()
      }
      const onError = (error) => {
        stream.off('open', onOpen)
        stream.off('error', onError)
        reject(streamError ?? error)
      }
      stream.once('open', onOpen)
      stream.once('error', onError)
    })

    return {
      stream,
      get bytes() {
        return written
      },
      /**
       * 追加一块。背压要等，但等的同时也要认「已经出错 / 已关闭」——
       * 对一条失败的流等 'drain' 等于永久挂死（#7 H10）。
       * @param {Uint8Array | Buffer} chunk
       */
      async write(chunk) {
        if (streamError) throw streamError
        if (stream.destroyed) throw new Error(`part ${index}: write stream closed`)
        if (stream.write(chunk)) return
        await new Promise((resolve, reject) => {
          const cleanup = () => {
            stream.off('drain', onDrain)
            stream.off('error', onError)
            stream.off('close', onClose)
          }
          const onDrain = () => {
            cleanup()
            resolve()
          }
          const onError = (error) => {
            cleanup()
            reject(streamError ?? error)
          }
          const onClose = () => {
            cleanup()
            reject(streamError ?? new Error(`part ${index}: write stream closed`))
          }
          stream.once('drain', onDrain)
          stream.once('error', onError)
          stream.once('close', onClose)
        })
      },
      /**
       * 把一条 Readable 灌进来。超过 limit 立刻中止 —— 不静默截断。
       * @param {AsyncIterable<Buffer> | import('node:stream').Readable} readable
       */
      async consume(readable) {
        async function* guard(source) {
          for await (const chunk of source) {
            if (written + chunk.length > limit) {
              throw new Error(`part ${index}: would overshoot ${limit} bytes`)
            }
            written += chunk.length
            yield chunk
          }
        }
        await pipeline(readable, guard, stream)
        closed = true
        if (streamError) throw streamError
        return written
      },
      async close() {
        if (closed) {
          stream.off('error', onStreamError)
          if (streamError) throw streamError
          return written
        }
        try {
          await new Promise((resolve, reject) => {
            stream.end((error) => (error ? reject(error) : resolve()))
          })
        } finally {
          stream.off('error', onStreamError)
        }
        closed = true
        if (streamError) throw streamError
        return written
      },
    }
  }

  /**
   * 顺序拼接成成品。写到 `<dest>.merging` 再 rename —— 最终路径永不见半成品。
   * 缺段直接拒绝：拼一个残缺的文件比失败更糟。
   * @param {string} destPath
   * @param {{ index: number, length: number }[]} plan
   * @param {(done: number, total: number) => void} [onProgress]
   */
  async merge(destPath, plan, onProgress) {
    // Stage inside this job's own directory, not next to the destination: a
    // destination of `a.bin` and another job's destination of `a.bin.merging`
    // used to be the same path, and one job could truncate the other's output.
    const staged = path.join(this.dir, 'merging.bin')
    await fs.mkdir(path.dirname(destPath), { recursive: true })

    const total = plan.reduce((sum, segment) => sum + segment.length, 0)

    // 先全部核对，一个字节都不写 —— 发现缺段就不该留下任何中间产物
    for (const segment of plan) {
      const actual = await this.size(segment.index)
      if (actual !== segment.length) {
        throw new Error(
          `part ${segment.index}: ${actual} bytes on disk, expected ${segment.length} — refusing to merge a partial file`,
        )
      }
    }

    const sink = createWriteStream(staged, { flags: 'w' })
    /** 写流的错误只可能发生一次，统一记下来，避免每次 write 都挂监听。 */
    let sinkError
    sink.on('error', (error) => {
      sinkError = error
    })

    const writeChunk = (chunk) =>
      new Promise((resolve, reject) => {
        if (sinkError) {
          reject(sinkError)
          return
        }
        if (sink.write(chunk)) {
          resolve()
          return
        }
        const cleanup = () => {
          sink.off('drain', onDrain)
          sink.off('error', onError)
        }
        const onDrain = () => {
          cleanup()
          resolve()
        }
        const onError = (error) => {
          cleanup()
          reject(error)
        }
        sink.once('drain', onDrain)
        sink.once('error', onError)
      })

    let done = 0
    let lastTick = 0
    try {
      for (const segment of plan) {
        for await (const chunk of createReadStream(this.partPath(segment.index))) {
          await writeChunk(chunk)
          done += chunk.length
          const now = Date.now()
          if (now - lastTick > 300) {
            lastTick = now
            onProgress?.(done, total)
          }
        }
      }
      await new Promise((resolve, reject) => sink.end((error) => (error ? reject(error) : resolve())))
    } catch (error) {
      sink.destroy()
      await fs.rm(staged, { force: true }).catch(() => {})
      throw error
    }

    onProgress?.(total, total)
    // 拼好了，但**先不发布**。调用方可能还要校验摘要 —— 以前这里直接 rename，
    // 于是「不符的成品」已经躺在最终路径上了，事后检查只能补救性地删（2026-12-09）。
    // 现在返回暂存路径，由调用方 publish()。
    return { total, staged }
  }

  /**
   * 把校验过的暂存文件发布到最终路径。唯一一次 rename。
   * @param {string} staged
   * @param {string} destPath
   */
  async publish(staged, destPath) {
    try {
      await fs.rename(staged, destPath)
    } catch (error) {
      // The staging file now lives in the job directory, which is not guaranteed
      // to be on the same filesystem as the destination. Copy, then drop it.
      if (error.code !== 'EXDEV') throw error
      await fs.copyFile(staged, destPath)
      await fs.rm(staged, { force: true })
    }
  }

  /** 删掉整个 job 目录。取消和「布局作废」都走这里。 */
  async discard() {
    await fs.rm(this.dir, { recursive: true, force: true })
  }

  /**
   * 只清 part，保留 layout。删目录里所有 `.part`，不按段数循环 ——
   * 段数变少时旧的多余文件也必须走，否则会变成永远不被读到的垃圾。
   */
  async discardParts() {
    let names = []
    try {
      names = await fs.readdir(this.dir)
    } catch {
      return 0
    }
    let removed = 0
    for (const name of names) {
      if (!name.endsWith('.part')) continue
      await fs.rm(path.join(this.dir, name), { force: true }).catch(() => {})
      removed += 1
    }
    return removed
  }

  /** 原子写：先写 .tmp 再 rename，绝不留下半个 JSON。 */
  async #writeLayout(value) {
    const tmp = `${this.layoutPath}.tmp`
    await fs.writeFile(tmp, JSON.stringify(value), 'utf8')
    await fs.rename(tmp, this.layoutPath)
  }
}
