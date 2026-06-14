param(
  [int]$ApiPort = 8000,
  [int]$H5Port = 5173
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$apiDir = Join-Path $root "pdf-service"
$h5Dir = Join-Path $root "uniapp-h5"

if (-not (Test-Path (Join-Path $apiDir "requirements.txt"))) {
  throw "Missing pdf-service/requirements.txt"
}

if (-not (Test-Path (Join-Path $h5Dir "package.json"))) {
  throw "Missing uniapp-h5/package.json"
}

$env:VITE_PDF_API_BASE_URL = "http://localhost:$ApiPort"

$apiJob = Start-Job -Name "pdf-service" -ArgumentList $apiDir, $ApiPort -ScriptBlock {
  param($WorkingDirectory, $Port)
  Set-Location $WorkingDirectory
  python -m uvicorn app.main:app --reload --host 0.0.0.0 --port $Port
}

$h5Job = Start-Job -Name "uniapp-h5" -ArgumentList $h5Dir, $ApiPort, $H5Port -ScriptBlock {
  param($WorkingDirectory, $ApiPortValue, $Port)
  Set-Location $WorkingDirectory
  $env:VITE_PDF_API_BASE_URL = "http://localhost:$ApiPortValue"
  npm run dev -- --host 0.0.0.0 --port $Port
}

Write-Host "PDF service: http://localhost:$ApiPort"
Write-Host "H5 editor:   http://localhost:$H5Port"
Write-Host "API docs:    http://localhost:$ApiPort/docs"
Write-Host "Press Ctrl+C to stop both jobs."

try {
  while ($true) {
    foreach ($job in @($apiJob, $h5Job)) {
      Receive-Job -Job $job
      if ($job.State -notin @("Running", "NotStarted")) {
        throw "$($job.Name) exited with state $($job.State)"
      }
    }
    Start-Sleep -Seconds 2
  }
} finally {
  Stop-Job -Job $apiJob, $h5Job -ErrorAction SilentlyContinue
  Remove-Job -Job $apiJob, $h5Job -Force -ErrorAction SilentlyContinue
}
