#!/usr/bin/env bash
# BrowseMind 后端一键健康自检（bash 包装器）
# 作用：自动挑一个可用的 Python 来跑 doctor.py，Windows Git Bash / Linux 通用。
#
# 用法：
#   bash doctor.sh                          # 本机全量自检
#   bash doctor.sh --remote 119.29.55.112   # 额外诊断「外网连不上」
#   bash doctor.sh --smoke                  # 额外做 import main 冒烟测试
#
# 退出码：0 = 没有 FAIL；1 = 至少一项 FAIL（可直接用于 CI / 部署后校验）

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

# 优先级：已激活虚拟环境 > backend/venv > 系统 python3 > python
pick_python() {
    if [ -n "${VIRTUAL_ENV:-}" ] && [ -x "${VIRTUAL_ENV}/bin/python" ]; then
        echo "${VIRTUAL_ENV}/bin/python"; return
    fi
    if [ -x "$SCRIPT_DIR/venv/bin/python" ]; then
        echo "$SCRIPT_DIR/venv/bin/python"; return
    fi
    if [ -x "$SCRIPT_DIR/venv/Scripts/python.exe" ]; then
        echo "$SCRIPT_DIR/venv/Scripts/python.exe"; return
    fi
    if command -v python3 >/dev/null 2>&1; then
        command -v python3; return
    fi
    if command -v python >/dev/null 2>&1; then
        command -v python; return
    fi
    echo ""
}

PY="$(pick_python)"

if [ -z "$PY" ]; then
    echo "❌ 找不到可用的 Python 解释器"
    echo "   修复> 安装 Python 3.8+（Ubuntu: sudo apt install -y python3 python3-venv）"
    echo "   修复> 或创建虚拟环境：python3 -m venv venv"
    exit 1
fi

# 提醒：用了系统 Python 而不是 venv（依赖可能不在）
case "$PY" in
    *"/venv/"*) ;;
    *)
        if [ -d "$SCRIPT_DIR/venv" ]; then
            echo "⚠️  未激活虚拟环境，使用的是: $PY"
            echo "   建议> source venv/bin/activate 后重跑，否则依赖检查可能误报"
            echo
        fi
        ;;
esac

exec "$PY" "$SCRIPT_DIR/doctor.py" "$@"
