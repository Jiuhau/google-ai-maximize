function Open-GamMaintenance([string]$Directory) {
    $errorText = '登录或维护进行中，或数据目录无法安全加锁。请保持当前服务，稍后重试。'
    try {
        if ($Directory -notmatch '^[a-z]:[\\/]' -or $Directory -match '[\\/]\.\.?([\\/]|$)') { throw $errorText }
        $path = [IO.Path]::GetFullPath($Directory)
        if ($path -eq [IO.Path]::GetPathRoot($path)) { throw $errorText }
        $parent = [IO.DirectoryInfo]::new($path)
        while ($parent) {
            if ($parent.Exists -and ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw $errorText }
            $parent = $parent.Parent
        }
        [void][IO.Directory]::CreateDirectory($path)
        $lock = Join-Path $path 'mcp-maintenance.lock'
        if (Test-Path -LiteralPath $lock) {
            $item = Get-Item -LiteralPath $lock -Force
            if ($item.PSIsContainer -or $item.Length -ne 0 -or $item.LinkType -or
                ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw $errorText }
        }
        $handle = [IO.File]::Open($lock, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        if ($handle.Length -ne 0) { $handle.Dispose(); throw $errorText }
        return $handle
    } catch { throw $errorText }
}

function Assert-GamNoLogin([string]$Root, $Rows) {
    if ($null -eq $Rows) {
        $Rows = Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='python.exe' OR Name='pythonw.exe' OR Name='py.exe' OR Name='cmd.exe' OR Name='powershell.exe' OR Name='pwsh.exe'"
    }
    $message = '发现登录或无法确认独立登录已退出，请等登录结束、关闭旧登录终端再试。'
    foreach ($row in $Rows) {
        if (!$row.CommandLine) {
            if ($row.Name -in 'node.exe','python.exe','pythonw.exe','py.exe') { throw $message }
            continue
        }
        $line = $row.CommandLine.Replace('/','\')
        if ($row.Name -in 'cmd.exe','powershell.exe','pwsh.exe') {
            if ($line -match '(?i)(?:^|[\s\\"''])(?:login|direct-check)\.cmd(?=$|[\s"''])') { throw $message }
            continue
        }
        $parts = [regex]::Matches($line, '(?:"[^"]*"|[^\s"]+)+')
        for ($i=1; $i -lt $parts.Count; $i++) {
            $scriptPath = $parts[$i].Value.Replace('"','')
            if ($scriptPath -notmatch '(^|\\)(?:login\.py|finish-login\.js|login-cli\.js|main\.js)$') { continue }
            if ($scriptPath -match '(^|\\)main\.js$' -and
                ($i+1 -ge $parts.Count -or $parts[$i+1].Value.Trim('"') -ne 'login')) { continue }
            if ($scriptPath -notmatch '^[a-z]:\\' -or !$row.ExecutablePath) { throw $message }
            $absolute = [IO.Path]::GetFullPath($scriptPath)
            if ($absolute -in "$Root\direct\login.py","$Root\src\main.js","$Root\src\finish-login.js","$Root\src\login-cli.js") {
                throw $message
            }
        }
    }
}
