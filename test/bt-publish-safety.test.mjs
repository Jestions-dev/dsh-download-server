import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { encode } from '../lib/bt/bencode.js'
import { BtEngine } from '../lib/bt/engine.js'
import { parseTorrent } from '../lib/bt/metainfo.js'

const PAYLOAD = Buffer.from('verified torrent payload')

function multiFileTorrent() {
  const pieces = crypto.createHash('sha1').update(PAYLOAD).digest()
  return parseTorrent(
    encode({
      info: {
        name: 'bundle',
        'piece length': 1024,
        pieces,
        files: [
          { length: 0, path: ['empty.txt'] },
          { length: PAYLOAD.length, path: ['data.bin'] },
        ],
      },
    }),
  )
}

async function completeEngine(dir) {
  const torrent = multiFileTorrent()
  assert.equal(torrent.files.length, 2)
  assert.equal(torrent.pieceCount, 1)
  const blobPath = path.join(dir, 'blob')
  await fs.writeFile(blobPath, PAYLOAD)
  const engine = new BtEngine({ torrent, blobPath })
  engine.picker.markVerified(0)
  assert.equal(engine.complete, true)
  return engine
}

test('#8 H3：零字节种子成员发布时替换硬链接，不截断链接另一端的文件', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-bt-empty-hardlink-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const out = path.join(dir, 'out')
  await fs.mkdir(out)
  const victim = path.join(dir, 'victim.txt')
  await fs.writeFile(victim, 'do not truncate me')
  await fs.link(victim, path.join(out, 'empty.txt'))
  const engine = await completeEngine(dir)

  const result = await engine.publish(out)

  assert.deepEqual(result.files.sort(), [path.join(out, 'data.bin'), path.join(out, 'empty.txt')].sort())
  assert.equal(await fs.readFile(victim, 'utf8'), 'do not truncate me', 'the other hard-link name must survive')
  assert.equal((await fs.stat(victim)).nlink, 1, 'publishing must replace the link, not write through it')
  assert.equal((await fs.readFile(path.join(out, 'empty.txt'))).length, 0)
  assert.deepEqual(await fs.readFile(path.join(out, 'data.bin')), PAYLOAD)
})

test('#8 H3：最终文件组件是符号链接时，整个种子发布在写入前被拒绝', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-bt-empty-symlink-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const out = path.join(dir, 'out')
  await fs.mkdir(out)
  const victim = path.join(dir, 'victim.txt')
  await fs.writeFile(victim, 'do not truncate me')
  try {
    await fs.symlink(victim, path.join(out, 'empty.txt'), 'file')
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.skip(`cannot create a file symlink here: ${error.message}`)
      return
    }
    throw error
  }
  const engine = await completeEngine(dir)

  await assert.rejects(
    () => engine.publish(out),
    (error) => error.code === 'bt-publish' && /refusing to publish through a link/.test(error.message),
  )
  assert.equal(await fs.readFile(victim, 'utf8'), 'do not truncate me')
  await assert.rejects(() => fs.readFile(path.join(out, 'data.bin')), /ENOENT/, 'validate all targets before publishing any member')
})
