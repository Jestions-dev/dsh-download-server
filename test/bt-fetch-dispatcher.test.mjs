/**
 * 种子的 HTTPS 请求必须走 undici 的 fetch，否则传进去的 dispatcher 不认。
 *
 * Node 内置的 undici 与 npm 上的 undici 是两份实现，handler 接口不兼容：
 * 把用户态 Agent 传给全局 fetch 会得到 `invalid onRequestStart method`。
 * 装了系统根证书的机器上我们会传一个带 ca 的 Agent，于是种子任务全挂
 * （2026-12-14 在 0.10.6 + DSH 0.3.0 上实测：`torrent-unreachable`）。
 *
 * 这个测试用自签 CA + 本地 HTTPS 服务器复现那条路径：带 dispatcher 时必须能取到
 * .torrent 并解析；不传时自签证书理应失败（并且失败类型仍是「源不可用」）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { Agent } from 'undici'
import { resolveTorrent } from '../lib/bt/transfer.js'
import { encode } from '../lib/bt/bencode.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = path.join(here, 'fixtures', 'tls')

/** 最小合法 .torrent：单文件、单块、20 字节的假 SHA-1。 */
function minimalTorrent() {
  const pieces = Buffer.alloc(20, 0xab)
  const body = encode({
    announce: 'http://tracker.example/announce',
    info: { length: 1, name: 'a.bin', 'piece length': 16384, pieces },
  })
  return { body: Buffer.isBuffer(body) ? body : Buffer.from(body) }
}

async function serveTorrent(t) {
  const key = fs.readFileSync(path.join(fixture, 'server.key'))
  const cert = fs.readFileSync(path.join(fixture, 'server.pem'))
  const { body } = minimalTorrent()
  const server = https.createServer({ key, cert }, (request, response) => {
    response.writeHead(200, { 'content-type': 'application/x-bittorrent', 'content-length': body.length })
    response.end(body)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  return { url: `https://127.0.0.1:${server.address().port}/a.torrent`, ca: fs.readFileSync(path.join(fixture, 'ca.pem'), 'utf8') }
}

test('resolveTorrent works when given a dispatcher (the CA-carrying Agent path)', async (t) => {
  const { url, ca } = await serveTorrent(t)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-bt-disp-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  const dispatcher = new Agent({ connect: { ca: [ca] } })
  t.after(() => dispatcher.close?.())

  const torrent = await resolveTorrent({
    sources: [url],
    cachePath: path.join(dir, 'info.bencode'),
    dispatcher,
    signal: AbortSignal.timeout(20_000),
  })

  assert.equal(torrent.name, 'a.bin')
  assert.equal(torrent.pieceCount, 1)
  assert.equal(torrent.files.length, 1)
})

test('without a dispatcher the self-signed source is still refused', async (t) => {
  const { url } = await serveTorrent(t)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dls-bt-plain-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

  await assert.rejects(
    () =>
      resolveTorrent({
        sources: [url],
        cachePath: path.join(dir, 'info.bencode'),
        signal: AbortSignal.timeout(20_000),
      }),
    /no usable source/,
  )
})
