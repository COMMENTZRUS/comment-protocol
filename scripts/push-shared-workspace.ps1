# Push production branches and sync `testing` to COMMENTZRUS + Josh/Jon dev-testing workspace.
# Usage: .\scripts\push-shared-workspace.ps1

$ErrorActionPreference = "Stop"

$repos = @(
  @{
    Name = "comment-protocol"
    Source = "C:\Users\pm\panorama-repo-pushes\comment-protocol"
    ProdBranch = "main"
    TestingBranch = "testing"
  },
  @{
    Name = "commentzrus-ecosystem-contracts"
    Source = "C:\Users\pm\panorama-repo-pushes\commentzrus-ecosystem-contracts"
    ProdBranch = "master"
    TestingBranch = "testing"
  },
  @{
    Name = "TopNews"
    Source = "C:\Users\pm\dev\TopNews"
    ProdBranch = "main"
    TestingBranch = "testing"
  },
  @{
    Name = "TopNews-API"
    Source = "C:\Users\pm\dev\TopNews-API"
    ProdBranch = "main"
    TestingBranch = "testing"
  }
)

foreach ($r in $repos) {
  if (-not (Test-Path $r.Source)) {
    Write-Warning "Skip $($r.Name): $($r.Source) not found"
    continue
  }
  Write-Host "=== $($r.Name): push $($r.ProdBranch) + $($r.TestingBranch) ==="
  Push-Location $r.Source
  git fetch origin
  git checkout $r.ProdBranch
  git pull origin $r.ProdBranch
  git push origin $r.ProdBranch

  git checkout $r.TestingBranch 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) {
    git checkout -b $r.TestingBranch "origin/$($r.TestingBranch)" 2>&1 | Out-Null
  }
  git pull origin $r.TestingBranch 2>&1 | Out-Null
  git merge $r.ProdBranch -m "Merge $($r.ProdBranch) into $($r.TestingBranch) for shared workspace"
  git push origin $r.TestingBranch
  Pop-Location
}

& "$PSScriptRoot\sync-shared-workspace.ps1"
Write-Host "Push + shared workspace sync complete."
