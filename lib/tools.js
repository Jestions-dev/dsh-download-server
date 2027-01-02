import { CLEANUP_SCOPES, DEFAULT_SCOPE, QueueError } from './queue.js'
import { readService, resolveAccess } from './access.js'
import { mark, markFailure } from './bootlog.js'
import { redactText } from './redact.js'
import { isTerminal } from './types.js'

/**
 * Turn a domain-level failure into a canonical value instead of an exception.
 * Only unexpected failures propagate as errors.
 * @param {unknown} error
 */
function fail(error) {
  if (error instanceof QueueError) {
    return { ok: false, code: error.code, message: error.message }
  }
  throw error
}

/**
 * Newest job first.
 *
 * The view carries `seq` since 0.10.2; records written by older versions may not,
 * so the id is parsed as a fallback. Sorting by neither (the 0.10.0 behaviour)
 * silently left storage order in place, which is oldest first.
 *
 * @param {Array<{ id?: string, seq?: number }>} jobs
 * @returns {Array<any>}
 */
/**
 * Accept 3 and "3" alike. Tool arguments arrive as whatever the caller typed, and
 * silently ignoring a filter is worse than coercing it (issue #10).
 *
 * @param {unknown} value
 * @returns {number | undefined}
 */
export function normalizeLimit(value) {
  const raw = typeof value === 'string' ? Number(value) : value
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 && raw <= 500 ? raw : undefined
}

/**
 * Tool arguments arrive as whatever the caller typed — `"1"` is common enough that
 * silently dropping a connection count is a real failure mode (issue #10 review).
 *
 * @param {unknown} value
 * @returns {number | undefined}
 */
export function normalizeConnections(value) {
  const raw = typeof value === 'string' ? Number(value) : value
  return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 && raw <= 64 ? raw : undefined
}

/**
 * `"true"` is not `true`. Comparing with `=== true` silently treated a string as
 * false, which reads as "the filter did nothing".
 *
 * @param {unknown} value
 * @returns {boolean | undefined} undefined when the value is not a recognisable boolean
 */
export function asBoolean(value) {
  if (value === true || value === false) return value
  if (typeof value === 'string') {
    const lowered = value.trim().toLowerCase()
    if (lowered === 'true') return true
    if (lowered === 'false') return false
  }
  return undefined
}

export function sortNewestFirst(jobs) {
  const ordinalOf = (job) => {
    if (Number.isSafeInteger(job?.seq)) return job.seq
    const match = /^J#(\d+)$/.exec(String(job?.id ?? ''))
    return match ? Number(match[1]) : 0
  }
  return [...jobs].sort((a, b) => ordinalOf(b) - ordinalOf(a))
}

/**
 * Every DLS tool returns one canonical JSON object.
 * `ToolDefinition.output` is mandatory and its `render` is mandatory too, so the
 * shape lives here instead of being repeated seven times.
 */
const CANONICAL_OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
}

/**
 * Best-effort caller identity. DSH's tool execution context is the only source;
 * when a field is missing we fall back to a stable placeholder so the queue
 * still behaves sanely in a single-session profile.
 * @param {any} exec
 */
export function resolveCaller(exec) {
  const agent = exec?.agent
  const session =
    agent?.sessionId ?? agent?.session?.id ?? exec?.session?.id ?? exec?.sessionId ?? 'local'
  const workspace =
    agent?.workspaceId ?? agent?.workspace?.id ?? exec?.workspaceId ?? 'local'
  return { workspace: String(workspace), session: String(session) }
}

/**
 * Register the seven DLS tools.
 *
 * @param {object} deps
 * @param {any} deps.ctx
 * @param {import('./queue.js').Queue} deps.queue
 * @param {object} deps.config
 */
export function registerTools({ ctx, queue, config }) {
  mark('registerTools enter')

  ctx.inject(['tools'], (scope) => {
    try {
      mark('tools inject fired', `hasTools=${typeof scope?.tools?.register === 'function'}`)
      // One failure shape for every tool: an expected error keeps its code, an
      // unexpected one becomes "internal" with a redacted message. Throwing out of
      // a tool body gives the model no structured result at all.
      const rawTools = scope.tools
      const guard = (execute) => async (args, exec) => {
        try {
          return await execute(args, exec)
        } catch (error) {
          // Let DSH classify a cooperative cancellation as ABORTED instead of
          // turning the signal's reason into an ordinary tool failure.
          if (exec?.signal?.aborted) throw error
          if (error instanceof QueueError) return { ok: false, code: error.code, message: error.message }
          return {
            ok: false,
            code: error?.code ?? 'internal',
            message: redactText(String(error?.message ?? error)),
          }
        }
      }
      const tools = {
        register: (definition) => rawTools.register({ ...definition, execute: guard(definition.execute) }),
      }
      // Next-step input ids already surfaced by download_wait in one model tool
      // call. Mirrors wait_agent: a repeated wait must not spin on the same
      // pending steering message while the surrounding program is still running.
      const reportedInput = new WeakMap()
      const withCaller = (exec) => resolveCaller(exec)
      /** ctx.sandboxPolicy 可能挂在注入 scope 上，也可能挂在根 ctx 上。 */
      const policyCtx = () => (readService(scope, 'sandboxPolicy') ? scope : ctx)

      /**
       * 一次入队多个文件。
       *
       * 为什么要有这个：11-23 的使用报告里，agent 要下 80 个分片，发现 `urls` 是
       * 「同一个文件的多条候选源」而不是「多个文件」，于是调了两次就放弃、改用
       * aria2c -i urls.txt。**批量是 agent 用不用你的分水岭** —— 一个 80 文件的
       * 任务不该需要 80 次工具调用。
       *
       * 先全部校验再入队：宁可一个都不入，也不要入一半然后报错，那样调用方
       * 既不知道哪些进去了，也很难收拾。
       */
      const enqueueMany = async (args, caller, access) => {
        const items = args.items
        const problems = []
        items.forEach((item, index) => {
          if (!item || typeof item !== 'object') problems.push({ index, error: 'item must be an object' })
          else if (!Array.isArray(item.urls) || item.urls.length === 0 || item.urls.some((u) => typeof u !== 'string')) {
            problems.push({ index, error: 'urls must be a non-empty array of strings' })
          } else if (typeof item.dest !== 'string' || item.dest.trim() === '') {
            problems.push({ index, error: 'dest must be a non-empty path' })
          } else if (item.connections !== undefined && normalizeConnections(item.connections) === undefined) {
            problems.push({ index, error: 'connections must be an integer between 1 and 64' })
          } else if (item.channel !== undefined && item.channel !== 'auto' && item.channel !== 'aria2') {
            problems.push({ index, error: 'channel must be "auto" or "aria2"' })
          }
        })
        if (problems.length > 0) {
          return fail(
            new QueueError(
              'bad-argument',
              `invalid items: ${problems.map((p) => `#${p.index} ${p.error}`).join('; ')}`,
            ),
          )
        }

        const jobs = []
        const failed = []
        for (const [index, item] of items.entries()) {
          try {
            const job = await queue.enqueue(
              {
                urls: item.urls,
                destPath: item.dest,
                expectSha256: item.sha256,
                kind: item.kind ?? args.kind,
                headers: item.headers ?? args.headers,
                connections: normalizeConnections(item.connections ?? args.connections),
                channel: item.channel ?? args.channel,
                proxy: item.proxy ?? args.proxy,
              },
              caller,
              { access },
            )
            jobs.push({
              jobId: job.id,
              dest: job.dest,
              state: job.state,
              ...(job.deduplicated ? { deduplicated: true } : {}),
            })
          } catch (error) {
            failed.push({
              index,
              dest: item.dest,
              code: error?.code ?? 'unknown',
              error: error?.message ?? String(error),
            })
          }
        }
        if (jobs.length === 0) {
          return fail(
            new QueueError(
              'bad-state',
              `none of the ${items.length} items could be queued: ` +
                failed.map((f) => `#${f.index} ${f.error}`).join('; '),
            ),
          )
        }
        return {
          ok: true,
          count: jobs.length,
          jobs,
          ...(failed.length > 0 ? { failed } : {}),
        }
      }


      tools.register({
        name: 'download_enqueue',
        output: CANONICAL_OUTPUT,
        description:
          'Queue a download from an HTTP(S) URL, a .torrent URL or a magnet link without blocking. ' +
          'Returns a job id such as J#1042 immediately; use download_wait or download_status to follow it. ' +
          'Use this first whenever the user asks to download a file, for any size — small files and ' +
          'single-connection downloads included. Do not pre-probe the link with curl, wget, PowerShell ' +
          'or plain fetch; DLS handles probing, size and range checks, segmentation, retries, mirror ' +
          'fallback and resume. Ordinary one-off webpage or text fetches are not downloads and can ' +
          'stay on plain fetch. The job survives the turn, the session and a DSH restart. Every session ' +
          'can see every job, but only the owning session can pause, resume or cancel an in-flight one.',
        parameters: {
          type: 'object',
          properties: {
            urls: {
              type: 'array',
              items: { type: 'string' },
              minItems: 1,
              description:
                'Candidate sources, tried in order. Three shapes are accepted: an HTTP(S) file URL, an ' +
                'HTTP(S) URL that serves a .torrent, and a magnet: link. The last two become a torrent ' +
                'job: pieces are verified with the SHA-1 hashes inside the torrent, sources are the swarm ' +
                'plus any web seed (BEP 19), and the job can resume from its piece ledger. A magnet link ' +
                'works when it carries a tracker (tr=) or a web seed (ws=), or when the machine can reach the DHT.',
            },
            kind: {
              type: 'string',
              enum: ['file', 'torrent'],
              description:
                'Force how to read the URLs. Omitted means auto-detect: magnet: and anything ending in ' +
                '.torrent are torrents, everything else is a plain file. Set "torrent" when the URL has ' +
                'no .torrent suffix (for example https://archlinux.org/releng/releases/<ver>/torrent/), ' +
                'and "file" when you want the .torrent file itself saved as a file.',
            },
            dest: {
              type: 'string',
              description:
                'Destination path including the file name, for the single-file form. Absolute is strongly ' +
                'preferred; a relative path is resolved against the plugin host working directory, which ' +
                'is not predictable.',
            },
            sha256: {
              type: 'string',
              description: 'Optional expected SHA-256. The job fails if the finished file does not match.',
            },
            headers: {
              type: 'object',
              description:
                'Optional HTTP request headers sent with every attempt, including mirror probes and ' +
                'resumes. Use this for CDNs that refuse a bare request — Bilibili media needs ' +
                '{"Referer": "https://www.bilibili.com"}, some hosts want a Cookie or User-Agent. ' +
                'Range, Host, Content-Length and similar transport headers cannot be set. ' +
                'Values are stored locally but never echoed back: job output lists header names only.',
              additionalProperties: { type: 'string' },
            },
            connections: {
              type: 'integer',
              description:
                'How many parallel connections to split the file into. Omit to let DLS decide ' +
                '(the default ceiling is 8). Ask for more only when the source is known to tolerate ' +
                'it: many hosts count concurrent ranges per IP and answer 429 — Hetzner allows two. ' +
                'Use 1 for proxies that throttle long-lived connections.',
              minimum: 1,
              maximum: 64,
            },
            channel: {
              type: 'string',
              enum: ['auto', 'aria2'],
              description:
                'Which transport handles this job. Omit to follow plugin config (its default "auto" ' +
                'uses the built-in segmented engine). Explicit "auto" keeps that engine for this job ' +
                'even when global config chooses aria2; "aria2" hands it to aria2c when one is ' +
                'installed, an escape hatch for the rare file the engine mishandles. Without aria2 ' +
                'the job falls back to the engine and says so in the log — it does not fail.',
            },
            proxy: {
              type: 'string',
              description:
                'Which route this job takes. Omit or "auto" to follow the plugin config / env ' +
                '(HTTPS_PROXY, HTTP_PROXY, ALL_PROXY). Use "off" to force a direct connection — ' +
                'the right choice for domestic mirrors, where a proxy only adds a detour. ' +
                'Give an http(s):// or socks5:// URL to route this one job through a specific proxy.',
            },
            items: {
              type: 'array',
              minItems: 1,
              description:
                'Batch form: several files in one call, one job each. Use this instead of calling the tool ' +
                'once per file — 80 shards should be one call, not 80. Give either items or urls + dest, ' +
                'not both. Each item needs its own urls and dest. Top-level headers / connections / proxy / ' +
                'channel apply to every item unless the item overrides them.',
              items: {
                type: 'object',
                properties: {
                  urls: {
                    type: 'array',
                    items: { type: 'string' },
                    minItems: 1,
                    description: 'Candidate URLs for this one file, tried in order. The first that answers wins.',
                  },
                  dest: { type: 'string', description: 'Destination path for this file, including its name.' },
                  kind: { type: 'string', enum: ['file', 'torrent'] },
                  connections: { type: 'integer', minimum: 1, maximum: 64 },
                  headers: { type: 'object', additionalProperties: { type: 'string' } },
                  sha256: { type: 'string' },
                  proxy: { type: 'string', description: 'Per-item route; overrides the top-level proxy.' },
                  channel: { type: 'string', enum: ['auto', 'aria2'] },
                },
                required: ['urls', 'dest'],
                additionalProperties: false,
              },
            },
          },
          required: [],
          additionalProperties: false,
          // Exactly one input shape: one file (urls + dest) or a batch (items).
          // Without this, `{}` passed schema validation (audit M5) and a caller
          // could combine both shapes with one of them silently ignored.
          oneOf: [{ required: ['urls', 'dest'] }, { required: ['items'] }],
        },
        async execute(args, exec) {
          const caller = withCaller(exec)
          // 这个文件要写到哪儿，由发起它的会话的写盘授权决定（2026-12-10）。
          // 拿不到策略就不猜：拒绝，并告诉模型「这是权限上下文缺失，不是路径问题」。
          const access = resolveAccess(policyCtx(), exec?.agent?.session)
          if (!access) {
            return fail(
              new QueueError(
                'sandbox-context-unavailable',
                'cannot resolve the write permission of this session, so no destination can be accepted',
              ),
            )
          }
          try {
            // Validate the knobs we accept instead of dropping them silently: a
            // caller that passes connections: 65 or channel: "aria" should hear
            // about it, not get a job that quietly ignored the request.
            const requestedConnections = normalizeConnections(args?.connections)
            if (args?.connections !== undefined && requestedConnections === undefined) {
              return fail(new QueueError('bad-argument', 'connections must be an integer between 1 and 64'))
            }
            if (args?.channel !== undefined && args.channel !== 'auto' && args.channel !== 'aria2') {
              return fail(new QueueError('bad-argument', 'channel must be "auto" or "aria2"'))
            }
            if (args?.items !== undefined && (!Array.isArray(args.items) || args.items.length === 0)) {
              return fail(new QueueError('bad-argument', 'items must be a non-empty array'))
            }
            if (Array.isArray(args.items) && args.items.length > 0 && (args.urls !== undefined || args.dest !== undefined)) {
              return fail(
                new QueueError('bad-argument', 'give either urls + dest for one file, or items for several, not both'),
              )
            }
            if (Array.isArray(args.items) && args.items.length > 0) {
              return await enqueueMany(args, caller, access)
            }
            if (!Array.isArray(args.urls) || args.urls.length === 0 || typeof args.dest !== 'string') {
              return fail(
                new QueueError('bad-argument', 'give either (urls + dest) for one file, or items for several'),
              )
            }
            const job = await queue.enqueue(
              {
                urls: args.urls,
                destPath: args.dest,
                expectSha256: args.sha256,
                kind: args.kind,
                headers: args.headers,
                connections: requestedConnections,
                channel: args.channel,
                proxy: args.proxy,
              },
              caller,
              { access },
            )
            return {
              ok: true,
              jobId: job.id,
              state: job.state,
              dest: job.dest,
              ...(job.deduplicated ? { deduplicated: true } : {}),
            }
          } catch (error) {
            return fail(error)
          }
        },
      })

      tools.register({
        name: 'download_status',
        output: CANONICAL_OUTPUT,
        description:
          'List DLS jobs. Every session sees every job; the owner field shows which session owns each one. ' +
          'Omit id to list all jobs, pass an id such as J#1042 for a single job. ' +
          'The full list is what makes "has anyone already downloaded this?" answerable; ' +
          'add limit (and summary) when you only need a recent slice.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Optional job id. Omit to list every job.' },
            limit: {
              type: 'integer',
              minimum: 1,
              maximum: 500,
              description: 'Optional. Return at most this many jobs, newest first. Omit for every job.',
            },
            includeSuperseded: {
              type: 'boolean',
              description:
                'Optional. Include failed records that a newer job for the same destination replaced. ' +
                'They are folded out by default so the list stays readable; the history is kept.',
            },
            summary: {
              type: 'boolean',
              description:
                'Optional. Return only id / state / dest / bytesTotal / owner (works with or without limit), ' +
                'dropping urls, mirrors and request headers to keep the answer small.',
            },
          },
          additionalProperties: false,
        },
        async execute(args) {
          const health = queue.health()
          if (args?.id) {
            const job = queue.get(args.id)
            return job
              ? { ok: true, count: 1, jobs: [job], ...health }
              : { ok: false, code: 'not-found', message: `${args.id} does not exist` }
          }
          const all = queue.list({ includeSuperseded: asBoolean(args?.includeSuperseded) === true })
          // 默认仍然是全量：跨会话的下载痕迹是 DLS 的核心价值，不能为了省 token 把它砍掉。
          // 需要小的时候自己给 limit（2026-12-10 反馈 3.1）。
          //
          // The description promises "newest first", so sort by sequence before
          // slicing; storage order is insertion order, which is oldest first
          // (audit 2026-12-12, issue #8 M8).
          const newestFirst = sortNewestFirst(all)
          // A caller that passes "3" instead of 3 gets the same answer: the schema
          // says integer, but arguments arrive as whatever was typed, and silently
          // ignoring a filter is worse than coercing it (issue #10).
          if (args?.limit !== undefined && normalizeLimit(args.limit) === undefined) {
            return { ok: false, code: 'bad-argument', message: 'limit must be an integer between 1 and 500' }
          }
          const limit = normalizeLimit(args?.limit)
          let jobs = limit === undefined ? newestFirst : newestFirst.slice(0, limit)
          // summary is independent of limit: asking for the compact shape without a
          // limit is reasonable, and used to be silently ignored.
          if (asBoolean(args?.summary) === true) {
            jobs = jobs.map((job) => ({
              id: job.id,
              state: job.state,
              dest: job.dest,
              bytesTotal: job.bytesTotal,
              owner: job.owner,
              ...(job.contentVerified === true ? { contentVerified: true } : {}),
            }))
          }
          return { ok: true, count: jobs.length, total: all.length, jobs, ...health }
        },
      })

      tools.register({
        name: 'download_wait',
        output: CANONICAL_OUTPUT,
        description:
          'Block until a job reaches a terminal state (completed / failed / canceled), the timeout expires, ' +
          'or the user sends new input (steers) while the agent is waiting. Returns the current job view; ' +
          'check state and interrupted to tell which happened. When interrupted is true the download is ' +
          'still running: answer the user first, then wait again if needed.',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Job id such as J#1042.' },
            timeoutSeconds: {
              type: 'number',
              description: 'How long to wait. Default 60, maximum 600.',
            },
          },
          required: ['id'],
          additionalProperties: false,
        },
        async execute(args, exec) {
          const seconds = Math.min(Math.max(Number(args.timeoutSeconds ?? 60), 1), 600)
          const stop = new AbortController()
          const disposers = []
          let interrupted = false
          let observedIds
          const abortWait = (reason) => {
            if (!stop.signal.aborted) stop.abort(reason)
          }
          const onToolAbort = () => abortWait(exec?.signal?.reason)
          if (exec?.signal) {
            if (exec.signal.aborted) onToolAbort()
            else {
              exec.signal.addEventListener('abort', onToolAbort, { once: true })
              disposers.push(() => exec.signal.removeEventListener('abort', onToolAbort))
            }
          }
          const agent = exec?.agent
          if (agent && !stop.signal.aborted && typeof ctx.on === 'function') {
            const rootCallId = exec.rootCallId
            const previous = reportedInput.get(agent)
            const seen = previous?.rootCallId === rootCallId ? previous.ids : undefined
            const onInput = () => {
              if (stop.signal.aborted) return
              const pending = agent.inbox?.nextStep
              if (!Array.isArray(pending) || !pending.some((message) => seen?.has(message.id) !== true)) return
              observedIds = new Set(pending.map((message) => message.id))
              interrupted = true
              abortWait()
            }
            try {
              // DSH 0.3 aborts only tools that observe an interrupt. wait_agent
              // watches its own inbox; download_wait does the same so the turn
              // can yield without touching the download.
              const off = ctx.on('agent/inbox/inserted', ({ agent: recipient }) => {
                if (recipient === agent) onInput()
              })
              if (typeof off === 'function') disposers.push(off)
              onInput()
            } catch {
              // Older hosts without this event keep the plain timed wait.
            }
          }
          try {
            const job = await queue.wait(args.id, seconds * 1000, stop.signal)
            if (exec?.signal?.aborted) throw exec.signal.reason ?? new Error('download_wait aborted')
            if (interrupted && !isTerminal(job.state)) {
              if (observedIds) reportedInput.set(agent, { rootCallId: exec.rootCallId, ids: observedIds })
              return { ok: true, interrupted: true, job }
            }
            return { ok: true, job }
          } catch (error) {
            return fail(error)
          } finally {
            for (const dispose of disposers.splice(0)) dispose()
          }
        },
      })

      for (const [toolName, method, verb] of [
        ['download_pause', 'pause', 'Pause'],
        ['download_resume', 'resume', 'Resume'],
        ['download_cancel', 'cancel', 'Cancel'],
      ]) {
        tools.register({
          name: toolName,
          output: CANONICAL_OUTPUT,
          description:
            `${verb} a DLS job. Only the session that enqueued the job may do this while it is in flight; ` +
            'finished jobs are open to everyone. A paused job keeps its partial file and can resume later.',
          parameters: {
            type: 'object',
            properties: { id: { type: 'string', description: 'Job id such as J#1042.' } },
            required: ['id'],
            additionalProperties: false,
          },
          async execute(args, exec) {
            try {
              const job = await queue[method](args.id, withCaller(exec))
              return { ok: true, job }
            } catch (error) {
              return fail(error)
            }
          },
        })
      }

      tools.register({
        name: 'download_cleanup',
        output: CANONICAL_OUTPUT,
        description:
          'Clean up the calling session\'s DLS records and leftovers. Default scope "allWithoutFiles" removes ' +
          'finished records and partial files but never touches the downloaded files themselves. Passing "all" ' +
          'also deletes those files and cannot be undone.',
        parameters: {
          type: 'object',
          properties: {
            scope: {
              type: 'string',
              enum: CLEANUP_SCOPES,
              description: `Default ${DEFAULT_SCOPE}. "all" is the only value that deletes downloaded files.`,
            },
          },
          additionalProperties: false,
        },
        async execute(args, exec) {
          try {
            const result = await queue.cleanup(args?.scope ?? DEFAULT_SCOPE, withCaller(exec))
            return { ok: true, ...result }
          } catch (error) {
            return fail(error)
          }
        },
      })

      mark('tools registered', '7/7')
    } catch (error) {
      markFailure('registerTools', error)
      throw error
    }
  })
}
