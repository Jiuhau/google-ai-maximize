# 注册登录时启动正式服务的计划任务。从服务要长期运行的那份检出里执行（合并后的 main）。
# 先用 -WhatIf 预演；加 -Start 注册后立即启动。说明见 docs/release-direct.md。
[CmdletBinding(SupportsShouldProcess)]
param([switch]$Start, [switch]$Rehearse)

$ErrorActionPreference = 'Stop'
$name = 'GoogleAIMaximize'
$extra = ''
if ($Rehearse) { $name += '-Rehearsal'; $extra = ' --rehearse' }
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = (Get-Command node.exe).Source
$supervisor = Join-Path $PSScriptRoot 'supervise.mjs'

if ($root -match '[\\/]\.worktrees[\\/]') {
    if (-not $WhatIfPreference) { throw "工作树会被删除，请从主目录检出注册：$root" }
    Write-Warning "这是工作树，只能预演：$root"
}
foreach ($need in 'node_modules\zod\package.json', 'direct\.venv\Scripts\python.exe') {
    if (-not (Test-Path (Join-Path $root $need))) {
        throw "缺少 $need。先在 $root 运行 npm ci 和 uv sync --frozen --project direct --python 3.13"
    }
}

# conhost --headless 给整棵进程树一个没有窗口的控制台。
$action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\conhost.exe') `
    -Argument "--headless `"$node`" `"$supervisor`"$extra" -WorkingDirectory $root
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
# 账号凭据用当前用户的 DPAPI 加密，必须以本人登录身份运行，不提权。
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
# ExecutionTimeLimit 为 0：默认 3 天会把常驻服务结束掉。
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

Write-Output "任务 $name：$($action.Execute) $($action.Arguments)（用户 $user，工作目录 $root）"
if ($PSCmdlet.ShouldProcess($name, '注册计划任务')) {
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal `
        -Settings $settings | Out-Null
    if ($Start) { Start-ScheduledTask -TaskName $name }
    Write-Output '已注册。日志在数据目录的 logs\serve.log。'
}
