@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
if not defined GAM_PROXY set "GAM_PROXY=http://127.0.0.1:7897"
if not exist "direct\.venv\Scripts\python.exe" (
  echo Google AI Maximize 登录 Google 需要项目 Python 环境，请先按 README 完成安装。[NOT_INSTALLED]
  exit /b 1
)
"direct\.venv\Scripts\python.exe" -I direct\login.py -- %*
exit /b %errorlevel%
