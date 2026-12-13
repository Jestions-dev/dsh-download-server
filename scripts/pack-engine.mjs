#!/usr/bin/env node
/**
 * 把 lib/engine/ 复制成一个独立的 tgz，供**挂到 DLS 的 GitHub Release** 上。
 *
 * 引擎本体其实已经随 dsh-dl-server 发布（在 lib/engine/ 里）。这里多打一份，是给
 * 「不想装插件、只想用这套分段引擎」的人 —— 但**不再发 npm**：
 *
 *   - 独立的 `dsh-dl-engine` 包已经 deprecate（2026-12-07），指向 dsh-dl-server；
 *   - GitHub Packages 装包要 PAT，连公开包也要，对插件用户是纯负担。
 *
 * 所以唯一不占名字、又匿名可下的地方就是 Release assets。
 *
 * 用法：
 *   node scripts/pack-engine.mjs                 版本跟 DLS 的 package.json 走
 *   node scripts/pack-engine.mjs --json          最后一行输出 {"ok":true,"tarball":"…"}
 *   node scripts/pack-engine.mjs --version 0.8.0 指定版本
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
/** npm 在 Windows 上是 .cmd 而 POSIX 上没有后缀 —— 写死哪一个都会在另一边 ENOENT。 */
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'

const argv = process.argv.slice(2)
const asJson = argv.includes('--json')
const versionFlag = argv.indexOf('--version')

if (argv.includes('--publish')) {
  console.error('不再发 npm：dsh-dl-engine 已 deprecate，引擎随 dsh-dl-server 发布，')
  console.error('要单独一份就挂到 GitHub Release（发版脚本会自动做）。')
  process.exit(1)
}

/** 默认版本跟 DLS 主包走 —— 免得出现「引擎 0.1.0 对应插件 0.7.1」这种对不上号的情况。 */
const mainVersion = JSON.parse(await fs.readFile(path.join(REPO, 'package.json'), 'utf8')).version
const version = versionFlag >= 0 ? argv[versionFlag + 1] : mainVersion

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
  // 1c) lib/ca.js —— open.js 通过 `../ca.js` 合并系统根证书。同样的理由：
  //     漏了它，引擎包里的每个测试都会在 import 阶段就 ERR_MODULE_NOT_FOUND
  //     （2026-12-13 的 0.10.3 发布就是这么红的）。
  await fs.copyFile(path.join(REPO, 'lib', 'ca.js'), path.join(STAGE, 'lib', 'ca.js'))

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

  // 3) README = 用法速览（英文）+ 引擎自己那份（不变量与错误码）
  //
  // 两半是给两种读者：拿到这个 tgz 的人第一件事是「怎么用」，维护的人要「为什么这样设计」。
  // lib/engine/README.md 只有后者 —— 2026-12-07 发现 Release 上真的有人在下载引擎包，
  // 就把前一半补上。对外一律英文，和仓库其余部分一致。
  const USAGE = `# ${PKG_NAME}

The segmented download engine from [DLS](https://github.com/Jestions-dev/dsh-download-server),
usable on its own.

DLS ships this engine inside the plugin — \`import { Engine } from 'dsh-dl-server/engine'\` — so
this tarball is the same code for people who want it without the plugin. It is rebuilt at every
release, and its own tests run before it is packed.

## Usage

\`\`\`js
import { Engine } from '${PKG_NAME}'

const engine = new Engine({
  root: '/tmp/dls-parts',   // where the per-segment files live
  concurrency: 8,           // parallel connections (default 8)
})

const result = await engine.run({
  jobKey: 'ubuntu',                       // names the part directory
  urls: ['https://example.com/big.iso'],  // tried in order; the first that answers wins
  destPath: '/tmp/big.iso',
  segmentCount: 8,                        // optional — the engine picks a count if omitted
})

console.log(result.bytes, result.segments) // total bytes, and bytes per segment
\`\`\`

To resume, hand back what the previous run left behind:

\`\`\`js
await engine.run({ jobKey: 'ubuntu', urls, destPath, expected: validator, resume: { parts } })
\`\`\`

\`expected\` is the source gate taken from a previous \`probeSource()\` (length / etag /
last-modified). If the remote file changed, the run fails with \`file-changed\` instead of
stitching a fresh tail onto stale bytes — that failure is the reason this engine exists.

Failures are \`EngineError\` with a \`code\`: \`stalled\`, \`collapsed\`, \`degraded\`, \`http\`,
\`range-ignored\`, \`range-mismatch\`, \`total-mismatch\`, \`content-encoding\`, \`file-changed\`,
\`content-mismatch\`, \`no-body\`, \`stream-failed\`.

## Design notes

`;

  await fs.writeFile(
    path.join(STAGE, 'README.md'),
    USAGE + (await fs.readFile(path.join(engineSrc, 'README.md'), 'utf8')),
    'utf8',
  )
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
  run(NPM, ['install', '--omit=dev', '--no-audit', '--no-fund', '--registry', 'https://registry.npmjs.org/'], {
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

  // 6) 打包
  //
  // 文件名是确定的（`<name>-<version>.tgz`），所以不去解析 `npm pack --json`。
  // npm 11 在 GitHub 的 runner 上把它输出成对象而不是数组，`const [info] = …`
  // 会报 "object is not iterable" —— 2026-12-07 就是这么在 CI 里炸的。
  run(NPM, ['pack'], { cwd: STAGE })
  const staged = path.join(STAGE, `${PKG_NAME}-${version}.tgz`)
  const stat = await fs.stat(staged)
  await fs.mkdir(ARTIFACTS, { recursive: true })
  // 文件名带上版本，落在 dist/（gitignored）
  const tarball = path.join(ARTIFACTS, `${PKG_NAME}-${version}.tgz`)
  await fs.copyFile(staged, tarball)

  if (asJson) {
    console.log(JSON.stringify({ ok: true, tarball, version, size: stat.size }))
    return
  }
  console.log(`\n  产物      ${tarball}`)
  console.log(`  体积      ${(stat.size / 1024).toFixed(1)} KB`)
  console.log('\n  挂到 Release 上（发版脚本会自动做）；不要发 npm：')
  console.log(`  gh release upload v${version} ${tarball}`)
}

main().catch((error) => {
  console.error(error.message)
  process.exit(1)
})
