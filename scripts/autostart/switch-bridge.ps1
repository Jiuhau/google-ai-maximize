# 切换各 AI 客户端共用的 stdio 脚本。客户端登记的路径不变，只换这个文件的内容。
# on：指向本检出的 src/stdio.js 和正式数据目录，原文件备份一次。off：还原备份。
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][ValidateSet('on', 'off')][string]$Mode,
    [string]$Bridge = (Join-Path $env:USERPROFILE '.agents\mcp\google-ai-maximize\bridge.mjs')
)

$ErrorActionPreference = 'Stop'
$backup = "$Bridge.before-release"

if ($Mode -eq 'off') {
    if (-not (Test-Path -LiteralPath $backup)) { Write-Output "没有备份，未改动：$Bridge"; return }
    if ($PSCmdlet.ShouldProcess($Bridge, '还原备份')) {
        Copy-Item -LiteralPath $backup -Destination $Bridge -Force
        Write-Output "已还原：$Bridge"
    }
    return
}

$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
if ($root -match '[\\/]\.worktrees[\\/]' -and -not $WhatIfPreference) { throw "工作树会被删除，请从主目录检出执行：$root" }
$entry = ([Uri](Join-Path $root 'src\stdio.js')).AbsoluteUri
$content = @"
// Written by Google AI Maximize scripts/autostart/switch-bridge.ps1. Restore with: switch-bridge.ps1 off
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runBridge } from '$entry';

process.stdout.on('error', () => process.exit(1));
await runBridge({ home: join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'),
  'Google AI Maximize Direct') });
"@
if ($PSCmdlet.ShouldProcess($Bridge, "指向 $root")) {
    New-Item -ItemType Directory -Force -Path (Split-Path $Bridge) | Out-Null
    if ((Test-Path -LiteralPath $Bridge) -and -not (Test-Path -LiteralPath $backup)) {
        Copy-Item -LiteralPath $Bridge -Destination $backup
    }
    [IO.File]::WriteAllText($Bridge, $content + "`n", (New-Object Text.UTF8Encoding($false)))
    Write-Output "已切换：$Bridge"
}
