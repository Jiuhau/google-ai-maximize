@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
title Google AI Maximize 登录
where node.exe >nul 2>nul
if errorlevel 1 (
  echo 登录未完成。未安装 Node.js。
  echo 请运行 .\install.cmd 查看安装命令，安装后重试。
  echo 这个窗口可以关了。
  exit /b 1
)
node src\main.js login %*
if "%GAM_LOGIN_WINDOW%"=="1" if not errorlevel 1 exit
exit /b %errorlevel%
