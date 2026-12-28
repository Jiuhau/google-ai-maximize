function Test-GamNative([string]$File, [string[]]$Parameters) {
    $ErrorActionPreference = 'Continue'
    try {
        $null = & $File @Parameters 2>&1
        return $LASTEXITCODE -eq 0
    } catch { return $false }
}

function Get-GamMissing {
    $nodeOK = (Get-Command node.exe -ErrorAction SilentlyContinue) -and
        (Test-GamNative node.exe @('-e','const [m,n]=process.versions.node.split(String.fromCharCode(46)).map(Number);process.exit(m>24||m===24&&n>=14?0:1)'))
    if (!$nodeOK -or !(Get-Command npm.cmd -ErrorAction SilentlyContinue) -or !(Test-GamNative npm.cmd @('--version'))) {
        'OpenJS.NodeJS.LTS'
    }
    if (!(Get-Command uv.exe -ErrorAction SilentlyContinue) -or !(Test-GamNative uv.exe @('--version'))) {
        'astral-sh.uv'
        if (!(Get-Command py.exe -ErrorAction SilentlyContinue) -or !(Test-GamNative py.exe @('-3.13','-V'))) {
            'Python.Python.3.13'
        }
    } elseif (!(Test-GamNative uv.exe @('python','find','3.13','--no-python-downloads'))) {
        'Python.Python.3.13'
    }
    $chrome = @($env:ProgramFiles, [Environment]::GetEnvironmentVariable('ProgramFiles(x86)'), $env:LOCALAPPDATA) |
        Where-Object { $_ -and (Test-Path -LiteralPath "$_\Google\Chrome\Application\chrome.exe" -PathType Leaf) }
    if (!$chrome) { 'Google.Chrome' }
}

function Update-GamPath {
    $machine = [Environment]::GetEnvironmentVariable('Path','Machine')
    $user = [Environment]::GetEnvironmentVariable('Path','User')
    if (!$machine) { throw '读取系统 PATH 失败，请新开终端重试。' }
    $env:Path = "$machine;$user;$env:Path"
}

function Confirm-GamPackages {
    if (![Environment]::UserInteractive -or [Console]::IsInputRedirected) { return $false }
    try { return (Read-Host '是否用 winget 安装以上缺项并继续？输入 YES 同意，回车取消') -ceq 'YES' }
    catch { return $false }
}

function Get-GamRequired {
    $missing = @(Get-GamMissing)
    if (!$missing.Count) { return }
    Update-GamPath
    $after = @(Get-GamMissing)
    if ($after.Count -lt $missing.Count) { Write-Host '已从持久 PATH 找到已安装的软件。旧终端请重新打开，无需重复安装。' }
    return $after
}

function Get-GamPackageApproval {
    $missing = @(Get-GamRequired)
    if (!$missing.Count) { return }
    Write-Host '缺少或版本不符合要求的软件'
    foreach ($id in $missing) { Write-Host "winget install -e --id $id" }
    $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
    if (!$winget) { throw '未找到 winget。请先安装应用安装程序或手动安装以上软件，再重新运行。' }
    if (!(Confirm-GamPackages)) { throw '未明确同意，未安装软件。请在交互终端重新运行。' }
    return @{ Packages = $missing; Command = $winget.Source }
}

function Install-GamPackages($Approval = (Get-GamPackageApproval)) {
    if (!$Approval) { return }
    $missing = @(Get-GamMissing)
    if ($missing | Where-Object { $_ -notin $Approval.Packages }) {
        throw '缺少的软件清单已变化，请重新运行并确认。'
    }
    foreach ($id in $missing) {
        & $Approval.Command install --exact --id $id --source winget
        if ($LASTEXITCODE -ne 0) { throw "$id 安装失败或已取消，请检查下载和安装权限后重试。" }
    }
    Update-GamPath
    $remaining = @(Get-GamMissing)
    if ($remaining.Count) { throw "安装后仍缺少 $remaining，请检查版本和 PATH，新开终端重试。" }
}
