import { z } from 'zod'

// DSH 0.4 no longer ships the storage-domain package. DLS only used its two
// declaration helpers, which validate/wrap the spec and return it unchanged.
// Keep local copies so a clean npm install has no dependency on the old host
// package; ctx.storageDomain.open still receives the same spec object.
const UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/

/** @param {import('zod').ZodTypeAny} schema */
function domainTable(schema) {
  return { valueSchema: schema }
}

/** @param {{ name: string, version: number, compatibleVersions?: number[], layout?: string, invalidRecords?: string, tables: Record<string, unknown>, global?: { schema: import('zod').ZodTypeAny } }} spec */
function defineDomain(spec) {
  if (!UNIT_NAME_RE.test(spec.name)) {
    throw new Error(`domain name '${spec.name}' must match ${UNIT_NAME_RE}`)
  }
  if (!Number.isInteger(spec.version) || spec.version < 0) {
    throw new Error(`domain '${spec.name}' version must be a non-negative integer, got ${spec.version}`)
  }
  for (const compat of spec.compatibleVersions ?? []) {
    if (!Number.isInteger(compat) || compat < 0 || compat >= spec.version) {
      throw new Error(
        `domain '${spec.name}' compatibleVersions entries must be non-negative integers below version ${spec.version}, got ${compat}`,
      )
    }
  }
  if (spec.layout !== undefined && spec.layout !== 'single' && spec.layout !== 'per-record') {
    throw new Error(`domain '${spec.name}' layout must be 'single' or 'per-record', got ${spec.layout}`)
  }
  if (spec.invalidRecords !== undefined && spec.invalidRecords !== 'backup-and-skip') {
    throw new Error(`domain '${spec.name}' invalidRecords must be 'backup-and-skip' when present, got ${spec.invalidRecords}`)
  }
  for (const table of Object.keys(spec.tables)) {
    if (!UNIT_NAME_RE.test(table)) {
      throw new Error(`domain '${spec.name}' table name '${table}' must match ${UNIT_NAME_RE}`)
    }
  }
  if (spec.global !== undefined && spec.global.schema.safeParse(null).success) {
    throw new Error(`domain '${spec.name}' global schema must not accept null`)
  }
  return spec
}

/**
 * The persisted job record.
 *
 * Every field the queue writes has to be declared here. zod's `object()` drops
 * unknown keys, and the storage layer re-parses each record when it opens — so a
 * field missing from this schema is not "extra data", it is data that silently
 * disappears on the next restart. That is how a torrent job came back as an HTTP
 * job (review 2026-12-12).
 *
 * `.passthrough()` is deliberate: a newer version may write a field this schema
 * does not know yet, and losing it on read would be the same bug one version
 * later.
 */
const JobRecordSchema = z
  .object({
    id: z.string(),
    seq: z.number().int().nonnegative(),

    ownerWorkspace: z.string(),
    ownerSession: z.string(),
    origin: z.string().optional(),

    urls: z.array(z.string()).min(1),
    /** Mirrors derived from the original URL at enqueue time, for diagnostics. */
    mirrors: z.array(z.object({ from: z.string(), to: z.string(), rule: z.string() })).optional(),
    destPath: z.string(),
    /** What the caller originally asked for, before a torrent resolved its name. */
    destRequested: z.string().optional(),

    state: z.enum(['queued', 'running', 'paused', 'completed', 'failed', 'canceled']),
    pauseReason: z.enum(['user', 'session_closed', 'host_restart', 'sandbox']).optional(),

    createdAt: z.number(),
    updatedAt: z.number(),

    bytesTotal: z.number(),
    bytesCheckpoint: z.number(),

    attempts: z.number().int().nonnegative(),
    lastError: z.string().optional(),

    expectSha256: z.string().optional(),
    finalBytes: z.number().optional(),

    // --- HTTP engine ---
    headers: z.record(z.string(), z.string()).optional(),
    progress: z.object({ parts: z.array(z.number()) }).optional(),
    lastSegments: z.array(z.number()).optional(),
    validator: z
      .object({ total: z.number().optional(), etag: z.string().optional(), lastModified: z.string().optional() })
      .optional(),
    sources: z.array(z.record(z.string(), z.unknown())).optional(),
    failures: z.record(z.string(), z.number()).optional(),
    lastFailure: z.record(z.string(), z.unknown()).optional(),
    badUrls: z.array(z.string()).optional(),
    contentFailures: z.number().optional(),
    verified: z.boolean().optional(),
    sha256Result: z.enum(['matched', 'mismatched', 'not-supplied']).optional(),
    connections: z.number().optional(),
    channel: z.enum(['auto', 'aria2']).optional(),
    proxy: z.string().optional(),

    // --- torrent engine ---
    kind: z.enum(['torrent']).optional(),
    infoHash: z.string().optional(),
    torrentName: z.string().optional(),
    torrentFiles: z.array(z.string()).optional(),
    btPieceCount: z.number().optional(),
    btPieces: z.array(z.number()).optional(),
    webSeeds: z.array(z.string()).optional(),
    pieceVerified: z.boolean().optional(),
    published: z.boolean().optional(),
    publishedFiles: z.array(z.string()).optional(),
    publishTarget: z.string().optional(),
    /** Immutable location of this job's part directory, once it is known. */
    partsDir: z.string().optional(),

    // --- bookkeeping written by the queue itself ---
    adoptFrom: z.string().optional(),
    partsRetainedUntil: z.number().optional(),
    supersededBy: z.string().optional(),
    isolateSources: z.boolean().optional(),
    isolatedTried: z.array(z.string()).optional(),
    suspectSources: z.array(z.string()).optional(),
    pluginVersion: z.string().optional(),
  })
  .passthrough()

/**
 * The persistent queue domain.
 *
 * per-record: one corrupt job must not make the whole queue unreadable.
 * backup-and-skip: move the bad document aside and keep booting.
 * global.nextSeq: the global counter behind J# ids.
 */
export const JobDomain = defineDomain({
  // Domain names must match /^[a-z][a-z0-9_]*$/ — hyphens are rejected at load.
  name: 'dsh_dl_jobs',
  version: 1,
  layout: 'per-record',
  invalidRecords: 'backup-and-skip',
  tables: {
    jobs: domainTable(JobRecordSchema),
  },
  global: {
    initial: { nextSeq: 1 },
    schema: z.object({ nextSeq: z.number().int().positive() }),
  },
})

export { JobRecordSchema }
