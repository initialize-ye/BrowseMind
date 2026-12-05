@echo off
REM BrowseMind 后端一键健康自检（Windows 包装器）
REM 用法：
REM   doctor.bat
REM   doctor.bat --remote 119.29.55.112
REM   doctor.bat --smoke
REM 退出码：0 = 没有 FAIL；1 = 至少一项 FAIL

setlocal
cd /d "%~dp0"

set "PY="

REM 1) 已激活的虚拟环境
if defined VIRTUAL_ENV (
    if exist "%VIRTUAL_ENV%\Scripts\python.exe" set "PY=%VIRTUAL_ENV%\Scripts\python.exe"
)

REM 2) backend\venv
if not defined PY if exist "%~dp0venv\Scripts\python.exe" set "PY=%~dp0venv\Scripts\python.exe"

REM 3) 系统 python
if not defined PY (
    where python >nul 2>&1
    if not errorlevel 1 set "PY=python"
)
if not defined PY (
    where py >nul 2>&1
    if not errorlevel 1 set "PY=py -3"
)

if not defined PY (
    echo [FAIL] 找不到可用的 Python 解释器
    echo    修复^> 安装 Python 3.8+ 并勾选 "Add Python to PATH"
    echo    修复^> 或创建虚拟环境：python -m venv venv
    exit /b 1
)

"%PY%" "%~dp0doctor.py" %*
set "RC=%ERRORLEVEL%"

echo.
echo 常用命令：
echo   完整手册    backend\OPERATIONS.md
echo   备份数据库  bash backup_db.sh   ^(Git Bash^)
exit /b %RC%
