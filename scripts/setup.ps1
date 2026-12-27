$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot\..").Path
Set-Location -LiteralPath $root
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$test = $env:GAM_INSTALL_REHEARSAL -eq '1'
$task = 'GoogleAIMaximize'
if ($test) {
    $task += '-Rehearsal'
    $env:GAM_HOME = Join-Path $root '.rehearsal'
    $env:CLAUDE_CONFIG_DIR = Join-Path $env:GAM_HOME 'claude'
    $env:CODEX_HOME = Join-Path $env:GAM_HOME 'codex'
    foreach ($folder in $env:CLAUDE_CONFIG_DIR,$env:CODEX_HOME) {
        New-Item -ItemType Directory -Path $folder -Force | Out-Null
    }
} elseif ($root -match '[\\/]\.worktrees[\\/]') {
    throw '请在主目录运行安装，临时工作树不能用于自启。'
} elseif ($env:GAM_HOME -ne [Environment]::GetEnvironmentVariable('GAM_HOME','User') -and $env:GAM_HOME) {
    throw '当前终端临时指定了 GAM_HOME，请清除临时设置或将它设为用户环境变量后再装，确保自启服务读取同一份数据。'
}

# Windows PowerShell treats stderr from native programs as terminating errors under Stop.
function Test-GamNative([string]$File, [string[]]$Parameters) {
    $ErrorActionPreference = 'Continue'
    $null = & $File @Parameters 2>&1
    return $LASTEXITCODE -eq 0
}
Write-Host '1/5 检查 Node.js、Python、uv 和 Chrome……'
$missing = @()
if (!(Get-Command node.exe -ErrorAction SilentlyContinue) -or !(Get-Command npm.cmd -ErrorAction SilentlyContinue) -or
    [version](node.exe -p 'process.versions.node') -lt [version]'24.14.0') {
    $missing += '需要 Node.js 24.14 或更新版和 npm，请运行 winget install -e --id OpenJS.NodeJS.LTS'
}
if (!(Get-Command uv.exe -ErrorAction SilentlyContinue)) {
    $missing += '缺少 uv，请运行 winget install -e --id astral-sh.uv'
    if (!(Get-Command py.exe -ErrorAction SilentlyContinue) -or !(Test-GamNative py.exe @('-3.13','-V'))) {
        $missing += '需要 Python 3.13，请运行 winget install -e --id Python.Python.3.13'
    }
} elseif (!(Test-GamNative uv.exe @('python','find','3.13','--no-python-downloads'))) {
    $missing += '需要 Python 3.13，请运行 winget install -e --id Python.Python.3.13'
}
$chrome = @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), $env:LOCALAPPDATA) |
    Where-Object { $_ -and (Test-Path -LiteralPath "$_\Google\Chrome\Application\chrome.exe") }
if (!$chrome) { $missing += '缺少 Google Chrome，请运行 winget install -e --id Google.Chrome' }
if ($missing) { $missing | Write-Host; throw '请装好上面缺少的软件，新开终端再运行安装命令。' }

$bin = Join-Path $root 'bin'
$other = Get-Command gmax -ErrorAction SilentlyContinue
if (!$test -and $other -and $other.Source -ne "$bin\gmax.cmd") { throw '已有其他程序使用 gmax，请检查 PATH 中的同名命令后重试。' }
$old = Get-ScheduledTask -TaskName $task -TaskPath '\' -ErrorAction SilentlyContinue
$supervisor = Join-Path $root 'scripts\autostart\supervise.mjs'
$main = Join-Path $root 'src\main.js'
if ($old) {
    if ($old.Actions.WorkingDirectory -ne $root -or !$old.Actions.Arguments.Contains($supervisor) -or
        $old.Principal.RunLevel -ne 'Limited' -or $old.Principal.LogonType -ne 'Interactive') {
        throw "已有同名计划任务，未覆盖。请在原安装目录运行 .\install.cmd 或检查任务 $task。"
    }
    if ($old.State -eq 'Running') {
        foreach ($status in 'running','queued') {
            $jobs = node.exe src/main.js list --status $status | ConvertFrom-Json
            if ($LASTEXITCODE -or $null -eq $jobs.matched -or $jobs.matched -gt 0) {
                throw '服务有任务或暂时读不到任务状态，请等任务结束、确认服务正常后再更新。'
            }
        }
        Write-Host '没有排队或执行中的任务，正在停止旧服务……'
        Stop-ScheduledTask -TaskName $task -TaskPath '\'
        $ours = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
            $_.CommandLine -and ($_.CommandLine.Contains($supervisor) -or
                ($_.CommandLine.Contains($main) -and $_.CommandLine.Contains('--supervised')))
        }
        foreach ($p in $ours) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
    }
}

Write-Host '2/5 按锁定版本安装 Node.js 和 Python 依赖……'
& npm.cmd ci --no-audit --no-fund
if ($LASTEXITCODE) { throw 'Node.js 依赖安装失败，请检查网络和项目目录写入权限后重试。' }
& uv.exe sync --frozen --project direct --python 3.13
if ($LASTEXITCODE) { throw 'Python 依赖安装失败，请检查网络和 Python 3.13 后重试。' }
& node.exe --disable-warning=ExperimentalWarning scripts/migrate.mjs
if ($LASTEXITCODE) { throw '账号没有迁移完成，请检查上面的提示。' }

Write-Host '3/5 设置登录 Windows 时自动启动，并检查本机服务……'
if ($old) {
    Start-ScheduledTask -TaskName $task -TaskPath '\'
} else {
    & "$PSScriptRoot\autostart\register.ps1" -Start -Rehearse:$test | Out-Null
}
$ready = $false
for ($n=0; $n -lt 30; $n++) {
    Start-Sleep -Milliseconds 500
    if (Test-GamNative node.exe @('src/main.js','status')) { $ready = $true; break }
}
if (!$ready) { throw "服务没有启动，请查看计划任务 $task 和数据目录里的 logs\serve.log 后重试。" }

Write-Host '4/5 登记 Claude Code 和 Codex，保留已有的同名配置……'
$name = 'google_ai_maximize'
$bridge = Join-Path $root 'src\stdio.js'
$node = (Get-Command node.exe).Source
$failed = @()
foreach ($client in 'claude','codex') {
    $cli = Get-Command "$client.exe","$client.cmd" -ErrorAction SilentlyContinue | Select-Object -First 1
    if (!$cli) { Write-Host "未找到 $client，可使用下面的手动配置。"; continue }
    $exe = $cli.Source
    if (Test-GamNative $exe @('mcp','get',$name)) { Write-Host "$client 已登记，保持原配置。"; continue }
    if ($client -eq 'claude') {
        $null = & $exe mcp add --scope user $name -- $node $bridge
    } else {
        $null = & $exe mcp add $name -- $node $bridge
    }
    if ($LASTEXITCODE -or !(Test-GamNative $exe @('mcp','get',$name))) { $failed += $client } else { Write-Host "$client 已登记。" }
}
Write-Host '其他客户端可复制以下 MCP 配置：'
@{mcpServers=@{google_ai_maximize=@{command=$node;args=@($bridge)}}} | ConvertTo-Json -Depth 5

Write-Host '5/5 安装当前用户的 gmax 命令……'
if (!$test) {
    $path = [Environment]::GetEnvironmentVariable('Path','User')
    if (($path -split ';') -notcontains $bin) {
        [Environment]::SetEnvironmentVariable('Path',($bin + ';' + $path),'User')
    }
}
if ($failed) { throw "以下客户端登记失败，请核对命令行版本或复制上面的配置：$failed" }
Write-Host '安装完成。重新打开 AI 客户端，在 /mcp 查看工具，跟我说「登录」，或在新终端运行 gmax login。'
