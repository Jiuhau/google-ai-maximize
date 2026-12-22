# 一键回退：删除计划任务、停掉它启动的服务。数据目录原样保留。
# -StartOldService 另外按开通前的方式（默认数据目录）启动旧服务。
# -Bridge <路径>：多个客户端共用一个中转脚本时传入，用 <路径>.before-release 备份还原它；不传就不动客户端脚本。
[CmdletBinding(SupportsShouldProcess)]
param(
    [switch]$StartOldService,
    [string]$Bridge
)

$ErrorActionPreference = 'Stop'
# 模块自动加载时会跟着 -WhatIf 打一串别名提示，先在预演开关外加载。
& { $WhatIfPreference = $false; Import-Module CimCmdlets, ScheduledTasks }
$name = 'GoogleAIMaximize'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$supervisor = Join-Path $PSScriptRoot 'supervise.mjs'
$main = Join-Path $root 'src\main.js'

if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
    if ($PSCmdlet.ShouldProcess($name, '停止并删除计划任务')) {
        Stop-ScheduledTask -TaskName $name
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
    }
}

# 只认本检出的守护脚本和它启动的服务（带 --supervised），手动起的服务不动。
$ours = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -and ($_.CommandLine.Contains($supervisor) -or
        ($_.CommandLine.Contains($main) -and $_.CommandLine.Contains('--supervised')))
}
foreach ($process in $ours) {
    if ($PSCmdlet.ShouldProcess("PID $($process.ProcessId)", '结束进程')) {
        # 进程可能已随上一级一起退出。
        Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
    }
}

if (-not $Bridge) {
    Write-Output '未传 -Bridge，没有改动任何客户端脚本。'
} elseif (-not (Test-Path -LiteralPath "$Bridge.before-release")) {
    Write-Output "没有备份，未改动：$Bridge"
} elseif ($PSCmdlet.ShouldProcess($Bridge, '还原备份')) {
    Copy-Item -LiteralPath "$Bridge.before-release" -Destination $Bridge -Force
    Write-Output "已还原：$Bridge"
}

if ($StartOldService -and $PSCmdlet.ShouldProcess($main, '启动旧服务')) {
    # 旧服务固定用开通前的旧默认目录，不能按新规则落到正式数据目录上。
    $env:GAM_HOME = Join-Path $env:LOCALAPPDATA 'Google AI Maximize'
    $node = (Get-Command node.exe).Source
    Start-Process (Join-Path $env:SystemRoot 'System32\conhost.exe') -WorkingDirectory $root `
        -ArgumentList "--headless `"$node`" `"$main`" serve"
}
Write-Output '回退完成。客户端的 MCP 登记按各自的配置方式撤掉，已经开着的 AI 会话要重新连接 MCP。'
