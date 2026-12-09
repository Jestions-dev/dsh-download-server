// node:https 不会自己跟跳转 —— 我们补的那一层得真的工作。
//
// 为什么这条测试重要：GitHub Release 的链接是 301 → 302 → 一个签名地址
// （release-assets.githubusercontent.com）。不跟跳转就会拿到 302 的正文，
// 被 fetcher 当成 HTTP 错误重试到失败 —— 而 GitHub Release 正是这个插件
// 最主要的用途之一。

import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { openViaNode } from '../lib/engine/open.js'

const BODY = 'x'.repeat(2048)

/** 一条 a → b → c 的跳转链，c 支持 Range。 */
async function startChain({ hops = 2 } = {}) {
  const server = http.createServer((req, res) => {
    const path = req.url ?? '/'
    const hop = /^\/hop(\d+)$/.exec(path)
    if (hop) {
      const index = Number(hop[1])
      if (index < hops) {
        res.writeHead(index % 2 === 0 ? 301 : 302, { location: `/hop${index + 1}` })
        res.end()
        return
      }
      // 最后一跳：支持 Range
      const matched = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
      if (matched) {
        const start = Number(matched[1])
        const end = Math.min(Number(matched[2]), BODY.length - 1)
        res.writeHead(206, {
          'content-length': String(end - start + 1),
          'content-range': `bytes ${start}-${end}/${BODY.length}`,
          'accept-ranges': 'bytes',
        })
        res.end(BODY.slice(start, end + 1))
        return
      }
      res.writeHead(200, { 'content-length': String(BODY.length) })
      res.end(BODY)
      return
    }
    res.writeHead(404)
    res.end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

async function readAll(response) {
  const chunks = []
  for await (const chunk of response.body) chunks.push(Buffer.from(chunk))
  response.close()
  return Buffer.concat(chunks)
}

test('跟完两级跳转，Range 一路带着走', async () => {
  const { server, base } = await startChain({ hops: 2 })
  try {
    const response = await openViaNode({
      url: `${base}/hop0`,
      headers: { range: 'bytes=100-199', 'accept-encoding': 'identity' },
    })
    assert.equal(response.status, 206, '最终应当是 206，不是 302')
    assert.equal(response.headers.get('content-range'), `bytes 100-199/${BODY.length}`)
    const body = await readAll(response)
    assert.equal(body.length, 100)
    assert.equal(body.toString(), BODY.slice(100, 200))
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

test('跳转太多就停，把 30x 原样交出去（不无限循环）', async () => {
  const { server, base } = await startChain({ hops: 20 })
  try {
    const response = await openViaNode({ url: `${base}/hop0` })
    // 跟满 5 次之后停在 30x，让上层按 HTTP 错误处理，而不是转圈
    assert.ok([301, 302].includes(response.status), `应当是 30x，实际 ${response.status}`)
    response.close()
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

test('HEAD 也跟跳转（探测和下载必须看到同一个文件）', async () => {
  const { server, base } = await startChain({ hops: 2 })
  try {
    const response = await openViaNode({ url: `${base}/hop0`, method: 'HEAD' })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-length'), String(BODY.length))
    response.close()
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})

// 2026-12-09 审查发现：以前一拿到响应头就摘掉 abort 监听，
// 结果「服务器保持连接但不再吐字节」时，上层 abort 打不到 socket 上，
// for await 永远等下去。这条测试锁住修复。
test('拿到响应头之后 abort 仍然有效：中断读取而不是挂死', async () => {
  let sentHeaders = false
  const server = http.createServer((req, res) => {
    // 回响应头，然后一个字节都不发，也不关连接
    res.writeHead(200, { 'content-length': '4096' })
    res.write(Buffer.alloc(16))
    sentHeaders = true
    // 故意什么都不做，让连接挂着
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`

  const controller = new AbortController()
  try {
    const response = await openViaNode({ url: `${base}/stall`, signal: controller.signal })
    assert.ok(sentHeaders, '应当已经拿到响应头')

    const reader = (async () => {
      let received = 0
      try {
        for await (const chunk of response.body) received += chunk.length
      } catch (error) {
        return { error, received }
      }
      return { error: null, received }
    })()

    // 读端已经卡在等下一块上，这时候 abort 必须能把它结束掉
    setTimeout(() => controller.abort(), 50)
    const outcome = await Promise.race([
      reader,
      new Promise((resolve) => setTimeout(() => resolve({ error: new Error('挂死：abort 之后 2 秒仍在等') }), 2000)),
    ])

    assert.ok(outcome.error, 'abort 之后读取必须抛错，而不是继续等')
    assert.notEqual(outcome.error.message, '挂死：abort 之后 2 秒仍在等')
    response.close()
  } finally {
    server.closeAllConnections?.()
    await new Promise((r) => server.close(r))
  }
})
