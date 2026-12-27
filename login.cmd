@echo off
setlocal
cd /d "%~dp0"
chcp 65001 >nul
title Google AI Maximize 登录
where node.exe >nul 2>nul
if errorlevel 1 (
  echo 未安装 Node.js，请先运行 .\install.cmd 查看安装命令。
  exit /b 1
)
node src\main.js login %*
exit /b %errorlevel%
