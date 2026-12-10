// 跨任务接管分片的判定（2026-12-10 设计评审的结论）。
//
// 场景：一个 758 MB 的下载在 98.7% 处被中断，任务 failed，749 MB 分片留在盘上。
// 同一个 dest 重新入队时，希望能接着下，而不是从零再来一遍。
//
// 但「同一个 dest」不等于「同一个文件」：同长度的另一份内容、被换过版本的源、
// 磁盘上被改坏的 part —— 长度和 ETag 都拦不住。所以采用最保守的一条：
//
//   **新任务必须带可信 sha256，否则不接管。**
//
// 摘要不参与「能不能接管」的判断力（它证明不了旧字节对不对），
// 它的作用是兜底：接管后照常走「发布前校验」，不对就整份作废。
// 没有它，接管失败时会静默交付混合内容 —— 那是这个项目的第一条红线。
//
// 这个文件只做判断，不碰磁盘；搬目录在 queue.#adoptParts 里。

/** @typedef {{ id: string, state: string, urls: string[], destPath: string, expectSha256?: string, validator?: { total?: number, etag?: string, lastModified?: string }, progress?: { parts: number[] }, partsRetainedUntil?: number, partsAdoptedBy?: string }} JobLike */

const isTerminalFailure = (job) => job.state === 'failed'

/**
 * 旧任务的分片能否交给新任务？返回 { ok, reason }。
 *
 * @param {JobLike} next 新入队的任务
 * @param {JobLike} previous 候选旧任务
 * @param {{ now: number, dirExists: boolean }} context
 */
export function canAdoptParts(next, previous, context) {
  const deny = (reason) => ({ ok: false, reason })

  if (!next.expectSha256) return deny('no digest on the new job: adoption cannot guarantee the result')
  if (!isTerminalFailure(previous)) return deny(`previous job is ${previous.state}, not a finished failure`)
  if (previous.partsAdoptedBy) return deny(`parts already adopted by ${previous.partsAdoptedBy}`)
  if (previous.partsRetainedUntil !== undefined && previous.partsRetainedUntil < context.now) {
    return deny('retention window expired')
  }
  if (!context.dirExists) return deny('no parts directory on disk')

  const parts = previous.progress?.parts
  if (!Array.isArray(parts) || parts.length === 0) return deny('previous job has no per-segment progress')
  if (!parts.some((bytes) => bytes > 0)) return deny('previous job wrote no bytes')

  const previousTotal = previous.validator?.total
  if (!Number.isSafeInteger(previousTotal) || previousTotal <= 0) return deny('previous total is unknown')
  if (Number.isSafeInteger(next.bytesTotal) && next.bytesTotal > 0 && next.bytesTotal !== previousTotal) {
    return deny(`total differs: previous ${previousTotal}, new ${next.bytesTotal}`)
  }

  // 切段数不同 → 段边界错位，不重切，拒绝（评审明确：本版不做重切分）
  const nextCount = Number.isSafeInteger(next.connections) && next.connections > 0 ? next.connections : parts.length
  if (nextCount !== parts.length) {
    return deny(`segment count differs: previous ${parts.length}, new ${nextCount}`)
  }

  // 同一份内容的两条路径：URL 有交集，或者双方声明的摘要相同
  const sharedUrl = (next.urls ?? []).some((url) => (previous.urls ?? []).includes(url))
  const sameDigest =
    Boolean(previous.expectSha256) &&
    String(previous.expectSha256).toLowerCase() === String(next.expectSha256).toLowerCase()
  if (!sharedUrl && !sameDigest) return deny('neither a shared URL nor an identical digest')

  if (previous.expectSha256 && !sameDigest) return deny('previous digest differs from the new one')

  // 两边都报了校验头且不一致 → 远端明确换过版本
  const a = previous.validator ?? {}
  const b = next.validator ?? {}
  if (a.etag && b.etag && a.etag !== b.etag) return deny(`etag differs: ${a.etag} vs ${b.etag}`)
  if (a.lastModified && b.lastModified && a.lastModified !== b.lastModified) {
    return deny(`last-modified differs: ${a.lastModified} vs ${b.lastModified}`)
  }

  return { ok: true, reason: 'same destination, same shape, digest supplied' }
}
