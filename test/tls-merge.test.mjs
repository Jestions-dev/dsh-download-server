/**
 * 系统根证书合并的端到端测试（issue #10 的回归）。
 *
 * 用一个自签 CA 扮「机器上装了自签根证书」：子进程通过 `NODE_EXTRA_CA_CERTS`
 * 拿到它，然后走 `openViaNode` 的真实代码路径去访问一台用该 CA 签发的 HTTPS 服务器。
 *
 * 两个方向都测，否则「合并生效」没有证据：
 *   反例：不注入 → 自签证书必须被拒（证明这台服务器确实不被默认信任）
 *   正例：注入   → 必须握手成功，且信任列表恰好长一条
 *
 * 两个细节：
 *
 * - 不写死任何数量。这台机器本身可能已经多出若干系统根（作者的机器是 49 条），
 *   所以断言用**两次运行的差值**，与运行环境无关。
 * - `NODE_EXTRA_CA_CERTS` 会被 Node 折进 `default`，也就是我们的「基线」里，因此
 *   `systemAdded`（相对基线的增量）**不变**，只有 `total` 会 +1。真实场景里自签根
 *   在操作系统仓库中，落的是 'system'，那时 `systemAdded` +1 —— 两条来源都要能合并，
 *   测试用 extra 是因为它不需要往系统里装东西。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = path.join(here, 'fixtures', 'tls')
const probe = path.join(fixture, 'probe-fetch.mjs')
const caPath = path.join(fixture, 'ca.pem')

/** @param {string | undefined} extraCa */
function run(extraCa) {
  const env = { ...process.env }
  if (extraCa === undefined) delete env.NODE_EXTRA_CA_CERTS
  else env.NODE_EXTRA_CA_CERTS = extraCa

  const result = spawnSync(process.execPath, [probe], { encoding: 'utf8', env, timeout: 30_000 })
  const line = String(result.stdout ?? '')
    .trim()
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .pop()
  if (!line) {
    throw new Error(`probe produced no JSON\nstdout: ${result.stdout}\nstderr: ${result.stderr}`)
  }
  return JSON.parse(line)
}

const untrusted = run(undefined)
const trusted = run(caPath)

test('a private CA is rejected when it is not in the trust list', () => {
  assert.equal(untrusted.ok, false, 'a self-signed server must not be trusted by default')
  assert.match(
    String(untrusted.code ?? untrusted.message),
    /CERT|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO/i,
    `expected a certificate error, got ${untrusted.code} ${untrusted.message}`,
  )
})

test('the same CA is trusted once it reaches the merge', () => {
  assert.equal(trusted.ok, true, `handshake should succeed: ${trusted.message ?? ''}`)
  assert.equal(trusted.status, 200)
  assert.equal(trusted.body, 'trusted')
  // Exactly one root was added: ours. Absolute numbers depend on the machine.
  assert.equal(
    trusted.trust.total - untrusted.trust.total,
    1,
    `one CA should be added, got ${JSON.stringify({ untrusted: untrusted.trust, trusted: trusted.trust })}`,
  )
  // It arrived through NODE_EXTRA_CA_CERTS, which Node folds into `default` (our
  // baseline), so the relative "added by the system" counter stays put.
  assert.equal(trusted.trust.systemAdded, untrusted.trust.systemAdded)
})
