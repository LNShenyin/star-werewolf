# 星光狼人杀 · 宝塔部署停止脚本
$root = 'D:\wwwroot\star-werewolf'
$pidFile = Join-Path $root 'logs\server.pid'
if (Test-Path -LiteralPath $pidFile) {
  $old = Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue
  if ($old -and $old -match '^\d+$') {
    try { Stop-Process -Id ([int]$old) -Force -ErrorAction Stop; Write-Output 'stopped' } catch { Write-Output 'not-running' }
  }
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
} else {
  Write-Output 'no-pid-file'
}
