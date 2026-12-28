param([Parameter(Mandatory)][string]$Root, [string]$Expected, [long]$Since, [switch]$Offline)
$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe).Source
$task = Get-ScheduledTask -TaskName 'GoogleAIMaximize' -TaskPath '\'
$supervisor = Join-Path $Root 'scripts\autostart\supervise.mjs'
$main = Join-Path $Root 'src\main.js'
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
$unsafe = '无法确认本机服务和自启任务属于当前用户且可安全停止。'
if ($task.State -ne 'Running' -or @($task.Actions).Count -ne 1 -or
    $task.Principal.UserId -notin $me.Name,$me.User.Value,$env:USERNAME -or
    $task.Principal.RunLevel -ne 'Limited' -or $task.Principal.LogonType -ne 'Interactive' -or
    $task.Actions.Execute -ne "$env:SystemRoot\System32\conhost.exe" -or
    $task.Actions.WorkingDirectory -ne $Root -or
    $task.Actions.Arguments -ne ('--headless "' + $node + '" "' + $supervisor + '"')) { throw $unsafe }

function Get-GamExactProcess([string]$script, [string]$suffix) {
    $pattern = '^"?' + [regex]::Escape($node) + '"?\s+"?' + [regex]::Escape($script) + '"?' + $suffix + '$'
    $found = @($all | Where-Object { $_.ExecutablePath -eq $node -and $_.CommandLine -match $pattern })
    if ($found.Count -ne 1) { throw $unsafe }
    $row = $found[0]
    if ((Invoke-CimMethod -InputObject $row -MethodName GetOwnerSid).Sid -ne $me.User.Value) { throw $unsafe }
    $proc = Get-Process -Id $row.ProcessId
    # Retain a handle to this instance, including across Stop-ScheduledTask.
    $null = $proc.Handle
    if ($proc.HasExited -or [Math]::Abs(($proc.StartTime - $row.CreationDate).TotalMilliseconds) -gt 1) { throw $unsafe }
    return $proc
}
$all = @(Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='python.exe' OR Name='pythonw.exe'")
$guard = Get-GamExactProcess $supervisor ''
if ($Offline) {
    # Only used if readiness failed and the installer holds the service's
    # instance lock again. No worker may be active under the failed supervisor.
    if (!$env:GAM_SETUP_TRANSACTION -or $guard.HasExited -or
        ($all | Where-Object { $_.ParentProcessId -eq $guard.Id })) { throw $unsafe }
    Stop-ScheduledTask -TaskName 'GoogleAIMaximize' -TaskPath '\'
    if (!$guard.HasExited) { $guard.Kill() }
    if (!$guard.WaitForExit(2000)) { throw $unsafe }
    return
}
$server = Get-GamExactProcess $main '\s+serve\s+--supervised'
$current = $all | Where-Object { $_.ProcessId -eq $server.Id }
if ($current.ParentProcessId -ne $guard.Id -or $server.StartTime -lt $guard.StartTime) { throw $unsafe }
. "$PSScriptRoot\setup-lock.ps1"
Assert-GamNoLogin $Root
$sockets = @(Get-NetTCPConnection -OwningProcess $server.Id -ErrorAction Stop)
$listen = @($sockets | Where-Object { $_.LocalAddress -eq '127.0.0.1' -and $_.State -eq 'Listen' })
if ($listen.Count -ne 1) { throw $unsafe }
$port = $listen[0].LocalPort
$stamp = $guard.Id,$guard.StartTime.Ticks,$server.Id,$server.StartTime.Ticks,$port -join '-'
if (!$Expected) {
    $helper = Join-Path $PSScriptRoot '..\src\setup-drain.js'
    $homeDir = & $node --disable-warning=ExperimentalWarning $helper home
    if ($LASTEXITCODE -or !$homeDir) { throw $unsafe }
    $file = [IO.File]::Open((Join-Path $homeDir 'connection.json'), 'Open', 'Read', 'None')
    try {
        if ($file.Length -gt 16384) { throw $unsafe }
        $reader = [IO.StreamReader]::new($file)
        $reader.ReadToEnd() | & $node --disable-warning=ExperimentalWarning $helper $Root $server.Id $port $stamp
        if ($LASTEXITCODE) { throw $unsafe }
    } finally { $file.Dispose() }
    return
}
if ($stamp -ne $Expected -or $guard.HasExited -or $server.HasExited -or
    ($sockets | Where-Object { $_.LocalPort -eq $port -and $_.State -notin 'Listen','TimeWait','Closed' })) { throw $unsafe }
$age = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() - $Since
if ($age -lt 0 -or $age -gt 8500) { throw $unsafe }
Stop-ScheduledTask -TaskName 'GoogleAIMaximize' -TaskPath '\'
foreach ($proc in $guard,$server) {
    if (!$proc.HasExited) { $proc.Kill() }
    if (!$proc.WaitForExit(2000)) { throw $unsafe }
}
