# tools/test-workspace-split.ps1 -- run the workspace test suite in two
# segments instead of one `cargo test --workspace` command.
#
# Why split (night7/night8 evidence, 2026-11-19):
#   A single `cargo test --workspace --offline --no-fail-fast` has to run
#   every test target of all 4 member crates inside one cargo invocation.
#   The heaviest target, crates/framegeist-cli/tests/templates_all_valid.rs,
#   contains `every_template_renders_via_engine`, which renders all ~315
#   built-in templates at 1600x1200 through the engine + q100 JPEG encoder;
#   measured 595s-1878s on this machine. framegeist-core adds another
#   ~15-40 min (engine_v060 ~90-141s, the avif suite ~135s, encode_mem ~50s,
#   54 lib unit tests + 14 integration targets). One command therefore
#   cannot finish inside a ~30 min evidence window: if the runner is killed
#   mid-run, NO summary line is citable at all. Segment A (everything except
#   core) finishes on its own and prints its own summary lines; segment B
#   (core alone) is allowed >= 40 min as its own run.
#
# Usage:
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\test-workspace-split.ps1 -Segment A
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\test-workspace-split.ps1 -Segment B
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\test-workspace-split.ps1 -Segment All
#   Optional test-name filter (passed through to cargo):
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\test-workspace-split.ps1 -Segment B -Filter exif
#   Extra cargo arguments (e.g. run #[ignore]d tests):
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools\test-workspace-split.ps1 -Segment A -Filter every_template_renders_via_engine -CargoArgs '-- --ignored'
#
# Exit code: 0 only when every cargo test invocation in the requested
# segments returns 0. With --no-fail-fast all targets still run and the
# failure is reported at the end.

param(
  [ValidateSet('A', 'B', 'All')]
  [string]$Segment = 'All',
  [string]$Filter = '',
  # Extra arguments appended verbatim to the cargo command line, e.g.
  # -CargoArgs '-- --ignored' to run #[ignore]d tests (see docs/testing.md).
  [string]$CargoArgs = ''
)

$ErrorActionPreference = 'Stop'

# Workspace members per Cargo.toml: framegeist-core, framegeist-cli,
# framegeist-wasm, framegeist-desktop. There is no framegeist-assets crate.
$segments = [ordered]@{
  'A' = @('framegeist-cli', 'framegeist-desktop', 'framegeist-wasm')
  'B' = @('framegeist-core')
}

# Warn when another cargo invocation may hold the target/ build lock: cargo
# would print "Blocking waiting for file lock on build directory" and wait
# indefinitely. Check `Get-Process cargo` first, wait or stop it.
$others = Get-Process cargo -ErrorAction SilentlyContinue
if ($others) {
  Write-Warning ("another cargo.exe is already running (PID {0}); if this script stalls at 'Blocking waiting for file lock on build directory', wait for it to exit first." -f ($others.Id -join ','))
}

$overall = 0
$names = if ($Segment -eq 'All') { @('A', 'B') } else { @($Segment) }
foreach ($name in $names) {
  $cargoArgs = @('test')
  foreach ($p in $segments[$name]) { $cargoArgs += @('-p', $p) }
  $cargoArgs += @('--offline', '--no-fail-fast')
  if ($Filter -ne '') { $cargoArgs += $Filter }
  Write-Output ("=== segment {0}: cargo {1} ===" -f $name, ($cargoArgs -join ' '))
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  # 2>&1 is merged inside cmd so PowerShell sees a single stdout stream (no
  # NativeCommandError under $ErrorActionPreference='Stop'); every line gets
  # a timestamp so per-target / per-test durations can be derived from the log.
  & cmd /c "cargo $($cargoArgs -join ' ') $CargoArgs 2>&1" | ForEach-Object {
    Write-Output ("[{0:HH:mm:ss}] {1}" -f (Get-Date), $_)
  }
  $code = $LASTEXITCODE  # cmd propagates the exit code of cargo
  $sw.Stop()
  Write-Output ("=== segment {0}: exit={1} elapsed={2:mm\:ss} ===" -f $name, $code, $sw.Elapsed)
  if ($code -ne 0) { $overall = $code }
}
exit $overall
