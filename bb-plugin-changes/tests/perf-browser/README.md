# Benchmark Changes review

From the repository root, with the workspace dependencies, `bb` CLI and Playwright's pinned Chromium already available:

```sh
bun --no-install run --cwd bb-plugin-changes test:perf-browser --runs 10
```

This opens the production-mode Changes UI and its Pierre workers in an isolated Chromium process. The fixture serves patches and old/new file text over local HTTP with a fixed 40 ms delay per request. It does not use a BB account, BB's runtime shims, or the Git backend. Do not compare these numbers directly to installed BB.

## Workloads

| Name    | Files | Review actions                                                                                                          |
| ------- | ----: | ----------------------------------------------------------------------------------------------------------------------- |
| `small` |     2 | Open a short patch, reveal unchanged lines, select another file and revisit it.                                         |
| `lock`  |     1 | Open a 3,400-line `bun.lock`-like file with sparse edits, reveal context, and scroll. Includes a 425-line gap.          |
| `many`  |   240 | Jump from the first file to a distant, not-yet-loaded file. Revisit it, then sweep up to 50 frames at 450 px per frame. |

Each repetition runs a fresh browser, then reloads the same page in the same context. Cold and warm refer to browser assets, not OS or Git caches. The reload resets the app's caches. `revisitMs` measures a warm, already-loaded patch in the same app instance. The first diff and file switch stop when a known changed line is in the viewport. The reveal stops when a known unchanged line enters the viewport. Zero scroll steps means the diff fits without scrolling.

## Compare two revisions

Use the same dependencies, browser build, viewport and CSS for both sides. Prepare an archive next to its matching `review-ui`. The runner alternates order each repetition.

```sh
E="${BB_THREAD_STORAGE:-$(mktemp -d)}/changes-perf"
mkdir -p "$E/base"
BASELINE=7642c2fc # Replace with the revision you want to measure.
git archive "$BASELINE" bb-plugin-changes review-ui | tar -xf - -C "$E/base"
bun --no-install run --cwd bb-plugin-changes test:perf-browser \
  --root "$E/base/bb-plugin-changes" --root "$PWD/bb-plugin-changes" \
  --runs 10 --out "$E/comparison"
```

`samples.json` records browser version, fixture sizes, bundle hashes, per-run results, errors and nearest-rank p50/p95/min/max. At 10 runs, p95 is the worst sample. Record the machine and checkout separately. Compare the same workload and temperature. Check `scrollDistancePx` and the read counts before comparing frame gaps or memory. `peakJsHeapMiB` samples the page's JS heap once per frame. It excludes worker heaps, native allocations and peaks between frames. `patchReads` counts distinct paths, `patchBatches` counts RPCs and `redundantReads` counts repeats within a navigation, not across reloads.

Use a separate run for `--profile initial`, `--profile context`, `--profile reveal`, `--profile switch` or `--profile scroll`. `--workload` selects one or more workloads. The profile run saves Chromium CPU profiles and the matching bundles with source maps. Do not use its timings for comparisons.

## Regression check

```sh
bun --no-install run --cwd bb-plugin-changes test:perf-browser --runs 1 --check
```

This checks content in the viewport, mouse expansion in Unified, keyboard expansion and both patch sides in Split, and bounded, nonduplicated reads. The package test for outline selection also checks that the selected patch request starts without waiting for intersection and that later visibility does not repeat the read. Neither check depends on a wall-clock budget. Review latency and frame budgets with repeated benchmark runs.
