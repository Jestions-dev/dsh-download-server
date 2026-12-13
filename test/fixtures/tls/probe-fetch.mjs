/**
 * 子进程：起一个用测试证书的 HTTPS 服务器，然后用**真实的那条代码路径**
 * （lib/engine/open.js 的 openViaNode）去访问它。
 *
 * 为什么要在子进程里跑：`trustedCertificates()` 读的是 `NODE_EXTRA_CA_CERTS`，
 * 而那个环境变量只在进程启动时读一次。父进程无法在运行中改它，所以注入私有根
 * 只能靠「重新起一个进程」。
 *
 * 输出：最后一行是 JSON（父进程解析）。
 */

import fs from 'node:fs'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openViaNode } from '../../../lib/engine/open.js'
import { trustSummary } from '../../../lib/ca.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const key = fs.readFileSync(path.join(here, 'server.key'))
const cert = fs.readFileSync(path.join(here, 'server.pem'))

const server = https.createServer({ key, cert }, (request, response) => {
  response.writeHead(200, { 'content-type': 'text/plain', 'content-length': '7' })
  response.end('trusted')
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const { port } = server.address()
const url = `https://127.0.0.1:${port}/`

try {
  const response = await openViaNode({ url, method: 'GET' })
  const chunks = []
  for await (const chunk of response.body) chunks.push(chunk)
  response.close?.()
  console.log(
    JSON.stringify({
      ok: true,
      status: response.status,
      body: Buffer.concat(chunks).toString('utf8'),
      trust: trustSummary(),
    }),
  )
} catch (error) {
  console.log(
    JSON.stringify({
      ok: false,
      code: error?.code ?? null,
      message: String(error?.message ?? error),
      trust: trustSummary(),
    }),
  )
} finally {
  await new Promise((resolve) => server.close(resolve))
}
