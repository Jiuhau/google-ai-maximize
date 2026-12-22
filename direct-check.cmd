@echo off
setlocal
cd /d "%~dp0"
if not defined GAM_HOME set "GAM_HOME=%LOCALAPPDATA%\Google AI Maximize Direct"
if not defined GAM_PROXY set "GAM_PROXY=http://127.0.0.1:7897"
if /i "%~1"=="--check" goto check
if /i "%~1"=="--configure-existing" goto login
if /i "%~1"=="--login" goto login
if /i "%~1"=="--verify" goto verify
if not "%~1"=="" goto usage
start "Google AI Maximize" "%ComSpec%" /k call "%~f0" --check
exit /b 0

:check
chcp 65001 >nul
where node >nul 2>nul
if errorlevel 1 (
  echo 缺少 Node.js 24。[NOT_INSTALLED]
  exit /b 1
)
if not exist "node_modules\zod\package.json" (
  echo 缺少项目 Node 依赖。[NOT_INSTALLED]
  exit /b 1
)
node src\direct-check.js
exit /b %errorlevel%

:login
chcp 65001 >nul
if not exist "direct\.venv\Scripts\python.exe" (
  echo 缺少项目 Python SDK。[NOT_INSTALLED]
  exit /b 1
)
if /i "%~1"=="--configure-existing" (
  "direct\.venv\Scripts\python.exe" -I direct\login.py --account personal --configure-existing
) else (
  "direct\.venv\Scripts\python.exe" -I direct\login.py --account personal
)
exit /b %errorlevel%

:verify
chcp 65001 >nul
where node >nul 2>nul
if errorlevel 1 (
  echo 缺少 Node.js 24。[NOT_INSTALLED]
  exit /b 1
)
if not exist "node_modules\zod\package.json" (
  echo 缺少项目 Node 依赖。[NOT_INSTALLED]
  exit /b 1
)
node direct\verify.mjs personal
exit /b %errorlevel%

:usage
echo direct-check.cmd [--check ^| --login ^| --verify]
exit /b 2
