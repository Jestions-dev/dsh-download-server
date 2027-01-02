// 校验失败的处置链，以及「直连通道只信 .part 的字节」这条不变量。
//
// 这两个东西是同一个缺陷的两面：
//   校验失败后若不删成品、不归零进度，重试会拿「已满的检查点」去发
//   Range: bytes=<total>-，服务器回 416，三次烧完变成 failed，而坏文件还留在盘上。
//   直连通道若把外部传来的字节数当进度，就会把后半段追加到一个新文件里，
//   产出一个缺头的文件 —— 不抛错。

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { Queue } from '../lib/queue.js'
import { Transport } from '../lib/transport.js'

const SIZE = 256 * 1024
const GOOD = Buffer.alloc(SIZE, 0x41)
/** Same length as GOOD, one byte different: a mirror that lies without changing size. */
const BAD = Buffer.from(GOOD)
BAD[123] ^= 0xff
const GOOD_SHA = createHash('sha256').update(GOOD).digest('hex')

/**
 * Serve one fixed body with Range support and record every request, so a test can
 * assert not only the outcome but the requests that produced it.
 */
async function serve(body) {
  const log = []
  const server = http.createServer((req, res) => {
    const range = req.headers.range ?? null
    const entry = { method: req.method, range, status: 200 }
    log.push(entry)

    const send = (status, buf, headers = {}) => {
      entry.status = status
      res.statusCode = status
      for (const [key, value] of Object.entries(headers)) res.setHeader(key, value)
      res.end(req.method === 'HEAD' ? undefined : buf)
    }

    const matched = /^bytes=(\d+)-$/.exec(range ?? '')
    if (matched) {
      const start = Number(matched[1])
      if (start >= body.length) return send(416, Buffer.alloc(0))
      const slice = body.subarray(start)
      return send(206, slice, {
        'content-range': `bytes ${start}-${body.length - 1}/${body.length}`,
        'content-length': String(slice.length),
      })
    }
    return send(200, body, { 'content-length': String(body.length) })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, log, url: `http://127.0.0.1:${server.address().port}/f.bin` }
}

function memoryDomain() {
  const table = new Map()
  return {
    table: () => ({
      entries: () => table.entries(),
      keys: () => table.keys(),
      get: (key) => table.get(key),
      put: async (key, value) => void table.set(key, value),
      delete: async (key) => table.delete(key),
    }),
    global: {
      _v: { nextSeq: 1 },
      get() {
        return this._v
      },
      async set(value) {
        this._v = value
      },
    },
    _table: table,
  }
}

function makeQueue(transport) {
  const t = transport ?? new Transport({}, () => {})
  t.mode = 'direct'
  return new Queue({
    domain: memoryDomain(),
    transport: t,
    config: {
      maxConcurrentJobs: 1,
      connectionsPerJob: 4,
      speedLimitKbps: 0,
      checkpointSeconds: 0.01,
      autoResumeOnHostRestart: false,
    },
    log: () => {},
  })
}

const caller = (session) => ({ workspace: 'w', session })
const scratchDir = () => fs.mkdtemp(path.join(os.tmpdir(), 'dls-content-'))

async function waitTerminal(queue, id, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const view = queue.get(id)
    if (!view || ['completed', 'failed', 'canceled'].includes(view.state) || Date.now() > deadline) return view
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

// ------------------------------------------------------- 校验失败的处置链

test('content mismatch discards the bad file instead of asking for a full-length range', async () => {
  const source = await serve(BAD)
  const dir = await scratchDir()
  const queue = makeQueue()
  try {
    const dest = path.join(dir, 'bad.bin')
    const job = await queue.enqueue({ urls: [source.url], destPath: dest, expectSha256: GOOD_SHA }, caller('s1'))
    const done = await waitTerminal(queue, job.id)

    assert.equal(done.state, 'failed')
    assert.match(done.lastError, /every candidate source/)
    // The old behaviour left a 256 KB wrong file on disk under the final name.
    await assert.rejects(() => fs.stat(dest), { code: 'ENOENT' }, 'the wrong bytes must not survive')
    // And every retry used to be a 416 against an already-complete file.
    const gets = source.log.filter((entry) => entry.method === 'GET')
    assert.equal(gets.filter((entry) => entry.status === 416).length, 0, 'no request may overshoot the body')
    assert.equal(done.attempts, 0, 'a content failure is not a network attempt')
  } finally {
    await queue.close()
    source.server.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a source caught lying is skipped and the next candidate is used', async () => {
  const liar = await serve(BAD)
  const honest = await serve(GOOD)
  const dir = await scratchDir()
  const queue = makeQueue()
  try {
    const dest = path.join(dir, 'ok.bin')
    const job = await queue.enqueue(
      { urls: [liar.url, honest.url], destPath: dest, expectSha256: GOOD_SHA },
      caller('s1'),
    )
    const done = await waitTerminal(queue, job.id)

    assert.equal(done.state, 'completed')
    assert.ok((await fs.readFile(dest)).equals(GOOD), 'the honest source must win')
    assert.deepEqual(done.badSources, [liar.url], 'the liar is reported, not silently forgiven')
    assert.equal(
      liar.log.filter((entry) => entry.method === 'GET').length,
      1,
      'the liar gets exactly one chance per job',
    )
  } finally {
    await queue.close()
    liar.server.close()
    honest.server.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('two sources that both lie end as failed with the reason recorded', async () => {
  const a = await serve(BAD)
  const b = await serve(BAD)
  const dir = await scratchDir()
  const queue = makeQueue()
  try {
    const job = await queue.enqueue(
      { urls: [a.url, b.url], destPath: path.join(dir, 'nope.bin'), expectSha256: GOOD_SHA },
      caller('s1'),
    )
    const done = await waitTerminal(queue, job.id)

    assert.equal(done.state, 'failed')
    assert.match(done.lastError, /every candidate source returned the wrong bytes/)
    assert.equal(done.badSources.length, 2)
  } finally {
    await queue.close()
    a.server.close()
    b.server.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a matching digest still completes normally', async () => {
  const source = await serve(GOOD)
  const dir = await scratchDir()
  const queue = makeQueue()
  try {
    const dest = path.join(dir, 'good.bin')
    const job = await queue.enqueue({ urls: [source.url], destPath: dest, expectSha256: GOOD_SHA }, caller('s1'))
    const done = await waitTerminal(queue, job.id)
    assert.equal(done.state, 'completed')
    assert.ok((await fs.readFile(dest)).equals(GOOD))
    assert.equal(done.badSources, undefined, 'no source may be blamed')
  } finally {
    await queue.close()
    source.server.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

// ------------------------------------------- 直连通道只信 .part 的字节

test('without a part file the transfer starts at zero and sends no Range', async () => {
  const source = await serve(GOOD)
  const dir = await scratchDir()
  try {
    const dest = path.join(dir, 'plain.bin')
    const transport = new Transport({}, () => {})
    transport.mode = 'direct'
    await transport.transfer({ urls: [source.url], destPath: dest })

    const gets = source.log.filter((entry) => entry.method === 'GET')
    assert.equal(gets.length, 1)
    assert.equal(gets[0].range, null, 'nothing on disk means nothing to resume from')
    assert.ok((await fs.readFile(dest)).equals(GOOD))
  } finally {
    source.server.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a part file is the only resume offset, whatever a caller believes', async () => {
  const source = await serve(GOOD)
  const dir = await scratchDir()
  try {
    const dest = path.join(dir, 'resumed.bin')
    const keep = 1000
    await fs.writeFile(`${dest}.part`, GOOD.subarray(0, keep))

    const transport = new Transport({}, () => {})
    transport.mode = 'direct'
    await transport.transfer({ urls: [source.url], destPath: dest })

    const gets = source.log.filter((entry) => entry.method === 'GET')
    assert.equal(gets[0].range, `bytes=${keep}-`, 'the part length decides the offset')
    assert.ok((await fs.readFile(dest)).equals(GOOD), 'the merged result must be whole')
  } finally {
    source.server.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a complete part file is promoted without downloading again', async () => {
  const source = await serve(GOOD)
  const dir = await scratchDir()
  try {
    const dest = path.join(dir, 'promoted.bin')
    await fs.writeFile(`${dest}.part`, GOOD)

    const transport = new Transport({}, () => {})
    transport.mode = 'direct'
    const result = await transport.transfer({ urls: [source.url], destPath: dest })

    assert.equal(result.bytes, GOOD.length)
    assert.equal(source.log.filter((entry) => entry.method === 'GET').length, 0, 'no body request is needed')
    assert.ok((await fs.readFile(dest)).equals(GOOD))
  } finally {
    source.server.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('a part file larger than the body is discarded rather than trusted', async () => {
  const source = await serve(GOOD)
  const dir = await scratchDir()
  try {
    const dest = path.join(dir, 'oversized.bin')
    await fs.writeFile(`${dest}.part`, Buffer.alloc(GOOD.length + 4096, 0x42))

    const transport = new Transport({}, () => {})
    transport.mode = 'direct'
    await transport.transfer({ urls: [source.url], destPath: dest })

    const gets = source.log.filter((entry) => entry.method === 'GET')
    assert.equal(gets[0].range, null, 'junk from another body must not become an offset')
    assert.ok((await fs.readFile(dest)).equals(GOOD))
  } finally {
    source.server.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
