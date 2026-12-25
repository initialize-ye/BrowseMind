#!/usr/bin/env bash
# BrowseMind 服务器初始化 / 修复脚本
#
# 用途：在已有代码的服务器上「重新把环境弄好」——建 venv、装依赖、补 .env、
#      重装 systemd 服务、启动并验证。
# 适用场景：服务连不上、服务器重装了、systemd 服务丢了、想换端口。
#
# 与 deploy.sh 的区别：
#   deploy.sh      首次完整部署（含系统包、防火墙）
#   init_server.sh 只管应用层（venv / 依赖 / .env / systemd / 启动），更快更安全
#
# 用法：
#   sudo bash init_server.sh                  # 交互式
#   sudo bash init_server.sh --port 8000 --yes
#   sudo bash init_server.sh --no-service     # 只修环境，不碰 systemd

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
die()  { echo -e "${RED}❌ $*${NC}"; exit 1; }
warn() { echo -e "${YELLOW}⚠️  $*${NC}"; }
ok()   { echo -e "${GREEN}✅ $*${NC}"; }
step() { echo -e "${CYAN}▶ $*${NC}"; }

APP_PORT="${PORT:-8000}"
ASSUME_YES=0
NO_SERVICE=0

while [ $# -gt 0 ]; do
    case "$1" in
        --port)       APP_PORT="${2:-8000}"; shift 2 ;;
        -y|--yes)     ASSUME_YES=1; shift ;;
        --no-service) NO_SERVICE=1; shift ;;
        -h|--help)    sed -n '2,20p' "$0"; exit 0 ;;
        *) die "未知参数: $1（用 --help 看用法）" ;;
    esac
done

echo "=========================================="
echo "BrowseMind 服务器初始化"
echo "=========================================="
echo "   目录: $SCRIPT_DIR"
echo "   端口: $APP_PORT"
echo

[ -f "$SCRIPT_DIR/main.py" ] || die "请在 backend 目录下运行此脚本（缺 main.py）: $SCRIPT_DIR"

# ---------- 1. 虚拟环境 ----------
step "1/6 创建 Python 虚拟环境"
if [ -x "$SCRIPT_DIR/venv/bin/python" ]; then
    ok "虚拟环境已存在，跳过"
else
    PY3="$(command -v python3 || true)"
    [ -n "$PY3" ] || die "没有 python3
   修复> sudo apt-get install -y python3 python3-venv"
    "$PY3" -m venv venv || die "创建虚拟环境失败
   修复> sudo apt-get install -y python3-venv"
    ok "虚拟环境创建成功"
fi
VENV_PY="$SCRIPT_DIR/venv/bin/python"

# ---------- 2. 依赖 ----------
step "2/6 安装 Python 依赖"
"$VENV_PY" -m pip install --upgrade pip -q
"$VENV_PY" -m pip install -r requirements.txt || die "依赖安装失败"
# ⚠️ 不做 pip install -U：升级 httpx/openai 会破坏现有测试
ok "依赖安装完成"

# ---------- 3. .env ----------
step "3/6 检查环境变量配置"
if [ -f "$SCRIPT_DIR/.env" ]; then
    ok ".env 文件已存在"
    if grep -qE '^[[:space:]]*AI_API_KEY[[:space:]]*=[[:space:]]*(your-|sk-xxx|changeme|)' "$SCRIPT_DIR/.env" 2>/dev/null; then
        warn "AI_API_KEY 还是占位符或为空：AI 分析与定时报告会返回 500"
        echo "      修复> nano $SCRIPT_DIR/.env"
    fi
    if grep -qE '^[[:space:]]*AI_MODEL[[:space:]]*=[[:space:]]*(deepseek-chat|deepseek-reasoner)' "$SCRIPT_DIR/.env" 2>/dev/null; then
        warn "AI_MODEL 是已停用模型（2026-07-24 停用）"
        echo "      修复> 把 .env 里的 AI_MODEL 改为 deepseek-flash"
    fi
    if ! grep -qE '^[[:space:]]*AUTH_BOOTSTRAP_TOKEN[[:space:]]*=[[:space:]]*[^[:space:]]+' "$SCRIPT_DIR/.env" 2>/dev/null; then
        warn "AUTH_BOOTSTRAP_TOKEN 未配置：扩展无法领取访问令牌（/api/auth/token 返回 503）"
        echo "      修复> 生成至少 32 字符的随机密钥并写入 .env 的 AUTH_BOOTSTRAP_TOKEN，重启服务"
    fi
    if grep -qE '^[[:space:]]*REQUIRE_HTTPS[[:space:]]*=[[:space:]]*(true|1|yes|on)' "$SCRIPT_DIR/.env" 2>/dev/null; then
        warn "REQUIRE_HTTPS=true：直连 http://IP:$APP_PORT 时写接口与 /api/export 会返回 403"
        echo "      自用 HTTP 场景请改为 false"
    fi
else
    warn ".env 文件不存在"
    if [ -f "$SCRIPT_DIR/.env.example" ]; then
        cp "$SCRIPT_DIR/.env.example" "$SCRIPT_DIR/.env"
        ok "已从 .env.example 创建，请编辑并填入真实的 AI_API_KEY 与 AUTH_BOOTSTRAP_TOKEN"
        echo "      nano $SCRIPT_DIR/.env"
    else
        : > "$SCRIPT_DIR/.env"
        warn "已创建空 .env，请手动填写 AI_API_KEY 与 AUTH_BOOTSTRAP_TOKEN"
    fi
fi
chmod 600 "$SCRIPT_DIR/.env" 2>/dev/null || true

# ---------- 4. 数据库 ----------
step "4/6 检查数据库"
if [ -f "$SCRIPT_DIR/browsemind.db" ]; then
    SIZE="$(du -h "$SCRIPT_DIR/browsemind.db" | cut -f1)"
    ok "数据库已存在（$SIZE）"
else
    ok "数据库不存在，首次启动时 init_db() 会自动创建（幂等）"
fi
# 迁移检查：缺表/缺列/缺索引时启动一次服务就会自动补齐，这里只做提示
if [ -f "$SCRIPT_DIR/doctor.py" ]; then
    "$VENV_PY" "$SCRIPT_DIR/doctor.py" --no-systemd 2>&1 \
        | sed -n '/数据库/,/端口/p' | sed 's/^/   /' || true
fi

# ---------- 5. systemd ----------
step "5/6 配置 systemd 服务"
if [ "$NO_SERVICE" = "1" ]; then
    warn "已跳过（--no-service）"
else
    if [ -f "$SCRIPT_DIR/install_service.sh" ]; then
        # ⚠️ 旧版在这里用 `User=$USER` 内嵌生成服务文件：
        #    用 sudo 运行时 $USER 往往是 root，服务就以 root 身份跑；
        #    而且内嵌模板和 browsemind.service 各写一份，容易不一致。
        #    现在统一交给 install_service.sh（它会自动挑目录属主作为运行用户）。
        if [ "$(id -u)" -eq 0 ]; then
            bash "$SCRIPT_DIR/install_service.sh" --port "$APP_PORT" --yes \
                || die "systemd 服务安装失败（详见上面的输出）"
        else
            warn "需要 root 才能装 systemd 服务"
            echo "      修复> sudo bash $SCRIPT_DIR/install_service.sh --port $APP_PORT"
        fi
    else
        die "找不到 install_service.sh，请确认 backend 目录完整"
    fi
fi

# ---------- 6. 验证 ----------
step "6/6 验证服务"
if [ "$NO_SERVICE" = "1" ]; then
    echo "   未装 systemd，跳过。请手动启动：bash $SCRIPT_DIR/start.sh"
else
    sleep 2
    # ⚠️ 旧版测的是 `http://localhost:8000/`，根路径不能反映数据库是否可用。
    #    现在测 /health：它会真的执行 SELECT 1，数据库坏了会返回 503。
    CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "http://127.0.0.1:${APP_PORT}/health" 2>/dev/null || echo 000)"
    if [ "$CODE" = "200" ]; then
        ok "/health 返回 200，服务与数据库均正常"
    elif [ "$CODE" = "503" ]; then
        die "/health 返回 503：服务起来了但数据库不可用
   排查> sudo journalctl -u browsemind -n 50 --no-pager
   排查> ls -l $SCRIPT_DIR/browsemind.db   （权限是否可写）
   修复> sudo chown -R \$(stat -c '%U' $SCRIPT_DIR) $SCRIPT_DIR"
    elif [ "$CODE" = "000" ]; then
        die "连不上 127.0.0.1:$APP_PORT（服务没起来或端口不对）
   排查> sudo systemctl status browsemind --no-pager -l
   排查> sudo journalctl -u browsemind -n 50 --no-pager
   排查> sudo ss -ltnp | grep $APP_PORT"
    else
        warn "/health 返回 $CODE（期望 200）"
        echo "      排查> sudo journalctl -u browsemind -n 50 --no-pager"
    fi
fi

echo
echo "=========================================="
ok "初始化完成！"
echo "=========================================="
echo
echo "后续操作："
echo "  - 编辑 .env 配置 API 密钥: nano $SCRIPT_DIR/.env"
echo "  - 查看日志:   sudo journalctl -u browsemind -f"
echo "  - 只看报错:   sudo journalctl -u browsemind -p err -n 100 --no-pager"
echo "  - 重启服务:   sudo systemctl restart browsemind"
echo "  - 停止服务:   sudo systemctl stop browsemind"
echo "  - 全量自检:   cd $SCRIPT_DIR && ./venv/bin/python doctor.py"
echo "  - 备份数据库: bash $SCRIPT_DIR/backup_db.sh"
echo
echo -e "${YELLOW}如果本机 /health 正常但外网连不上（curl 超时），问题在网络层：${NC}"
echo "  1) 云控制台 → 安全组 → 入站规则 → 放行 TCP:$APP_PORT   ← 最常见"
echo "  2) sudo ufw status | grep $APP_PORT"
echo "  3) sudo ss -ltnp | grep $APP_PORT  （确认是 0.0.0.0 而不是 127.0.0.1）"
echo
echo "完整手册：$SCRIPT_DIR/OPERATIONS.md"
