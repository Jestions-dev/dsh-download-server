# lib/bt — BitTorrent, written here

This directory is the second transfer engine in DLS. The first (`lib/engine/`) downloads
one file over HTTP ranges; this one downloads a **set of pieces**, each of which can come
from a different peer or web seed, and proves every piece against a hash before believing it.

Written from scratch on purpose (SPEC-v2 §4): `webtorrent` is 39 direct dependencies and
does not persist piece state; libtorrent has no wheel for the Python this machine runs.
The rule for this directory is the project's rule — **a small correct thing beats a large
one we cannot read**.

## Files

| file | owns | does not own |
|---|---|---|
| `bencode.js` | BEP 3 codec, strict; raw byte span of the `info` dict | any torrent semantics |
| `metainfo.js` | `.torrent` + magnet parsing, one byte axis over N files, BEP 47 padding, path sanitising, name collisions | piece scheduling |
| `tracker.js` | HTTP announce (BEP 3/23), UDP announce (BEP 15), compact peers | peer connections |
| `wire.js` | BEP 3 messaging, BEP 10 extension handshake, BEP 9 `ut_metadata`, BEP 6 have-all/none | what a piece means |
| `picker.js` | which piece next: sequential cursor + peer hints | bytes, disk |
| `engine.js` | orchestration: web-seed ranking, peer pool, piece verification, resume re-hash, publish | queue semantics, permissions |
| `transfer.js` | magnet → metadata (BEP 9), metadata cache, `resolveTorrent` / `runTorrent` | the queue's state machine |

`../queue.js` calls `runTorrent()` and nothing else; `../tools.js` only adds the `kind`
argument. Anything that needs to know what a torrent is lives here.

## The one idea that differs from HTTP

HTTP progress is a **prefix**: `stat(part).size` is the whole truth, and a resume continues
from there (SPEC §4 ④). A torrent's progress is a **set**: pieces arrive out of order, a
piece can be lost and re-fetched, and a byte count says nothing about which pieces exist.

So a torrent job records `btPieces` (an index list), and a resume **re-hashes every piece the
ledger claims**. That is one extra pass over the file (≈2 s/GB on SSD) and it is the only way
to make the ledger unfalsifiable. A ledger taken on faith is exactly the silent corruption the
2026-12-06 audit went looking for.

Blocks are 16 KiB; a piece is 16 KiB × N. Both levels are tracked: `picker` holds pieces,
`Peer.pending` holds individual `index:begin` blocks, because a piece-keyed pending map
silently caps the request window at one block.

## Sources

Two, and they are interchangeable:

- **peers** — `discoverPeers()` announces to every tracker at once, then `managePeers()`
  dials up to `maxPeers` of them **after** discovery resolves. (It used to start before,
  which meant the candidate list was always empty and a swarm-only torrent never connected.)
- **web seeds (BEP 19)** — HTTP mirrors named in the torrent's `url-list`. A range is split at
  file boundaries, padding is filled with zeros locally, and each real segment is fetched from
  its own URL. Arch ships 460 mirrors; the engine probes 24 of them cheaply, then lets measured
  throughput decide, with a 20 s ceiling per request so a dead mirror cannot own a worker.

Both paths end in `commitPiece()`: SHA-1 → write at offset → mark verified → report progress.
Nothing else is allowed to touch the bitmap.

## Publish

The part file is one `blob` holding the torrent's whole byte axis (sparse; only written areas
allocate). `publish()` then:

1. refuses if the job was aborted (a pause during the last pieces must not become "completed");
2. writes each target to `<target>.dls-new`, then renames it into place — the old file is only
   replaced once the new one is complete;
3. refuses to walk through a symlink/junction that came from the torrent's own path list
   (caller-supplied destination paths are their own business);
4. creates zero-length files instead of skipping them, and skips only BEP 47 padding.

Multi-file publish is atomic **per file**, not per directory. A power loss in the middle leaves
a directory with some new files and some old ones. Doing better needs a journal, which is not
worth it until someone asks.

## Failure codes

| code | meaning | who sees it |
|---|---|---|
| `bt-no-source` | magnet with no tracker and no web seed; DHT is not implemented | enqueue / run |
| `bt-no-peers` | trackers answered, nobody to ask | run |
| `bt-metadata` | no peer produced metadata that hashes to the info-hash | run |
| `bt-incomplete` | pieces remain when the run ended | run |
| `bt-stalled` | no verified piece for `stallMs` (default 90 s) | run |
| `bt-webseed` | every mirror failed for a range | worker |
| `bt-disk` | short write / blob closed underneath us | commit |
| `bt-publish` | link in the way, name collision, directory in the way | publish |
| `bt-aborted` | the user paused/cancelled | publish |

None of these are swallowed. A torrent that cannot finish says so, with a count.

## Deliberately absent

DHT (BEP 5), uTP (BEP 29), MSE/PE encryption, PEX (BEP 11), seeding. The first one is a real
gap for trackerless magnets; this machine's network blocks outbound UDP except DNS, so it could
not be verified even if written. Everything else is optional for a leech on public torrents.

## Tests, and what they do not cover

- `test/bt-core.test.mjs` — codec, metainfo, picker, tracker encoding.
- `test/bt-engine-webseed.test.mjs` — end-to-end against a local Range-capable server, including
  a mirror that lies about Range and a resume with a corrupted piece.
- `test/bt-regressions.test.mjs` — the 2026-12-12 review findings, one test each: negative frame
  length, request framing, extension handshake id, out-of-range HAVE, `so=` overflow, Buffer
  `announce`, path collisions, BEP 47 `attr`, multi-file offsets, cache with sources.
- `test/queue-torrent-safety.test.mjs` / `queue-torrent-e2e.test.mjs` — the queue path: digest
  checked before publishing, kind-aware dedupe, cleanup of published files.

**Not covered:** a real swarm. `wire.js` is exercised against a fake peer server (handshake,
unchoke, request, HAVE), never against a stranger's client. Treat the first real swarm test as
a milestone, not a regression test.

## If you change something here

The 2026-12-12 review found five defects that made peer connections *structurally* impossible
while all tests were green. The cheapest defence is the one already in the repo: after touching
`wire.js` or the publish path, run the fake-peer tests, and add a case for whatever you just
learned. Both bugs that survived a "looks right" reading were four bytes long.
