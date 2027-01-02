// 发版脚本的闸。
//
// 2026-12-06 一天发了十个版本，两次出错都不是代码问题，是流程问题：
//   Release 正文写成了中文（仓库对外是英文）
//   0.4.x 之后忘了把 .tgz 挂上
// 这两件事都写成了机械检查，所以它们值得有自己的测试。

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const ROOT = path.resolve(import.meta.dirname, '..')

/**
 * 一个永远比当前版本高的版本号。
 *
 * 这些用例不能写死版本：脚本的第一道闸是「不比当前新就拒绝」，
 * 一旦包版本追上了写死的那个数，所有用例都会死在那道闸上，
 * 看起来像正文检查坏了 —— 实际是测试自己过时了。
 */
const FUTURE = '99.0.0'

/** 起一次发版脚本，返回退出码与输出。 */
function release(version, notesPath) {
  const result = spawnSync(process.execPath, ['scripts/release.mjs', version, '--notes', notesPath, '--dry-run'], {
    cwd: ROOT,
    encoding: 'utf8',
  })
  return { code: result.status, out: `${result.stdout ?? ''}${result.stderr ?? ''}` }
}

async function notesWith(text) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-notes-'))
  const file = path.join(dir, 'notes.md')
  await fs.writeFile(file, text, 'utf8')
  return { file, dir }
}

const GOOD = `# v99.0.0 — a probe release

This body is long enough to pass the length gate and contains no CJK characters,
so the script accepts it and stops before touching anything.
`

test('中文正文被拒，并说清楚为什么', async () => {
  const { file, dir } = await notesWith(
    `# v99.0.0 — 测试中文\n\n这是一段足够长的中文正文，用来验证闸门会不会拦住它。这个仓库对外是英文的，Release 正文必须是英文，所以任何中日韩字符都应当被拒绝，并且给出出错位置。\n`,
  )
  try {
    const { code, out } = release(FUTURE, file)
    assert.notEqual(code, 0, '中文正文必须让脚本失败')
    assert.match(out, /英文/, '应当告诉作者要用英文')
    assert.match(out, /位置 \d+/, '应当给出出错位置')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('正文太短被拒', async () => {
  const { file, dir } = await notesWith('# v99.0.0\n')
  try {
    const { code, out } = release(FUTURE, file)
    assert.notEqual(code, 0)
    assert.match(out, /太短/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('版本不比当前新被拒', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'))
  const { file, dir } = await notesWith(GOOD)
  try {
    const { code, out } = release(pkg.version, file)
    assert.notEqual(code, 0)
    assert.match(out, /版本已经是|不比当前/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('正文带 BOM 也能认出标题', async () => {
  // Windows 上写的文件常常带 BOM；第一行的 `#` 前面多了个 \uFEFF 就匹配不到标题。
  const { file, dir } = await notesWith(`\uFEFF${GOOD}`)
  try {
    const { out } = release(FUTURE, file)
    assert.match(out, /标题：v99\.0\.0 — a probe release/, '应当从带 BOM 的正文里读出标题')
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('缺 --notes 时直接报用法', () => {
  const result = spawnSync(process.execPath, ['scripts/release.mjs', FUTURE], { cwd: ROOT, encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(`${result.stdout}${result.stderr}`, /--notes/)
})
