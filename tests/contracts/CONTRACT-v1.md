# WAL Snapshot Proof contracts v1

All offsets and lengths are nonnegative safe integers in bytes. A span is
`{ offset, length }` with an exclusive end. Frame and page numbers start at 1.
A byte source has immutable `length` and async `read(offset, length, { signal })`
returning exactly that many bytes as a Uint8Array. The consumer uses
`readExact` to check bounds and adapter results. Diagnostic records contain
`{ code, message, source, span }`. Source is database, wal, output, or null.
An unrepresentable span or a failure without a byte location uses null. A
short-read span identifies the missing suffix of the request.

## Core readers

Use `readDatabaseHeader(database, { signal })` and `readWalHeader(wal, { signal })`
for the fixed 100-byte and 32-byte headers. The database reader reports
`physicalPageCount` and effective `pageCount`. The in-header count is
authoritative when nonzero and the change-counter and version-valid-for
fields match. A usable authoritative count must fit inside the physical file.
Use `readWalFrameHeader(wal, frameNumber, pageSize, { signal })` for one
24-byte header. It returns the decoded fields, spans from
`frameSpans(frameNumber, pageSize)`, and the eight-byte `checksumInput`.
The caller separately reads and validates the payload.

## Scanner and revisions

`scanWal(wal, { pageSize, budgets, signal })` resolves to
`{ version: 1, status, header, frames, commits, pendingFrameCount, validEnd, diagnostic }`.
Status is `commit`, `pending`, `corrupt`, or `no-commit`. Corrupt takes
precedence over pending and commit. Pending means one or more validated
frames follow the final commit, including when no commit exists.
A valid header with no frames has status no-commit.

Header is `{ pageSize, wordOrder, salts }` or null when header validation fails.
Verify that the WAL page size matches the database page size. Each frame is
`{ frameNumber, pageNumber, databaseSize, frameSpan, payloadSpan }`.
Check frame page numbers in 1 through 0xfffffffe and nonzero database sizes
against that same upper bound. Frames may write pages beyond the commit size,
for example when the same transaction truncates them. Check both salts, then
run `walChecksum` on the frame header's first eight bytes and then on the
payload, starting from the previous validated checksum. The WAL header
decoder validates the initial checksum. Stored checksum words are big-endian.

A commit is `{ frameNumber, databaseSize }` and includes its marker frame.
`pendingFrameCount` counts valid frames after the last commit.
`validEnd` is the exclusive end of the validated prefix, or zero if the
header fails. On the first unreadable or invalid range return corrupt with a
serialized diagnostic and end validation. Use the frame header's field span
for invalid page numbers, database sizes, salts, and stored checksums.

`buildRevisionIndex(scan)` consumes only validated references. Its
`lookup(pageNumber, commitFrameNumber)` returns the latest eligible frame
reference or null. Its `baseEligible(pageNumber, commitFrameNumber)`
reports whether the committed shrink history permits using the base page.
A shrink invalidates pages above the new size, including writes in that
transaction. Later growth needs a fresh eligible frame for those pages.

## Planner and emitter

`planExport(databaseHeader, scan, { commitFrameNumber, attestation, manifest, budgets, signal })`
defaults to the newest validated commit. A requested frame must be a
validated commit marker. With no commit, return COMMIT_NOT_FOUND. An adapter
may offer base inspection separately.

Attestation is null or `{ stableMatchedPair: true }`, an operator assumption
shown in the report. Structural inspection requires neither attestation nor
manifest. Newest-commit export requires attestation. Historical export also
requires an independently trusted manifest for the exact pre-WAL base and WAL
generation. The adapter verifies both full-file SHA-256 digests against trusted
capture records before supplying `manifest` to the planner. Its shape is
`{ version: 1, databaseSha256, walSha256, baselineCaptureMethod }`, with
lowercase 64-digit hexadecimal digests and a description of how the pre-WAL
baseline was captured. A self-reported manifest does not establish trust.
Evidence in the result is `{ level, attestation, manifest }`, with level
structural, attested, or manifest. Nullable fields are explicit.

A ready plan has `{ version: 1, status: 'ready', commit, pageSize, outputBytes, evidence, pages }`.
A blocked plan has `{ version: 1, status: 'blocked', commit, evidence, diagnostic }`.
The blocked commit is null if unresolved. Each page has exactly
`{ pageNumber, source, frameNumber, offset, length }`. Source is database or
wal. Frame number is null for database provenance. For a base page use
`(pageNumber - 1) * pageSize`, within the effective base page count.
For a WAL page use the eligible frame payload span. A missing page blocks
the entire export with MISSING_PAGE and the expected span in output bytes.

`emitSnapshot(plan, { database, wal }, sink, { signal })` performs exact page
reads and awaits each `sink.write(bytes, { signal })` in ascending page order.
The sink resolves only after accepting the entire chunk. Results are
`{ version: 1, bytesWritten, pagesWritten }`. A write failure raises
WRITE_FAILED with the attempted output span. The adapter owns finalization,
digesting, and rollback of incomplete temporary output.

## Budgets and cancellation

Options accept partial overrides of `DEFAULT_BUDGETS` from contracts.mjs.
Every override is a nonnegative safe integer. Check maxWalBytes against the
whole source length before scanning, maxFrames before reading the next frame,
and maxOutputBytes before allocating or resolving pages. Budget exhaustion
raises BUDGET_EXCEEDED and cannot authorize export from an incompletely
inspected capture. The worker checks maxInspectionBytes before reading an
inspection span. For an exceeded or invalid budget use a null span when
there is no specific attempted byte range.

All live operations accept an optional AbortSignal. Check before starting
and around awaited reads and writes, and between frames and pages.
Cancellation raises CANCELLED, never returns a usable partial operation, and
prevents publication of temporary output. Browser adapters translate
cancellation messages into AbortController signals.

## CLI and worker adapters

The CLI accepts database and WAL sources, an optional selected commit frame,
and an explicit attestation for export. Inspection writes one JSON report
`{ version: 1, databaseHeader, scan, plan }`, with plan null when no export
decision was requested. A successful export writes or reports
`{ version: 1, plan, bytesWritten, pagesWritten, sha256 }`. The adapter hashes
the bytes while writing and publishes to a new exclusive destination only
after success. On failure clean up the temporary file. Exit code 0 means
success, 1 means blocked export or operational error, and 2 means invalid CLI
arguments. Corrupt tails remain inspectable. Stderr renders fixed diagnostic
messages and numeric locations. Never print raw adapter exception messages.

Worker requests are structured-clone records with `{ version: 1, id, type }`,
where id is a nonnegative safe integer used only once per worker lifetime.
Type `analyze` adds `{ database: Blob, wal: Blob, budgets?, attestation?, commitFrameNumber? }`.
It replaces the retained capture on success, even if the report contains a
blocked plan. It retains the immutable Blobs, validated scan, effective
budgets, attestation, and any independently verified manifest. Its result is
the CLI inspection report. The reply ID becomes the capture ID.
Type `inspect` adds `{ captureId, source, offset, length }`,
where captureId is the successful analyze request ID and source is database
or wal. It returns `{ captureId, source, span, bytes: ArrayBuffer }` and
transfers that bounded buffer.

Type `export` adds `{ captureId, commitFrameNumber? }`. Resolve the capture ID
against the retained capture. An unknown or replaced ID returns CAPTURE_NOT_FOUND
with null source and span. An omitted commit frame selects the newest validated
commit. To download the commit selected in the view, send its marker frame
number explicitly. The worker recomputes the plan using the retained scan,
attestation, verified manifest if available, and effective budgets. Historical
export requires independently trusted capture records and verification of both
complete Blob digests as specified above. A worker without trusted records
returns EVIDENCE_REQUIRED for historical export. Evidence comes from the
retained capture and the worker's trusted records. No client-supplied plan,
provenance, or manifest authorizes emission.

A blocked plan returns its diagnostic in an error reply. For a ready plan,
emit in page order to a worker-owned sink bounded by maxOutputBytes and
plan.outputBytes. After all writes succeed, check that bytesWritten equals
plan.outputBytes, pagesWritten equals plan.commit.databaseSize, and the
completed Blob has the same size. A mismatch returns WRITE_FAILED with source
output and null span. The result is
`{ captureId, plan, bytesWritten, pagesWritten, snapshot: Blob }`.
The Blob has media type `application/octet-stream` and contains the exact
emitted bytes. Send it by structured clone. The view can create an object
URL from snapshot for the download and revoke it after use.

Inspect and export pin the resolved capture for the lifetime of the request.
Successful reanalysis changes which capture new requests can resolve. The
view associates a reply with its captureId before offering a download.
Type `cancel` adds `{ targetId }` and acknowledges
with `{ targetId }` as its result, even if the target already finished.
Each request receives one terminal reply
`{ version: 1, id, type: 'result', result }` or
`{ version: 1, id, type: 'error', diagnostic }`. A cancelled target receives
its own error reply. Export uses the target's signal for planning and emission,
yields to the worker message loop between bounded batches of pages, and
checks cancellation immediately before posting the result. Cancellation
discards buffered output and returns no snapshot. A cancel processed after
the terminal reply has no effect. Workers keep file bytes local and views render diagnostic
text using text APIs.

Concrete shared results live in v1.mjs. Use `makeDatabaseBytes()` and `makeWalBytes(512, true, vector.tail)` to obtain their inputs. In the corrupt and pending examples,
the same earlier commit remains the selected snapshot.
Use `makeWorkerExportExamples()` for structured-clone export messages and
expected replies.
