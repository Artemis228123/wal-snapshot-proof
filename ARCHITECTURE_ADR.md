# ADR 001 — Reconstruct a committed SQLite image from a stable capture

**Status** — Accepted for implementation.

## Decision

Read the database and WAL as immutable byte sources. Validate the WAL once in physical order, index page revisions, and resolve the newest supported commit. The CLI and browser worker run the same eight library modules. SQLite serves as an independent test oracle. Production analysis never opens the supplied files through SQLite or initiates checkpoint recovery.

## Capture contract

Accept standard SQLite 3 database and WAL files from one consistent, offline capture. Require the operator to attest that the pair is stable and matched before exporting. Show the attestation as an assumption in the report. WAL salts link frames to a WAL generation. They cannot establish the identity or checkpoint history of the base file. For historical export, require a trusted capture manifest identifying the exact pre-WAL base and WAL generation by digest and recording how the baseline was captured. Bundled fixtures supply this evidence. An arbitrary pair still supports structural inspection.

## Eight library modules

1. `src/core/contracts.mjs` defines `ByteSource` with a safe integer length and exact asynchronous range reads, a sequential output sink, evidence levels, resource budgets, and typed diagnostics with offsets. Node files and browser Blobs implement the same interface.
2. `src/core/database.mjs` decodes the SQLite header, page geometry, usable size, format versions, and physical page count. It handles the database header's 65536-byte page-size encoding and validates the conditions under which the header page count is authoritative.
3. `src/core/wal.mjs` decodes the 32-byte WAL header and 24-byte frame headers, implements both checksum word orders, and reports exact frame and payload spans. All stored header fields and checksum values use their format-defined byte order.
4. `src/analysis/scan.mjs` validates WAL magic, version, page size, header checksum, salts, frame page numbers, and chained checksums. It records the first unreadable or invalid byte range and ends the usable prefix there. A nonzero database-size field on a validated frame closes a transaction, including that frame.
5. `src/analysis/revisions.mjs` indexes ordered frame references by page and commit. Each lookup returns the last validated revision through the selected boundary. It tracks committed shrink boundaries so a later expansion cannot resurrect discarded base or frame content.
6. `src/export/plan.mjs` applies the evidence rules, checks the selected commit size against budgets, and resolves every page from 1 through that size. Its provenance entries identify the source, frame when applicable, byte offset, and length. A missing required page blocks export.
7. `src/export/emit.mjs` streams the plan in page order, enforces exact reads, and returns byte and page totals. The Node adapter hashes output and publishes a completed temporary file with exclusive destination semantics. Failure cleans up the temporary output.
8. `src/core/bytes.mjs` provides checked range arithmetic and bounded reads. Browser selection, zoom, and byte inspection use these same offsets.

## Recovery invariant

Every emitted byte belongs to the selected page's exact base slice or its latest eligible validated frame payload. The commit marker sets the output length. Valid frames after the final commit remain visible as pending writes. A torn or corrupt tail cannot contribute pages. If a WAL contains no validated commit, expose the base as a separate inspection result. Never silently substitute it for a requested WAL snapshot.

## Entry points and interaction

`node cli.mjs demo` forwards to `bin/cli.mjs`, starts a loopback server, and opens the bundled queue capture. `inspect` produces a decision and first failure offset. `export` writes a new image and can emit a provenance report. `serve` hosts an allowlisted set of static assets. Dropped files stay in the browser. A module worker reads Blob slices and transfers bounded results to the view. The demo links an independently queried job outcome to its fixture digest and selected commit. Arbitrary captures expose page-level evidence without guessing application record semantics.

## Delivery and verification

Freeze contracts and small example vectors first. Four parallel worktrees then own the scanner, exporter, CLI, and workbench. Each tests against contract fixtures or injected adapters until final integration connects the real modules. Fixture generation uses `node:sqlite` to record ordered rows at each commit while controlling checkpointing and preserving the pre-WAL baseline. Integration opens exported images independently with SQLite, runs `integrity_check`, and compares canonical row digests.

## Performance decision

Scan cost is linear in WAL bytes. The revision index holds frame references rather than payload copies. Sequential export costs one resolution and one page read per emitted page. The benchmark uses frozen inputs and includes validation, resolution, emission to a hashing sink, and digest verification. Its primary gate is a provisional throughput target, not a measured result.
