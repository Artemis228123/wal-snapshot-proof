# Recovery evidence

Export the newest validated commit from a stable, matched, operator-attested pair. Historical export also requires a trusted manifest for the exact pre-WAL baseline and WAL generation. A bad tail ends the usable prefix. A later validated write to the same page wins, and a committed shrink sets the output length and discards page history above that boundary.

## Frozen capture

The [fixture record](../fixtures/queue-reference.json) pins the input bytes, frame boundaries, SQLite version, native checkpoint SHA-256 values, and ordered row digests. The base is 259 pages at 4,096 bytes each. The WAL has 517 frames in three commits. The fixture and benchmark test are independent of the bundled browser demo.

`node scripts/freeze-captures.mjs` regenerates the SQLite recipe in a temporary directory and replaces the fixture record and binaries. The recipe disables auto-checkpoint and captures the baseline before the first WAL write. SQLite chooses fresh WAL salts on regeneration. Use the checked-in binaries for exact replay. The ordered row digest hashes the UTF-8 JSON array of rows sorted by job ID, with fields in schema order.

At each commit, SQLite queried the still-open writer's database and independently read a copied base/WAL pair before checkpointing it. The checkpointed image provides the expected byte hash. The integration suite exports via the CLI, checks its SHA-256, opens it through `node:sqlite`, checks integrity and row digests, and compares each page against its independently resolved source bytes.

| Case | WAL input | Selected frame | Pages | SQLite integrity | Ordered rows | Job 42 |
| --- | --- | ---: | ---: | --- | ---: | --- |
| Clean | Ends at first commit | 256 | 259 | ok | 256 | running, attempt 1 |
| Torn | Five bytes into frame 513's header | 512 | 259 | ok | 256 | completed, attempt 2 |
| Corrupt | First payload byte flipped in frame 513 | 512 | 259 | ok | 256 | completed, attempt 2 |
| Replaced page | Ends at second commit | 512 | 259 | ok | 256 | completed, attempt 2 |
| Truncated database | Full WAL, with committed auto-vacuum shrink | 517 | 67 | ok | 64 | completed, attempt 2 |

The torn case reports the 19 missing header bytes starting at offset 2,109,477. The corrupt case reports the eight checksum bytes at 2,109,488. The shrink case has a complete WAL and a smaller database image.

The bundled demo separately binds its database and WAL digests to frame 8 and the SQLite query for job 42. The timed integration check covers startup, loopback fetches, CLI export, integrity check, and the job query. It measured 47.5 ms in a local run. Browser startup and human interaction are outside that timing.

## Benchmark method

Run from the repository root with `node --permission --allow-fs-read=. benchmark.mjs`. The process reads and hashes the frozen inputs before the trials. It uses the second-commit WAL prefix and alternates path order. Each path has three warmups and 15 measured trials. Both validate the WAL, plan page sources, emit to a SHA-256 sink, and verify the exact image hash and byte count on every trial.

The baseline uses a full pass over validated frame metadata per output page. Both paths share the same WAL validator, evidence checks, output planner, and emitter. The indexed path includes index construction in planning time. Analysis throughput counts WAL bytes, export throughput counts emitted bytes during the hashing stage, and verified throughput counts emitted bytes over the whole timed trial. Rates divide total bytes by total measured time. p95 uses nearest rank. Maximum RSS is the process high-water mark for both paths, including setup.

The measured indexed throughput was 410.3 MiB/s on Windows 10.0.26200 x64, Node v24.19.0, Core i7-13700KF, 24 logical CPUs, and 65,274 MiB of RAM. It passed the 20 MiB/s target. The fixture measures this workload on in-memory sources. It cannot establish disk publication rates or speedups for other capture sizes.
