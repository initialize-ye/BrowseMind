@echo off
REM BrowseMind 后端启动脚本（Windows，加固版）
REM
REM 相比旧版的改进：
REM   - 强制使用虚拟环境（不再"建议"）
REM   - 不再每次启动都跑 pip install（拖慢启动，且可能意外升级依赖破坏测试）
REM   - 启动前检查 .env / 依赖 / 数据库写权限 / 端口占用，并给出人话报错
REM   - 支持 HOST / PORT / RELOAD 环境变量
REM
REM 用法：
REM   start.bat
REM   set PORT=8001 && start.bat
REM   set RELOAD=1 && start.bat
REM   start.bat --check        （只做启动前检查）

setlocal EnableDelayedExpansion
cd /d "%~dp0"

if not defined HOST set "HOST=0.0.0.0"
if not defined PORT set "PORT=8000"

set "CHECK_ONLY=0"
if /I "%~1"=="--check" set "CHECK_ONLY=1"

echo [BrowseMind] 后端启动
echo    目录: %~dp0
echo.

REM ---------- 1. 定位 Python ----------
echo [1/5] 检查 Python 环境
set "PY="
if defined VIRTUAL_ENV (
    if exist "%VIRTUAL_ENV%\Scripts\python.exe" set "PY=%VIRTUAL_ENV%\Scripts\python.exe"
)
if not defined PY if exist "%~dp0venv\Scripts\python.exe" set "PY=%~dp0venv\Scripts\python.exe"

if not defined PY (
    echo [FAIL] 没有找到虚拟环境
    echo    后果：依赖会装到系统 Python，可能和别的项目打架，版本也可能对不上。
    echo    修复^> python -m venv venv
    echo    修复^> venv\Scripts\activate
    echo    修复^> python -m pip install -r requirements.txt
    exit /b 1
)
echo [ OK ] Python: %PY%

REM ---------- 2. .env ----------
echo [2/5] 检查 .env 配置
if not exist "%~dp0.env" (
    echo [WARN] .env 不存在：AI 分析与定时报告会返回 500
    if exist "%~dp0.env.example" echo    修复^> copy .env.example .env  然后编辑 .env 填入 AI_API_KEY=sk-...
) else (
    echo [ OK ] .env 存在
    findstr /B /R /C:"AI_API_KEY=your-" /C:"AI_API_KEY=sk-xxx" /C:"AI_API_KEY=changeme" "%~dp0.env" >nul 2>&1
    if not errorlevel 1 (
        echo [WARN] AI_API_KEY 看起来还是占位符，AI 功能将不可用
        echo    修复^> 编辑 .env，把 AI_API_KEY 换成 DeepSeek 控制台里的真实密钥
    )
    findstr /B /C:"AI_MODEL=deepseek-chat" /C:"AI_MODEL=deepseek-reasoner" "%~dp0.env" >nul 2>&1
    if not errorlevel 1 (
        echo [WARN] AI_MODEL 是已停用的模型（2026-07-24 停用），调用会失败并回退到规则分析
        echo    修复^> 把 .env 里的 AI_MODEL 改为 deepseek-flash
    )
    findstr /B /R "^AUTH_BOOTSTRAP_TOKEN=." "%~dp0.env" >nul 2>&1
    if errorlevel 1 (
        echo [WARN] AUTH_BOOTSTRAP_TOKEN 未配置或为空：扩展无法领取访问令牌
        echo    修复^> 生成至少 32 字符随机密钥写入 .env 的 AUTH_BOOTSTRAP_TOKEN
    )
)

REM ---------- 3. 依赖 ----------
echo [3/5] 检查 Python 依赖
"%PY%" -c "import fastapi,uvicorn,pydantic,sqlalchemy,dateutil,openai,httpx,dotenv,apscheduler,slowapi" >nul 2>&1
if errorlevel 1 (
    echo [FAIL] 依赖不齐全
    echo    修复^> "%PY%" -m pip install -r requirements.txt
    echo    注意^> 不要用 pip install -U：升级 httpx/openai 会破坏现有测试
    exit /b 1
)
echo [ OK ] 依赖齐全

REM ---------- 4. 数据库写权限 ----------
echo [4/5] 检查数据库写权限
if exist "%~dp0browsemind.db" (
    "%PY%" -c "import os,sys; sys.exit(0 if os.access(r'%~dp0browsemind.db', os.W_OK) else 1)" >nul 2>&1
    if errorlevel 1 (
        echo [FAIL] browsemind.db 不可写，服务启动后会抛 'attempt to write a readonly database'
        echo    修复^> 右键 browsemind.db -^> 属性 -^> 取消只读
        exit /b 1
    )
)
echo [ OK ] 数据库可写

REM ---------- 5. 端口占用 ----------
echo [5/5] 检查端口 %PORT%
"%PY%" -c "import socket,sys; s=socket.socket(); s.settimeout(2); sys.exit(0 if s.connect_ex(('127.0.0.1',%PORT%))==0 else 1)" >nul 2>&1
if not errorlevel 1 (
    echo [FAIL] 端口 %PORT% 已被占用
    echo    占用者：
    netstat -ano | findstr ":%PORT% " | findstr "LISTENING"
    echo    修复^> 换端口启动：set PORT=8001 ^&^& start.bat
    echo    修复^> 或按上面最后一列的 PID 结束进程：taskkill /PID ^<PID^> /F
    exit /b 1
)
echo [ OK ] 端口 %PORT% 空闲

if "%CHECK_ONLY%"=="1" (
    echo.
    echo [ OK ] 启动前检查全部通过（--check 模式，未实际启动）
    exit /b 0
)

REM ---------- 6. 启动 ----------
echo.
echo [启动] FastAPI 服务
echo    访问地址: http://localhost:%PORT%
echo    健康检查: http://localhost:%PORT%/health
echo    API 文档: http://localhost:%PORT%/docs
echo    停止: Ctrl+C
echo.

if defined RELOAD (
    echo [WARN] 开发模式（RELOAD=1）：代码改动会自动重载，不要用于长期运行
    "%PY%" -m uvicorn main:app --host %HOST% --port %PORT% --reload
) else (
    "%PY%" -m uvicorn main:app --host %HOST% --port %PORT%
)
set "RC=%ERRORLEVEL%"
echo.
echo [退出] 服务已停止（退出码 %RC%）
pause
exit /b %RC%
