// exports 里写的每个路径都必须真的存在。
//
// 这条测试是补一个真实的坑：`exports["./icon"]` 曾经指向 `assets/core.jpg`，
// 而那个文件早就删了（图标换成 assets/icon.png）。exports 指向不存在的文件时，
// Node 只会在**真有人 import 的时候**才报 ERR_MODULE_NOT_FOUND ——
// 平时完全没人察觉，等用户踩到了才发现。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'

const REPO = path.resolve(import.meta.dirname, '..')

/** 把 exports 展开成路径列表（跳过通配符，通配符单独查）。 */
function flatten(exports) {
  if (typeof exports === 'string') return [exports]
  if (Array.isArray(exports)) return exports.flatMap(flatten)
  if (exports && typeof exports === 'object') return Object.values(exports).flatMap(flatten)
  return []
}

test('package.json 的 exports 里每个文件都存在', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO, 'package.json'), 'utf8'))
  const paths = flatten(pkg.exports).filter((p) => typeof p === 'string' && !p.includes('*'))
  assert.ok(paths.length > 0, 'exports 不该是空的')

  for (const relative of paths) {
    const resolved = path.join(REPO, relative)
    const ok = await fs
      .stat(resolved)
      .then(() => true)
      .catch(() => false)
    assert.ok(ok, `exports 指向了不存在的文件：${relative}`)
  }
})

test('exports 里的通配符至少匹配到一个文件', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO, 'package.json'), 'utf8'))
  const patterns = flatten(pkg.exports).filter((p) => typeof p === 'string' && p.includes('*'))
  for (const pattern of patterns) {
    const [dir, file] = pattern.split('*')
    const entries = await fs.readdir(path.join(REPO, dir.replace(/\/$/, '')), { withFileTypes: true }).catch(() => [])
    const matched = entries.filter((entry) => entry.isFile() && entry.name.endsWith(file))
    assert.ok(matched.length > 0, `${pattern} 一个文件都没匹配到`)
  }
})

test('引擎能从 ./engine 这个入口引进（不是第二个包，就在本体里）', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO, 'package.json'), 'utf8'))
  assert.equal(pkg.exports['./engine'], './lib/engine/index.js')
  const { Engine } = await import('../lib/engine/index.js')
  assert.equal(typeof Engine, 'function')
})

test('files 里声明的目录 / 文件都存在', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO, 'package.json'), 'utf8'))
  for (const entry of pkg.files ?? []) {
    const base = entry.split('/')[0]
    if (base.includes('*')) continue
    const ok = await fs
      .stat(path.join(REPO, base))
      .then(() => true)
      .catch(() => false)
    assert.ok(ok, `files 里写了不存在的路径：${entry}`)
  }
})
