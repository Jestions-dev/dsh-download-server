#!/usr/bin/env node
/**
 * 把 lib/engine/ 临时复制成一个独立的 npm 包，打包或发布。
 *
 * 为什么要"临时复制"而不是改仓库结构：插件本体（dsh-dl-server）的路径
 * 一旦变动，profile 里那条 `link:` 就得跟着改，改之前插件加载不到。
 * 引擎包又不需要被插件依赖（它是给别人用的同一套代码），
 * 所以发布时复制一份出去最省事，本体一行不动。
 *
 * 用法：
 *   node scripts/pack-engine.mjs                 只打包（产物在 dist/，不需要登录）
 *   node scripts/pack-engine.mjs --publish       真发布（需要先 npm adduser）
 *   node scripts/pack-engine.mjs --version 0.2.0 指定版本
 *
 * 复制清单必须和 lib/engine/ 保持一致：engine 的测试从 `../lib/engine/` 引入，
 * 所以暂存目录里要保留 lib/engine/ 这一层，不能把它们平铺到 lib/ 下。
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import process from 'node:process'

const REPO = path.resolve(import.meta.dirname, '..')
// 暂存区放系统临时目录，不放仓库里的 dist/：
// `node --test` 会自动递归发现 test 文件，仓库里多一份拷贝就等于把引擎测试跑两遍
// （127 例变成 189 例），而且 .gitignore 对测试运行器不起作用。
const STAGE = path.join(os.tmpdir(), 'dsh-dl-engine-stage')
/** 打好的 tgz 复制到这里，方便找；`*.tgz` 已在 .gitignore 里。 */
const ARTIFACTS = path.join(REPO, 'dist')
const PKG_NAME = 'dsh-dl-engine'
const DEFAULT_VERSION = '0.1.0'

const argv = process.argv.slice(2)
const publish = argv.includes('--publish')
const versionFlag = argv.indexOf('--version')
const version = versionFlag >= 0 ? argv[versionFlag + 1] : DEFAULT_VERSION

if (!version || !/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(version)) {
  console.error(`版本号不合法: ${version}`)
  process.exit(1)
}

/** 递归复制，保留相对路径。 */
async function copyTree(from, to, filter) {
  const entries = await fs.readdir(from, { withFileTypes: true })
  let count = 0
  for (const entry of entries) {
    const src = path.join(from, entry.name)
    const dest = path.join(to, entry.name)
    if (!filter(entry)) continue
    if (entry.isDirectory()) {
      await fs.mkdir(dest, { recursive: true })
      count += await copyTree(src, dest, filter)
    } else {
      await fs.mkdir(path.dirname(dest), { recursive: true })
      await fs.copyFile(src, dest)
      count += 1
    }
  }
  return count
}

function run(command, args, options = {}) {
  // Node 从 18.20 / 20.12 起不再允许直接 spawn `.cmd`（CVE-2024-27980 的修复），
  // Windows 上会直接 EINVAL。npm 在 Windows 就是个 .cmd，所以必须过 shell。
  const needsShell = process.platform === 'win32' && command.toLowerCase().endsWith('.cmd')
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    shell: needsShell,
    ...options,
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} 失败 (${result.status})\n${result.stderr ?? ''}`)
  }
  return result.stdout ?? ''
}

async function main() {
  await fs.rm(STAGE, { recursive: true, force: true })
  await fs.mkdir(STAGE, { recursive: true })

  // 1) 引擎源码：保留 lib/engine/ 这一层，测试的相对引入才不破
  const engineSrc = path.join(REPO, 'lib', 'engine')
  const libCount = await copyTree(engineSrc, path.join(STAGE, 'lib', 'engine'), (entry) => entry.isFile() && entry.name.endsWith('.js'))

  // 1b) lib/http.js —— fetcher 通过 `../http.js` 引入它（undici 的 fetch）。
  //     不复制过去的话，发出去的引擎包一 import 就 ERR_MODULE_NOT_FOUND。
  await fs.mkdir(path.join(STAGE, 'lib'), { recursive: true })
  await fs.copyFile(path.join(REPO, 'lib', 'http.js'), path.join(STAGE, 'lib', 'http.js'))

  // 2) 测试：只带**引擎自己的**那几组。
  //    engine-gate 与 engine-sources 测的是插件的队列集成（它们 import ../lib/queue.js），
  //    那个文件不在这个包里 —— 带过去只会让自测红着，红的还是不存在的东西。
  const PLUGIN_ONLY_TESTS = /^engine-(gate|sources)\.test\.mjs$/
  const testSrc = path.join(REPO, 'test')
  const testCount = await copyTree(
    testSrc,
    path.join(STAGE, 'test'),
    (entry) => entry.isFile() && /^engine-.*\.test\.mjs$/.test(entry.name) && !PLUGIN_ONLY_TESTS.test(entry.name),
  )

  // 3) README 用引擎自己那份（它写的就是这个库的不变量和错误码）
  await fs.copyFile(path.join(engineSrc, 'README.md'), path.join(STAGE, 'README.md'))
  // 4) LICENSE 跟本体一致
  await fs.copyFile(path.join(REPO, 'LICENSE'), path.join(STAGE, 'LICENSE'))

  const pkg = JSON.parse(await fs.readFile(path.join(REPO, 'package.json'), 'utf8'))
  const engineDeps = { undici: (pkg.dependencies?.undici ?? '^8.0.0').replace(/^[^0-9]*/, '') }
  const engine = {
    name: PKG_NAME,
    version,
    description:
      'Segmented HTTP download engine: part-file progress, Range guards, and two independent stall detectors. The transfer layer behind DLS.',
    type: 'module',
    main: './lib/engine/index.js',
    exports: {
      '.': './lib/engine/index.js',
      './segments': './lib/engine/segments.js',
      './store': './lib/engine/store.js',
      './fetcher': './lib/engine/fetcher.js',
      './package.json': './package.json',
    },
    files: ['lib', 'test', 'README.md', 'LICENSE'],
    // http.js 用的是 undici 的 fetch（全局 fetch 不认代理 dispatcher），所以引擎不是零依赖。
    dependencies: { undici: `^${engineDeps.undici}` },
    // 不加路径参数：node --test 会自己发现 test/*.test.mjs。
    // 写成 `node --test test/` 会被当成"跑一个叫 test 的文件"。
    scripts: { test: 'node --test' },
    keywords: ['dsh', 'deepseek-harness', 'download', 'segmented', 'http', 'range', 'resume'],
    engines: { node: '>=18' },
    license: 'MIT',
    // 发布目标写死在包里。默认 registry 常被指向国内镜像（本机就是 npmmirror），
    // 而镜像不开放注册也不接受 npmjs 的 token —— 跟着默认走的话
    // `npm publish` 会打到镜像上，`npm adduser` 还会弹一个不允许注册的页面。
    publishConfig: { registry: 'https://registry.npmjs.org/' },
    repository: { type: 'git', url: 'git+https://github.com/Jestions-dev/dsh-download-server.git' },
    homepage: 'https://github.com/Jestions-dev/dsh-download-server#readme',
    bugs: { url: 'https://github.com/Jestions-dev/dsh-download-server/issues' },
  }
  await fs.writeFile(path.join(STAGE, 'package.json'), `${JSON.stringify(engine, null, 2)}\n`, 'utf8')

  console.log(`${PKG_NAME}@${version}`)
  console.log(`  暂存目录  ${STAGE}`)
  console.log(`  引擎源码  ${libCount} 个文件`)
  console.log(`  测试      ${testCount} 个文件`)

  // 5) 打包前先让包自己跑一遍测试，避免把坏的东西推上去。
  //    要先装依赖：lib/http.js 用的是 undici 的 fetch（全局 fetch 不认代理 dispatcher），
  //    暂存目录里没有 node_modules 的话，引擎连 import 都过不去。
  console.log('  安装依赖用于自测…')
  run('npm.cmd', ['install', '--omit=dev', '--no-audit', '--no-fund', '--registry', 'https://registry.npmjs.org/'], {
    cwd: STAGE,
    quiet: true,
  })
  const testRun = spawnSync(process.execPath, ['--test'], { cwd: STAGE, encoding: 'utf8' })
  const summary = (testRun.stdout ?? '').split('\n').filter((line) => /^# (tests|pass|fail)/.test(line)).join('  ')
  if (testRun.status !== 0) {
    console.error('暂存包里的测试没过，中止发布：')
    console.error(testRun.stdout)
    console.error(testRun.stderr)
    process.exit(1)
  }
  console.log(`  自测      ${summary}`)

  // 6) 打包 / 发布
  if (publish) {
    // 认证也是按 registry 记的：token 在 ~/.npmrc 里挂在 registry.npmjs.org 名下，
    // 对着镜像问 whoami 只会得到 ENEEDAUTH，看起来像"没登录"。
    const who = run('npm.cmd', ['whoami', '--registry', 'https://registry.npmjs.org/']).trim()
    if (!who) throw new Error('对 registry.npmjs.org 未认证，先跑 npm.cmd login --registry=https://registry.npmjs.org/')
    console.log(`  身份      ${who} @ registry.npmjs.org`)

    const out = run('npm.cmd', ['publish', '--access', 'public', '--registry', 'https://registry.npmjs.org/'], {
      cwd: STAGE,
    })
    console.log(out.trim())
    console.log(`\n已发布 ${PKG_NAME}@${version}`)
  } else {
    const out = run('npm.cmd', ['pack', '--json'], { cwd: STAGE })
    const [info] = JSON.parse(out)
    const staged = path.join(STAGE, info.filename)
    await fs.mkdir(ARTIFACTS, { recursive: true })
    const tarball = path.join(ARTIFACTS, info.filename)
    await fs.copyFile(staged, tarball)
    console.log(`\n  产物      ${tarball}`)
    console.log(`  体积      ${(info.size / 1024).toFixed(1)} KB（解包 ${(info.unpackedSize / 1024).toFixed(1)} KB）`)
    console.log(`  文件数    ${info.entryCount}`)
    console.log('\n只打包、没发布。登录之后跑：')
    console.log('  npm.cmd adduser')
    console.log('  node scripts/pack-engine.mjs --publish')
  }
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
