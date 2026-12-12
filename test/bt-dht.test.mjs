/**
 * BEP 5 DHT: the protocol shape, verified against a fake node on loopback.
 *
 * This node cannot reach a real DHT (the machine's network drops outbound UDP
 * except DNS), so these tests exercise the parts that would otherwise be pure
 * faith: transaction ids, 26-byte node lists, tokens, and that a malformed
 * packet cannot take the process down.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import crypto from 'node:crypto'
import { Dht } from '../lib/bt/dht.js'
import { decode, encode } from '../lib/bt/bencode.js'

/** A loopback KRPC responder with canned answers and an optional hook. */
async function fakeNode(t, { onQuery } = {}) {
  const socket = dgram.createSocket('udp4')
  const seen = []
  const nodeId = crypto.randomBytes(20)
  socket.on('message', (packet, remote) => {
    let query
    try {
      query = decode(packet, 0).value
    } catch {
      return
    }
    if (!query || query.y?.toString() !== 'q') return
    const method = query.q.toString()
    const entry = { method, tx: Buffer.from(query.t), args: query.a, from: remote }
    seen.push(entry)
    const custom = onQuery?.(method, query, remote, seen.length)
    if (custom) {
      if (custom.reply) socket.send(encode(custom.reply), remote.port, remote.address)
      return
    }
    const reply = { t: query.t, y: 'r', r: { id: nodeId } }
    if (method === 'find_node') {
      // A real neighbour: reachable, and a different id from the responder.
      reply.r.nodes = Buffer.concat([crypto.createHash('sha1').update('peer').digest(), pack('127.0.0.1', socket.address().port)])
    }
    if (method === 'get_peers') {
      reply.r.token = Buffer.from('tok-123')
      reply.r.values = [pack('10.9.8.7', 6881), pack('10.9.8.8', 6882)]
    }
    socket.send(encode(reply), remote.port, remote.address)
  })
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve))
  t.after(() => {
    try {
      socket.close()
    } catch {
      /* already closed */
    }
  })
  return { socket, port: socket.address().port, nodeId, seen }
}

function pack(host, port) {
  const compact = Buffer.alloc(6)
  host.split('.').forEach((byte, index) => {
    compact[index] = Number(byte)
  })
  compact.writeUInt16BE(port, 4)
  return compact
}

function makeDht(t, { port, id, log } = {}) {
  const dht = new Dht({
    nodeId: id ?? crypto.randomBytes(20),
    bootstrap: [{ host: '127.0.0.1', port }],
    timeoutMs: 800,
    log,
  })
  t.after(() => dht.stop())
  return dht
}

test('dht: bootstrap teaches the routing table', async (t) => {
  const fake = await fakeNode(t)
  const dht = makeDht(t, { port: fake.port })
  await dht.start()
  assert.equal(dht.stats().bound, true)
  assert.ok(dht.stats().nodes >= 1, 'the answered node should be remembered')
  assert.equal(dht.stats().queries, 1)
})

test('dht: get_peers returns the compact peers the node advertised', async (t) => {
  const fake = await fakeNode(t)
  const dht = makeDht(t, { port: fake.port })
  await dht.start()

  const infoHash = crypto.randomBytes(20)
  const result = await dht.getPeers(infoHash, { timeoutMs: 3000 })
  assert.deepEqual(result.peers.map((peer) => `${peer.host}:${peer.port}`).sort(), [
    '10.9.8.7:6881',
    '10.9.8.8:6882',
  ])
  // The query must carry a 20-byte info_hash and a 2-byte transaction id.
  const query = fake.seen.find((entry) => entry.method === 'get_peers')
  assert.equal(query.args.info_hash.length, 20)
  assert.equal(query.tx.length, 2)
})

test('dht: announce_peer echoes the token from get_peers', async (t) => {
  const fake = await fakeNode(t)
  const dht = makeDht(t, { port: fake.port })
  await dht.start()

  const infoHash = crypto.randomBytes(20)
  const result = await dht.announcePeer(infoHash, 6881)
  assert.equal(result.announced, true)

  const announce = fake.seen.find((entry) => entry.method === 'announce_peer')
  assert.ok(announce, 'announce_peer should have been sent')
  assert.equal(announce.args.token.toString(), 'tok-123', 'the token from get_peers')
  assert.equal(announce.args.port, 6881)
  assert.equal(announce.args.info_hash.length, 20)
})

test('dht: garbage and truncated packets are ignored, and the node keeps working', async (t) => {
  const fake = await fakeNode(t)
  const dht = makeDht(t, { port: fake.port })
  await dht.start()

  // Send rubbish straight at the node's socket.
  const address = dht.socket.address()
  const thrower = dgram.createSocket('udp4')
  t.after(() => {
    try {
      thrower.close()
    } catch {
      /* already closed */
    }
  })
  for (const packet of [Buffer.from([0x01]), Buffer.from('not bencode'), Buffer.alloc(3), Buffer.from('de')]) {
    thrower.send(packet, address.port, '127.0.0.1')
  }
  await new Promise((resolve) => setTimeout(resolve, 100))

  // Still alive: a real query still works.
  const result = await dht.getPeers(crypto.randomBytes(20), { timeoutMs: 3000 })
  assert.equal(result.peers.length, 2)
})

test('dht: stop() is idempotent and settles a lookup in flight', async (t) => {
  const fake = await fakeNode(t, { onQuery: () => ({ reply: undefined }) }) // never answers
  const dht = makeDht(t, { port: fake.port })
  await dht.start()

  const pending = dht.getPeers(crypto.randomBytes(20), { timeoutMs: 5000 })
  await new Promise((resolve) => setTimeout(resolve, 50))
  dht.stop()
  dht.stop()

  const result = await pending
  assert.deepEqual(result.peers, [])
  assert.equal(dht.stats().bound, false)
})

test('dht: rejects a bad node id instead of sending nonsense', () => {
  assert.throws(() => new Dht({ nodeId: Buffer.alloc(19) }), TypeError)
  assert.throws(() => new Dht({ nodeId: 'x' }), TypeError)
})
