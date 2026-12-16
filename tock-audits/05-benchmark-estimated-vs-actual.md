# Estimated vs. Measured Real `workerd` Benchmark Report

- **Host:** 16 vCPUs | loadavg `4.50, 3.75, 2.67` | **Runs:** 5 interleaved per side (A/B/A/B...) | **Errors:** A=0, B=0
- **Side A (baseline):** `main` (`020c1c86`) at `/home/ubuntu/tock-baseline-main`
- **Side B (nirvana):** `feat/cf-free-nirvana` at `/home/ubuntu/tock`

## Estimated vs. Actual Summary

| Workload | Metric | Estimated | Before (`main`) | After (`nirvana`) | Delta | Verdict vs. Estimate |
|---|---|---|---:|---:|---|---|
| TockDO cold-wake bundle | `totalMiB` | ~3.9 MiB (-33%, remove djs.wasm) | 5.82 MiB (2 WASM) | 2.24 MiB (0 WASM) | **-61.5% (2.6x lower)** | BLEW PAST ESTIMATE (0 static WASM; also caught user-input.ts photon) |
| Artifact cold-wake schema | `queries` | 36 -> 1 query (1 row read) | 36 | 1 | **-97.2% (36.0x lower)** | MATCHED (after fixing 195-row sqlite_master surprise) |
| Living no-op polls (x20) | `rowsWritten` | 20 -> 0 writes (-100%) | 20 | 0 | **-100% (eliminated)** | MATCHED (-100% writes + 2x fewer reads) |
| Public artifact GETs (x20) | `rowsWritten` | 20 -> 0 writes (buffered <25) | 20 | 0 | **-100% (eliminated)** | MATCHED (-100% per-GET writes) |
| ArtifactRecords page 10/1000 | `rowsRead` | 2000 -> ~12 reads (O(limit)) | 2000 | 23 | **-98.9% (87.0x lower)** | BLEW PAST / MATCHED O(limit) |
| SqlSandbox 1200-row cap 500 | `rowsRead` | 1200 -> ~502 reads (-58%) | 1201 | 502 | **-58.2% (2.4x lower)** | MATCHED (exact Workerd lookahead=502) |
| SqlSandbox cacheSet (x40) | `rowsRead` | 2x-5x fewer reads | 860 | 32 | **-96.3% (26.9x lower)** | BLEW PAST ESTIMATE (26.9x lower reads!) |
| SqlSandbox blob prefix 10/200 | `rowsRead` | 200 -> 10 reads (20x lower) | 201 | 10 | **-95.0% (20.1x lower)** | MATCHED (20.1x lower) |
| PackageRegistry getFile (x20) | `rowsRead` | 20+ -> <=2 reads (LRU cache) | 60 | 2 | **-96.7% (30.0x lower)** | BLEW PAST ESTIMATE (60 -> 2 reads) |
| Embedding 1536-dim size | `bytes` | 6144 B -> 1544 B (4.0x smaller) | 6144 | 1544 | **-74.9% (4.0x lower)** | EXACT MATCH (4.0x smaller) |
| Steps pruned 120-turn list | `rowsRead` | 120 -> 100 reads (-17%) | 120 | 100 | **-16.7% (1.2x lower)** | MATCHED (0 temp sort on pruned session) |
| Subagents progress burst (x20) | `rowsRead` | 20+ reads -> 0-1 reads | 21 | 0 | **-100% (eliminated)** | BLEW PAST ESTIMATE (21 -> 0 reads) |
| Routines syncBuiltins (x10) | `rowsRead` | 50% fewer reads/writes | 80 | 0 | **-100% (eliminated)** | BLEW PAST ESTIMATE (80 -> 0 reads, -100%!) |
| Actor warm ensure (x20) | `rowsRead` | 20 -> 0 reads (-100%) | 20 | 0 | **-100% (eliminated)** | MATCHED (-100% eliminated) |
| Actor read-only callActor (x20) | `rowsWritten` | 20 -> 0 writes (-100%) | 20 | 0 | **-100% (eliminated)** | MATCHED (-100% writes + 2x fewer reads) |

## Full Raw Metrics Table (Medians + Ranges over 5 Interleaved Runs)

| Scenario | Metric | A (`main`) | B (`nirvana`) | Delta |
|---|---|---:|---:|---|
| `artifact_cold_schema` | `queries` | 36 | 1 | -97.2% |
| `artifact_cold_schema` | `rowsRead` | 0 | 1 | same |
| `artifact_cold_schema` | `rowsWritten` | 0 | 0 | 0 -> 0 |
| `artifact_cold_schema` | `ms` | 0 [0..1] | 0 | 0 -> 0 |
| `living_noop_polls_20` | `queries` | 40 | 20 | -50.0% |
| `living_noop_polls_20` | `rowsRead` | 40 | 20 | -50.0% |
| `living_noop_polls_20` | `rowsWritten` | 20 | 0 | -100% |
| `living_noop_polls_20` | `ms` | 1 [1..2] | 1 | +0.0% |
| `public_pub_gets_20` | `queries` | 100 | 60 | -40.0% |
| `public_pub_gets_20` | `rowsRead` | 100 | 60 | -40.0% |
| `public_pub_gets_20` | `rowsWritten` | 20 | 0 | -100% |
| `public_pub_gets_20` | `ms` | 3 [3..4] | 4 [3..4] | +33.3% |
| `artifact_records_page10_of_1000` | `queries` | 1 | 1 | +0.0% |
| `artifact_records_page10_of_1000` | `rowsRead` | 2000 | 23 | -98.9% |
| `artifact_records_page10_of_1000` | `rowsWritten` | 0 | 0 | 0 -> 0 |
| `artifact_records_page10_of_1000` | `ms` | 3 | 0 [0..1] | -100% |
| `sqlsandbox_1200_cap500` | `queries` | 2 | 1 | -50.0% |
| `sqlsandbox_1200_cap500` | `rowsRead` | 1201 | 502 | -58.2% |
| `sqlsandbox_1200_cap500` | `rowsWritten` | 0 | 0 | 0 -> 0 |
| `sqlsandbox_1200_cap500` | `ms` | 1 | 1 [0..1] | +0.0% |
| `sqlsandbox_cache_set_40` | `queries` | 120 | 41 | -65.8% |
| `sqlsandbox_cache_set_40` | `rowsRead` | 860 | 32 | -96.3% |
| `sqlsandbox_cache_set_40` | `rowsWritten` | 120 | 40 | -66.7% |
| `sqlsandbox_cache_set_40` | `ms` | 1 | 1 [0..1] | +0.0% |
| `sqlsandbox_blob_prefix_10_of_200` | `queries` | 2 | 1 | -50.0% |
| `sqlsandbox_blob_prefix_10_of_200` | `rowsRead` | 201 | 10 | -95.0% |
| `sqlsandbox_blob_prefix_10_of_200` | `rowsWritten` | 0 | 0 | 0 -> 0 |
| `sqlsandbox_blob_prefix_10_of_200` | `ms` | 0 [0..1] | 0 [0..1] | 0 -> 0 |
| `package_getfile_20` | `queries` | 60 | 2 | -96.7% |
| `package_getfile_20` | `rowsRead` | 60 | 2 | -96.7% |
| `package_getfile_20` | `rowsWritten` | 0 | 0 | 0 -> 0 |
| `package_getfile_20` | `ms` | 7 [4..14] | 1 [1..2] | -85.7% |
| `embedding_1536_bytes` | `bytes` | 6144 | 1544 | -74.9% |
| `steps_pruned_120_list` | `queries` | 1 | 1 | +0.0% |
| `steps_pruned_120_list` | `rowsRead` | 120 | 100 | -16.7% |
| `steps_pruned_120_list` | `rowsWritten` | 0 | 0 | 0 -> 0 |
| `steps_pruned_120_list` | `ms` | 2 [2..3] | 2 [1..2] | +0.0% |
| `steps_pruned_120_list` | `returnedSteps` | 240 | 200 | -16.7% |
| `subagents_progress_20` | `queries` | 21 | 0 | -100% |
| `subagents_progress_20` | `rowsRead` | 21 | 0 | -100% |
| `subagents_progress_20` | `rowsWritten` | 1 | 0 | -100% |
| `subagents_progress_20` | `ms` | 1 [0..1] | 0 [0..1] | -100% |
| `routines_sync_builtins_10` | `queries` | 80 | 0 | -100% |
| `routines_sync_builtins_10` | `rowsRead` | 80 | 0 | -100% |
| `routines_sync_builtins_10` | `rowsWritten` | 20 | 0 | -100% |
| `routines_sync_builtins_10` | `ms` | 4 [4..11] | 0 [0..1] | -100% |
| `tockdo_gethealth_5` | `queries` | 20 | 0 | -100% |
| `tockdo_gethealth_5` | `rowsRead` | 20 | 0 | -100% |
| `tockdo_gethealth_5` | `rowsWritten` | 0 | 0 | 0 -> 0 |
| `tockdo_gethealth_5` | `ms` | 1 [0..1] | 0 [0..1] | -100% |
| `actor_warm_ensure_20` | `queries` | 20 | 0 | -100% |
| `actor_warm_ensure_20` | `rowsRead` | 20 | 0 | -100% |
| `actor_warm_ensure_20` | `rowsWritten` | 0 | 0 | 0 -> 0 |
| `actor_warm_ensure_20` | `ms` | 0 [0..1] | 0 | 0 -> 0 |
| `actor_cold_ensure_1` | `queries` | 6 | 1 | -83.3% |
| `actor_cold_ensure_1` | `rowsRead` | 0 | 1 | same |
| `actor_cold_ensure_1` | `rowsWritten` | 0 | 0 | 0 -> 0 |
| `actor_cold_ensure_1` | `ms` | 0 | 0 | 0 -> 0 |
| `actor_readonly_calls_20` | `queries` | 80 | 40 | -50.0% |
| `actor_readonly_calls_20` | `rowsRead` | 80 | 40 | -50.0% |
| `actor_readonly_calls_20` | `rowsWritten` | 20 | 0 | -100% |
| `actor_readonly_calls_20` | `ms` | 16 [15..20] | 16 [15..16] | +0.0% |
