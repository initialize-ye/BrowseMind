#!/usr/bin/env bash
# BrowseMind 一键部署脚本（Ubuntu）
# 使用方法: sudo bash deploy.sh
#
# ⚠️ 相比旧版修正的坑（这些坑真的会导致部署失败或把自己锁在门外）：
#   1. 【严重】旧版先 `ufw allow 8000` 再 `ufw --force enable`，但没放行 SSH，
#      默认策略是拒绝入站 → 远程部署会直接把自己锁在服务器外面。
#      现在先放行 22/tcp（和当前 SSH 连接），再启用防火墙。
#   2. 旧版硬编码 `apt install python3.10`，Ubuntu 24.04 没有这个包会直接失败。
#      现在用系统自带的 python3。
#   3. 旧版 systemd 用 `Type=notify` + gunicorn -w 4：
#      - Type=notify 但没人发 notify，systemd 会一直等到超时才认为启动失败；
#      - 4 个 worker 同时写一个 SQLite 文件 → 频繁 "database is locked"。
#      现在改用 Type=simple + 单进程 uvicorn（个人自用完全够）。
#   4. 旧版 `Environment="PATH=.../venv/bin"` 把 PATH 整个换掉了（没有 /usr/bin），
#      很多命令会找不到。现在保留系统路径。
#   5. 旧版 `pip install gunicorn` 引入了一个 requirements.txt 里没有的依赖。
#      现在只用 requirements.txt，不引入新依赖。
#   6. 旧版不检查 .env，AI 功能部署完就是坏的。现在会检查并提示。
#   7. 旧版服务文件是内嵌硬编码的，和 browsemind.service 模板各写一份容易不一致。
#      现在统一走 install_service.sh。
#
# 前置条件：代码已经在服务器上了（git clone 或 scp 上传），在 backend 目录里运行。

set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
die()  { echo -e "${RED}❌ $*${NC}"; exit 1; }
warn() { echo -e "${YELLOW}⚠️  $*${NC}"; }
ok()   { echo -e "${GREEN}✅ $*${NC}"; }
step() { echo -e "${CYAN}▶ $*${NC}"; }

APP_PORT="${PORT:-8000}"
SKIP_UPGRADE=0
ASSUME_YES=0

while [ $# -gt 0 ]; do
    case "$1" in
        --port)         APP_PORT="${2:-8000}"; shift 2 ;;
        --skip-upgrade) SKIP_UPGRADE=1; shift ;;
        -y|--yes)       ASSUME_YES=1; shift ;;
        -h|--help)      sed -n '2,35p' "$0"; exit 0 ;;
        *) die "未知参数: $1（用 --help 看用法）" ;;
    esac
done

echo "🧠 BrowseMind 后端部署"
echo "================================"
echo "   目录: $SCRIPT_DIR"
echo "   端口: $APP_PORT"
echo

[ "$(id -u)" -eq 0 ] || die "请用 sudo 运行：sudo bash deploy.sh"
[ -f "$SCRIPT_DIR/main.py" ] || die "当前目录不是 backend/（缺 main.py）: $SCRIPT_DIR
   修复> cd 到 backend 目录再运行，或先把代码传上去：
        git clone <仓库> /var/www/browsemind && cd /var/www/browsemind/backend"

# ---------- 1. 系统 ----------
step "[1/7] 更新系统"
if [ "$SKIP_UPGRADE" = "1" ]; then
    echo "   已跳过（--skip-upgrade）"
else
    apt-get update -y
    # 只装需要的包，不做全量 upgrade（个人服务器避免意外重启/破坏环境）
    apt-get install -y python3 python3-venv python3-pip curl
    ok "系统包就绪"
fi

PY3="$(command -v python3)" || die "没有 python3
   修复> sudo apt-get install -y python3 python3-venv"
ok "Python: $PY3 ($($PY3 --version 2>&1))"

# ---------- 2. 虚拟环境 ----------
step "[2/7] 创建虚拟环境"
if [ -x "$SCRIPT_DIR/venv/bin/python" ]; then
    ok "venv 已存在，跳过"
else
    "$PY3" -m venv venv || die "创建虚拟环境失败（可能缺 python3-venv）
   修复> sudo apt-get install -y python3-venv"
    ok "venv 创建完成"
fi

# ---------- 3. 依赖 ----------
step "[3/7] 安装 Python 依赖"
VENV_PY="$SCRIPT_DIR/venv/bin/python"
"$VENV_PY" -m pip install --upgrade pip -q
"$VENV_PY" -m pip install -r requirements.txt || die "依赖安装失败
   修复> $VENV_PY -m pip install -r requirements.txt"
# ⚠️ 故意不装 gunicorn、不做 pip install -U：
#    升级 httpx/openai 会破坏现有测试；多 worker 写 SQLite 会锁库。
ok "依赖安装完成（严格按 requirements.txt 锁定版本）"

# ---------- 4. .env ----------
step "[4/7] 检查 .env 配置"
if [ ! -f "$SCRIPT_DIR/.env" ]; then
    warn ".env 不存在"
    if [ -f "$SCRIPT_DIR/.env.example" ]; then
        cp "$SCRIPT_DIR/.env.example" "$SCRIPT_DIR/.env"
        ok "已从 .env.example 创建 .env"
    else
        : > "$SCRIPT_DIR/.env"
        warn "已创建空 .env，请手动填写"
    fi
    echo -e "${YELLOW}   ⚠️  必须做：编辑 .env 填入 AI_API_KEY 和 AUTH_BOOTSTRAP_TOKEN${NC}"
    echo "      nano $SCRIPT_DIR/.env"
else
    ok ".env 已存在"
    if grep -qE '^[[:space:]]*AI_API_KEY[[:space:]]*=[[:space:]]*(your-|sk-xxx|changeme|)' "$SCRIPT_DIR/.env" 2>/dev/null; then
        warn "AI_API_KEY 还是占位符或为空，AI 功能不可用"
        echo "      修复> nano $SCRIPT_DIR/.env"
    fi
    if grep -qE '^[[:space:]]*AI_MODEL[[:space:]]*=[[:space:]]*(deepseek-chat|deepseek-reasoner)' "$SCRIPT_DIR/.env" 2>/dev/null; then
        warn "AI_MODEL 是已停用模型（2026-07-24），请改为 deepseek-flash"
    fi
    if ! grep -qE '^[[:space:]]*AUTH_BOOTSTRAP_TOKEN[[:space:]]*=[[:space:]]*[^[:space:]]+' "$SCRIPT_DIR/.env" 2>/dev/null; then
        warn "AUTH_BOOTSTRAP_TOKEN 未配置：扩展无法领取访问令牌（/api/auth/token 返回 503）"
        echo "      修复> 生成至少 32 字符的随机密钥，写入 .env 的 AUTH_BOOTSTRAP_TOKEN，重启服务"
    fi
fi
chmod 600 "$SCRIPT_DIR/.env" 2>/dev/null || true

# 个人自用建议：不要开 HTTPS 强制，否则 http://IP:8000 的写接口全返回 403
if grep -qE '^[[:space:]]*REQUIRE_HTTPS[[:space:]]*=[[:space:]]*(true|1|yes|on)' "$SCRIPT_DIR/.env" 2>/dev/null; then
    warn "REQUIRE_HTTPS=true：直连 http://IP:$APP_PORT 时写接口与 /api/export 会返回 403"
    echo "      自用 HTTP 场景请改为 false，或改用 Nginx + HTTPS（见 OPERATIONS.md）"
fi

# ---------- 5. 数据库 ----------
step "[5/7] 准备数据库目录"
if [ -f "$SCRIPT_DIR/browsemind.db" ]; then
    SIZE="$(du -h "$SCRIPT_DIR/browsemind.db" | cut -f1)"
    ok "数据库已存在（$SIZE）"
    # 部署前留一份备份（用在线备份 API，不用 cp，避免 WAL 模式下拿到不完整的库）
    if [ -f "$SCRIPT_DIR/backup_db.sh" ]; then
        bash "$SCRIPT_DIR/backup_db.sh" --keep 14 >/dev/null 2>&1 \
            && ok "部署前备份已完成（backups/）" \
            || warn "部署前备份失败，建议手动执行 bash backup_db.sh"
    fi
else
    ok "数据库不存在，首次启动时 init_db() 会自动创建"
fi

# ---------- 6. systemd ----------
step "[6/7] 安装 systemd 服务（开机自启 + 崩溃自动重启）"
if [ -f "$SCRIPT_DIR/install_service.sh" ]; then
    bash "$SCRIPT_DIR/install_service.sh" --port "$APP_PORT" --yes \
        || die "systemd 服务安装失败（详见上面的输出）"
else
    die "找不到 install_service.sh，请确认 backend 目录完整"
fi

# ---------- 7. 防火墙 ----------
step "[7/7] 配置防火墙"
if command -v ufw >/dev/null 2>&1; then
    UFW_STATUS="$(ufw status 2>/dev/null | head -1 || echo '')"
    echo "   当前状态: $UFW_STATUS"

    # ⚠️ 关键顺序：必须先放行 SSH，再启用防火墙，否则会把自己锁在门外
    ufw allow 22/tcp comment 'SSH - 必须先放行，否则会把自己锁在门外' >/dev/null 2>&1 || true
    ufw allow "$APP_PORT/tcp" comment 'BrowseMind API' >/dev/null 2>&1 || true
    ok "已放行 22/tcp 与 $APP_PORT/tcp"

    if echo "$UFW_STATUS" | grep -qi 'inactive'; then
        if [ "$ASSUME_YES" = "1" ]; then
            ufw --force enable >/dev/null 2>&1 || warn "ufw enable 失败"
            ok "防火墙已启用（SSH 22 已放行，不会断连）"
        else
            echo -e "${YELLOW}   防火墙当前未启用，是否启用？[y/N]${NC}"
            printf "   > "
            read -r ans || ans="n"
            case "${ans:-n}" in
                [yY]*) ufw --force enable >/dev/null 2>&1 && ok "防火墙已启用（SSH 22 已放行）" ;;
                *)     warn "防火墙保持未启用（外网仍可访问 $APP_PORT）" ;;
            esac
        fi
    else
        ok "防火墙已处于启用状态，规则已更新"
    fi
else
    warn "没有 ufw，跳过防火墙配置"
fi

# ---------- 收尾 ----------
echo
echo "════════════════════════════════════════════════════════"
step "部署后自检"
if [ -f "$SCRIPT_DIR/doctor.py" ]; then
    "$VENV_PY" "$SCRIPT_DIR/doctor.py" --port "$APP_PORT" || true
else
    warn "找不到 doctor.py，跳过自检"
fi

echo
echo "════════════════════════════════════════════════════════"
ok "部署完成"
echo "════════════════════════════════════════════════════════"
SERVER_IP="$(curl -s --max-time 5 ifconfig.me 2>/dev/null || echo '你的服务器IP')"
echo "  本机健康检查 : http://127.0.0.1:$APP_PORT/health"
echo "  外网访问     : http://$SERVER_IP:$APP_PORT"
echo "  API 文档     : http://$SERVER_IP:$APP_PORT/docs"
echo
echo -e "${YELLOW}如果外网 curl 超时（连接不上），按这个顺序查：${NC}"
echo "  1) 云控制台 → 安全组 → 入站规则 → 放行 TCP:$APP_PORT  ← 最常见"
echo "  2) sudo ufw status | grep $APP_PORT"
echo "  3) sudo ss -ltnp | grep $APP_PORT   （确认监听的是 0.0.0.0 而不是 127.0.0.1）"
echo "  4) 在服务器上跑：cd $SCRIPT_DIR && ./venv/bin/python doctor.py --remote $SERVER_IP"
echo
echo "常用命令："
echo "  看状态    sudo systemctl status browsemind --no-pager -l"
echo "  实时日志  sudo journalctl -u browsemind -f"
echo "  只看报错  sudo journalctl -u browsemind -p err -n 100 --no-pager"
echo "  重启      sudo systemctl restart browsemind"
echo "  全量自检  cd $SCRIPT_DIR && ./venv/bin/python doctor.py"
echo "  备份数据库 bash $SCRIPT_DIR/backup_db.sh"
echo
echo "完整手册：$SCRIPT_DIR/OPERATIONS.md"
