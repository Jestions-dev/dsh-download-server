/**
 * Credentials must not reach `download_status` or the logs (audit 2026-12-12,
 * issue #8 H4). The record keeps the real URL — it has to, that is what gets
 * downloaded — but every read-side surface gets the redacted one.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { redactUrl, redactText } from '../lib/redact.js'
import { Queue } from '../lib/queue.js'

test('redact: userinfo and secret query parameters are masked', () => {
  const url = 'https://user:secret@example.com/private/file.bin?token=abc123&path=/x&X-Amz-Signature=deadbeef'
  const out = redactUrl(url)
  assert.ok(!out.includes('secret'), 'password must not survive')
  assert.ok(!out.includes('abc123'), 'token must not survive')
  assert.ok(!out.includes('deadbeef'), 'signature must not survive')
  assert.ok(out.includes('example.com'), 'the host stays readable')
  assert.ok(out.includes('/private/file.bin'), 'the path stays readable')
})

test('redact: a plain URL is returned unchanged', () => {
  const url = 'https://example.com/a/b.bin?size=large'
  assert.equal(redactUrl(url), url)
})

test('redact: free text has every URL redacted', () => {
  const message = 'mirror https://cdn.example/x?passkey=hunter2 failed; next http://h/a.bin ok'
  const out = redactText(message)
  assert.ok(!out.includes('hunter2'))
  assert.ok(out.includes('cdn.example'))
  assert.ok(out.includes('http://h/a.bin'))
})

function memoryDomain() {
  const table = new Map()
  return {
    table: () => ({
      entries: () => table.entries(),
      keys: () => table.keys(),
      get: (key) => table.get(key),
      put: async (key, value) => void table.set(key, value),
      delete: async (key) => void table.delete(key),
      deleteMany: async (keys) => {
        let removed = 0
        for (const key of keys) if (table.delete(key)) removed += 1
        return removed
      },
    }),
    global: { _v: { nextSeq: 1 }, get() { return this._v }, async set(value) { this._v = value } },
    _table: table,
  }
}

test('status: the view never shows the credential the job is downloading with', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dls-redact-'))

  const queue = new Queue({
    domain: memoryDomain(),
    transport: { async transfer() { return { bytes: 0, total: 0 } } },
    config: { maxConcurrentJobs: 1, connectionsPerJob: 1, speedLimitKbps: 0, checkpointSeconds: 999, autoResumeOnHostRestart: false },
    log: () => {},
  })
  t.after(async () => {
    // Let the in-flight job settle before Windows removes the directory it writes into.
    await queue.close()
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })

  const secret = 'https://cdn.example.com/f.bin?X-Amz-Signature=SUPERSECRET&Expires=1'
  const job = await queue.enqueue({ urls: [secret], destPath: path.join(dir, 'f.bin') }, { workspace: 'w', session: 's' })
  const view = queue.get(job.id)
  assert.ok(!JSON.stringify(view).includes('SUPERSECRET'), 'the signature must not reach the view')
  assert.ok(view.urls[0].includes('cdn.example.com'))
})
