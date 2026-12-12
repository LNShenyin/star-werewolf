# 星光狼人杀 · 宝塔部署启动脚本
# 用法：powershell -ExecutionPolicy Bypass -File D:\wwwroot\star-werewolf\deploy\start-server.ps1
$root = 'D:\wwwroot\star-werewolf'
$env:PORT = '8080'
$env:BIND = '0.0.0.0'
$env:DATA_FILE = Join-Path $root 'data\db.json'
$env:TEST_MODE = '1'

$node = 'C:\Program Files\nodejs\node.exe'
$pidFile = Join-Path $root 'logs\server.pid'
$outLog = Join-Path $root 'logs\server.out.log'
$errLog = Join-Path $root 'logs\server.err.log'

if (-not (Test-Path -LiteralPath (Join-Path $root 'data'))) {
  New-Item -ItemType Directory -Path (Join-Path $root 'data') | Out-Null
}
if (-not (Test-Path -LiteralPath (Join-Path $root 'logs'))) {
  New-Item -ItemType Directory -Path (Join-Path $root 'logs') | Out-Null
}

if (Test-Path -LiteralPath $pidFile) {
  $old = Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue
  if ($old -and $old -match '^\d+$') {
    try { Stop-Process -Id ([int]$old) -Force -ErrorAction Stop } catch { }
  }
}

$p = Start-Process -FilePath $node `
  -ArgumentList 'apps\edge\server.mjs' `
  -WorkingDirectory $root `
  -RedirectStandardOutput $outLog `
  -RedirectStandardError $errLog `
  -WindowStyle Hidden -PassThru
$p.Id | Set-Content -LiteralPath $pidFile -Encoding ascii
Write-Output ("started pid=" + $p.Id + " port=" + $env:PORT)
