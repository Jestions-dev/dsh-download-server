/**
 * Segment model — 进度不是字节数，是「切法 + 每段下了多少」。
 *
 * v1 用 `bytesCheckpoint: number` 记进度，隐含假设「已下载的数据永远是文件开头的一段」。
 * 那个假设是两处硬伤的来源：通道切换后 offset 落到 NULL（产出缺头文件），
 * 校验失败后从满额检查点发 `Range: bytes=<total>-`（416 死锁）。
 *
 * 这里的进度是 `{ layout, parts[] }`：
 *   layout  切法的签名。总长或段数一变，旧 part 全部作废
 *   parts   每段已下字节数
 *
 * **事实来源是 part 文件自己的长度，不是这个对象。** 这个对象只是随 job 走的簿记，
 * 恢复时必须以磁盘上的真实长度为准重建（见 store.js）。这条是三条底线里
 * 「不静默损坏」的地基 —— 账本会撒谎，文件不会。
 */

/** 布局格式版本。改切段语义时必须升，让旧 part 全部作废。 */
export const LAYOUT_VERSION = 1

/**
 * 切法签名。任何一项变化都意味着磁盘上的 part 属于另一种切法，必须丢弃。
 * 用一个字符串而不是逐项比对：便宜，且没有「漏比一项」的可能。
 * @param {number} totalBytes
 * @param {number} count
 */
export function layoutSignature(totalBytes, count) {
  return `v${LAYOUT_VERSION}:${totalBytes}:${count}`
}

/**
 * 均分切段，最后一格吃掉余数。
 * 均分不是最优（够不到「把慢的那段劈开」），但它是可预测的 —— 同样的
 * (total, count) 永远得到同样的边界，这是断点续传能成立的前提。
 * @param {number} totalBytes
 * @param {number} count
 * @returns {{ index: number, start: number, end: number, length: number }[]}
 */
export function planSegments(totalBytes, count) {
  requirePositiveInt(totalBytes, 'totalBytes')
  requirePositiveInt(count, 'count')
  if (count > totalBytes) throw new RangeError(`count ${count} exceeds totalBytes ${totalBytes}`)

  const out = []
  for (let index = 0; index < count; index += 1) {
    const start = Math.floor((totalBytes * index) / count)
    const end = index === count - 1 ? totalBytes - 1 : Math.floor((totalBytes * (index + 1)) / count) - 1
    out.push({ index, start, end, length: end - start + 1 })
  }
  return out
}

/** @param {number} value @param {string} name */
function requirePositiveInt(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer, got ${value}`)
  }
}

export class SegmentSet {
  /**
   * @param {number} totalBytes
   * @param {number} count
   * @param {number[]} parts  每段已下字节数，长度必须等于 count
   */
  constructor(totalBytes, count, parts) {
    requirePositiveInt(totalBytes, 'totalBytes')
    requirePositiveInt(count, 'count')
    if (parts.length !== count) throw new RangeError(`parts length ${parts.length} != count ${count}`)

    this.totalBytes = totalBytes
    this.count = count
    this.layout = layoutSignature(totalBytes, count)
    this.plan = planSegments(totalBytes, count)
    this.parts = parts.slice()

    for (let i = 0; i < count; i += 1) {
      const length = this.plan[i].length
      const have = this.parts[i]
      if (!Number.isSafeInteger(have) || have < 0) throw new RangeError(`parts[${i}] invalid: ${have}`)
      // 某段声称下了比自己还多的字节 —— 布局或数据有问题，宁可当坏记录重建
      if (have > length) throw new RangeError(`parts[${i}]=${have} exceeds segment length ${length}`)
    }
  }

  /** @param {number} totalBytes @param {number} count */
  static create(totalBytes, count) {
    return new SegmentSet(totalBytes, count, new Array(count).fill(0))
  }

  /**
   * 从持久化记录恢复。布局不符或数据非法时返回 `reset: true` 和一个全新的空集合 ——
   * 调用方应当删除整份 part 目录。绝不「尽量复用」，那是静默损坏的入口。
   *
   * **注意 record 是两份东西合成的**：
   *   `layout` / `totalBytes` / `count` 来自 part 目录里的 layout.json（磁盘侧）
   *   `parts`                          来自 job 记录（会话侧）
   * 只传 layout.json 是不够的，parts 会缺失 → 整份作废。这是有意的：
   * 拿不到进度记录时，重下比猜安全。
   *
   * @param {{ layout?: string, totalBytes?: number, count?: number, parts?: number[] }} record
   * @param {number} [fallbackCount] 记录不可信时用的段数
   * @param {number} [fallbackTotal] 记录不可信时用的总长
   * @returns {{ set: SegmentSet, reset: boolean, reason?: string }}
   */
  static restore(record, fallbackCount, fallbackTotal) {
    const total = record?.totalBytes
    const count = record?.count
    try {
      const set = new SegmentSet(total, count, record?.parts ?? [])
      if (set.layout !== record?.layout) {
        return { set: SegmentSet.create(fallbackTotal ?? total, fallbackCount ?? count), reset: true, reason: 'layout mismatch' }
      }
      return { set, reset: false }
    } catch (error) {
      if (!fallbackTotal || !fallbackCount) throw error
      return {
        set: SegmentSet.create(fallbackTotal, fallbackCount),
        reset: true,
        reason: `record unusable: ${error.message}`,
      }
    }
  }

  /** 落库用的纯数据。 */
  toRecord() {
    return { layout: this.layout, totalBytes: this.totalBytes, count: this.count, parts: this.parts.slice() }
  }

  get doneBytes() {
    return this.parts.reduce((sum, value) => sum + value, 0)
  }

  get complete() {
    return this.parts.every((value, index) => value === this.plan[index].length)
  }

  /** 还没下完的段数。 */
  get remaining() {
    return this.parts.reduce((n, value, index) => n + (value < this.plan[index].length ? 1 : 0), 0)
  }

  /**
   * 下一段该从哪继续。返回的是**该段的剩余区间**，不是整段 —— 断点续传就体现在这里。
   * @returns {{ index: number, start: number, end: number, remaining: number } | undefined}
   */
  next() {
    for (let index = 0; index < this.count; index += 1) {
      const segment = this.plan[index]
      const have = this.parts[index]
      if (have >= segment.length) continue
      return {
        index,
        start: segment.start + have,
        end: segment.end,
        remaining: segment.length - have,
      }
    }
    return undefined
  }

  /**
   * 记下某段又收到了多少字节。越界一律拒绝：宁可让传输层报错，
   * 也不让簿记悄悄超过真实段长（那会让 `complete` 说谎）。
   * @param {number} index
   * @param {number} bytes
   */
  advance(index, bytes) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.count) {
      throw new RangeError(`segment index out of range: ${index}`)
    }
    if (!Number.isSafeInteger(bytes) || bytes <= 0) {
      throw new RangeError(`bytes must be a positive safe integer, got ${bytes}`)
    }
    const length = this.plan[index].length
    const next = this.parts[index] + bytes
    if (next > length) {
      throw new RangeError(`segment ${index} would overshoot: ${next} > ${length}`)
    }
    this.parts[index] = next
  }

  /** 直接把某段标记为完成（用于收尾校验：part 文件长度已等于段长时）。 */
  finish(index) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= this.count) {
      throw new RangeError(`segment index out of range: ${index}`)
    }
    this.parts[index] = this.plan[index].length
  }

  /**
   * 用磁盘上的真实 part 长度覆盖簿记。**恢复时唯一应当走的路。**
   * 长度比段长还大说明 part 是别的资源的垃圾，按 0 处理（调用方应删除该文件）。
   * @param {number[]} lengths
   * @returns {number[]} 被判定为垃圾的段索引
   */
  adoptDiskLengths(lengths) {
    if (lengths.length !== this.count) throw new RangeError(`lengths length ${lengths.length} != count ${this.count}`)
    const junk = []
    for (let index = 0; index < this.count; index += 1) {
      const length = this.plan[index].length
      const onDisk = lengths[index]
      if (!Number.isSafeInteger(onDisk) || onDisk < 0 || onDisk > length) {
        junk.push(index)
        this.parts[index] = 0
      } else {
        this.parts[index] = onDisk
      }
    }
    return junk
  }
}
