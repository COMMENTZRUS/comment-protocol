# Sync COMMENTZRUS repos into Josh/Jon shared workspace (dev-testing).
# Run from comment-protocol repo root after pushing origin/main (or origin/testing).

$ErrorActionPreference = "Stop"
$SharedRoot = if ($env:DEV_TESTING_ROOT) { $env:DEV_TESTING_ROOT } else { "C:\Users\pm\dev-testing" }

$repos = @(
  @{ Name = "comment-protocol"; Branch = "testing" },
  @{ Name = "commentzrus-ecosystem-contracts"; Branch = "testing" },
  @{ Name = "TopNews"; Branch = "testing" },
  @{ Name = "TopNews-API"; Branch = "testing" }
)

foreach ($r in $repos) {
  $path = Join-Path $SharedRoot $r.Name
  if (-not (Test-Path $path)) {
    Write-Warning "Skip $($r.Name): not found at $path"
    continue
  }
  Write-Host "=== $($r.Name) ($($r.Branch)) ==="
  Push-Location $path
  git fetch origin 2>&1 | Out-Null
  $checkout = git checkout $r.Branch 2>&1
  if ($LASTEXITCODE -ne 0) {
    git checkout -b $r.Branch "origin/$($r.Branch)" 2>&1 | Out-Null
  }
  git pull origin $r.Branch 2>&1 | Out-Null
  Write-Host "  at $(git rev-parse --short HEAD)"
  Pop-Location
}

Write-Host "Shared workspace sync complete."
