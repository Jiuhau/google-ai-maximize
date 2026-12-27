# PowerShell bootstrap, also runs when piped to Invoke-Expression.
& {
    $ErrorActionPreference = 'Stop'
    $repo = 'https://github.com/Jiuhau/google-ai-maximize'
    $dir = if ($env:GAM_INSTALL_DIR) { [IO.Path]::GetFullPath($env:GAM_INSTALL_DIR) } else {
        Join-Path $env:LOCALAPPDATA 'Programs\GoogleAI-Maximize'
    }
    Write-Host "Google AI Maximize 正在准备安装目录 $dir"
    $git = Get-Command git.exe -ErrorAction SilentlyContinue
    $marker = Join-Path $dir '.gam-zip'
    if (Test-Path -LiteralPath (Join-Path $dir '.git')) {
        if (!$git) { throw '这是 Git 安装，请先运行 winget install -e --id Git.Git，再重试。' }
        $url = git -C $dir config --get remote.origin.url
        if ($url -notin @($repo, "$repo.git") -or (git -C $dir branch --show-current) -ne 'main' -or
            (git -C $dir status --porcelain --untracked-files=no)) {
            throw '安装目录不是干净的 main 分支，请先保留本地改动并检查仓库地址。'
        }
        Write-Host '正在更新到 main 的最新版本……'
        git -C $dir pull --ff-only origin main
        if ($LASTEXITCODE) { throw '下载更新失败，请检查网络和本地改动后重试。' }
    } elseif ($git -and !(Test-Path -LiteralPath $marker)) {
        Write-Host '正在从 GitHub 下载 main……'
        git clone --branch main --single-branch "$repo.git" $dir
        if ($LASTEXITCODE) { throw '下载失败，请检查网络和安装目录后重试。' }
    } else {
        if ((Test-Path -LiteralPath $dir) -and !(Test-Path -LiteralPath $marker) -and
            (Get-ChildItem -LiteralPath $dir -Force)) { throw '安装目录已有其他文件，请用 GAM_INSTALL_DIR 指定空目录。' }
        $stage = Join-Path ([IO.Path]::GetTempPath()) ('gam-' + [guid]::NewGuid())
        New-Item -ItemType Directory -Path $stage | Out-Null
        try {
            Write-Host '正在下载并解压 main 的 ZIP 包……'
            $zip = Join-Path $stage 'main.zip'
            Invoke-WebRequest -UseBasicParsing "$repo/archive/refs/heads/main.zip" -OutFile $zip
            Expand-Archive -LiteralPath $zip -DestinationPath $stage
            $source = Join-Path $stage 'google-ai-maximize-main'
            if (!(Test-Path -LiteralPath "$source\install.cmd")) { throw '压缩包不完整，请检查网络后重试。' }
            New-Item -ItemType Directory -Path $dir -Force | Out-Null
            New-Item -ItemType File -Path $marker -Force | Out-Null
            Get-ChildItem -LiteralPath $source -Force | Copy-Item -Destination $dir -Recurse -Force
        } finally {
            if ((Resolve-Path -LiteralPath $stage).Path -eq $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
        }
    }
    & (Join-Path $dir 'install.cmd')
    if ($LASTEXITCODE) { throw '安装没有完成，请按上面的说明处理后重新运行。' }
    $bin = Join-Path $dir 'bin'
    if (($env:Path -split ';') -notcontains $bin) { $env:Path = $bin + ';' + $env:Path }
}
