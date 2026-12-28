param(
    [ValidateSet('service','environment','claude','codex','cursor')][string]$Fix,
    [string]$Destination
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
$old = Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object { $_.TaskName -eq $task }
$supervisor = Join-Path $root 'scripts\autostart\supervise.mjs'
if ($old) {
    $extra = if ($test) { ' --rehearse' } else { '' }
    $suffix = '" "' + $supervisor + '"' + $extra
    if (@($old.Actions).Count -ne 1 -or $old.Actions.WorkingDirectory -ne $root -or
        $old.Actions.Execute -ne "$env:SystemRoot\System32\conhost.exe" -or
        !$old.Actions.Arguments.StartsWith('--headless "') -or !$old.Actions.Arguments.EndsWith($suffix) -or
        $old.Principal.RunLevel -ne 'Limited' -or $old.Principal.LogonType -ne 'Interactive') {
        throw '已有其他同名计划任务，未覆盖。请检查原安装目录。'
    }
}
$busy = '服务仍在运行或准备启动，未停止任何任务。请等生成、排队和恢复完成后，按更新说明暂停下次登录自启并重新登录 Windows。'
$running = $old -and $old.State -notin 'Ready','Disabled'
if (!$Fix -and $running) { throw $busy }

if ($Fix -ne 'service') {
    if ($running -and @(Get-GamMissing).Count) { throw $busy }
    Install-GamPackages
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

if ($Fix -eq 'environment' -and (Test-Path -LiteralPath "$root\node_modules\zod\package.json") -and
    (Test-GamNative "$root\direct\.venv\Scripts\python.exe" @('-I','-B','-c','import notebooklm,gemini_webapi'))) {
    Set-GamCommand
    Write-Host '环境已检查，请新开终端。'
    return
}
if ($Fix -ne 'service') {
    if ($running) { throw $busy }
    Write-Host '检查服务独占锁，安装项目锁定的依赖……'
    $arguments = @('--disable-warning=ExperimentalWarning', "$source\src\setup-update.js")
    if ($Destination) { $arguments += $root }
    & $node @arguments
    if ($LASTEXITCODE) { throw '项目安装未完成，请检查以上提示。' }
    Set-GamCommand
    if ($Fix -eq 'environment') { return }
}

function Test-GamService {
    return Test-GamNative $node @("$root\src\main.js",'status')
}
if ($running) {
    if (!(Test-GamService)) { throw $busy }
    Write-Host '服务已连接，无需重启。'
    return
}
if (Test-GamService) { throw '已有服务连接，未重复启动。请核对自启任务。' }
& $node --disable-warning=ExperimentalWarning "$root\src\setup-update.js" check
if ($LASTEXITCODE) { throw $busy }
if ($old) {
    if ($old.State -eq 'Disabled') { Enable-ScheduledTask -TaskName $task -TaskPath '\' | Out-Null }
    Start-ScheduledTask -TaskName $task -TaskPath '\'
} else {
    & "$root\scripts\autostart\register.ps1" -Start -Rehearse:$test | Out-Null
}
$ready = $false
for ($n=0; $n -lt 30; $n++) {
    Start-Sleep -Milliseconds 500
    if (Test-GamService) { $ready = $true; break }
}
if (!$ready) { throw '服务未就绪，请检查服务日志。已保留备份，勿强停运行中的服务。' }
if ($Fix -eq 'service') { Write-Host '服务已连接。'; return }
& $node "$root\src\setup-clients.js"
if ($LASTEXITCODE) { throw '服务已启动，客户端连接仍需检查。请运行 gmax doctor。' }
Write-Host '安装完成。重开已登记的 AI 客户端，说「登录」。'
