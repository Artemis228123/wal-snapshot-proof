# WAL Snapshot Proof

Frame 9 is checksum-valid. Why does the recovered SQLite image use Page 2 from Frame 7?

Because SQLite only commits a transaction when a WAL frame carries a non-zero `databaseSize` marker—here **Frame 8**—so **Frame 9** is an uncommitted pending write sitting ahead of a truncated WAL tail. **WAL Snapshot Proof** validates an offline `.db` + `-wal` pair in physical frame order, stops at the first invalid or incomplete frame, reconstructs a standalone SQLite image at the latest validated commit in the supplied WAL prefix, and records the exact input byte range behind every output page.

![Inspecting the torn-tail capture: Page 2 resolves to Frame 7 (before Commit Frame 8) while uncommitted Frame 9 is excluded](docs/images/demo.gif)

*Bundled torn-tail capture (`src/node/capture/`): Frame 8 is the last commit (3 pages), Frame 9 is pending and excluded from the snapshot, and Frame 10 truncates at EOF. Querying the exported snapshot with Node's built-in `node:sqlite` confirms `PRAGMA integrity_check = ok` and `job 42 (rebuild-index)` completed on attempt 2.*

## Offline CLI & Workbench

Requires Node.js 24+ (zero external npm packages; SQLite verification uses Node 24's built-in `node:sqlite` `DatabaseSync`).

```sh
# Open the interactive recovery workbench (auto-loads the torn-tail capture shown above):
node cli.mjs demo

# Inspect an offline pair without modifying files:
node cli.mjs inspect \
  --database src/node/capture/database.bin \
  --wal src/node/capture/wal.bin \
  --json

# Export a standalone snapshot at the latest validated commit (--attest records that the pair was captured stably):
node cli.mjs export \
  --database src/node/capture/database.bin \
  --wal src/node/capture/wal.bin \
  --output recovered.sqlite \
  --attest \
  --json
```

When installed globally (`npm install -g`), invoke `wal-snapshot-proof` directly. For an unfamiliar database + WAL pair, start with `inspect` before exporting.

## Exact Byte Provenance in the Bundled Capture

```mermaid
flowchart LR
    Pair["Offline .db + -wal"] --> Scan["Validate salts & cumulative checksums in physical order"]
    Scan --> Commit["Select latest validated commit marker"]
    Scan --> Tail["Isolate pending frames & first rejected/truncated range"]
    Commit --> Map["Resolve winning source span per output page"]
    Map --> Emit["Write standalone snapshot + page source spans"]
    Emit --> Oracle["Verify via node:sqlite PRAGMA integrity_check"]
```

In `src/node/capture/database.bin` (3,072 bytes = 3 × 1,024-byte pages) and `src/node/capture/wal.bin` (9,584 bytes total, 32-byte WAL header + 1,048-byte frames = 24-byte frame header + 1,024-byte page payload):

- **Validated WAL prefix (`[0, 9,464)`):** Frames 1–9 are checksum-valid; Frame 8 (`[7,368, 8,416)`) is the latest commit marker (`databaseSize = 3`).
- **Page 2 source in the Frame 8 snapshot:** Frame 7 occupies whole-frame bytes `[6,320, 7,368)`; the **1,024 bytes copied into output Page 2 are payload bytes `[6,344, 7,368)`**.
- **Excluded pending write:** Frame 9 occupies `[8,416, 9,464)` (Page 2 payload `[8,440, 9,464)`) and is excluded from the Frame 8 snapshot because no commit marker follows it.
- **Truncated Frame 10 tail:** Frame 10 begins at byte `9,464`, has **120 partial bytes present on disk (`[9,464, 9,584)`)**, and hits EOF at byte `9,584` (`SHORT_READ`, missing 928 bytes `[9,584, 10,512)`).

## Provenance, Attestation & Limits

- **Why `--attest` exists:** Valid WAL salts and checksums establish internal consistency of a WAL generation, not that the `-wal` file was captured from an unmutated matching base database. `--attest` explicitly records the operator's assertion that the pair is stable and matched; historical (non-latest) exports additionally require a digest-matched capture manifest.
- **How this differs from SQLite's built-in tools:** A normal [SQLite WAL checkpoint](https://sqlite.org/wal.html) mutates the base database in place without recording page source spans; [`.recover`](https://sqlite.org/recovery.html) salvages SQL rows from damaged files opportunistically. WAL Snapshot Proof leaves input files untouched and proves which input bytes built each page.
- **Boundaries:** Scanning halts at the first bad salt, invalid checksum, or truncated frame; pending frames after the last validated commit are excluded from the exported snapshot, and a WAL with zero validated commits can only be inspected. Page revision indexing keeps frame references and one plan entry per output page in memory.

## Source Checkout Verification & Throughput

```sh
npm test            # 47 tests including node:sqlite PRAGMA integrity_check & row verification
npm run benchmark   # In-memory benchmark on the 1.01 MiB DB + 2.01 MiB WAL fixture (512 commits)
```

On Node.js v24.19.0 (Windows x64, 15 timed trials after 3 warmups on `fixtures/queue-base.bin` [`1,060,864` B] + `fixtures/queue-wal.bin` [`2,109,472` B] at commit Frame 512, checking output SHA-256 and byte length every trial):
- **In-memory WAL scan throughput** (`2,109,472` B WAL / scan time): ~1,108 MiB/s
- **In-memory verified export throughput** (`1,060,864` B output image / total analyze + plan + export + SHA-256 latency): ~407–409 MiB/s indexed (`p95: 3.01 ms`) vs. ~387–395 MiB/s full-frame rescan (`p95: 3.09 ms`), ~84 MiB peak RSS. On a 2 MiB WAL, hashing and copying dominate total latency, so indexed and full-rescan run within ~4% of each other. Filesystem reads and `fsync` sit outside the timed region. See [`docs/recovery.md`](docs/recovery.md#benchmark-method) and [`docs/accessibility.md`](docs/accessibility.md).

## License

[MIT](LICENSE)
