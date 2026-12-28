$ErrorActionPreference = 'Stop'
$env:Path = ''
. "$PSScriptRoot\..\scripts\setup-deps.ps1"
function Assert-Gam([bool]$ok) { if (!$ok) { throw 'simulation assertion failed' } }
function Assert-GamBlocked([scriptblock]$operation, [string]$pattern) {
    try { & $operation } catch {
        if ($_.Exception.Message -match $pattern) { return }
        throw
    }
    throw 'expected failure'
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
function Update-GamPath { $script:refreshed = $true }
Assert-GamBlocked { Install-GamPackages } '未明确同意'
Assert-Gam ($script:installed -eq 0)
function Confirm-GamPackages { $script:asked++; return $true }
Install-GamPackages
Assert-Gam ($script:asked -eq 1 -and $script:installed -eq 2 -and $script:refreshed)
$script:refreshed = $false
$script:code = 1
Assert-GamBlocked { Install-GamPackages } '安装失败'
Assert-Gam ($script:installed -eq 3 -and !$script:refreshed)
$script:code = 0
function Update-GamPath {}
Assert-GamBlocked { Install-GamPackages } 'PATH'

# A disposable checkout. Replace network, package, service and PATH boundaries.
$mock = Join-Path $env:TEMP 'simulation'
New-Item -ItemType Directory -Path "$mock\scripts\autostart" -Force | Out-Null
Copy-Item -LiteralPath "$PSScriptRoot\..\scripts\setup.ps1" -Destination "$mock\scripts"
@'
function Install-GamPackages { $global:steps += 'packages' }
function Test-GamNative { return $global:started }
'@ | Set-Content -LiteralPath "$mock\scripts\setup-deps.ps1"
@'
param([switch]$Start, [switch]$Rehearse)
if (!$Start -or !$Rehearse) { throw 'must be isolated' }
$global:steps += 'register'
$global:started = $true
'@ | Set-Content -LiteralPath "$mock\scripts\autostart\register.ps1"
$env:GAM_INSTALL_REHEARSAL = '1'
$global:started = $false
$global:steps = @()
$global:taskState = ''
function Get-ScheduledTask {
    if ($global:taskState) {
        return @{
            TaskName = 'GoogleAIMaximize-Rehearsal'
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
    if ($args -contains 'check') { $global:steps += 'lock' }
    elseif ($args -contains "$mock\src\setup-update.js") { $global:steps += 'update' }
    elseif ($args -contains "$mock\src\setup-clients.js") { $global:steps += 'clients' }
    else { throw 'unexpected command' }
}
& "$mock\scripts\setup.ps1"
Assert-Gam (($global:steps -join ',') -eq 'packages,update,lock,register,clients')
$global:steps = @()
$global:taskState = 'Running'
Assert-GamBlocked { & "$mock\scripts\setup.ps1" } '仍在运行'
& "$mock\scripts\setup.ps1" -Fix service
Assert-Gam (!$global:steps.Count)
$global:taskState = 'Disabled'
$global:started = $false
& "$mock\scripts\setup.ps1" -Fix service
Assert-Gam (($global:steps -join ',') -eq 'lock,enable,start')
$global:steps = @()
& "$mock\scripts\setup.ps1" -Fix cursor
Assert-Gam (($global:steps -join ',') -eq 'clients')
Write-Host 'simulation passed'
