param([switch]$PackagesOnly)
$ErrorActionPreference = 'Stop'
$env:Path = ''
. "$PSScriptRoot\..\scripts\setup-deps.ps1"
function Assert-Gam([bool]$ok) { if (!$ok) { throw 'simulation assertion failed' } }
function Assert-GamBlocked([scriptblock]$operation, [string]$pattern) {
    try { & $operation } catch {
        if ($_.Exception.Message -match $pattern) { return }
        throw
    }
    throw "expected failure $operation"
}
$script:asked = 0
$script:installed = 0
$script:refreshed = $false
$script:code = 0
function Get-GamMissing { if (!$script:refreshed) { 'example.node'; 'example.python' } }
function Get-Command([string]$Name, $ErrorAction) {
    if ($Name -eq 'winget.exe') { return @{ Source = 'Invoke-FakeInstall' } }
}
function Invoke-FakeInstall { $script:installed++; $global:LASTEXITCODE = $script:code }
function Update-GamPath { if ($script:installed) { $script:refreshed = $true } }
Assert-GamBlocked { Install-GamPackages } '未明确同意'
Assert-Gam ($script:installed -eq 0)
function Confirm-GamPackages { $script:asked++; return $true }
Install-GamPackages
Assert-Gam ($script:asked -eq 1 -and $script:installed -eq 2 -and $script:refreshed)
$script:refreshed = $false
$script:code = 1
function Update-GamPath {}
Assert-GamBlocked { Install-GamPackages } '安装失败'
Assert-Gam ($script:installed -eq 3 -and !$script:refreshed)
$script:code = 0
function Update-GamPath {}
Assert-GamBlocked { Install-GamPackages } 'PATH'

function Update-GamPath { $script:refreshed = $true }
$before = $script:installed
Install-GamPackages
Assert-Gam ($script:installed -eq $before -and $script:refreshed)

# Run just the production approval and deferred install blocks with fake boundaries.
$setup = Get-Content -Raw -LiteralPath "$PSScriptRoot\..\scripts\setup.ps1"
$approval = $setup.IndexOf('$deferredPackages = $null')
$cut = $setup.IndexOf('if (!(Get-Command node.exe', $approval)
$apply = $setup.IndexOf('        if ($deferredPackages)')
Assert-Gam ($approval -gt 0 -and $cut -lt $setup.IndexOf('Open-GamMaintenance') -and
    $apply -gt $setup.LastIndexOf('setup-stop.ps1') -and $setup.Contains('Install-GamPackages -Approval $deferredPackages'))
$preflight = [scriptblock]::Create($setup.Substring($approval, $cut - $approval))
$running = $true
$Fix = ''
$script:installed = 0
$script:missing = @('Google.Chrome')
function Get-GamMissing { $script:missing }
function Update-GamPath {}
function Get-Command([string]$Name, $ErrorAction) {
    if ($script:available) { return @{ Source = 'Invoke-FakeInstall' } }
}
function Invoke-FakeInstall {
    Assert-Gam ($args[3] -eq 'Google.Chrome')
    $script:installed++
    $script:missing = @()
    $global:LASTEXITCODE = 0
}
$script:asked = 0
function Confirm-GamPackages { $script:asked++; return $script:allow }
$script:available = $false
Assert-GamBlocked { & $preflight } '未找到 winget'
Assert-Gam ($script:asked -eq 0)
$script:available = $true
$script:allow = $false
Assert-GamBlocked { & $preflight } '未明确同意'
$script:allow = $true
. $preflight
Assert-Gam ($script:installed -eq 0 -and $script:asked -eq 2)
$script:missing += 'example.extra'
Assert-GamBlocked { Install-GamPackages -Approval $deferredPackages } '清单已变化'
Assert-Gam ($script:installed -eq 0)
$script:missing = @('Google.Chrome')
Install-GamPackages -Approval $deferredPackages
Assert-Gam ($script:installed -eq 1 -and $script:asked -eq 2)
if ($PackagesOnly) { Write-Host 'package simulation passed'; return }

. "$PSScriptRoot\..\scripts\setup-lock.ps1"
$held = Open-GamMaintenance $env:TEMP
Assert-GamBlocked { Open-GamMaintenance $env:TEMP } '加锁'
$held.Dispose()
$lockPath = Join-Path $env:TEMP 'mcp-maintenance.lock'
$readLock = [IO.File]::Open($lockPath,'Open','Read','Read')
Assert-GamBlocked { Open-GamMaintenance $env:TEMP } '加锁'
$readLock.Dispose()
[IO.File]::WriteAllText($lockPath, 'example')
Assert-GamBlocked { Open-GamMaintenance $env:TEMP } '加锁'
Assert-Gam ([IO.File]::ReadAllText($lockPath) -eq 'example')
foreach ($line in 'node src/main.js login','node "bin\..\src\main.js" login','python -I direct\login.py','node src\finish-login.js','cmd /d /k .\login.cmd') {
    $name = if ($line.StartsWith('cmd')) { 'cmd.exe' } else { 'node.exe' }
    Assert-GamBlocked { Assert-GamNoLogin $env:TEMP @(@{Name=$name;CommandLine=$line}) } '登录'
}
Assert-GamNoLogin $env:TEMP @(@{Name='node.exe';CommandLine='node src/main.js serve --supervised'})

# A disposable checkout. Replace network, package, service and PATH boundaries.
$mock = Join-Path $env:TEMP 'simulation'
New-Item -ItemType Directory -Path "$mock\scripts\autostart" -Force | Out-Null
Copy-Item -LiteralPath "$PSScriptRoot\..\scripts\setup.ps1" -Destination "$mock\scripts"
@'
function Get-GamPackageApproval {}
function Install-GamPackages { $global:steps += 'packages' }
function Test-GamNative { return $global:started }
'@ | Set-Content -LiteralPath "$mock\scripts\setup-deps.ps1"
@'
param([switch]$Start, [switch]$Rehearse)
if ($Start -or !$Rehearse) { throw 'must be isolated' }
$global:steps += 'register'
$global:started = $true
'@ | Set-Content -LiteralPath "$mock\scripts\autostart\register.ps1"
Copy-Item -LiteralPath "$PSScriptRoot\..\scripts\setup-lock.ps1" -Destination "$mock\scripts"
function Get-CimInstance { return @() }
$env:GAM_SETUP_TRANSACTION = ''
$env:GAM_INSTALL_REHEARSAL = '1'
$global:started = $false
$global:steps = @()
$global:taskState = ''
function Get-ScheduledTask {
    if ($global:taskState) {
        return @{
            TaskName = 'GoogleAIMaximize-Rehearsal'
            TaskPath = '\'
            State = $global:taskState
            Actions = [pscustomobject]@{
                WorkingDirectory = $mock
                Execute = "$env:SystemRoot\System32\conhost.exe"
                Arguments = '--headless "node.exe" "' + $mock + '\scripts\autostart\supervise.mjs" --rehearse'
            }
            Principal = @{ RunLevel = 'Limited'; LogonType = 'Interactive' }
        }
    }
}
function Start-ScheduledTask { $global:steps += 'start'; $global:started = $true }
function Enable-ScheduledTask { $global:steps += 'enable' }
function Get-Command([string]$Name, $ErrorAction) {
    if ($Name -eq 'node.exe') { return @{ Source = 'node.exe' } }
    if ($Name -eq 'gmax.cmd') { return @{ Source = "$mock\bin\gmax.cmd" } }
}
function node.exe {
    $global:LASTEXITCODE = 0
    if ($args -contains 'home') { return $env:GAM_HOME }
    elseif ($args -contains 'check') { $global:steps += 'lock' }
    elseif ($args -contains "$mock\src\setup-update.js") { $global:steps += 'update' }
    elseif ($args -contains "$mock\src\setup-clients.js") { $global:steps += 'clients' }
    else { throw 'unexpected command' }
}
& "$mock\scripts\setup.ps1"
Assert-Gam (($global:steps -join ',') -eq 'packages,update,clients')
$global:steps = @()
& "$mock\scripts\setup.ps1" -Fix service
Assert-Gam (($global:steps -join ',') -eq 'lock,register,start')
$global:steps = @()
$global:taskState = 'Running'
Assert-GamBlocked { & "$mock\scripts\setup.ps1" } '空闲'
$global:steps = @()
& "$mock\scripts\setup.ps1" -Fix service
Assert-Gam (!$global:steps.Count)
$global:taskState = 'Disabled'
$global:started = $false
Assert-GamBlocked { & "$mock\scripts\setup.ps1" -Fix service } '禁用'
Assert-Gam (!$global:steps.Count)
$global:steps = @()
& "$mock\scripts\setup.ps1" -Fix cursor
Assert-Gam (($global:steps -join ',') -eq 'clients')

# Exercise the one-line bootstrap with failed Git, incomplete ZIP and failed setup.
$installer = "$PSScriptRoot\..\install.ps1"
$env:GAM_INSTALL_DIR = Join-Path $env:TEMP 'target'
$global:fakeGit = $true
$global:complete = $false
$global:attempts = 0
function Get-Command([string]$Name, $ErrorAction) {
    if ($Name -eq 'git.exe' -and $global:fakeGit) { return @{ Source = 'git.exe' } }
}
function git.exe { $global:LASTEXITCODE = 1 }
function Invoke-WebRequest { }
function Expand-Archive([string]$LiteralPath, [string]$DestinationPath) {
    $sourcePath = Join-Path $DestinationPath 'google-ai-maximize-main'
    New-Item -ItemType Directory -Path $sourcePath | Out-Null
    if ($global:complete) {
        foreach ($file in 'install.cmd','scripts\setup.ps1','src\setup-update.js','src\main.js','package-lock.json','direct\uv.lock') {
            New-Item -ItemType File -Path "$sourcePath\$file" -Force | Out-Null
        }
    }
}
function powershell.exe { $global:attempts++; $global:LASTEXITCODE = 1 }
Assert-GamBlocked { & $installer } '下载失败'
$global:fakeGit = $false
Assert-GamBlocked { & $installer } '下载不完整'
Assert-Gam ($global:attempts -eq 0)
$global:complete = $true
Assert-GamBlocked { & $installer } '安装未完成'
Assert-Gam ($global:attempts -eq 1 -and !(Test-Path -LiteralPath $env:GAM_INSTALL_DIR))

# Never call an actual scheduler, CIM provider, or process handle.
$stopText = [IO.File]::ReadAllText("$PSScriptRoot\..\scripts\setup-stop.ps1")
$stopText = $stopText.Replace('[Security.Principal.WindowsIdentity]::GetCurrent()', '@{Name="example";User=@{Value="example"}}')
[IO.File]::WriteAllText("$mock\scripts\setup-stop.ps1",$stopText,[Text.UTF8Encoding]::new($true))
$global:steps = @()
$global:stampTime = [DateTime]::Now
function Get-Command { return @{ Source='node.exe' } }
function Get-ScheduledTask {
    return @{State='Running';Actions=[pscustomobject]@{Execute="$env:SystemRoot\System32\conhost.exe"; WorkingDirectory=$mock
        Arguments='--headless "node.exe" "' + $mock + '\scripts\autostart\supervise.mjs"'}
        Principal=@{UserId='example';RunLevel='Limited';LogonType='Interactive'}}
}
function Get-CimInstance {
    return @(
        @{Name='node.exe';ExecutablePath='node.exe';CommandLine='node.exe "'+$mock+'\scripts\autostart\supervise.mjs"';ProcessId=1;CreationDate=$global:stampTime},
        @{Name='node.exe';ExecutablePath='node.exe';CommandLine='"node.exe" "'+$mock+'\src\main.js" serve --supervised';ProcessId=2;ParentProcessId=1;CreationDate=$global:stampTime}
    )
}
function Invoke-CimMethod { return @{Sid='example'} }
function Get-Process([int]$Id) {
    $handle = [pscustomobject]@{Id=$Id;StartTime=$global:stampTime;HasExited=$false}
    $handle | Add-Member -MemberType ScriptMethod -Name Kill -Value { $global:steps += $this.Id }
    $handle | Add-Member -MemberType ScriptMethod -Name WaitForExit -Value { return $true }
    return $handle
}
function Stop-ScheduledTask { $global:steps += 'stop' }
function Get-NetTCPConnection { return @{LocalAddress='127.0.0.1';LocalPort=12345;State='Listen'} }
$stamp = '1-' + $global:stampTime.Ticks + '-2-' + $global:stampTime.Ticks + '-12345'
$now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
Assert-GamBlocked { & "$mock\scripts\setup-stop.ps1" -Root $mock -Expected 'old' -Since $now } '安全停止'
Assert-GamBlocked { & "$mock\scripts\setup-stop.ps1" -Root $mock -Expected $stamp -Since ($now-20000) } '安全停止'
Assert-Gam (!$global:steps.Count)
& "$mock\scripts\setup-stop.ps1" -Root $mock -Expected $stamp -Since $now
Assert-Gam (($global:steps -join ',') -eq 'stop,1,2')
Write-Host 'simulation passed'
