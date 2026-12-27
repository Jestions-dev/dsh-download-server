import assert from 'node:assert/strict'
import test from 'node:test'
import { Queue } from '../lib/queue.js'
import { registerTools } from '../lib/tools.js'

function rawTable(map) {
  return {
    entries: () => map.entries(),
    keys: () => map.keys(),
    get: (key) => map.get(key),
    put: async (key, value) => void map.set(key, value),
    delete: async (key) => map.delete(key),
  }
}

function toolHarness(queue) {
  const definitions = new Map()
  const listeners = new Map()
  const ctx = {
    inject(_services, callback) {
      callback({ tools: { register: (definition) => definitions.set(definition.name, definition) } })
    },
    on(event, listener) {
      let set = listeners.get(event)
      if (!set) listeners.set(event, (set = new Set()))
      set.add(listener)
      return () => set.delete(listener)
    },
  }
  registerTools({ ctx, queue, config: {} })
  return {
    definitions,
    emit(event, payload) {
      for (const listener of [...(listeners.get(event) ?? [])]) listener(payload)
    },
    listenerCount(event) {
      return listeners.get(event)?.size ?? 0
    },
  }
}

function controllableQueue() {
  const job = {
    id: 'J#42',
    seq: 42,
    state: 'running',
    dest: 'D:/downloads/big.bin',
    bytesTotal: 1000,
    bytesDone: 10,
  }
  const calls = []
  return {
    job,
    calls,
    async wait(id, timeoutMs, signal) {
      calls.push({ id, timeoutMs, signal })
      assert.equal(id, 'J#42')
      return await new Promise((resolve) => {
        let timer
        const finish = () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', finish)
          resolve({ ...job })
        }
        signal?.addEventListener('abort', finish, { once: true })
        timer = setTimeout(finish, timeoutMs)
        if (signal?.aborted) finish()
      })
    },
  }
}

function fakeAgent(id = 'agent-1') {
  return { id, sessionId: `session-${id}`, inbox: { nextStep: [] } }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('download_wait returns interrupted on user steering and leaves the job running', async () => {
  const queue = controllableQueue()
  const harness = toolHarness(queue)
  const agent = fakeAgent()
  const other = fakeAgent('agent-2')
  const exec = { agent, rootCallId: 'call-1', signal: new AbortController().signal }

  const pending = harness.definitions.get('download_wait').execute({ id: 'J#42', timeoutSeconds: 600 }, exec)
  await flush()
  assert.equal(harness.listenerCount('agent/inbox/inserted'), 1)

  harness.emit('agent/inbox/inserted', { agent: other })
  await delay(30)
  assert.equal(queue.calls[0].signal.aborted, false, 'another agent must not end this wait')

  agent.inbox.nextStep.push({ id: 'steering-1' })
  harness.emit('agent/inbox/inserted', { agent })
  const result = await pending

  assert.equal(result.ok, true)
  assert.equal(result.interrupted, true)
  assert.equal(result.job.state, 'running', 'yielding the wait must not pause or cancel the download')
  assert.equal(queue.calls[0].signal.aborted, true)
  assert.equal(queue.calls[0].timeoutMs, 600_000)
  assert.equal(harness.listenerCount('agent/inbox/inserted'), 0, 'the per-call listener must be released')
})

test('download_wait does not spin on steering already reported inside one tool call', async () => {
  const queue = controllableQueue()
  const harness = toolHarness(queue)
  const agent = fakeAgent()
  agent.inbox.nextStep.push({ id: 'steering-1' })
  const first = { agent, rootCallId: 'program-1', signal: new AbortController().signal }

  const firstResult = await harness.definitions.get('download_wait').execute({ id: 'J#42' }, first)
  assert.equal(firstResult.interrupted, true, 'pending steering returns immediately')

  let settled = false
  const second = { agent, rootCallId: 'program-1', signal: new AbortController().signal }
  const pending = harness.definitions.get('download_wait').execute({ id: 'J#42' }, second).then((result) => {
    settled = true
    return result
  })
  await flush()
  await delay(40)
  assert.equal(settled, false, 'the same already-reported input must not wake the next wait')

  agent.inbox.nextStep.push({ id: 'steering-2' })
  harness.emit('agent/inbox/inserted', { agent })
  const secondResult = await pending
  assert.equal(secondResult.interrupted, true)
})

test('download_wait reports completion rather than interruption when the job is already terminal', async () => {
  const queue = controllableQueue()
  const harness = toolHarness(queue)
  const agent = fakeAgent()
  agent.inbox.nextStep.push({ id: 'steering-1' })
  queue.job.state = 'completed'
  queue.job.bytesDone = 1000

  const result = await harness.definitions.get('download_wait').execute(
    { id: 'J#42' },
    { agent, rootCallId: 'call-1', signal: new AbortController().signal },
  )
  assert.equal(result.ok, true)
  assert.equal(result.job.state, 'completed')
  assert.equal(result.interrupted, undefined)
})

test('download_wait observes exec.signal and aborts without touching the job', async () => {
  const queue = controllableQueue()
  const harness = toolHarness(queue)
  const controller = new AbortController()
  const reason = new Error('turn cancelled')
  const pending = harness.definitions.get('download_wait').execute(
    { id: 'J#42', timeoutSeconds: 600 },
    { agent: fakeAgent(), rootCallId: 'call-1', signal: controller.signal },
  )
  await flush()
  const started = Date.now()
  controller.abort(reason)
  await assert.rejects(pending, (error) => error === reason)
  assert.ok(Date.now() - started < 1000, 'cancellation must wake the wait promptly')
  assert.equal(queue.job.state, 'running')
  assert.equal(harness.listenerCount('agent/inbox/inserted'), 0)
})

test('Queue.wait leaves promptly when its signal aborts and keeps the job active', async () => {
  const raw = new Map()
  const queue = new Queue({
    domain: { table: () => rawTable(raw) },
    transport: {},
    engine: {},
    config: {},
    log: () => {},
  })
  await queue.jobs.put('J#42', {
    id: 'J#42',
    seq: 42,
    ownerWorkspace: 'w',
    ownerSession: 's',
    urls: ['https://example.test/big.bin'],
    destPath: 'D:/downloads/big.bin',
    state: 'running',
    bytesTotal: 1000,
    bytesCheckpoint: 10,
    attempts: 1,
  })
  const controller = new AbortController()
  const started = Date.now()
  const pending = queue.wait('J#42', 60_000, controller.signal)
  setTimeout(() => controller.abort(new Error('user steering')), 30)
  const view = await pending
  assert.ok(Date.now() - started < 1500, 'Queue.wait must stop its timer when the signal aborts')
  assert.equal(view.id, 'J#42')
  assert.equal(view.state, 'running')
  assert.equal(raw.get('j42').state, 'running')
})

test('download_enqueue description uses the broadened scope consistently', () => {
  const harness = toolHarness(controllableQueue())
  const enqueue = harness.definitions.get('download_enqueue').description
  assert.match(enqueue, /first whenever the user asks to download a file/i)
  assert.match(enqueue, /any size/i)
  assert.match(enqueue, /small files and single-connection downloads included/i)
  assert.match(enqueue, /Do not pre-probe/i)
  assert.match(enqueue, /webpage or text fetches/i)
  assert.doesNotMatch(enqueue, /one-off small file is still faster/i)

  const wait = harness.definitions.get('download_wait').description
  assert.match(wait, /user sends new input/i)
  assert.match(wait, /interrupted is true/i)
})
