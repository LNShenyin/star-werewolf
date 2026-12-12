# 启动本地测试环境（后台运行，日志写入 logs\）
$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root "logs\server.pid"

if (Test-Path -LiteralPath $pidFile) {
  $old = (Get-Content -LiteralPath $pidFile -Raw).Trim()
  if ($old -match '^\d+$') { Stop-Process -Id ([int]$old) -Force -ErrorAction SilentlyContinue }
}

New-Item -ItemType Directory -Force -Path (Join-Path $root "logs") | Out-Null
$p = Start-Process -FilePath "node" -ArgumentList "apps/edge/server.mjs" `
  -WorkingDirectory $root -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput (Join-Path $root "logs\server.out.log") `
  -RedirectStandardError (Join-Path $root "logs\server.err.log")
$p.Id | Out-File -FilePath $pidFile -Encoding utf8

Start-Sleep -Seconds 2
Get-Content -LiteralPath (Join-Path $root "logs\server.out.log") -Raw
Write-Host "进程号 $($p.Id)，停止请运行 scripts\stop.ps1"
