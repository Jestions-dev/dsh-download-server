#!/usr/bin/env node
/**
 * 发一个版本：改号 → 测试 → 提交 → 打 tag → 推 → 发 npm → 挂 tgz → 建 GitHub Release。
 *
 * 为什么要有这个脚本：2026-12-06 那天发了十个版本，其中两次出错都不是代码问题，
 * 是**流程问题** ——
 *
 *   ① Release 正文写成了中文，而这个仓库对外是英文的
 *   ② 0.4.x 之后忘了把 .tgz 挂到 Release 上（0.1.0–0.3.1 都挂过）
 *
 * 两件事都能被机械检查拦住，所以都做成了闸：正文含 CJK 直接拒绝；tgz 是发布流程的一步，
 * 不是"记得就做"的事。
 *
 * 用法：
 *   node scripts/release.mjs 0.5.10 --notes notes/0.5.10.md
 *   node scripts/release.mjs 0.5.10 --notes notes/0.5.10.md --dry-run
 *
 * 正文文件的第一行 `# 标题` 会被当作 Release 标题。
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'

const REPO = path.resolve(import.meta.dirname, '..')
const PKG_NAME = 'dsh-dl-server'
const REGISTRY = 'https://registry.npmjs.org/'
const GH_REPO = 'Jestions-dev/dsh-download-server'

/** @param {string} message */
function die(message) {
  console.error(`\n✗ ${message}\n`)
  process.exit(1)
}

/** @param {string} message */
function note(message) {
  console.log(`  ${message}`)
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, quiet?: boolean, allowFail?: boolean, retries?: number }} [options]
 */
function run(command, args, options = {}) {
  const first = attempt(command, args, options)
  if (first.status === 0 || first.error || options.allowFail) return first

  // git 的网络命令有个常见的坑：全局 `http.proxy` 指向一个已经不开的端口。
  // 那种情况下直连往往反而通（本机就是这样：换网卡后代理换了端口，git 配置还指着老地址）。
  // 只在错误明确是「连不上代理」时才回退，别把真正的认证/权限问题也吞掉。
  const proxyLookup = /could not connect|failed to connect|unable to access/i.test(first.stderr)
  if (command === 'git' && proxyLookup) {
    console.warn('  ! git 走代理连不上，改用直连重试')
    return attempt(command, args, {
      ...options,
      prefix: ['-c', 'http.proxy=', '-c', 'https.proxy='],
      retries: options.retries ?? 1,
    })
  }
  return die(`${command} ${args.join(' ')} 失败（退出码 ${first.status}）`)
}

/**
 * 一次执行，带重试。`prefix` 用来看把 `-c ...` 插在子命令前面。
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, quiet?: boolean, retries?: number, prefix?: string[] }} [options]
 */
function attempt(command, args, options = {}) {
  // Windows 从 Node 18.20/20.12 起不允许直接 spawn `.cmd`（CVE-2024-27980 的修复）。
  const needsShell = process.platform === 'win32' && command.toLowerCase().endsWith('.cmd')
  const finalArgs = options.prefix ? [...options.prefix, ...args] : args
  const retries = options.retries ?? 0
  let last
  for (let i = 0; i <= retries; i += 1) {
    last = spawnSync(command, finalArgs, {
      cwd: options.cwd ?? REPO,
      encoding: 'utf8',
      shell: needsShell,
      // stderr 始终捕获（失败时要靠它判断「是不是代理连不上」，也要能打给用户看），
      // stdout 在 quiet 时一并捕获，否则直接透传。
      stdio: ['ignore', options.quiet ? 'pipe' : 'inherit', 'pipe'],
    })
    if (!last.error && last.status === 0) {
      return { status: 0, stdout: last.stdout ?? '', stderr: last.stderr ?? '', error: undefined }
    }
    // 失败时把捕获到的 stderr 露出来，否则用户看不到真正的原因
    if (last.stderr) process.stderr.write(last.stderr)
    if (i < retries) sleepSync(2000)
  }
  if (last.error) return { status: 1, stdout: '', stderr: '', error: last.error }
  return {
    status: last.status ?? 1,
    stdout: last.stdout ?? '',
    stderr: last.stderr ?? '',
    error: undefined,
  }
}

/** run() 在同步上下文里，不能 await；用一个阻塞式小睡。 */
function sleepSync(ms) {
  const shared = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(shared, 0, 0, ms)
}

/** 中日韩统一表意文字。正文里出现任何一个都说明这条 release 不是英文的。 */
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function main() {
  const argv = process.argv.slice(2)
  const version = argv.find((arg) => !arg.startsWith('--') && /^\d+\.\d+\.\d+$/.test(arg))
  const notesFlag = argv.indexOf('--notes')
  const notesFile = notesFlag >= 0 ? argv[notesFlag + 1] : undefined
  const dryRun = argv.includes('--dry-run')
// 逃生舱：CI 挂了的时候本地发一次。代价是没有 provenance —— 只在紧急时用。
const localPublish = argv.includes('--local-publish')

  if (!version) die('用法：node scripts/release.mjs <0.0.0> --notes <文件.md> [--dry-run]')
  if (!notesFile) die('缺少 --notes <文件.md>：Release 正文要人写，不是脚本生成')

  // ---- 0. 读现状 ----------------------------------------------------------
  const pkgPath = path.join(REPO, 'package.json')
  const pkg = JSON.parse(await fs.readFile(pkgPath, 'utf8'))
  const tag = `v${version}`
  console.log(`\n发布 ${PKG_NAME}@${version}（当前 ${pkg.version}）\n`)

  if (version === pkg.version) die(`版本已经是 ${version}，先改内容再发`)
  if (compareVersions(version, pkg.version) <= 0) die(`${version} 不比当前 ${pkg.version} 新`)

  // ---- 1. 闸：正文必须英文、必须有内容 -------------------------------
  let notes
  try {
    notes = await fs.readFile(path.resolve(REPO, notesFile), 'utf8')
  } catch {
    die(`读不到正文文件 ${notesFile}`)
  }
  // Windows 上写的文件常常带 BOM（PowerShell 的 Out-File 默认就带）。
  // 不去掉的话第一行的 `#` 前多了个 \uFEFF，标题就匹配不到。
  notes = notes.replace(/^\uFEFF/, '')
  if (notes.trim().length < 80) die('正文太短，写清楚这一版做了什么')
  if (CJK.test(notes)) {
    const first = notes.match(CJK)
    const at = notes.indexOf(first[0])
    die(
      `正文里有中文（位置 ${at} 附近：…${notes.slice(Math.max(0, at - 20), at + 20)}…）\n` +
        '  这个仓库对外是英文的 —— README 中英各一份，Release 只有英文。\n' +
        '  翻成英文再发；这是 2026-12-06 踩过的坑。',
    )
  }
  const title = (notes.match(/^#\s+(.+)$/m) ?? [])[1]?.trim()
  if (!title) die('正文的第一行要是 `# 标题`，它会被用作 Release 标题')
  note(`标题：${title}`)

  // ---- 2. 闸：工作区干净、在 main 上、tag 没被占 -----------------------
  const branch = run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { quiet: true }).stdout.trim()
  if (branch !== 'main') die(`当前在 ${branch}，发版必须在 main 上`)
  const dirty = run('git', ['status', '--porcelain'], { quiet: true }).stdout.trim()
  if (dirty) die(`工作区不干净，先处理：\n${dirty}`)
  const localTag = run('git', ['tag', '--list', tag], { quiet: true }).stdout.trim()
  if (localTag) die(`本地已有 tag ${tag}`)
  const remoteTag = run('git', ['ls-remote', '--tags', 'origin', tag], { quiet: true, retries: 2 }).stdout.trim()
  if (remoteTag) die(`远端已有 tag ${tag}`)

  // ---- 3. 闸：npm 上还没有这个版本 -------------------------------------
  const published = run('npm.cmd', ['view', `${PKG_NAME}@${version}`, 'version', '--registry', REGISTRY], {
    quiet: true,
    allowFail: true,
  })
  if (published.status === 0 && published.stdout.trim() === version) {
    die(`npm 上已经有 ${version} 了；npm 不允许覆盖同一版本`)
  }
  note('npm 上还没有这个版本 ✓')

  if (dryRun) {
    console.log('\n--dry-run：检查全过，没有改任何东西。\n')
    return
  }

  // ---- 4. 测试先行 ------------------------------------------------------
  console.log('\n[1/7] 跑测试')
  run(process.execPath, ['--test'])

  // ---- 5. 改号：package.json 与两份 README 里的安装行 -------------------
  console.log('\n[2/7] 改版本号')
  const readmes = ['README.md', 'README.zh.md']
  for (const file of readmes) {
    const full = path.join(REPO, file)
    const before = await fs.readFile(full, 'utf8')
    const after = before.split(pkg.version).join(version)
    if (after !== before) {
      await fs.writeFile(full, after, 'utf8')
      note(`${file}：${pkg.version} → ${version}`)
    }
  }
  // 用 node 改 JSON —— PowerShell 的 Get-Content 默认按 ANSI 读，会把描述里的破折号烤坏
  pkg.version = version
  await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8')
  note(`package.json：${version}`)

  // ---- 6. 提交、打 tag、推 ----------------------------------------------
  console.log('\n[3/7] 提交并推送')
  // 标题本身就带版本号（以 `# DLS 0.7.0 — …` 开头），所以直接用，别再拼一次版本前缀。
  const message = `release: ${title}`
  const msgFile = path.join(REPO, '.git', 'RELEASE_MSG')
  await fs.writeFile(msgFile, `${message}\n\n${notes.split('\n').slice(1).join('\n').trim()}\n`, 'utf8')
  run('git', ['add', '-A'])
  run('git', ['commit', '-F', msgFile])
  await fs.rm(msgFile, { force: true })
  run('git', ['tag', '-a', tag, '-m', title])
  run('git', ['push', 'origin', 'main', tag], { retries: 2 })

  // ---- 7. 建 Release（它同时是「发布到 npm」的触发条件）----------------
  //
  // 顺序被 provenance 改写了：包现在由 GitHub Actions 发布（`npm publish --provenance`），
  // 而那个 workflow 的触发条件是 `release: published`。所以 Release 必须**先建**，
  // 不能像以前那样「先发 npm、再建 release 挂附件」。
  console.log('\n[4/7] 建 Release')
  run('gh', [
    'release',
    'create',
    tag,
    '--repo',
    GH_REPO,
    '--title',
    title,
    '--notes-file',
    path.resolve(REPO, notesFile),
    '--latest',
  ])
  note('Release 已建，publish.yml 应该开始跑了')

  // ---- 8. 等 CI 发到 npm ------------------------------------------------
  console.log('\n[5/7] 等 GitHub Actions 发布到 npm（最多 10 分钟）')
  if (localPublish) {
    // 逃生舱：CI 坏了的时候本地发一次。**没有 provenance**，签名那一栏会空着。
    console.warn('  ! --local-publish：本地发布，不会有 provenance')
    run('npm.cmd', ['publish', '--access', 'public', '--registry', REGISTRY])
  }
  let live = localPublish
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (live) break
    await sleep(10_000)
    const check = run('npm.cmd', ['view', `${PKG_NAME}@${version}`, 'version', '--registry', REGISTRY], {
      quiet: true,
      allowFail: true,
    })
    if (check.status === 0 && check.stdout.trim() === version) {
      live = true
      break
    }
    if (attempt === 3) note('还在跑，继续等')
  }
  if (!live) {
    const runs = run('gh', ['run', 'list', '--workflow', 'publish.yml', '--limit', '3'], {
      quiet: true,
      allowFail: true,
    })
    die(
      `${version} 十分钟内没出现在 npm 上。\n` +
        `  先看 CI：https://github.com/${GH_REPO}/actions/workflows/publish.yml\n` +
        (runs.stdout?.trim() ? `  ${runs.stdout.trim().split('\n').slice(-3).join('\n  ')}\n` : '') +
        `  Release 与 tag 都已经发出去了 —— CI 修好之后重跑那个 workflow 即可，不用重新发版。`,
    )
  }
  note('npm 已认 ✓')

  // ---- 9. 挂 tgz（两个名字，见下）--------------------------------------
  console.log('\n[6/7] 打包并挂到 Release')
  // npm pack 会把文件名写成 ${name}-${version}.tgz，这正是给人下载的那份。
  const packed = run('npm.cmd', ['pack', '--json', '--registry', REGISTRY], { quiet: true }).stdout
  const [info] = JSON.parse(packed)
  const versioned = path.join(REPO, info.filename)
  // 不带版本号的别名是给**链接**用的：awesome-dsh-plugin 的规范里写明
  // `latest/download/` 只解析 latest，文件名照字面取 —— 带版本号的话下次发版就 404。
  const alias = path.join(REPO, `${PKG_NAME}.tgz`)
  await fs.copyFile(versioned, alias)
  run('gh', ['release', 'upload', tag, versioned, alias, '--repo', GH_REPO, '--clobber'])
  await fs.rm(versioned, { force: true })
  await fs.rm(alias, { force: true })

  // 引擎单独一份（可选下载）。**不发到 npm**：那个包已经 deprecate 了，
  // 而 GitHub Packages 装包要 PAT（连公开包也要），对插件用户是负担。
  // 挂在 Release 上是唯一「不占名字、匿名可下」的地方。
  const engineOut = run(process.execPath, ['scripts/pack-engine.mjs', '--version', version, '--json'], {
    quiet: true,
  }).stdout.trim()
  const engineLine = engineOut.split('\n').filter((line) => line.startsWith('{')).pop()
  if (engineLine) {
    const { tarball } = JSON.parse(engineLine)
    run('gh', ['release', 'upload', tag, tarball, '--repo', GH_REPO, '--clobber'])
    note(`引擎     https://github.com/${GH_REPO}/releases/download/${tag}/dsh-dl-engine-${version}.tgz`)
  }

  // ---- 9. 收尾 ----------------------------------------------------------
  console.log('\n[7/7] 完成\n')
  note(`npm      https://www.npmjs.com/package/${PKG_NAME}/v/${version}`)
  note(`release  https://github.com/${GH_REPO}/releases/tag/${tag}`)
  note(`固定下载 https://github.com/${GH_REPO}/releases/download/${tag}/${PKG_NAME}-${version}.tgz`)
  note(`常青链接 https://github.com/${GH_REPO}/releases/latest/download/${PKG_NAME}.tgz`)
  console.log()
}

/** @param {string} a @param {string} b */
function compareVersions(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i]
  }
  return 0
}

main().catch((error) => die(error?.message ?? String(error)))
