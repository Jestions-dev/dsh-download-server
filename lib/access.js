// 写盘授权：模型给的 destPath 能不能写。
//
// 为什么需要这一层：DLS 在插件宿主进程里用 node:fs 直接落盘 —— 既不过 DSH 的
// fs-sandbox（那是文件工具的模式围栏），也不受 Windows ACL 约束（那是子进程的
// restricted token）。所以它是唯一一条不经过任何授权的写盘通道；这一层把它补上。
//
// 判定口径（SPEC-v2 §4）：
//   read-only           任何写入都拒
//   workspace-write     只在有效可写根内（工作区 + 额外授权目录）
//   danger-full-access  放行，行为与以前完全一致
//
// 关键实现细节：不能自己写 startsWith。
// 路径要先解析「最深的现存祖先」的真实路径，再比较 —— Windows 有 8.3 短名、
// 大小写别名、目录联接（junction），纯文本比较会把 D:\Work 和 D:\Work2 判成父子。
import fs from 'node:fs/promises'
import path from 'node:path'

/** 这三种错误码让模型知道下一步该干什么，而不是笼统的「失败了」。 */
export const ACCESS_DENIED = 'sandbox-path-denied'
export const ACCESS_READ_ONLY = 'sandbox-read-only'
export const ACCESS_UNAVAILABLE = 'sandbox-context-unavailable'

/**
 * 安全地读一个宿主服务。
 *
 * Cordis 的规则：读取**没有声明 `inject`** 的服务属性会抛异常，而不是给 undefined。
 * 所以「有没有这个服务」不能用 `ctx.foo` 判断，必须 try 住 —— 否则整个工具调用在
 * 读属性的那一行就崩了（2026-12-10 线上踩到）。
 *
 * @param {any} ctx
 * @param {string} name
 * @returns {any} 服务对象，或 null
 */
export function readService(ctx, name) {
  if (!ctx) return null
  try {
    return ctx[name] ?? null
  } catch {
    return null
  }
}

const isWindows = process.platform === 'win32'

/**
 * 把路径规范成可比较的形式：解析最深的现存祖先，再拼回不存在的尾巴。
 * 目标文件通常还不存在，所以不能直接 realpath 整条路径。
 * @param {string} target
 * @returns {Promise<string>} 绝对路径
 */
export async function canonicalPath(target) {
  let current = path.resolve(target)
  const missing = []
  for (;;) {
    try {
      const resolved = await fs.realpath(current)
      return missing.length > 0 ? path.join(resolved, ...missing.reverse()) : resolved
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      const parent = path.dirname(current)
      // 到根了还没解析出来：按原样返回（不会发生，防御用）
      if (parent === current) return path.resolve(target)
      missing.push(path.basename(current))
      current = parent
    }
  }
}

/**
 * `target` 是否等于 `root` 或在其之下。
 * @param {string} target 已规范化的绝对路径
 * @param {string} root 已规范化的绝对路径
 */
export function isUnder(target, root) {
  const a = isWindows ? target.toLowerCase() : target
  const b = isWindows ? root.toLowerCase() : root
  if (a === b) return true
  const prefix = b.endsWith(path.sep) ? b : b + path.sep
  return a.startsWith(prefix)
}

/**
 * 从插件上下文解析某个会话的写盘策略。
 * @param {any} ctx 插件上下文（需要 ctx.sandboxPolicy）
 * @param {any} session DSH Session 对象（来自 exec.agent.session）
 * @returns {{ mode: string, roots: string[] } | null} null 表示拿不到策略
 */
export function resolveAccess(ctx, session) {
  if (!session) return null
  // Cordis 读一个没声明 inject 的服务属性会**抛异常**，不是返回 undefined。
  // 所以这里必须用 try 包住属性访问本身（2026-12-10 实测：不包的话每次入队都崩）。
  const service = readService(ctx, 'sandboxPolicy')
  if (!service || typeof service.resolve !== 'function') return null
  let policy
  try {
    policy = service.resolve({ session })
  } catch {
    return null
  }
  if (!policy || typeof policy !== 'object') return null
  const roots = [policy.workspaceRoot, ...(policy.additionalWritableRoots ?? [])]
    .filter((root) => typeof root === 'string' && root.length > 0)
  return { mode: String(policy.mode ?? 'workspace-write'), roots }
}

/**
 * 判定一组路径是否可以写。全部通过才算通过 —— 因为分片目录、合并暂存都在最终路径旁边，
 * 只放行 dest 挡不住「dest 合法、旁支越界」。
 * @param {{ mode: string, roots: string[] } | null} access
 * @param {string[]} targets 绝对路径
 * @returns {Promise<{ ok: true } | { ok: false, code: string, message: string, mode?: string, allowedRoots?: string[], target?: string }>}
 */
export async function checkWrite(access, targets) {
  if (!access) {
    return {
      ok: false,
      code: ACCESS_UNAVAILABLE,
      message:
        'cannot resolve the write permission of the session that owns this job; ' +
        'the download is paused until that permission context is available again',
    }
  }

  if (access.mode === 'danger-full-access') return { ok: true }

  if (access.mode === 'read-only') {
    return {
      ok: false,
      code: ACCESS_READ_ONLY,
      mode: access.mode,
      message:
        'this session is read-only: downloading writes files, so no destination is allowed. ' +
        'Changing the path will not help — the session permission itself has to change',
    }
  }

  // workspace-write（以及任何未知模式）：必须落在有效可写根内
  const roots = access.roots ?? []
  if (roots.length === 0) {
    return {
      ok: false,
      code: ACCESS_DENIED,
      mode: access.mode,
      allowedRoots: [],
      message: 'this session has no writable root at all; nothing may be downloaded',
    }
  }

  const canonRoots = await Promise.all(roots.map((root) => canonicalPath(root)))
  for (const target of targets) {
    const canonTarget = await canonicalPath(target)
    if (!canonRoots.some((root) => isUnder(canonTarget, root))) {
      return {
        ok: false,
        code: ACCESS_DENIED,
        mode: access.mode,
        target,
        allowedRoots: roots,
        message:
          `"${target}" is outside what this session may write. Save under one of: ` +
          `${roots.join(', ')} — or ask the user to grant that directory, then retry`,
      }
    }
  }
  return { ok: true }
}

/** 一个任务会写到的所有位置：成品、分片目录、合并暂存。 */
export function targetsFor(destPath, partsDir) {
  // .aria2 是 aria2 通道的控制文件，和成品同目录；漏了它就漏了一个实际写入对象。
  const out = [destPath, `${destPath}.merging`, `${destPath}.part`, `${destPath}.aria2`]
  if (partsDir) out.push(partsDir)
  return out
}
