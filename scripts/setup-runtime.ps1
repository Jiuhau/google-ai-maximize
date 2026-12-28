$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath "$PSScriptRoot\.."
& npm.cmd ci --no-audit --no-fund
if ($LASTEXITCODE) { throw 'Node.js 依赖下载或安装失败。' }
$env:UV_PROJECT_ENVIRONMENT = Join-Path (Get-Location).Path 'direct\.venv'
& uv.exe sync --frozen --project direct --python 3.13 --no-python-downloads
if ($LASTEXITCODE) { throw 'Python 依赖安装失败，请检查网络和 Python 3.13。' }
& node.exe --disable-warning=ExperimentalWarning scripts/migrate.mjs
if ($LASTEXITCODE) { throw '账号迁移失败。' }
