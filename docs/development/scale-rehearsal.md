# Rehearse migration and retention under load

Run this from the Pin root against an **isolated disposable PostgreSQL cluster** on loopback. The harness creates a random database, creates the cluster-wide `pin_app` role if missing, and drops its database on exit. Use a fresh cluster with an owner named `pin`, a database named `pin`, and temporary credentials. The owner needs to create databases and roles. Discard the whole test cluster after the run. Never point it at a deployment or use a deployment env file.

Use the repository's Node dependencies and a synthetic test env file containing `PIN_DB_PASSWORD` and `PIN_APP_DB_PASSWORD` as simple URL-safe test values. Clear any environment overrides for external providers and the test root URL. Set the port to the test server's actual loopback port. Allow several GiB for data, WAL, the new index and temporary sorts.

```sh
export PIN_TEST_ENV_FILE=/path/to/disposable-test.env
export PIN_TEST_DB_PORT=56942
npm run test:scale -- 100
npm run test:scale
npm run test:scale -- 10000 --stress
```

The optional argument sets 100 to 10,000 synthetic identities. The default models the documented upper user count, with ten conversations each and ten runs per conversation. This is a stress case. Actual deployment volume, content sizes, arrival rates and concurrent user counts were unavailable.

## What the assertions cover

- Load the original migrations through 0022, then insert ordinary completed runs with 768 bytes of padding and precomputed deadlines. Twenty conversations are already due. These generated users cannot log in. The harness provisions separate test accounts and real per-conversation encryption for live requests.
- Apply the remaining migrations while probing point reads, writes and lock waits. Check the ledger, idempotent retry, index validity, history length and the planner's use of the index. Compare 3 history reads before the build and 30 afterwards. Timing includes database round trips. The lock sampler can miss short waits. A separate two-writer integration test checks the lock conflict directly.
- Run the legacy scan, which must find no plaintext on the padded records. Real rewrites, including concurrent edits and retry records, have separate integration tests.
- Run eight concurrent conversation readers and a Trail writer, with 50 ms between requests per worker. Hold one interrupted run's row until stamping blocks, then submit another sweep, a resume, an erasure and a retention extension. Only the busy resume should return 409. Extending retention must prevent expiry. Release the row, restore the original retention period and retry the resume alongside an unrestricted sweep. Require one completed resume, erasure, exactly 220 expired records and 220 distinct tombstones. The first pass includes the intentional wait. The Trail probe includes an advisory-lock sample.
- The API requests use Fastify injection and the test model. No real inference, WAN, proxy, disk failover or external gateway is involved. A busy run needs an explicit retry. The worker defers expiry on a conflicting policy or preference change until the next calculation.

## Local measurements on 29 December 2026

PostgreSQL 17.12 with fsync enabled, Node 26.12.1, macOS ARM64. The final run seeded 1,307,467,776 bytes of table and existing indexes in 30.6 seconds. The partial index added 77,324,288 bytes. Both full rehearsals after the lock fix passed.

| Observation | First full pass | Final full pass |
| --- | ---: | ---: |
| Concurrent index build including verification and ledger | 1,009 ms | 1,120 ms |
| Slowest writer probe | 8.06 ms | 10.93 ms |
| History median before / after | 87.51 / 0.21 ms | 99.55 / 0.23 ms |
| Legacy scan | 911 ms | 762 ms |
| Unrestricted expiry pass | 4,035 ms | 3,075 ms |
| Conversation reads / p95 | 741 / 99.43 ms | 672 / 62.50 ms |
| Trail samples / p95 | 127 / 33.79 ms | 108 / 28.26 ms |

On two copies of the same pre-0023 data, the original build took 1,452 ms and blocked one writer for 1,423.55 ms. The concurrent build took 1,124 ms and its longest write was 9.88 ms. Both produced identical index sizes. Neither full pass sampled a waiting relation lock during the build.

Separate fresh Node processes measured maintenance with 220 due records. The original legacy scan peaked at 1,543,360 KiB RSS and took 15,965 ms. The final cursor scan peaked at 331,152 KiB and took 663 ms. Expiry changed from 1,319,312 to 600,112 KiB RSS and from 19,242 to 2,812 ms. The interval from acquiring the workspace Trail lock to completing the sweep changed from 11,934 to 56 ms. These isolated runs used a no-op key destruction callback for synthetic rows without keys. The final isolated database had already lost one batch of 220 rows, with a different batch aged to the same due count.

The host load and file cache varied. Use these samples to reproduce the issue and size a staging test. They do not establish a service level. A single exceptionally long thread can still dominate memory, and PostgreSQL can spill the ordered scan to disk. See the [migration runbook](runbook.md#database-migrations) for recovery.

## Broad policy change

In a separate stress test on a used synthetic copy, the policy service changed the default from 90 to 120 days. The sweep rewrote 1,099,560 remaining conversation and run deadlines in 117.57 seconds, including 82 ms from locking the Trail to completing the sweep. The database grew by 1.32 GB and the cluster's write-ahead log position advanced by 3.57 GB. A repeated pass took 19.45 seconds and grew the database by 32 KiB. These are local observations with variable competing load. WAL includes other cluster activity.

All 1,099,560 deadlines matched on both passes. The check used 120 elapsed 24-hour periods from the last turn. An earlier check used PostgreSQL calendar days across a daylight-saving transition and was off by one hour. Pin's policy calculation uses elapsed milliseconds.

Plan capacity for the rewrite, indexes, WAL and replica catch-up. The transaction keeps changed rows locked until commit. A busy run can return 409 during that period. Check staging for the largest workspace and its actual distribution of chat lengths before changing retention.

## Linux rehearsal through migration 0024 on 29 December 2026

The full synthetic run covered 10,000 identities, 100,000 conversations and one million runs. PostgreSQL 17.11 had fsync enabled and a limit of 1.6 CPUs and 1,700 MiB. Node 26.13.1 had 1.1 CPUs and 1,150 MiB. The isolated database contained 1,311,956,992 bytes before migration. Seeding took 56.52 seconds.

| Probe | Samples | Median | p95 |
| --- | ---: | ---: | ---: |
| Writes during migration | 210 | 2.86 ms | 29.87 ms |
| Point reads during migration | 238 | 1.29 ms | 15.22 ms |
| Conversation reads during retention | 2,114 | 30.28 ms | 235.18 ms |
| Trail during retention | 387 | 12.99 ms | 82.44 ms |

Migration and checks took 5.39 seconds. The sampler observed no waiting relation locks. The longest write took 35.48 ms. Median history reads took 1,004.40 ms before indexing (three samples) and 0.74 ms afterwards (30 samples). The index occupied 77,324,288 bytes. The legacy scan took 3.26 seconds.

The deliberately blocked sweep deferred expiry on the policy change. The competing sweep removed nothing in 10 ms. The busy resume returned 409 and completed once on retry. The unrestricted sweep removed 220 records with 220 distinct tombstones in 16.83 seconds. These timings describe one synthetic run under resource limits. The small history sample and different hosts preclude a service-level or cross-host comparison.

## Interrupted build and backlog

The optional `--stress` drill intentionally times out a concurrent index build while a repeatable-read transaction keeps an older snapshot. It requires the harness database name, migration 0022 and an absent index. The test verifies a concurrent write and stable reader, checks that a second migration refuses the invalid index without advancing the ledger, and drops only the failed index it created. It then runs the full migration and concurrency exercise above. Never use the drill as an operational repair script.

On the same Linux limits, with another test suite running, the million-run drill took 10.99 seconds to interrupt the build and check refusal. The normal migration then completed in 6.14 seconds. The 248 writer probes peaked at 27.98 ms. The sampler observed no waiting relation locks during that retry.

After the original 220 expiries, the drill aged 102 more conversations and their 1,020 runs. The next four sweeps removed 500, 500, 122 and zero rows in 18.65, 15.71, 15.78 and 15.90 seconds. The Trail contained 1,342 distinct expiry markers with no duplicates. One new thread spanning three cursor pages kept all 8,200 turns plus the conversation with the correct deadline from the newest turn. Peak Node RSS was 477,716 KiB.

An empty sweep still scans the workspace. Forecast backlog from the configured sweep interval, the 500-record limit per workspace and arrivals between sweeps. Measure the actual thread distribution, disk use, replication lag and restore time before rollout.
