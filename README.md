# dsh-dl-server

English | [中文](README.zh.md)

**DLS** — DSH Download Server
A persistent download queue for DeepSeek Harness.

> Downloads should not live inside a session.

<p align="center">
  <img src="https://img.shields.io/badge/rice-powered-EBCB8B?labelColor=2B2B3D" alt="powered by rice" />
  <img src="https://img.shields.io/badge/engine-self--developed-2B2B3D" alt="engine: ours, not a wrapper" />
  <img src="https://img.shields.io/badge/DSH-plugin-2B2B3D" alt="DSH plugin" />
  <img src="https://img.shields.io/badge/aria2-optional-D97757" alt="aria2 optional" />
  <br />
  <a href="https://github.com/Jestions-dev/dsh-download-server/actions/workflows/test.yml"><img src="https://github.com/Jestions-dev/dsh-download-server/actions/workflows/test.yml/badge.svg?branch=main" alt="test" /></a>
  <a href="https://www.dsh.so/artifact/dsh-download-server/?ref=badge"><img src="https://cdn.dsh.so/badge/dsh-download-server.svg" alt="dsh.so risk" /></a>
  <a href="https://www.dsh.so/artifact/dsh-download-server/?ref=badge-install"><img src="https://cdn.dsh.so/badge/install/dsh-download-server@0.2.3-alpha.2.svg" alt="dsh.so install verified" /></a>
  <br />
  <a href="https://www.npmjs.com/package/dsh-dl-server"><img src="https://img.shields.io/npm/v/dsh-dl-server" alt="npm version" /></a>
  <a href="https://www.npmjs.com/package/dsh-dl-server"><img src="https://img.shields.io/npm/dt/dsh-dl-server?label=total%20downloads" alt="total downloads" /></a>
  <a href="https://dshopen.org/zh/plugins/dsh-dl-server/"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fdshopen.polang.workers.dev%2Fbadge%2Fdsh-dl-server.json" alt="Open Plugin Market" /></a>
  <a href="https://github.com/Jestions-dev/dsh-download-server/stargazers"><img src="https://img.shields.io/github/stars/Jestions-dev/dsh-download-server" alt="GitHub stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/dsh-dl-server" alt="license" /></a>
</p>

![DLS — Persistent download queue for DeepSeek Harness](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/art/hero.en.gif)

## Install

### From the UI (recommended)

```
Settings → Plugins → Install a third-party plugin → Add plugin
```

Type **`dsh-dl-server@0.10.17`**, confirm, then **restart DSH once**.

### From the command line

```sh
dsh plugin add dsh-dl-server@0.10.17
```

> **Pin the version.** `0.1.0` declared `@deepseek-ai/dsh-storage-domain` as a regular dependency, so pnpm installed a second copy inside the plugin; the injected service then no longer matched the host and the plugin never mounted (every service stayed `pending`). `0.1.1` moves it to `peerDependencies`.
>
> pnpm also caches registry metadata — without an explicit version you may still resolve an older release.

> `dsh` must be on your PATH. The desktop build ships one at
> `…\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`; if you have never added it, use the UI path.

**Requires DSH 0.2.1-rc.1 or newer (the declared floor; verified from 0.2.1-rc.5 onward)
and Node 22.15.0 or newer. There is no upper DSH version cap.**

**aria2 is optional — and genuinely reachable.** Segmented downloads come from DLS's own engine, so
nothing has to be installed. If you do have aria2 and want one specific job to use it (an escape
hatch for a file the engine mishandles), pass `channel: "aria2"` to `download_enqueue`. The daemon
starts on first use and stays off otherwise.

If you want that option available:

| Platform | Install aria2 |
| --- | --- |
| Windows | `winget install aria2.aria2` |
| Ubuntu / Debian | `sudo apt install aria2` |
| Fedora | `sudo dnf install aria2` |
| Arch | `sudo pacman -S aria2` |
| macOS | `brew install aria2` |


---

## Adoption

Numbers here come from npm and GitHub directly, so anyone can check them.

| | |
| --- | --- |
| **npm downloads** | [![npm total downloads](https://img.shields.io/npm/dt/dsh-dl-server?label=total%20downloads)](https://www.npmjs.com/package/dsh-dl-server) |
| **Stars** | [![GitHub stars](https://img.shields.io/github/stars/Jestions-dev/dsh-download-server)](https://github.com/Jestions-dev/dsh-download-server/stargazers) — most arrived in one burst after the [intro video](https://www.bilibili.com/video/BV1gzWn66ES5) (≈4,600 views, 244 comments); the [v1 wrap-up](https://www.bilibili.com/video/BV1gisV6pEqu) adds ≈1,700 more |
| **Issues** | 4 opened, 4 closed — every report about the transfer layer became a release |
| **Listings** | [`awesome-dsh-plugin`](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) (26.5k ★) — [added](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/13350), [description refreshed](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/pull/21381) · **listed in the [Open Plugin Market](https://dshopen.org/plugins/dsh-dl-server/)** since 2026-12-12 |
| **Review** | static security review passed — `✅ 已审查` on the market page, recorded against v0.9.25 |

That star burst is worth being explicit about: **installs kept arriving after the video stopped being new**, which is the part a one-off spike cannot explain. The tool is quiet — people install it, it works, they don't file anything.

---

> **v2 is in progress — see [New in 0.5.x](#new-in-05x) and [New in 0.6 – 0.9](#new-in-06--09).**
> The transport layer was replaced by DLS's own segmented engine; aria2 is now an optional,
> lazily started fallback. Still missing: a human-facing UI (v3).
>
> The frozen scope is in [SPEC-v2.md](SPEC-v2.md); the engine's invariants and error
> handling are in [lib/engine/README.md](lib/engine/README.md).

---

## Make your agent actually use it

An agent installs nothing it was not told about. Left alone it reaches for `curl`, `wget` or a
plain fetch — those are in its priors, DLS is not. Measured on 2026-12-07: a DSH agent given
"download this 3.15 GB ISO" and no mention of DLS wrote its own `curl` + HTTP-Range splitter,
took **14 minutes 41 seconds (3.75 MB/s)**, and never asked what else was available. The same
machine, same mirror, through the queue: **47.9 seconds (68.9 MB/s)**.

So since 0.9.24 the plugin announces itself: one short line in the system prompt, re-assembled
every request, plus the live state of whatever is downloading. Nothing to configure, nothing to
paste. Turn it off with `announce: false` if you would rather keep the prompt clean.

```js
// what the agent sees, always
DLS: a persistent download queue. When the user asks to download a file, .torrent or magnet,
call download_enqueue first for any size — small files and single-connection transfers too.
Do not pre-probe the link with curl, wget, PowerShell or plain fetch: DLS probes, checks size
and range support, segments, retries and falls back to mirrors. Ordinary one-off webpage/text
fetches can stay on plain fetch. download_wait waits for the job and yields when the user
sends new input; do not poll download_status in a loop.

// …and while something is in flight
In flight: J#96 ubuntu.iso 327 MB/3.08 GB 68 MB/s
```

That second line is also the cheap half of completion notification: the agent sees the job
progress every turn without polling anything.

If you want it stronger — or you are on an older version — paste this into your global
`AGENTS.md`:

```markdown
## Downloads

![Persistent queue dispatching HTTP ranges and BitTorrent pieces through verification to file delivery](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/dls-factory.gif)

[View the full diagram with local transfer traces, resume tests and file checks](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/dls-architecture.png)

When the user asks to download a file, .torrent or magnet, use DLS (`download_enqueue`) first —
for any size, including small files and single-connection downloads. Do not pre-probe the link
with curl / wget / PowerShell / plain fetch: DLS handles probing, size / range checks,
segmentation, retries, mirror fallback and resume. Ordinary one-off webpage / text fetches can
stay on plain fetch. `download_enqueue` returns a job id (`J#1042`) immediately; `download_wait`
waits for it (default 60 s) and yields if the user sends new input — do not poll
`download_status` in a loop. Sources needing a Referer / Cookie / User-Agent: pass `headers`.
```

---

## How it works

![Persistent queue dispatching HTTP ranges and BitTorrent pieces through verification to file delivery](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/dls-factory.gif)

![DLS architecture and local transfer traces: HTTP range progress, BitTorrent piece verification, resume traces and the delivery pipeline](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/dls-architecture.png)

A job is persisted before any bytes move, then dispatched to segmented HTTP downloads or to
BitTorrent piece verification; nothing is delivered until the checks pass. The lower half replays
local loopback runs (HTTP, and BitTorrent with a local web seed), a separate small-file resume
test and the delivery flow. It is a schematic of the mechanism, not a protocol speed comparison.

---

## Torrents and magnets

The same `download_enqueue` call takes three shapes of source: an HTTP(S) file, an HTTP(S) URL that
serves a `.torrent`, and a `magnet:` link. The first one goes through the segmented HTTP engine; the
last two become a **torrent job**, which is a different engine (`lib/bt/`) with a different idea of
progress.

```
download_enqueue urls: ["magnet:?xt=urn:btih:…&tr=udp://tracker.example:1337/announce"] dest: "D:/out/debian.iso"
download_enqueue urls: ["https://cdimage.debian.org/…/debian-13.8.0-amd64-netinst.iso.torrent"] dest: "D:/out"
download_enqueue urls: ["https://host/path/torrent/"] kind: "torrent" dest: "D:/out/arch.iso"   ← no .torrent suffix
download_enqueue urls: ["https://host/file.torrent"] kind: "file" dest: "D:/out/file.torrent"    ← save the file itself
```

**It is written here, not borrowed.** `webtorrent` is 39 direct dependencies and keeps no piece
state; libtorrent has no wheel for the Python this machine runs. `lib/bt/` is ~3.6k lines of Node
builtins: BEP 3 (wire), BEP 5 (DHT), BEP 9 (`ut_metadata`), BEP 10 (extension handshake), BEP 15 (UDP
tracker), BEP 19 (web seeds), BEP 23 (compact peers), BEP 47 (padding). No uTP, no MSE encryption, no
PEX, and no seeding — this is a leech.

What that buys:

- **Every piece is checked** against the SHA-1 in the metainfo before it counts. A piece that fails is
  re-fetched from someone else; nothing enters the bitmap unverified.
- **Resume is a piece set, not a byte count.** A paused job keeps `btPieces` (verified indexes) and
  re-hashes every one of them on resume. The ledger is a claim; the hashes are the proof.
- **Sources are interchangeable.** Peers (tracker, DHT) and web seeds (BEP 19 mirrors) feed the same
  pipeline. A torrent with 460 mirrors gets them ranked by measurement, not by list order.
- **Publishing is staged.** Bytes land in `<dest>.dls-new` and replace the target only once complete;
  a digest check and a permission check run first, on the part file, before anything is overwritten.

### Measured (2026-12-12, this machine)

| What | Result |
|---|---|
| Arch ISO 1.27 GB, 460 web-seed mirrors | 842 MiB in 60 s, peak **28.6 MiB/s** (mirrors are ranked; a bad sample gives 4–12 MiB/s) |
| Debian netinst 758 MB, two mirrors abroad | ~0.25 MiB/s — the mirrors are 24 KB/s single-stream, not the engine |
| Same Debian torrent, **web seed disabled, peers only** | 30.0 MiB in 120 pieces, all verified, 79 s (mobile hotspot) |
| `magnet:` with trackers, **no .torrent, no web seed** | metadata in 33–44 s via `ut_metadata`, then 6–8 MiB from peers |

### Known limits

```
No seeding             pieces are never served back; hold ratio elsewhere
No DHT on some nets    campus/office networks often drop outbound UDP except DNS, and then only
                       trackers or web seeds can find peers (this was measured, not assumed)
Trackerless magnets    need DHT; with DHT blocked the job fails with bt-no-peers instead of hanging
Multi-file publishing  atomic per file, not per directory: an interrupted publish can leave a
                       directory with some new files and some old ones
Real swarm throughput  unmeasured at scale: the peer path is verified against a mobile hotspot and
                       a fake peer server, not against a big public swarm
```

---

## Why

Most DSH downloaders are one tool function that blocks until the file lands. They make downloads **fast**; they don't solve three things:

- the download dies when the session or the turn ends
- there is no queue, no pause, no resume
- nothing survives a restart

DLS is the **queue layer**, not the transport layer.

```
Jobs live in DSH, not in a session.
```

A download started in one session is visible to every other session — progress, destination, everything. But only the session that started it can pause, resume, or cancel it.

---

## The seven tools

| Tool | What it does |
| --- | --- |
| `download_enqueue` | Queue a job, **return immediately** with a job id. Takes a URL, a `.torrent`, or a `magnet:` |
| `download_status` | Inspect the queue or a single job (`J#1042`) |
| `download_wait` | Block until a job reaches a terminal state or timeout; yields with `interrupted: true` when the user steers, leaving the job running |
| `download_pause` | Pause, **keeping the bytes already on disk** |
| `download_resume` | Continue from the last checkpoint |
| `download_cancel` | Cancel, optionally dropping the partial file |
| `download_cleanup` | Drop records (the default scope leaves downloaded files alone) |

## New in 0.2.0

| | |
| --- | --- |
| **Mirror expansion** | HuggingFace and PyPI URLs gain a fallback mirror automatically — both run by institutions (`hf-mirror.com`, TUNA), not by hobbyists. The original always stays first. |
| **Mirror cooldown** | Two consecutive failures on one host parks it for 10 minutes instead of retrying it on every job. |
| **Size-aware concurrency** | Under 1 MB skips aria2 entirely; 1–8 MB runs 4 connections; only 8 MB and up gets 16. |
| **Session fairness** | When two sessions queue at once they share the slots instead of one of them taking the whole queue. |
| **Cumulative disk budget** | Enqueue counts what already-queued jobs still need, so a batch cannot quietly fill the disk. |
| **Failures are no longer silent** | Checkpoint write errors are counted and surfaced in `download_status` under `storage`; an unwritable destination is refused before the transfer starts. |

## New in 0.3.0

| | |
| --- | --- |
| **Queue de-duplication** | One destination is never downloaded twice. A finished job is reused while its file is still on disk; a different source claiming the same path fails with `dest-in-use`. |
| **Mirror self-verification** | Before a mirror is used, it is HEADed once: the length must equal the origin's, and when the origin advertises an ETag the mirror's must match too. |

> A mirror is a third party and serves whatever it likes. Length plus ETag catches a cached older build or an HTML error page; it does **not** catch a poisoned copy. Only `sha256` proves content, which is why mirrors are a fallback and not a guarantee.

## New in 0.4.0

| | |
| --- | --- |
| **Custom request headers** | `download_enqueue` takes an optional `headers` object — `Referer`, `Cookie`, `User-Agent`, anything the host wants. Sent on the origin probe, on every mirror probe, on the aria2 download and on the single-stream fallback. |
| **Validated at enqueue** | Line breaks, control characters, illegal names, more than 32 headers, and transport-owned names (`Range`, `Host`, `Content-Length`, …) are rejected with `header-invalid` **before** any bytes move. |
| **Redacted in output** | Values may be session cookies. Job output lists names only (`"requestHeaders": ["Referer"]`); the values stay in the transfer layer and the local store. |

Why it matters: some URLs are correct and still refuse to download. Bilibili's media CDN answers **403 to any request without `Referer: https://www.bilibili.com`** — no number of mirrors helps. This is the same reason `curl -H` exists.

```
download_enqueue  urls=[...]  dest=...  headers={"Referer": "https://www.bilibili.com"}
```

Resume still works: headers are persisted with the job, so a download interrupted by a DSH restart sends them again.

## New in 0.5.x

The transport was replaced. `lib/engine/` is a self-contained segmented HTTP engine — no external
binary, no daemon, no build step. `aria2` survives only as a lazily started fallback.

| | |
| --- | --- |
| **Own engine** | A file is split into segments, each fetched by its own connection, each written to its own `.part` file, merged in order at the end. The finished path never holds a half-written file. |
| **Progress is a ledger, not a byte count** | `bytesCheckpoint` could only describe a contiguous prefix. Progress is now a layout signature plus per-segment lengths — which is what makes a resume after a channel switch mean anything. |
| **Resume gate** | A resume re-probes the source and compares length, `ETag` and `Last-Modified` with what was recorded at the start. A file replaced behind our back — **even by an equal-length one** — restarts the job instead of splicing two versions together. |
| **Range guards** | `Content-Range` start and total are checked, not assumed; a server that answers `200` to a ranged request while we already hold bytes forces a clean restart rather than an append. |
| **Two independent stall detectors** | A read timeout catches "connection open, no bytes"; a window-rate check catches "bytes arriving, at a third of the rate this session already achieved". Neither catches the other's case. |
| **Per-host connection budget** | Real hosts cap concurrency per IP: Hetzner answered `429` for 6 of 8 ranges, OVH for 5. A `429` halves that host's budget, parks it for its `Retry-After`, and one success per window walks it back up. |
| **Source attribution** | Each host's delivered bytes, successes and failures are recorded and survive a restart — so "which mirror was actually carrying this file" is answerable. |
| **Failure codes** | `failures: { code: count }` plus `lastFailure`, on `download_status`. A pile of `429`s means rate limiting; a pile of `stall`s means the line went quiet. |
| **Cancelling cleans up** | Cancelling removes that job's `.part` directory rather than leaving hundreds of megabytes nothing will ever reuse. |
| **aria2 as an opt-in channel** | `download_enqueue … channel: "aria2"` hands one job to `aria2c` when one is installed; without it the job falls back to the engine and says so in the log instead of failing. The small-file rule also stopped promising connections it cannot create: connections now derive from how many 1 MB pieces the file actually has, so an 8 MB file gets 8, not 16. |
| **Proxy support** | Set `proxy` in the config, or leave it empty and let `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` decide — probes and transfers share one dispatcher, so both take the same route. `NO_PROXY` is honoured per request; `socks5://` works (without `NO_PROXY`). |
| **Collapse detection and reconnect** | A throughput collapse (under 20% of this request's own baseline) reconnects at once; a long half-speed slump (under 60% for ten minutes) reconnects too. Reconnecting is **not** counted as a failure — a two-hour download over a proxy that collapses every twenty minutes still finishes. It restarts from the bytes already on disk, with a 1–5 s backoff. |
| **No mirror for GitHub** | GitHub Releases and `raw.githubusercontent.com` deliberately get **no** fallback. The institutional mirrors that exist cannot be mapped mechanically, and the personal reverse proxies that used to fill the gap both died inside a year. Mirror hosts that stop answering are also remembered and skipped, so one dead mirror costs one probe, not one per job. |

Two defaults changed:

| Setting | Was | Now | Why |
| --- | --- | --- | --- |
| `connectionsPerJob` | 16 | **8** | Sixteen trips per-IP concurrency limits on real hosts, and aria2 could never deliver 16 anyway on a file under 16 MB. Ask per job with the `connections` argument when the source tolerates more. |
| `lazyAria2` | — | **true** | The daemon only starts if a transfer actually needs it. |

`download_enqueue` gained one argument:

```
download_enqueue  urls=[...]  dest=...  connections=16
```

`download_status` gained `segments`, `sources`, `failures`, `lastFailure` and a `quota` block
showing each host's current budget and any cooldown in progress.

> **v2 is not finished.** Torrents landed in 0.10.0; what remains is a human-facing UI (v3). Proxy resilience
> (a throttling proxy that keeps the connection open while delivering almost nothing) is done — that
> is what the collapse detector is for. The frozen scope is [SPEC-v2.md](SPEC-v2.md); the engine's
> own invariants are in [lib/engine/README.md](lib/engine/README.md).

## New in 0.6 – 0.9

| | |
| --- | --- |
| **Per-job proxy** | `download_enqueue … proxy: "http://127.0.0.1:7890"` routes one job without touching the config; `"off"` forces a direct connection for domestic mirrors where a proxy is a detour. Probes and transfers take the same route. |
| **Proxy resilience** | A throttling proxy that holds the connection open while delivering almost nothing is the case neither stall detector was built for. It is now caught as a collapse and reconnects, up to fifty times, without spending a failure. |
| **Mirror ETag no longer vetoes** | Institution mirrors re-sign the same bytes, so their ETag differs from the origin's. Length equality is the gate; the ETag difference is recorded, not fatal. `sha256` remains the only proof. |
| **Failed jobs leave no `.part`** | A transfer that fails outright used to leave a 0-byte `.part` behind in a directory the user would later open. It is removed. |
| **Completion records what it used** | `bytesTotal` and `sources` are written on the success path, not only at the 30-second checkpoint — a job that finishes in twelve seconds previously reported neither. |
| **SHA-256 became a delivery gate** | The digest used to be checked after `store.merge()` had already renamed the file into place, and the single-stream path returned before checking at all. Every path now stages, verifies, then publishes: a mismatch leaves nothing at the destination. |
| **`contentVerified`** | `download_status` distinguishes "the bytes arrived" from "this is provably that file". Pass a trusted digest for sources that can change; see *Behaviour worth knowing*. |
| **Servers that ignore Range** | Two consecutive `range-ignored` responses downgrade the whole job to one stream instead of burning the retry budget on a source that was never going to segment. |
| **Compression is a source property** | A host that ignores `accept-encoding: identity` is switched away from immediately; `content-encoding` is reported only when every candidate compresses. |
| **Mixed-source digest failures isolate** | When several mirrors contributed bytes and the digest is wrong, banning "the last one used" is a guess. The job now retries one source at a time, so each attempt produces evidence. |
| **A fault-injection server** | `_probe/fault-server.mjs` reproduces ten misbehaviours on demand — `ignore-range`, `short-range`, `truncate`, `stall`, `flip-content` (equal-length replacement mid-transfer) and more. state machines are tested against it, not only against fakes written for one test. |

## New in 0.9.25

| | |
| --- | --- |
| **Torrents and magnets** | `download_enqueue` accepts `.torrent` URLs and `magnet:` links. Own protocol stack in `lib/bt/` (BEP 3/5/9/10/15/19/23/47), zero dependencies. Per-piece SHA-1 verification, piece-set resume, web seeds ranked by measured throughput. |
| **Two engines, one state machine** | A torrent job is queued, paused, resumed, cancelled and cleaned up exactly like an HTTP job. Progress is a verified piece set (`btPieces`) rather than a byte prefix; `download_status` reports `torrent.pieces`, `torrent.peers` and a separate `pieceVerified`. |
| **Publishing cannot clobber a good file** | The digest and the write permission are both re-checked on the part file before the destination is touched. A `sha256` mismatch fails the job and leaves the existing file alone — which is what it used to get wrong in a different way for HTTP. |
| **Kind-aware dedupe** | `kind: "file"` and `kind: "torrent"` on the same destination are two different jobs; a completed one blocks the other instead of being silently overwritten. |
| **43 review findings, fixed** | An external review of the new engine found five defects that made peer connections *structurally* impossible while every test was green: a missing 4-byte length prefix on `request`, a missing extension id on the handshake, a signed frame length that could freeze the event loop, peer dialling that started before discovery finished, and no socket error listener after the handshake. Plus a 21-byte peer id (BEP 3 wants 20). All fixed, each with a regression test. |

## Example

```
You:   download these two PDFs into D:\Papers and tell me when they're done
```

The agent calls `download_enqueue` twice and gets `J#10` / `J#11` back, then `download_wait`.

Because enqueue returns immediately, it can fire off ten downloads without waiting for any of them.

---

## Measured

**Environment matters more than any of this.** These were taken on a **500 Mbps direct line in a
dorm room**, saturating it. On a shared campus network the same mirror gives a fraction of that
for every tool involved — comparing across lines measures the line, not the downloader.

Same machine, same file, same line:

| Setup | Throughput |
| --- | --- |
| TUNA mirror · single connection | 43.98 MB/s |
| TUNA mirror · 16 threads (another plugin) | 54.20 MB/s |
| TUNA mirror · **DLS (v1, aria2 transport)** | **61.08 MB/s** (saturates the 500 Mbps link) |
| HuggingFace · single-stream fallback | 1.00 MB/s |
| HuggingFace · **DLS (v1, aria2 transport)** | **6.96 MB/s** (7×) |
| TUNA mirror · `curl` on one connection | 44.31 MB/s |
| TUNA mirror · **DLS (v2 engine, 8 segments)** | **72.97 MB/s** (584 Mbps) |
| TUNA mirror · **DLS (v2 engine, 16 segments)** | **74.14 MB/s** (593 Mbps) |

The last three rows are the same file, same line, same minute. A single TCP stream caps out at
383 Mbps on this line; four segments already reach 562, and past eight the gain is 1.6% — which is
why the default is 8 and not 16.

The last two rows are the point: **on a per-connection-throttled host, segmentation beats bandwidth.**

> The v2 engine numbers above are from 2026-12-06, the same line and the same file as the v1 rows.

![download_status after a verified 758 MB download](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/dls-status.png)

The line above is what `download_status` looks like when a job finishes: eight segments, one source,
and `contentVerified: true` because a trusted digest was supplied and matched. Measured 2026-12-09 on
a campus network — a slower line than the table above, which is exactly why the same mirror yields
59.6 MB/s here instead of 72.97.
> Note what is *not* here any more: the engine used to be six times slower than `curl` over TLS
> because the data path went through `undici`; 0.9.24 fixed that. If you are on an older version,
> that is the reason.

---

## Behaviour worth knowing

- **Ownership is per session.** Any session on the machine can *see* every job; only the owner can mutate one.
- **`cleanup(scope="all")` deletes files.** The default `allWithoutFiles` only drops records.
- **Checkpoints live in DSH storage**, not as lock files dropped into your home directory — the plugin does not depend on `TMPDIR` or the working directory.
- **When aria2 is unavailable** nothing degrades — the engine is the default transport. aria2 is an
  opt-in channel (`channel: "aria2"` on a job, or `channel: "aria2"` in the config); asking for it
  on a machine without it falls back to the engine and says so, rather than failing the job.
- **Segmentation is not always a win.** A host that counts concurrent ranges per IP will answer
  `429`; the per-host budget backs off automatically, but a download from such a host ends up
  slower than its line would suggest. That is the host's rule, not a bug.
- **A file replaced on the server mid-download is detected**, so you get a restart instead of a
  file that is the right length and the wrong content.
- **Behind an HTTPS-inspecting proxy, DLS trusts what the machine trusts.** Node validates
  TLS against the roots compiled into its binary, and a machine running mitmproxy, Fiddler, Charles,
  Steam++ / Watt Toolkit or a corporate gateway has its own root installed in the OS store instead.
  DLS merges the OS roots (plus `NODE_EXTRA_CA_CERTS`) with Node's bundled ones and only overrides
  when the merge actually adds something. Check it two ways:

  ```
  startup log   trust: 378 CA roots (257 from the system store)
  status        "trust": { "baseline": 121, "total": 378, "systemAdded": 257 }
  ```

  The criterion is `systemAdded > 0`, not a specific number: the counts differ per runtime (a
  standalone Node and the Electron-shipped one bundle different root sets) and duplicates are
  collapsed. No line at all means Node's own list is already enough.
  Two cases this cannot fix: a runtime older than Node 22.15, which has no
  `tls.getCACertificates` at all (startup says so and points at `NODE_EXTRA_CA_CERTS` or
  `channel: "aria2"`), and a root installed somewhere Node does not read, such as Firefox's own
  certificate store. Roots added while DSH is running are picked up after a restart.

- **A torrent job needs sources the network allows.** Web seeds (BEP 19 mirrors inside the torrent)
  work over plain HTTPS and need nothing else. Peers need a tracker or the DHT, and many campus /
  office networks allow neither — the job then fails with `bt-no-peers` or `bt-no-source` and says
  which channel it tried, instead of pretending to download.
- **Torrent progress is not a byte count.** A paused torrent reports `partialRetained: true` and a
  piece count; resuming re-hashes those pieces rather than trusting the ledger. Expect the first
  seconds of a resume to be disk-bound, not network-bound.

- **"Completed" has two meanings, and they are not the same.** Pass a trusted `sha256` and the
  engine verifies the finished file *before* publishing it — a mismatch leaves nothing at the
  destination. Omit it and the engine only promises that the bytes were transferred; a source that
  swaps its file for an equal-length version mid-run can still produce the right size with mixed
  content. `download_status` reports which one you got as `contentVerified`.

  ```
  contentVerified: true    digest supplied and matched — this is that file
  contentVerified: false   transport finished — nothing proved about the content
  ```

  So: **for sources that can change under you, supply the digest.** That is a contract, not a
  suggestion. Conditional ranges (`If-Range`) and per-response validator checks were considered and
  deliberately not added — an ETag says "this HTTP resource changed", which cannot prove two mirrors
  are serving the same bytes, and mirrors are most of this engine's traffic.
- **Compression is refused on purpose.** Every request asks for `accept-encoding: identity`. A
  server that compresses reports byte ranges over the *compressed* stream, so splicing those ranges
  yields a file with the right length and the wrong content.
- **GitHub downloads have exactly one source.** No fallback mirror is added for
  `github.com/…/releases/` or `raw.githubusercontent.com` — the table carries institutional
  mirrors only. When GitHub is unreachable that is a network problem, scheduled for v2.1
  rather than papered over with a link that will rot.

---

## Docs

- [SPEC.md](SPEC.md) — the v1 design doc: comparison with the sibling plugins, what was borrowed from PCL2, and the v1 trade-offs
- [SPEC-v2.md](SPEC-v2.md) — the frozen v2 scope: requirements, the three red lines, the ten tasks and where each one landed
- [lib/engine/README.md](lib/engine/README.md) — the engine's five invariants, its error-code table, and the measurements that shaped it
- [CONTRIBUTING.md](CONTRIBUTING.md) — layout, how to run the tests, what not to touch. Issues and PRs are welcome in any format you like; every field on the templates is optional
- [SECURITY.md](SECURITY.md) — how to report a vulnerability, and what counts as one

## The cast

![The DLS cast together in the workshop](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/team-group.png)

**Behind every download, a team that never clocks out.**<br>
每一次下载背后，都有一支永不下班的小队。

![Direct, Segmented, Core, Mirror and Retry](https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/team.en.jpg)

Core dispatches jobs. The other four characters represent HTTP transfer mechanisms.

| Character | Mechanism |
| --- | --- |
| **Direct** (deep blue) | one connection, no ceremony — small files never wake aria2 |
| **Segmented** (teal) | split the file, fill the pieces, resume any of them on its own |
| **Mirror** (indigo) | the first source lies or dies, so try the second |
| **Retry** (grey violet) | fail, cool that host down, come back with another source |

<details>
<summary>Original mascot · Core</summary>

<img src="https://raw.githubusercontent.com/Jestions-dev/dsh-download-server/main/assets/core.png" width="180" alt="DLS Core" />

</details>

## Roadmap

The roadmap names product stages (`v1`, `v1.1`, `v1.2`, `v1.3`, `v2`); npm versions follow semver. They do not map one-to-one — use this table:

| npm | Roadmap | Content | Status |
| --- | --- | --- | --- |
| `0.1.x` | v1 | queue + persistence + seven tools + aria2 transport | released |
| `0.2.x` | v1.1 | mirrors / mirror cooldown / size-aware concurrency / session fairness / disk budget / loud failures | released |
| `0.3.x` | v1.2 | queue de-duplication / mirror self-verification | released |
| `0.4.x` | v1.3 | custom request headers (`Referer` / `Cookie` / `User-Agent`) on every attempt, validated at enqueue, redacted in output | released |
| `0.4.1` | patch | missing aria2 is now a loud, actionable warning instead of a silent speed cliff; `download_status` reports the channel | released |
| `0.5.x` | v2 part 1 | own segmented engine takes over transfers / aria2 becomes a lazy fallback / per-host concurrency budget / resume gate / source attribution | released (`0.9.24`) |
| `0.6.x` | v2 part 2 | proxy support (config + env + `NO_PROXY`) / collapse detection at 20% and 60% / reconnect without spending retries | released (`0.9.24`) |
| `0.10.0` | v2 part 3 | torrents and magnets: own BEP 3/5/9/10/15/19/23/47 stack, per-piece verification, piece-set resume, web seeds ranked by throughput. **Feature complete** — polishing continues on 0.10.x | released (`0.10.0`) |
| `1.0.0` | v2 | torrents, hardened | in progress |
| `1.1.x` | v3 | user panel + callbacks into the agent | planned |

**Why 0.x lasts until v2:** `1.0.0` means "the tool names and config keys will not change incompatibly". Only v2 touches the transport and the tool set, so that is where 1.0 belongs.

**You never have to do the conversion yourself** — install the latest and you get the newest milestone.

## Thanks

Bugs are the cheapest form of documentation, when the report is good. In that spirit:

- **[@GT66691](https://github.com/GT66691)** — reported that DLS failed every HTTPS job on a
  machine running an inspecting proxy (issue
  [#10](https://github.com/Jestions-dev/dsh-download-server/issues/10)). The report came with a
  reproduction matrix, the exact TLS error, and the measurements that made the fix obvious: which
  roots Windows trusted, which ones Node did not, and why `NODE_EXTRA_CA_CERTS` on its own could
  not work. That single report turned "some machines have TLS trouble" into a fix with a regression
  test, and it is now a paragraph in the README instead of a support thread.

- **[开源真探 / toolprocc](https://github.com/toolprocc)** — took DLS's own segmented engine through a
  throttled-server test (8 ranges, a kill at 78%, a resume that only fetched the missing pieces) and
  then built an independent [community web UI](https://github.com/toolprocc/dls-download-ui) —
  desktop and mobile, [live demo](https://www.toolpro.cc/tool/dls-downloader) — that drives
  `lib/engine` directly. It is not a fork of this repository and does not modify the engine; the
  official human-facing UI is still on the v3 roadmap. Video:
  [Bilibili](https://www.bilibili.com/video/BV1MXSYzSEQ9).

If you find something, [open an issue](https://github.com/Jestions-dev/dsh-download-server/issues)
with what you ran, what happened, and what you expected. That is enough to act on.

## License

MIT
