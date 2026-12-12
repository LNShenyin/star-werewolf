# 停止本地测试环境
$root = Split-Path -Parent $PSScriptRoot
$pidFile = Join-Path $root "logs\server.pid"
if (-not (Test-Path -LiteralPath $pidFile)) { Write-Host "没有找到运行记录"; exit 0 }
$old = (Get-Content -LiteralPath $pidFile -Raw).Trim()
if ($old -match '^\d+$') {
  Stop-Process -Id ([int]$old) -Force -ErrorAction SilentlyContinue
  Write-Host "已停止进程 $old"
  Remove-Item -LiteralPath $pidFile -Force
} else {
  Write-Host "运行记录不可用"
}
