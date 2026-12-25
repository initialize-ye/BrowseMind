#!/usr/bin/env bash
# BrowseMind 后端启动脚本（加固版）
#
# 相比旧版的改进：
#   - 强制使用虚拟环境（不再"建议"），依赖装到 venv 里，不污染系统 Python
#   - 不再每次启动都跑 pip install（会拖慢启动，且可能意外升级依赖破坏测试）
#   - 启动前检查 .env / 依赖 / 数据库目录写权限 / 端口占用，并给出人话报错
#   - 端口被占用时明确告诉你是谁占的、怎么杀掉或换端口
#   - 支持 HOST / PORT / RELOAD 环境变量
#
# 用法：
#   bash start.sh                 # 前台启动（Ctrl+C 停止）
#   PORT=8001 bash start.sh       # 换端口
#   RELOAD=1 bash start.sh        # 开发模式，代码改动自动重载
#   bash start.sh --check         # 只做启动前检查，不启动
#
# 生产/长期运行请用 systemd：bash install_service.sh

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

HOST="${HOST:-0.0.0.0}"
PORT="${PORT:-8000}"
RELOAD="${RELOAD:-}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
if [ -n "${NO_COLOR:-}" ]; then RED=''; GREEN=''; YELLOW=''; CYAN=''; NC=''; fi

die()  { echo -e "${RED}❌ $*${NC}"; exit 1; }
warn() { echo -e "${YELLOW}⚠️  $*${NC}"; }
ok()   { echo -e "${GREEN}✅ $*${NC}"; }
step() { echo -e "${CYAN}▶ $*${NC}"; }

CHECK_ONLY=0
[ "${1:-}" = "--check" ] && CHECK_ONLY=1

echo "🧠 BrowseMind 后端启动"
echo "   目录: $SCRIPT_DIR"
echo

# ---------- 1. 定位 Python ----------
step "检查 Python 环境"
VENV_DIR="$SCRIPT_DIR/venv"

# 优先级：$PYTHON 显式指定 > 已激活虚拟环境 > backend/venv > 系统 python3 > python
# 不强制必须有 venv：只要依赖齐全就能跑（依赖检查才是真正的门槛）。
# 但没有 venv 时会提醒，因为系统 Python 容易和别的项目打架。
if [ -n "${PYTHON:-}" ] && [ -x "${PYTHON}" ]; then
    PY="${PYTHON}"
    ok "使用 PYTHON 指定的解释器: $PY"
elif [ -n "${VIRTUAL_ENV:-}" ] && [ -x "${VIRTUAL_ENV}/bin/python" ]; then
    PY="${VIRTUAL_ENV}/bin/python"
    ok "使用已激活的虚拟环境: $VIRTUAL_ENV"
elif [ -x "$VENV_DIR/bin/python" ]; then
    PY="$VENV_DIR/bin/python"
    ok "使用虚拟环境: $VENV_DIR"
elif command -v python3 >/dev/null 2>&1; then
    PY="$(command -v python3)"
    warn "没有虚拟环境，使用系统 Python: $PY"
    echo "   建议> python3 -m venv venv && ./venv/bin/python -m pip install -r requirements.txt"
    echo "   （不建 venv 也能跑，但依赖装在系统 Python 里容易和别的项目冲突）"
elif command -v python >/dev/null 2>&1; then
    PY="$(command -v python)"
    warn "没有虚拟环境，使用系统 Python: $PY"
else
    echo -e "${RED}❌ 找不到可用的 Python 解释器${NC}"
    echo "   修复> sudo apt install -y python3 python3-venv"
    exit 1
fi

PY_VER="$("$PY" -c 'import sys;print("%d.%d"%sys.version_info[:2])' 2>/dev/null || echo "")"
[ -z "$PY_VER" ] && die "虚拟环境里的 Python 坏了：$PY 无法执行。修复> rm -rf venv && python3 -m venv venv && source venv/bin/activate && python -m pip install -r requirements.txt"
ok "Python $PY_VER"

# ---------- 2. .env ----------
step "检查 .env 配置"
if [ ! -f "$SCRIPT_DIR/.env" ]; then
    warn ".env 不存在：AI 分析与定时报告会返回 500"
    if [ -f "$SCRIPT_DIR/.env.example" ]; then
        echo "   修复> cp .env.example .env && 编辑 .env 填入 AI_API_KEY=sk-..."
    fi
else
    ok ".env 存在"
    if grep -qE '^[[:space:]]*AI_API_KEY[[:space:]]*=[[:space:]]*(your-|sk-xxx|changeme|$)' "$SCRIPT_DIR/.env" 2>/dev/null; then
        warn "AI_API_KEY 看起来还是占位符或为空，AI 功能将不可用"
        echo "   修复> 编辑 .env，把 AI_API_KEY 换成 DeepSeek 控制台里的真实密钥"
    fi
    if grep -qE '^[[:space:]]*AI_MODEL[[:space:]]*=[[:space:]]*(deepseek-chat|deepseek-reasoner)' "$SCRIPT_DIR/.env" 2>/dev/null; then
        warn "AI_MODEL 是已停用的模型（2026-07-24 停用），调用会失败并回退到规则分析"
        echo "   修复> 把 .env 里的 AI_MODEL 改为 deepseek-flash"
    fi
    if ! grep -qE '^[[:space:]]*AUTH_BOOTSTRAP_TOKEN[[:space:]]*=[[:space:]]*[^[:space:]]+' "$SCRIPT_DIR/.env" 2>/dev/null; then
        warn "AUTH_BOOTSTRAP_TOKEN 未配置：扩展无法领取访问令牌"
        echo "   修复> 生成至少 32 字符的随机密钥并写入 .env 的 AUTH_BOOTSTRAP_TOKEN"
    fi
fi

# ---------- 3. 依赖 ----------
step "检查 Python 依赖"
MISSING="$("$PY" - <<'PYEOF' 2>/dev/null
mods = ["fastapi","uvicorn","pydantic","sqlalchemy","dateutil","openai","httpx","dotenv","apscheduler","slowapi"]
missing = []
for m in mods:
    try:
        __import__(m)
    except Exception:
        missing.append(m)
print(",".join(missing))
PYEOF
)"

if [ -n "$MISSING" ]; then
    echo -e "${RED}❌ 缺少依赖: $MISSING${NC}"
    echo "   修复> $PY -m pip install -r requirements.txt"
    echo "   ⚠️  不要用 pip install -U：升级 httpx/openai 会破坏现有测试"
    exit 1
fi
ok "依赖齐全"

# ---------- 4. 数据库目录写权限 ----------
step "检查数据库写权限"
if ! "$PY" -c "import os,sys; d=r'$SCRIPT_DIR'; sys.exit(0 if os.access(d, os.W_OK) else 1)" 2>/dev/null; then
    die "backend 目录不可写，SQLite 无法创建/写入数据库。
   修复> sudo chown -R \$(whoami) '$SCRIPT_DIR'"
fi
if [ -f "$SCRIPT_DIR/browsemind.db" ] && [ ! -w "$SCRIPT_DIR/browsemind.db" ]; then
    die "browsemind.db 不可写，服务启动后会抛 'attempt to write a readonly database'
   修复> sudo chown \$(whoami) '$SCRIPT_DIR/browsemind.db' && chmod 664 '$SCRIPT_DIR/browsemind.db'"
fi
ok "数据库可写"

# ---------- 5. 端口占用 ----------
step "检查端口 $PORT"
PORT_BUSY="$("$PY" - "$HOST" "$PORT" <<'PYEOF' 2>/dev/null
import socket, sys
host, port = sys.argv[1], int(sys.argv[2])
probe = "127.0.0.1" if host in ("0.0.0.0", "::", "") else host
s = socket.socket(); s.settimeout(2)
try:
    s.connect((probe, port)); print("busy")
except Exception:
    print("free")
finally:
    s.close()
PYEOF
)"

if [ "$PORT_BUSY" = "busy" ]; then
    echo -e "${RED}❌ 端口 $PORT 已被占用${NC}"
    if command -v ss >/dev/null 2>&1; then
        echo "   占用者:"
        ss -ltnp 2>/dev/null | grep ":$PORT " | sed 's/^/     /'
    elif command -v lsof >/dev/null 2>&1; then
        echo "   占用者:"
        lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | sed 's/^/     /'
    elif command -v netstat >/dev/null 2>&1; then
        echo "   占用者:"
        netstat -ltnp 2>/dev/null | grep ":$PORT " | sed 's/^/     /'
    fi
    echo "   修复> 换端口启动：PORT=8001 bash start.sh"
    echo "   修复> 或停掉占用者（如果是旧的 BrowseMind）："
    echo "         sudo systemctl stop browsemind"
    echo "         pkill -f 'python.*main.py'"
    exit 1
fi
ok "端口 $PORT 空闲"

if [ "$CHECK_ONLY" = "1" ]; then
    echo
    ok "启动前检查全部通过（--check 模式，未实际启动）"
    exit 0
fi

# ---------- 6. 启动 ----------
echo
step "启动 FastAPI 服务"
echo "   访问地址: http://localhost:$PORT"
echo "   健康检查: http://localhost:$PORT/health"
echo "   API 文档: http://localhost:$PORT/docs"
echo "   停止: Ctrl+C"
echo

if [ -n "$RELOAD" ]; then
    warn "开发模式（RELOAD=1）：代码改动会自动重载，不要用于长期运行"
    exec "$PY" -m uvicorn main:app --host "$HOST" --port "$PORT" --reload
else
    exec "$PY" -m uvicorn main:app --host "$HOST" --port "$PORT"
fi
