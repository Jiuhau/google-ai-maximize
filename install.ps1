# PowerShell bootstrap, also runs when piped to Invoke-Expression.
& {
    $ErrorActionPreference = 'Stop'
    $repo = 'https://github.com/Jiuhau/google-ai-maximize'
    $dir = if ($env:GAM_INSTALL_DIR) { [IO.Path]::GetFullPath($env:GAM_INSTALL_DIR) } else {
        Join-Path $env:LOCALAPPDATA 'Programs\GoogleAI-Maximize'
    }
    $dir = $dir.TrimEnd('\')
    if (!$dir -or $dir -match '^[A-Za-z]:$|[\\/]\.worktrees([\\/]|$)') { throw '请选择独立安装目录。' }
    $git = Get-Command git.exe -ErrorAction SilentlyContinue
    $marker = Join-Path $dir '.gam-zip'
    $existing = Test-Path -LiteralPath "$dir\.git"
    if (Test-Path -LiteralPath $dir) {
        $item = Get-Item -LiteralPath $dir -Force
        if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            (Test-Path -LiteralPath "$dir\.worktrees")) { throw '请选择独立的普通安装目录。' }
        if ($existing) {
            if (!$git) { throw '更新此安装需要 Git，请先安装 Git。' }
            $url = git.exe -C $dir config --get remote.origin.url
            if ($LASTEXITCODE -or $url -notin @($repo, "$repo.git")) { throw '请检查原安装仓库。' }
            $branch = git.exe -C $dir branch --show-current
            if ($LASTEXITCODE -or $branch -ne 'main') { throw '请检查原安装分支。' }
            $changes = git.exe -C $dir status --porcelain
            if ($LASTEXITCODE -or $changes) { throw '请先保存本地改动。' }
            $before = git.exe -C $dir rev-parse HEAD
            if ($LASTEXITCODE -or $before -notmatch '^[a-f0-9]{40}$') { throw '无法核对原版本。' }
        } elseif ((Get-ChildItem -LiteralPath $dir -Force) -and
            (!(Test-Path -LiteralPath $marker -PathType Leaf) -or !(Test-Path -LiteralPath "$dir\install.cmd"))) {
            throw '安装目录已有其他文件，请用 GAM_INSTALL_DIR 指定空目录。'
        }
        $old = Get-ScheduledTask -TaskPath '\' -ErrorAction Stop | Where-Object { $_.TaskName -eq 'GoogleAIMaximize' }
        if ($old -and $old.State -notin 'Ready','Disabled') {
            throw '服务仍在运行。请等排队、生成和恢复完成后，在任务计划程序禁用 GoogleAIMaximize 的下次自启，注销并重新登录 Windows 后重跑此命令。'
        }
    }
    $stage = $dir + '.download-' + [guid]::NewGuid()
    Write-Host '正在独立目录下载 main……'
    if ($git -and !(Test-Path -LiteralPath $marker)) {
        git.exe clone --branch main --single-branch "$repo.git" $stage
        if ($LASTEXITCODE) { throw '下载失败，请检查网络和安装目录。' }
        if ($existing) {
            git.exe -C $stage merge-base --is-ancestor $before HEAD
            if ($LASTEXITCODE) { throw '无法快进更新，原安装未改动。' }
        }
        $source = $stage
    } else {
        New-Item -ItemType Directory -Path $stage | Out-Null
        $zip = Join-Path $stage 'main.zip'
        Invoke-WebRequest -UseBasicParsing "$repo/archive/refs/heads/main.zip" -OutFile $zip
        Expand-Archive -LiteralPath $zip -DestinationPath $stage
        $source = Join-Path $stage 'google-ai-maximize-main'
        New-Item -ItemType File -Path "$source\.gam-zip" | Out-Null
    }
    foreach ($file in 'install.cmd','scripts\setup.ps1','src\setup-update.js','src\main.js','package-lock.json','direct\uv.lock') {
        if (!(Test-Path -LiteralPath "$source\$file" -PathType Leaf)) { throw '下载不完整，原安装未改动。' }
    }
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$source\scripts\setup.ps1" -Destination $dir
    if ($LASTEXITCODE) { throw '安装未完成，请按上面的提示处理。' }
    $bin = Join-Path $dir 'bin'
    $env:Path = "$bin;" + [Environment]::GetEnvironmentVariable('Path','Machine') + ';' +
        [Environment]::GetEnvironmentVariable('Path','User') + ';' + $env:Path
    if ((Get-Command gmax.cmd).Source -ne "$bin\gmax.cmd" -or !(Get-Command node.exe -ErrorAction SilentlyContinue)) {
        throw '命令路径刷新失败，请新开终端，在安装目录运行 .\install.cmd -Fix environment。'
    }
}
