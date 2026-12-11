# Testing

Baseline test commands and the workspace test-split policy. Numbers are
machine-dependent; re-measure when hardware changes. Originally measured on
the night8 run (2026-11-19/20); the big render test was re-measured on the
night9 run (2026-11-21) after the night8b 8-segment split.

## TL;DR

Do **not** run `cargo test --workspace` when you need citable evidence inside
a bounded window. Use the two-segment split:

```powershell
# Segment A: everything except framegeist-core
powershell -NoProfile -ExecutionPolicy Bypass -File tools\test-workspace-split.ps1 -Segment A
# Segment B: framegeist-core alone (allow >= 40 min)
powershell -NoProfile -ExecutionPolicy Bypass -File tools\test-workspace-split.ps1 -Segment B
```

Both segments print every cargo line with a `[HH:mm:ss]` timestamp (so slow
targets/tests can be attributed afterwards) and a final
`=== segment X: exit=N elapsed=MM:SS ===` line. `-Segment All` runs A then B.
An optional test-name filter is passed through: `-Filter exif`. Extra cargo
arguments can be appended verbatim with `-CargoArgs`, e.g.
`-CargoArgs '-- --ignored'` to run `#[ignore]`d tests.

Segment A's night8 figure (24m29s) was measured while `templates_all_valid`
was still one 1115s test; since the night8b split that target takes ~2 min
(see below), so a fresh segment A run is expected to land near ~8 min
(estimate only - not re-measured end-to-end on night9).

## Why one command cannot finish

A single `cargo test --workspace --offline --no-fail-fast` must run all test
targets of all four member crates in one cargo invocation. If the runner is
killed mid-workspace-run, no `test result:` line is citable at all. Splitting
into segments A (cli + desktop + wasm) and B (core) means each segment
finishes on its own and emits its own summary lines.

Historical context: the heaviest single test used to be
`every_template_renders_via_engine`
(`crates/framegeist-cli/tests/templates_all_valid.rs`), which looped over the
whole built-in library and rendered each template at 1600x1200 through the
engine with q100 JPEG encode: **measured 1115.01s for that one test** on the
night8 run. (docs used to say "~315 built-in templates" here - that number
was wrong; the library has held 204 templates since at least the night8
measurement.) Since the night8b split that test no longer exists: the same
coverage runs as 8 segment tests inside `templates_all_valid`, and the whole
target takes ~2 min in parallel (**116.10s re-measured on night9,
2026-11-21**). Historical night7 numbers for the pre-split target: 595s
(quiet machine) to 1878s (war report, loaded machine).

## Per-crate baseline (night8 measurement, `--offline --no-fail-fast`)

| crate | targets | passed/failed | wall time | notes |
| --- | --- | --- | --- | --- |
| framegeist-cli | 13 (2 unittest bins + 9 test files + doc-tests) | 67 / 0 | ~23m12s of test time inside segment A | was dominated by templates_all_valid 1115s (pre-split; now ~116s), then golden 126.67s, collage 94.03s |
| framegeist-desktop | 1 | 5 / 0 | 2m53.6s standalone (first run compiles the tauri stack ~2m50s; tests themselves 0.01s) | |
| framegeist-wasm | 2 (unittests + doc-tests) | 0 / 0 | 1m20.8s standalone (compiles core+wasm for host; no host-side tests) | |
| framegeist-core | 16 (54 lib unit tests + 14 test files + doc-tests) | 168 / 0 | 5m20s | lib target 82.73s (encode_mem 27MP cases), engine_v060 153.01s (AVIF cases) |

Segment A one-command run (night8): **exit=0, 24m29s, 72 passed / 0 failed**
(67 cli + 5 desktop + 0 wasm). Segment B (night8): **exit=0, 5m20s,
168 passed / 0 failed** - matches the night7 package-level core baseline.
A + B = 240 passed / 0 failed, reproducing the night7 workspace baseline.

## Segment commands (equivalent plain cargo)

```powershell
# Segment A = every member except core (Cargo.toml members: core, cli, wasm, desktop)
cargo test -p framegeist-cli -p framegeist-desktop -p framegeist-wasm --offline --no-fail-fast

# Segment B = core alone
cargo test -p framegeist-core --offline --no-fail-fast

# Fast targeted evidence (~10 s after segment A built the binary)
cargo test -p framegeist-cli --test cli_batch_fg2 --offline
```

## Build-lock etiquette

Cargo holds the `target/` build-directory lock for the whole invocation,
including test execution. While another cargo is running you will see
`Blocking waiting for file lock on build directory` and the command just
waits (observed 23s during the night8 segment A run). The split script warns
when a `cargo.exe` process already exists. Check `Get-Process cargo` first;
wait for it to exit or coordinate - never start a second full run on purpose.
On this machine a cargo process with `CPU 0.00s` for minutes is waiting for
the lock; one with climbing CPU is actively testing.

## Known slow targets / tests

| target | test | measured |
| --- | --- | --- |
| framegeist-cli `templates_all_valid` | `every_template_renders_via_engine_s1`..`_s8` (8 segment tests, run in parallel) | whole target **116.10s** (night9 2026-11-21); slowest solo segment s4 117.31s; pre-split single test 1115.01s (night8), 595s-1878s historical night7 |
| framegeist-cli `golden` | `golden_regression` | 126.67s (night8) |
| framegeist-cli `collage` | (suite) | 94.03s (night8) |
| framegeist-cli `engine_v100` | (suite) | 19.75s (night8) |
| framegeist-cli `visual_sanity` | (suite) | 16.38s (night8) |
| framegeist-cli `cli_batch_fg2` | (suite) | 6.15s (night8) |
| framegeist-core `engine_v060` | (suite, AVIF cases dominate) | 153.01s (night8); ~90-141s historical |
| framegeist-core lib unittests | encode_mem 27MP cases | lib target 82.73s total (night8); ~50s historical |
| framegeist-core `night5_coverage` | (suite) | 19.70s (night8) |

## Known flakiness

- `engine_v060` (core) has failed on a dirty working tree in a past night
  shift (night7) while the same round's other targets were green; treat a
  lone engine_v060 failure on a dirty tree as environment-related and
  re-run the package before concluding.
- `engine_v050` test count floats between 14 and 15 depending on feature
  gating (workspace vs package-level build).

## The big render test: 8-segment split (implemented in night8b)

The built-in library holds **204 templates**: 204 JSON files in `templates/`,
204 unique template ids, 25 categories with every category >= 4
(`tools/validate-templates.mjs --all` expects `204 ok, 0 failed`).

The old single `every_template_renders_via_engine` rendered all of them in
one test (1115.01s on night8). Since night8b it is split into 8 deterministic
index-range segments over the same sorted-by-id `all_templates()` list
(`crates/framegeist-cli/tests/templates_all_valid.rs`), each carrying the
identical per-template body (1600x1200 synthetic JPEG photo, `assets_dir`
wired to `templates/assets`, JPEG magic-byte assertion). Together the 8
segments cover the identical set with no assertion removed:

- `engine_segments_partition_the_library` (partition guard) asserts the 8
  segments exactly partition the library - no gaps, no empty segments,
  covered == total (204 today; the guard auto-adapts when templates are
  added, because equal-count bounds stay deterministic).
- Each segment prints one coverage line under `--nocapture`
  (`engine-segment sN covered X of 204 templates [first .. last] in ...;
  slowest: ...`), so a full run's output doubles as a citable
  count-reconciliation ledger; per-template panics always name the template
  id (`render failed for {id}` / `{id} produced non-JPEG`).

Run commands:

```powershell
# Whole target, all 11 tests in parallel (~2 min on night9)
cargo test -p framegeist-cli --offline --test templates_all_valid

# One segment at a time (…_s2 …_s8); ~45-120s each solo
cargo test -p framegeist-cli --offline --test templates_all_valid every_template_renders_via_engine_s1

# With the per-segment coverage ledger visible
cargo test -p framegeist-cli --offline --test templates_all_valid -- --nocapture
```

Per-segment solo timing (night9 2026-11-21, one segment per cargo run,
sequential; the solo sum 546.47s collapses to 116.10s when the whole
target runs its 11 tests in parallel on the libtest thread pool):

| segment | solo time | id range (sorted by id) | dominant categories |
| --- | --- | --- | --- |
| s1 | 82.29s | art-copperplate-etch .. borderless-quad-anchors-01 (26) | borderless 8, black-frame 6, blur-bg 4 |
| s2 | 59.15s | borderless-right-roll-01 .. colorcard-column-02 (26) | camera 8, classic-watermark 8, calendar 6 |
| s3 | 82.29s | colorcard-cream-date-04 .. drone-topline-01 (26) | colorful 8, colorwalk 8, colorcard 5 |
| s4 | 117.31s | effect-duotone-wash-03 .. fuji-recipe-panel-01 (26) | effect 8, film 8, festival 6 |
| s5 | 54.11s | fuji-recipe-rails-05 .. magazine-triptych-slices-01 (25) | game 18, magazine 6 |
| s6 | 62.61s | master-cream-dot-01 .. phone-dual-optics-01 (25) | minimal 8, personal 8, master 6 |
| s7 | 45.53s | phone-midnight-bar-01 .. series-sigma-apo-01 (25) | phone 7, portfolio 7, camera 6 |
| s8 | 43.18s | series-sigma-art-01 .. white-border-twin-columns (25) | white-border 9, camera 6, sports 5 |

s4 (effect + film templates) is the long pole and bounds the parallel wall
clock: render cost is category-driven, not count-driven (s5 carries 18 game
templates yet is one of the cheapest segments). Re-balancing the split by
measured cost was deliberately **not** done: equal-count index bounds stay
deterministic and keep adapting to library growth under the partition guard,
while a cost-weighted split would need a manually maintained weight table
that silently drifts every time a template is added. At ~2 minutes for
full-library render coverage, re-running the whole target inside any bounded
window is practical, and the fastest meaningful lever if that ever stops
being true is engine-side render cost (product code), not test sharding.
