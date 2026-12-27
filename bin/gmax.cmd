@echo off
setlocal
node "%~dp0..\src\main.js" %*
exit /b %errorlevel%
