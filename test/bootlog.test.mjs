// 启动轨迹默认不写。
//
// v1 排查「插件挂不上」时它是有用的，但问题修好之后，它变成每次启动都往用户
// 临时目录扔一个文件 —— 没人要，静态扫描器还会记两条 fsWrite。
// 所以：默认关，开的时候才写。

import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import test from 'node:test'
import { BOOT_LOG, mark, markFailure } from '../lib/bootlog.js'

/** @param {string | undefined} value */
async function withEnv(value, run) {
  const before = process.env.DSH_DL_BOOTLOG
  if (value === undefined) delete process.env.DSH_DL_BOOTLOG
  else process.env.DSH_DL_BOOTLOG = value
  try {
    return await run()
  } finally {
    if (before === undefined) delete process.env.DSH_DL_BOOTLOG
    else process.env.DSH_DL_BOOTLOG = before
  }
}

test('默认（环境变量没设）一个字节都不写', async () => {
  await fs.rm(BOOT_LOG, { force: true })
  await withEnv(undefined, async () => {
    mark('apply enter')
    markFailure('domain open', new Error('boom'))
  })
  await assert.rejects(() => fs.stat(BOOT_LOG), '默认不该生成轨迹文件')
})

test('显式打开时才写，而且失败信息带进轨迹', async () => {
  await fs.rm(BOOT_LOG, { force: true })
  await withEnv('1', async () => {
    mark('apply enter')
    markFailure('domain open', new Error('boom at mount'))
  })
  const text = await fs.readFile(BOOT_LOG, 'utf8')
  assert.match(text, /boot trace/)
  assert.match(text, /apply enter/)
  assert.match(text, /FAILED at domain open/)
  assert.match(text, /boom at mount/)
  await fs.rm(BOOT_LOG, { force: true })
})

test('关掉之后立刻停写（不是只在启动时判断一次）', async () => {
  await fs.rm(BOOT_LOG, { force: true })
  await withEnv('1', async () => {
    mark('first')
  })
  const before = await fs.readFile(BOOT_LOG, 'utf8')
  await withEnv(undefined, async () => {
    mark('second')
  })
  const after = await fs.readFile(BOOT_LOG, 'utf8')
  assert.equal(after, before, '关掉之后不该再追加')
  await fs.rm(BOOT_LOG, { force: true })
})

test('"true" / "on" 这些写法也认', async () => {
  for (const value of ['true', 'ON', 'yes', '1']) {
    await fs.rm(BOOT_LOG, { force: true })
    await withEnv(value, async () => {
      mark(`value=${value}`)
    })
    const text = await fs.readFile(BOOT_LOG, 'utf8')
    assert.match(text, new RegExp(`value=${value}`), `${value} 应当被认作开启`)
  }
  await fs.rm(BOOT_LOG, { force: true })
})
