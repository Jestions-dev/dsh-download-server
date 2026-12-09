# lib/engine — the segmented engine

The half that replaced aria2. Pure Node, no runtime dependencies, no external process.

## Modules

```
segments.js   progress model: layout signature + per-segment bytes   (pure logic, no IO)
store.js      part files, atomic layout, ordered merge               (disk only)
fetcher.js    is this one HTTP response correct                      (network only)
quota.js      per-host connection budget: 429 downshift, cooldown, recovery  (math only)
index.js      coordinator: ordering, failure policy, verification    (never touches bytes)
```

Dependencies point one way: `index → {fetcher, store, segments, quota}`, and the rest do not know
each other. **Read that direction before changing anything** — cross-layer calls are how this kind
of code rots.

## Five invariants

These are not style preferences. Each one corresponds to a failure that already cost us something.

### ① Progress is the length of the part files, not the bookkeeping

`SegmentSet.parts` is bookkeeping that travels with the job. On resume you **must** go through:

```js
set.adoptDiskLengths(await store.lengths(count))   // disk overrides bookkeeping
```

The counterexample is real: after preallocating a single file, `stat.size !== total` is always
false, so "is it done" becomes always true; and neither the manifest nor the data had an fsync
barrier. The research notes in `research/` in the main repository have the incident.

### ② No progress record means start over, not guess

`SegmentSet.restore` reuses state only when the layout signature matches **and** the parts are
valid. Missing either one sets `reset: true` and the caller deletes the whole part directory.
**Re-downloading is cheaper than guessing.**

### ③ When the server ignores Range, existing bytes must be thrown away

`fetcher` raises `range-ignored` on `200 + start > 0` and writes not a single byte. Appending
would produce a file with the right length and the wrong contents — the most insidious failure
mode there is.

### ④ Two detectors, independent, never merged

```
read timeout   no new bytes within idleTimeoutMs        catches "connected but silent"
window rate    ratio against its own baseline           catches "bytes arrive but collapsed"
```

The first cannot see slowing down; the second cannot see a hang. Merge them into one "slow" verdict
and you will miss one of the two every time. **The one you miss is "it looks like it is running".**

The rate tier has two levels because measurement demanded it:

```
collapsed    below 20% of baseline, one window is enough
             measured on a proxy line: collapsed to 3% at 17.5 minutes / 1.2 GB,
             with a stall window of 0 — the read timeout never fires, waiting is pure waste

degraded     below 60% of baseline for 10 minutes
             catches "halved but never stops": under the collapse threshold, yet it doubles
             the total time
```

The baseline is the best window rate **within this request** and is not carried across requests —
a reconnected socket has to ramp up again (measured: about 340 s back to steady state), and
comparing against an old baseline would immediately look like a collapse.

### ⑤ A collapse is a reconnect, not a failure

`collapsed` / `degraded` do not consume `segmentAttempts`; they consume `maxReconnects` (default 50).

The reason is practical: a two-hour proxy download collapsing seven or eight times is normal. If
each one counted as a failure, the fourth would kill the job — exactly what must never happen on a
proxied line. A reconnect **keeps the source** (a source's own slowdown is not fixed by changing
sources), resumes from the part file's offset, and backs off 1 s, +1 s each time, capped at 5 s.

## Error codes and what the coordinator does with them

`SegmentError.code` is what the coordinator dispatches on. **Never match on the message.**

| code | meaning | coordinator |
|---|---|---|
| `range-ignored` | 200 for a ranged request, and we already have bytes | drop that segment, restart it from 0 |
| `range-mismatch` | Content-Range start wrong / 416 / more bytes than asked | drop that segment, try another source |
| `total-mismatch` | total length changed, the file was replaced | whole job `file-changed`; never stitch old bytes onto a new file |
| `stall` | read timeout | retry (possibly another source) |
| `collapsed` | rate fell below 20% of baseline | **reconnect**, same source, not a failure |
| `degraded` | rate stayed below 60% of baseline | **reconnect**, same source, not a failure |
| `http` | other status, carries `status` | retry / switch source; `status === 429` also downshifts the quota |
| `content-encoding` | server compressed anyway (gzip/br) | retry / switch source. **Never write those bytes as content** |

## Proxy (`lib/http.js` + `lib/proxy.js`)

The engine knows nothing about proxies; it accepts a `dispatcher`, and **probing and transfer must
receive the same one**.

```
construct   new ProxyAgent(url) / EnvHttpProxyAgent (reads env and NO_PROXY)
inject      Engine({ dispatcher }), Transport({ dispatcher })
everywhere  probeSource, fetchSegment, transport's HEAD and direct fallback
```

Two pitfalls, both recorded in `lib/http.js`:

```
① The global fetch cannot take a userland dispatcher
   Node compiles undici into core; that is a different copy. Passing a userland
   dispatcher to it yields "invalid onRequestStart method" — and only once a proxy is
   configured, so it is invisible in normal use.

② http targets use absolute-form, https targets use CONNECT
   A test proxy that implements only CONNECT answers 400, which reads as "the proxy is broken".
```

## Compression is incompatible with Range (`content-encoding`)

**Every request must send `accept-encoding: identity`.** This is not an optimization; it is
correctness.

Measured on `raw.githubusercontent.com` (2026-12-06):

```
HEAD  + gzip        → Content-Length: 222528, Content-Encoding: gzip
HEAD  + identity    → Content-Length: 956452
GET   + Range + gzip→ Content-Range: bytes 0-99/222528
```

The denominator shrank, which means **the Range offsets land on the compressed stream**. Fetch by
offset, concatenate in order, and you get a gzip body in a file named `.bin`: right length, wrong
contents — the first of the three red lines.

Node's `fetch` sends `accept-encoding: gzip, deflate` by default, so this has to be suppressed in
all three places: `fetcher.js` (segments), `probeSource` in `index.js`, and `transport.js`'s
`#probeHead` plus its direct fallback. **Probe and transfer must agree** — otherwise the two
compute different totals and it is misread as "the remote file changed".

How it was found: GitHub raw downloads kept reporting `file-changed`, while HEAD and Range on that
same URL each looked like a normal 956452.

Coordinator-level errors: `segment-exhausted` (one segment used all its attempts), `file-changed`,
`content-mismatch` (sha256 differs), `stream-failed` (the single-stream fallback failed too).

## The resume gate (`sameSource`)

The question is: is this source still the same file as the one recorded last time?

```
compare     total length / ETag / Last-Modified
against     what was probed **last time**, not what is on disk —
            parts are stored per job and cannot say which version they belong to
missing     allow it. Mirrors often publish no ETag; a good source should not be
            condemned for omitting a header
verdict     raise file-changed. The queue then drops the parts and the validator,
            restarts from zero, and does **not** count it as a failure (retrying the
            same checkpoint cannot help)
```

Why it must exist: a remote that swaps the file for a same-length new version would have the new
tail appended onto the old head — right length, wrong contents. **Length cannot detect a same-length
replacement; only sha256 can** (and that is the caller's job).

## Source attribution (`sources`)

How many bytes each host delivered, how often it succeeded, how often it failed.

```
why         with parallel segments "who is doing the work" is not visible —
            8 connections may come from 3 mirrors, one of which contributed a few hundred KB.
            When something goes wrong you need to know who to suspect
when        reported live via onProgress; persisted at checkpoint and again on success
after a restart  still there. It can answer "where did this file come from"
```

## Per-host quota (`quota.js`)

It started from a measurement: **servers limit concurrency per IP.** Hetzner answered 429 for 6 of
8 concurrent ranges; OVH for 5. Opening everything wide just wastes requests.

```
global semaphore   3 jobs × 8 = 24; without a global cap, more jobs simply means more sockets
per-host pool      one limit per host, remembering what 429 taught it
```

Three rules that must not change:

```
① Take the host slot before the global slot
   Otherwise requests queued behind a throttled host hold global slots and starve every
   other site.

② Halve on 429, but only once per cooldown
   Opening wide returns several 429s at once; halving for each of them drives 8 down to 1,
   below the real limit.

③ Recovery adds one slot per window, not everything at cooldown expiry
   Otherwise it is throttle → back off → full → throttle again.
```

Learned limits are **not persisted** and reset on restart — a transient fault should not become a
permanent ban. Same trade-off as mirror cooldowns. `download_status`'s `quota` field exposes each
host's current limit, usage and remaining cooldown.

## Two traps, both stepped in

**Concurrent claiming.** Several workers calling `set.next()` at once can receive the same segment,
each writes its own copy and advances twice, doubling the bookkeeping past the segment length.
`index.js#drain` guards this with a `claimed` set — **do not delete it**.

**No total means single stream.** When `probeTotal` returns -1 there is nothing to split, so it
falls back to one stream. Both detectors still apply; the only loss is the parallel gain. That path
also writes `.part` and renames.

## Tests

```
test/engine-segments.test.mjs         18 cases  splitting, progress, restore, junk detection
test/engine-store.test.mjs            16 cases  atomic writes, offset checks, stage-then-publish
test/engine-fetcher.test.mjs          21 cases  seven broken servers + both detectors (collapse, degrade)
                                               + the missing response-header deadline
test/engine-quota.test.mjs            17 cases  quota rules + end-to-end downshift + explicit request raising the limit
test/engine-coordinator.test.mjs      12 cases  end to end, retry, resume, replaced file, single stream
test/engine-reconnect.test.mjs         2 cases  reconnect after collapse, reconnect ceiling
test/engine-encoding.test.mjs          3 cases  compression is incompatible with Range
test/engine-gate.test.mjs             12 cases  validator normalisation, judgement, case-sensitive ETags
test/engine-sources.test.mjs           4 cases  attribution counters and persistence
test/engine-short-stream.test.mjs      2 cases  a legitimately short 206 continues with the remainder;
                                               an unfillable one is refused instead of renamed into place
test/engine-segment-completion.test.mjs 2 cases  completion judged by persisted length; no reconnect
                                               after a segment is already full
test/engine-range-unsupported.test.mjs 1 case   a source that never honours Range downgrades to one stream
test/engine-delivery-gate.test.mjs     3 cases  verified/unverified flags; a wrong digest publishes nothing,
                                               on the segmented and the single-stream paths alike
```

The engine's own files ship as `dsh-dl-engine`; the ones that also need the plugin queue stay in
this repository.

Run: `node --test test/engine-*.test.mjs`

## Not done

```
torrents                                   v2.x — not started
human-facing UI                            v3
failure reasons in one place               currently spread between lastError and segment-error events
per-response validator checks              deliberately not done; see the content contract in the main README
```

## Where the state machine gets exercised

Unit fakes prove a rule; they do not prove the engine under a server that misbehaves in a way the
test author did not imagine. `_probe/fault-server.mjs` serves the same bytes under ten different
failure modes — `ignore-range`, `short-range`, `truncate`, `stall`, `flip-etag`, `flip-content`,
`compress-gzip`, `429-retry-after`, `loop-redirect` — and logs every request, so a run can be read
back as a transcript:

```sh
node _probe/fault-server.mjs --mode flip-content --flip-every 1 --slow 120 --size 4194304
```

`flip-content` is the interesting one: it replaces the payload with an equal-length version every
second, so with `--slow` the swap lands mid-transfer. Supplied with the digest of the first version,
the engine must refuse to publish anything; without a digest it completes and reports
`contentVerified: false`.

