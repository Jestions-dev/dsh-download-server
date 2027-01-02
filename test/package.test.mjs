// 发布物卫生。这一组不测功能，测「发出去的东西是不是干净的」。
//
// 起因是一次真实的翻车：升版本号时用了 PowerShell 的 `Get-Content -Raw`，
// 而 Windows PowerShell 5.1 默认按 ANSI/GBK 读文件 —— UTF-8 的破折号 `—`
// 被读成 `鈥?`，再按 UTF-8 写回去，脏就烤进了 package.json，
// 0.5.1 和 0.5.2 的 npm 页面上写着 `DLS 鈥?DSH ...`。
//
// 这类错误不会让任何功能测试失败，只会静静地出现在别人看到的页面上。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

const ROOT = path.resolve(import.meta.dirname, '..')

// README 里的安装命令带着版本号（要锁版本，理由写在 README 的 Pin the version 里）。
// 发版脚本用「把旧版本号字符串全替换成新的」来维护它 —— 一次手改就可能让它永久漂移，
// 而且 GitHub 上没人会看出来。所以这里锁住：README 里出现的每个版本号都必须等于
// package.json 里的。
test('README 的安装版本号与 package.json 一致', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'))
  for (const file of ['README.md', 'README.zh.md']) {
    const text = await fs.readFile(path.join(ROOT, file), 'utf8')
    const pins = [...text.matchAll(/dsh-dl-server@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)/g)].map((m) => m[1])
    assert.ok(pins.length > 0, `${file} 里应当至少有安装命令（dsh-dl-server@x.y.z）`)
    for (const pinned of pins) {
      assert.equal(pinned, pkg.version, `${file} 写的是 @${pinned}，package.json 是 ${pkg.version}`)
    }
  }
})

/** 常见的乱码残骸：UTF-8 被当成 GBK/CP1252 读之后再写回来的产物。 */
const MOJIBAKE = ['鈥', '閳', '锟', 'ï¿½', '\uFFFD']

/**
 * @param {string} text
 * @returns {string | undefined} 命中的坏字符
 */
function findMojibake(text) {
  return MOJIBAKE.find((marker) => text.includes(marker))
}

const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'))

test('package.json 的 description 没有乱码，破折号是真正的 U+2014', () => {
  const bad = findMojibake(pkg.description)
  assert.equal(bad, undefined, `description 里有乱码残骸 ${JSON.stringify(bad)}：${pkg.description}`)
  assert.ok(pkg.description.includes('\u2014'), 'description 里的长横线应当是 U+2014')
})

test('包名、版本、发布目标都对', () => {
  assert.equal(pkg.name, 'dsh-dl-server')
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, '版本号必须是纯 semver，不带前缀')
  // 本机默认 registry 是国内镜像，不钉死的话 npm publish 会打到镜像上
  assert.equal(pkg.publishConfig?.registry, 'https://registry.npmjs.org/')
  assert.equal(pkg.type, 'module')
  assert.ok(pkg.engines?.node, '要声明 Node 版本要求')
})

test('engines.dsh 只设最低版本，不封顶', () => {
  const range = pkg.engines?.dsh
  assert.equal(typeof range, 'string', '要声明 engines.dsh')
  assert.match(range, /^>=0\.2\.1-rc\.1$/, '只允许“最低版本”的范围，别重新加回上限')
})

test('README / CONTRIBUTING 写的最低版本与 engines 一致', async () => {
  const dshFloor = pkg.engines.dsh.replace(/^>=/, '')
  const nodeFloor = pkg.engines.node.replace(/^>=/, '')
  for (const file of ['README.md', 'README.zh.md', 'CONTRIBUTING.md']) {
    const text = await fs.readFile(path.join(ROOT, file), 'utf8')
    assert.ok(text.includes(dshFloor), `${file} 应写明 DSH 最低版本 ${dshFloor}`)
    assert.ok(text.includes(nodeFloor), `${file} 应写明 Node 最低版本 ${nodeFloor}`)
  }
})

test('运行时依赖匹配 DSH 宿主，不重复锁死宿主已有的版本', () => {
  assert.equal(pkg.dependencies?.undici, '^7.30.5', 'undici 跟随 DSH 0.4 的 7.30.x；8.x 要求 Node ≥22.19')
  assert.equal(pkg.dependencies?.zod, '>=3.25.0 <5', 'zod 3.25 和 4.x 都允许')
  assert.equal(pkg.peerDependencies?.['@deepseek-ai/dsh-storage-domain'], undefined, '旧宿主包不该再作为 peer 依赖')
  assert.equal(pkg.devDependencies?.['@deepseek-ai/dsh-storage-domain'], undefined, '旧宿主包不该再作为 dev 依赖')
  assert.equal(pkg.engines?.node, '>=22.15.0', 'Node 下限统一到 22.15：tls.getCACertificates 从这一版才有')
})

test('domain 声明函数内置，不依赖宿主已移除的 storage-domain 包', async () => {
  const source = await fs.readFile(path.join(ROOT, 'lib', 'domain.js'), 'utf8')
  assert.equal(source.includes('@deepseek-ai/dsh-storage-domain'), false, '源码不应再引用旧宿主包')
  const { JobDomain, JobRecordSchema } = await import('../lib/domain.js')
  assert.equal(JobDomain.name, 'dsh_dl_jobs')
  assert.equal(JobDomain.layout, 'per-record')
  assert.equal(JobDomain.invalidRecords, 'backup-and-skip')
  assert.equal(JobDomain.tables.jobs.valueSchema, JobRecordSchema)
  assert.deepEqual(JobDomain.global.initial, { nextSeq: 1 })
})

test('files 白名单包含运行时必需的东西，且都真的存在', async () => {
  const must = ['lib', 'cordis.patch.yml', 'LICENSE', 'README.md', 'README.zh.md']
  for (const entry of must) {
    assert.ok(pkg.files.includes(entry), `files 里缺少 ${entry}`)
    await assert.doesNotReject(
      () => fs.stat(path.join(ROOT, entry)),
      `${entry} 被列进 files 但文件不存在`,
    )
  }
  // dist/ 是打包产物、_dsh_probe/ 是一次性探针，都不该进包
  for (const junk of ['dist', '_dsh_probe', 'test', 'scripts']) {
    assert.equal(pkg.files.includes(junk), false, `${junk} 不该被发出去`)
  }
})

test('插件图标：在包内、格式合法、不超过 256 KiB', async () => {
  // DSH 的插件列表读 package.json 顶层的 icon（优先于 ./icon 导出）。
  // 绝对路径、URL、越界符号链接会被拒；超过 256 KiB 也会被拒。
  assert.ok(pkg.icon, '缺少顶层 icon 字段，插件列表会退回默认图')
  assert.equal(/^(https?:)?\/\//.test(pkg.icon), false, 'icon 不能是 URL')
  assert.equal(path.isAbsolute(pkg.icon), false, 'icon 必须是相对路径')
  assert.match(pkg.icon, /\.(svg|png|jpe?g|webp)$/i, '格式必须是 svg/png/jpeg/webp')
  assert.ok(pkg.files.includes(pkg.icon), `icon 必须列进 files，否则发布后包里没有它`)

  const full = path.join(ROOT, pkg.icon)
  const info = await fs.stat(full)
  assert.ok(info.size <= 256 * 1024, `icon ${Math.round(info.size / 1024)} KiB 超过 256 KiB 上限`)
})

test('插件元数据：locale 里有标题和描述，且导出了', async () => {
  // DSH 的插件列表和设置页在不激活插件的前提下读 locale/*.json 的 meta.title /
  // meta.description。没有它们就只能回退到 package.json 的 name / description，
  // 于是中文界面里永远显示一句英文。
  assert.ok(pkg.exports['./locale/*.json'], '要导出 ./locale/*.json，否则宿主读不到')
  assert.ok(pkg.files.includes('locale/*.json'), 'files 里也要有，否则发布后包里没有')

  for (const lang of ['en', 'zh']) {
    const raw = await fs.readFile(path.join(ROOT, 'locale', `${lang}.json`), 'utf8')
    const meta = JSON.parse(raw).meta
    assert.ok(meta?.title, `${lang}.json 缺 meta.title`)
    assert.ok(meta?.description, `${lang}.json 缺 meta.description`)
    // 标题按 DSH 的要求用句首大写（专有名词除外），别写成全大写或模板占位
    assert.equal(/^(TODO|My |Placeholder)/i.test(meta.title), false, `${lang} 的标题像是模板占位`)
    assert.ok(findMojibake(meta.title + meta.description) === undefined, `${lang} 的元数据有乱码`)
  }
})

test('仓库里的说明文档没有乱码', async () => {
  const docs = ['README.md', 'README.zh.md', 'SPEC.md', 'SPEC-v2.md', 'lib/engine/README.md']
  for (const doc of docs) {
    const text = await fs.readFile(path.join(ROOT, doc), 'utf8')
    const bad = findMojibake(text)
    assert.equal(bad, undefined, `${doc} 里有乱码残骸 ${JSON.stringify(bad)}`)
  }
})

test('cordis.patch.yml 里的连接数默认值是 8', async () => {
  // 这个文件和 lib/index.js 的 DEFAULTS 都能定默认值，而 patch 优先。
  // 只改一边等于没改 —— 0.5.0 之前就踩过：代码改成 8 了，patch 还写着 16。
  const text = await fs.readFile(path.join(ROOT, 'cordis.patch.yml'), 'utf8')
  assert.match(text, /connectionsPerJob:\s*8\b/, 'patch 文件里的 connectionsPerJob 应当是 8')
  const config = await fs.readFile(path.join(ROOT, 'lib', 'index.js'), 'utf8')
  assert.match(config, /connectionsPerJob:\s*8\b/, 'lib/index.js 的默认值也应当是 8')
})
