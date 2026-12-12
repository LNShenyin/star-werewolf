# 星光狼人杀 · 仓库同步脚本
#
# 用途：把本地改动一次性提交并推到 GitHub（https://github.com/LNShenyin/star-werewolf）。
# 口令已写入 Windows 凭据管理器（target=git:https://github.com），脚本不需要再带 token。
#
# 用法：
#   pwsh -File scripts\sync.ps1 "fix: 修一句文案"
#   pwsh -File scripts\sync.ps1            # 不写说明时用时间戳自动生成
#
# 退出码：0 表示已推送；1 表示没有改动或推送失败（失败时会自动重试）。

param(
  [string]$Message = ""
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$env:GIT_TERMINAL_PROMPT = "0"

if (-not (Test-Path ".git")) {
  Write-Output "当前目录不是 git 仓库：$root"
  exit 1
}

$changes = (git status --porcelain | Measure-Object).Count
if ($changes -eq 0) {
  Write-Output "没有需要提交的改动"
  exit 1
}

if ([string]::IsNullOrWhiteSpace($Message)) {
  $Message = "chore: 同步本地改动 " + (Get-Date -Format "yyyy-MM-dd HH:mm")
}

git add -A
git -c user.name='LNShenyin' -c user.email='gumuzhao@shenyin.cn' commit -q -m $Message
if ($LASTEXITCODE -ne 0) {
  Write-Output "提交失败，已中止"
  exit 1
}

# GitHub 在部分网络下会偶发连接重置，逐次重试
for ($i = 1; $i -le 5; $i++) {
  $out = git -c http.version=HTTP/1.1 push origin main 2>&1 | Out-String
  $out = ($out -replace 'ghp_[A-Za-z0-9]+', '***').Trim()
  if ($LASTEXITCODE -eq 0) {
    Write-Output "已推送：$Message"
    exit 0
  }
  Write-Output ("第 {0} 次推送失败：{1}" -f $i, (($out -split "`n" | Select-Object -Last 1)))
  Start-Sleep -Seconds 5
}

Write-Output "推送连续失败，改动已本地提交，稍后重跑本脚本即可"
exit 1
