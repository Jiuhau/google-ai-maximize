param(
    [ValidateSet('service','environment','claude','codex','cursor')][string]$Fix,
    [string]$Destination,
    [ValidateSet('existing','new')][string]$Rollback,
    [switch]$Offline
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$source = (Resolve-Path "$PSScriptRoot\..").Path
$root = if ($Destination) { [IO.Path]::GetFullPath($Destination) } else { $source }
$test = $env:GAM_INSTALL_REHEARSAL -eq '1'
$task = 'GoogleAIMaximize'
if ($test) {
    $task += '-Rehearsal'
    $env:GAM_HOME = Join-Path $root '.rehearsal'
    $env:USERPROFILE = Join-Path $env:GAM_HOME 'user'
    $env:CLAUDE_CONFIG_DIR = Join-Path $env:GAM_HOME 'claude'
    $env:CODEX_HOME = Join-Path $env:GAM_HOME 'codex'
    foreach ($folder in $env:CLAUDE_CONFIG_DIR,$env:CODEX_HOME) {
        New-Item -ItemType Directory -Path $folder -Force | Out-Null
    }
} elseif ($root -match '[\\/]\.worktrees[\\/]') {
    throw '请在主目录运行安装，临时工作树不能用于自启。'
} elseif ($env:GAM_HOME -ne [Environment]::GetEnvironmentVariable('GAM_HOME','User') -and $env:GAM_HOME) {
    throw '请清除临时 GAM_HOME 或将它设为用户环境变量后再装。'
}
. "$PSScriptRoot\setup-deps.ps1"
. "$PSScriptRoot\setup-lock.ps1"
if ($Destination -and ($Fix -or $source -eq $root -or $test)) { throw '不能在此模式切换版本。' }
if ($Fix -in 'claude','codex','cursor') {
    if (!(Get-Command node.exe -ErrorAction SilentlyContinue)) { throw '请先运行 .\install.cmd -Fix environment。' }
    & node.exe "$root\src\setup-clients.js" $Fix
    if ($LASTEXITCODE) { throw '客户端修复未完成，请核对登记和服务状态。' }
    return
}

$bin = Join-Path $root 'bin'
$other = Get-Command gmax -ErrorAction SilentlyContinue
if (!$test -and $other -and $other.Source -ne "$bin\gmax.cmd" -and $Fix -ne 'service') {
    throw '已有其他程序使用 gmax，请检查 PATH 中的同名命令后重试。'
}
$old = Get-ScheduledTask -ErrorAction Stop | Where-Object { $_.TaskName -eq $task -and $_.TaskPath -eq '\' }
$supervisor = Join-Path $root 'scripts\autostart\supervise.mjs'
if ($old) {
    if (!$test) {
        $me = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        if ($old.Principal.UserId -notin $me.Name,$me.User.Value,$env:USERNAME) {
            throw '同名任务的运行账号不匹配，未改动。'
        }
    }
    $extra = if ($test) { ' --rehearse' } else { '' }
    $suffix = '" "' + $supervisor + '"' + $extra
    if (@($old.Actions).Count -ne 1 -or $old.Actions.WorkingDirectory -ne $root -or
        $old.Actions.Execute -ne "$env:SystemRoot\System32\conhost.exe" -or
        !$old.Actions.Arguments.StartsWith('--headless "') -or !$old.Actions.Arguments.EndsWith($suffix) -or
        $old.Principal.RunLevel -ne 'Limited' -or $old.Principal.LogonType -ne 'Interactive') {
        throw '已有其他同名计划任务，未覆盖。请检查原安装目录。'
    }
}
$busy = '无法确认服务空闲。请等排队、生成、后台取件、工作流和登录完成后重试。'
$running = $old -and $old.State -eq 'Running'
if ($old -and $old.State -notin 'Running','Ready','Disabled') { throw $busy }
if ($Rollback) {
    if (!$env:GAM_SETUP_TRANSACTION -or !$old) { return }
    if ($running) {
        if ($test) { throw $busy }
        & "$PSScriptRoot\setup-stop.ps1" -Root $root -Offline:$Offline
    }
    if ($Rollback -eq 'new' -and (Test-Path -LiteralPath "$root\$env:GAM_SETUP_TRANSACTION.tmp")) {
        Unregister-ScheduledTask -TaskName $task -TaskPath '\' -Confirm:$false
    }
    return
}
$deferredPackages = $null
if ($Fix -ne 'service') {
    if ($running) {
        $deferredPackages = Get-GamPackageApproval
    }
    else { Install-GamPackages }
}
if (!(Get-Command node.exe -ErrorAction SilentlyContinue)) { throw '请先运行 .\install.cmd -Fix environment。' }
$node = (Get-Command node.exe).Source
if ($old -and $old.Actions.Arguments -ne ('--headless "' + $node + $suffix)) {
    throw '自启指向另一份 Node.js，请检查计划任务和 PATH。'
}

function Set-GamCommand {
    if (!$test) {
        $path = [Environment]::GetEnvironmentVariable('Path','User')
        if (($path -split ';') -notcontains $bin) {
            [Environment]::SetEnvironmentVariable('Path',($bin + ';' + $path),'User')
            if (([Environment]::GetEnvironmentVariable('Path','User') -split ';') -notcontains $bin) {
                throw '用户 PATH 保存失败，请检查权限。'
            }
        }
    }
    $env:Path = "$bin;$env:Path"
    if ((Get-Command gmax.cmd -ErrorAction Stop).Source -ne "$bin\gmax.cmd") { throw 'gmax 路径刷新失败。' }
}

if ($Fix -eq 'environment' -and !$deferredPackages -and (Test-Path -LiteralPath "$root\node_modules\zod\package.json") -and
    (Test-GamNative "$root\direct\.venv\Scripts\python.exe" @('-I','-B','-c','import notebooklm,gemini_webapi'))) {
    Set-GamCommand
    Write-Host '环境已检查，请新开终端。'
    return
}
function Test-GamService {
    return Test-GamNative $node @("$root\src\main.js",'status')
}
$maintenance = $null
$unsafeRollback = $false
try {
    if ($Fix -ne 'service' -or !$env:GAM_SETUP_TRANSACTION) {
        $homeDir = & $node --disable-warning=ExperimentalWarning "$source\src\setup-drain.js" home check
        if ($LASTEXITCODE -or !$homeDir) { throw '无法确认数据目录。' }
        $maintenance = Open-GamMaintenance $homeDir
    }
    if ($Fix -eq 'service') {
        if ($running) {
            if (!(Test-GamService)) { throw $busy }
            Write-Host '服务已连接，无需重启。'
            return
        }
        if ($old -and $old.State -eq 'Disabled') { throw '已手动禁用自启，未修改设置。请先在任务计划程序中启用该任务。' }
        if (!$env:GAM_SETUP_TRANSACTION -and !$test) {
            Assert-GamNoLogin $root
            $activation = if ($old) { 'existing' } else { 'new' }
            & $node --disable-warning=ExperimentalWarning "$root\src\setup-update.js" start $activation
            if ($LASTEXITCODE) { throw '服务修复失败，请检查服务日志。' }
            return
        }
        if (Test-GamService) { throw '已有服务连接，未重复启动。请核对自启任务。' }
        & $node --disable-warning=ExperimentalWarning "$root\src\setup-update.js" check
        if ($LASTEXITCODE) { throw $busy }
        if (!$old) {
            & "$root\scripts\autostart\register.ps1" -Rehearse:$test | Out-Null
            if ($env:GAM_SETUP_TRANSACTION -match '^[a-f0-9-]{36}$') {
                New-Item -ItemType File -Path "$root\$env:GAM_SETUP_TRANSACTION.tmp" | Out-Null
            }
        }
        Start-ScheduledTask -TaskName $task -TaskPath '\'
        for ($n=0; $n -lt 30; $n++) {
            Start-Sleep -Milliseconds 500
            if (Test-GamService) { Write-Host '服务已连接。'; return }
        }
        throw '服务未就绪，请检查服务日志。'
    }

    $disabled = $old -and ($old.State -eq 'Disabled' -or $old.Settings.Enabled -eq $false)
    if ($running -and ($test -or $disabled)) { throw $busy }
    try {
        if ($running) { & "$PSScriptRoot\setup-stop.ps1" -Root $root }
        Assert-GamNoLogin $root
        if ($deferredPackages) {
            & $node --disable-warning=ExperimentalWarning "$source\src\setup-update.js" check
            if ($LASTEXITCODE) { throw $busy }
            Install-GamPackages -Approval $deferredPackages
            if ((Get-Command node.exe).Source -ne $node) { throw 'Node.js 路径已变化，请核对自启配置。' }
            Assert-GamNoLogin $root
        }
        Write-Host '检查服务独占锁，安装项目锁定的依赖……'
        $arguments = @('--disable-warning=ExperimentalWarning', "$source\src\setup-update.js")
        if ($Destination) { $arguments += $root } else { $arguments += 'local' }
        if (!$disabled -and (!$Fix -or $running)) {
            if ($old) { $arguments += 'existing' } else { $arguments += 'new' }
        }
        & $node @arguments
        if ($LASTEXITCODE -eq 2) { $unsafeRollback = $true }
        if ($LASTEXITCODE) { throw '项目安装未完成，请检查以上提示。' }
    } catch {
        if ($running -and !$unsafeRollback) {
            $restore = Get-ScheduledTask -TaskName $task -TaskPath '\'
            if ($restore.State -eq 'Ready' -and $restore.Actions.Arguments -eq $old.Actions.Arguments -and
                $restore.Actions.Execute -eq $old.Actions.Execute -and $restore.Actions.WorkingDirectory -eq $root -and
                $restore.Principal.UserId -eq $old.Principal.UserId -and $restore.Principal.RunLevel -eq 'Limited' -and
                $restore.Principal.LogonType -eq 'Interactive' -and @($restore.Actions).Count -eq 1) {
                Start-ScheduledTask -TaskName $task -TaskPath '\'
                for ($n=0; $n -lt 30; $n++) {
                    Start-Sleep -Milliseconds 500
                    if (Test-GamService) { break }
                }
                if ($n -ge 30) { throw '更新未完成，原服务也未恢复响应。请检查服务日志。' }
            }
        }
        throw
    }
    Set-GamCommand
    if ($Fix -eq 'environment') { return }
    if ($disabled) { Write-Host '更新完成。已保留手动禁用状态，未启动或验证服务。'; return }
    & $node "$root\src\setup-clients.js"
    if ($LASTEXITCODE) { throw '服务已启动，客户端连接仍需检查。请运行 gmax doctor。' }
    Write-Host '安装完成。重开已登记的 AI 客户端，说「登录」。'
} finally {
    if ($maintenance) { $maintenance.Dispose() }
}
