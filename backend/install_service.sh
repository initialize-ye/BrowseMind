#!/usr/bin/env bash
# BrowseMind systemd 服务安装/修复脚本
#
# 作用：把 browsemind.service 模板里的占位符替换成真实路径，装进 systemd，
#      设置开机自启 + 崩溃自动重启，并立刻启动、验证 /health。
#
# 用法：
#   sudo bash install_service.sh                    # 交互式，全部用默认值
#   sudo bash install_service.sh --user ubuntu --port 8000
#   sudo bash install_service.sh --yes              # 不提问，直接用默认值
#   sudo bash install_service.sh --uninstall        # 停用并删除服务
#
# 幂等：可以反复执行，每次都会把服务文件刷新成最新状态。

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$SCRIPT_DIR/browsemind.service"
SERVICE_PATH="/etc/systemd/system/browsemind.service"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
die()  { echo -e "${RED}❌ $*${NC}"; exit 1; }
warn() { echo -e "${YELLOW}⚠️  $*${NC}"; }
ok()   { echo -e "${GREEN}✅ $*${NC}"; }
step() { echo -e "${CYAN}▶ $*${NC}"; }

# ---------- 参数 ----------
RUN_USER=""
PORT="8000"
HOST_BIND="0.0.0.0"
ASSUME_YES=0
UNINSTALL=0

while [ $# -gt 0 ]; do
    case "$1" in
        --user)      RUN_USER="${2:-}"; shift 2 ;;
        --port)      PORT="${2:-}"; shift 2 ;;
        --host)      HOST_BIND="${2:-}"; shift 2 ;;
        -y|--yes)    ASSUME_YES=1; shift ;;
        --uninstall) UNINSTALL=1; shift ;;
        -h|--help)   sed -n '2,20p' "$0"; exit 0 ;;
        *) die "未知参数: $1（用 --help 看用法）" ;;
    esac
done

[ "$(id -u)" -eq 0 ] || die "请用 sudo 运行：sudo bash install_service.sh"

# ---------- 卸载 ----------
if [ "$UNINSTALL" = "1" ]; then
    step "停用并删除 browsemind 服务"
    systemctl stop browsemind 2>/dev/null || true
    systemctl disable browsemind 2>/dev/null || true
    if [ -f "$SERVICE_PATH" ]; then
        rm -f "$SERVICE_PATH"
        systemctl daemon-reload
        ok "已删除 $SERVICE_PATH"
    else
        warn "服务文件不存在，无需删除"
    fi
    echo "   数据库与代码都没有动，备份也还在。"
    exit 0
fi

# ---------- 前置检查 ----------
[ -f "$TEMPLATE" ] || die "找不到模板: $TEMPLATE"
[ -f "$SCRIPT_DIR/main.py" ] || die "当前目录不是 backend/（缺 main.py）: $SCRIPT_DIR"

VENV_PY="$SCRIPT_DIR/venv/bin/python"
[ -x "$VENV_PY" ] || die "虚拟环境不存在或损坏: $SCRIPT_DIR/venv
   修复> cd $SCRIPT_DIR
   修复> python3 -m venv venv
   修复> ./venv/bin/python -m pip install -r requirements.txt"

command -v systemctl >/dev/null 2>&1 || die "没有 systemctl，本脚本只适用于 systemd 的 Linux"

# ---------- 确定运行用户 ----------
if [ -z "$RUN_USER" ]; then
    # 优先用目录属主（通常就是部署账号），避免 root 运行服务
    DIR_OWNER="$(stat -c '%U' "$SCRIPT_DIR" 2>/dev/null || echo "")"
    DEFAULT_USER="${DIR_OWNER:-root}"
    [ "$DEFAULT_USER" = "root" ] && DEFAULT_USER="${SUDO_USER:-root}"
    if [ "$ASSUME_YES" = "1" ]; then
        RUN_USER="$DEFAULT_USER"
    else
        printf "运行服务的用户 [默认 %s]: " "$DEFAULT_USER"
        read -r ans
        RUN_USER="${ans:-$DEFAULT_USER}"
    fi
fi

id "$RUN_USER" >/dev/null 2>&1 || die "用户不存在: $RUN_USER
   修复> sudo useradd -m -s /bin/bash $RUN_USER
   或用已有账号：sudo bash install_service.sh --user ubuntu"

if [ "$RUN_USER" = "root" ]; then
    warn "用 root 跑服务不是好习惯（权限过大）。建议：sudo bash install_service.sh --user 你的普通账号"
fi

echo
echo "即将安装 systemd 服务，参数如下："
echo "  后端目录 : $SCRIPT_DIR"
echo "  运行用户 : $RUN_USER"
echo "  监听地址 : $HOST_BIND:$PORT"
echo "  服务文件 : $SERVICE_PATH"
echo

if [ "$ASSUME_YES" != "1" ]; then
    printf "确认继续？[Y/n] "
    read -r ans
    case "${ans:-Y}" in
        [nN]*) echo "已取消"; exit 0 ;;
    esac
fi

# ---------- 权限 ----------
step "修正目录权限（让 $RUN_USER 能读写数据库）"
chown -R "$RUN_USER":"$RUN_USER" "$SCRIPT_DIR" 2>/dev/null || warn "chown 失败，请手动检查权限"
[ -f "$SCRIPT_DIR/browsemind.db" ] && chmod 664 "$SCRIPT_DIR/browsemind.db" 2>/dev/null || true
[ -f "$SCRIPT_DIR/.env" ] && chmod 600 "$SCRIPT_DIR/.env" 2>/dev/null || true
ok "权限已设置"

# ---------- 渲染服务文件 ----------
step "生成 $SERVICE_PATH"
TMP="$(mktemp)"
sed \
    -e "s|@@BACKEND_DIR@@|${SCRIPT_DIR}|g" \
    -e "s|@@USER@@|${RUN_USER}|g" \
    -e "s|@@PORT@@|${PORT}|g" \
    -e "s|@@HOST@@|${HOST_BIND}|g" \
    "$TEMPLATE" > "$TMP"

# 只检查非注释行：模板开头的说明注释里本身含有 "@@占位符@@" 字样，
# 用简单的 grep -q '@@' 会误判成"没替换干净"而中止安装。
if grep -v '^[[:space:]]*#' "$TMP" | grep -q '@@'; then
    rm -f "$TMP"
    echo "未替换的占位符所在行："
    grep -n '@@' "$TMP" | grep -v '^[[:space:]]*[0-9]*:[[:space:]]*#' | sed 's/^/   /'
    die "模板里还有未替换的占位符，请检查 $TEMPLATE"
fi

cp "$TMP" "$SERVICE_PATH"
rm -f "$TMP"
chmod 644 "$SERVICE_PATH"
ok "服务文件已写入"

# ---------- 启动 ----------
step "重载 systemd 并启动"
systemctl daemon-reload || die "daemon-reload 失败"
systemctl enable browsemind || warn "enable 失败（开机自启可能没设上）"
systemctl restart browsemind || warn "restart 返回非 0，接着看下面的状态"

sleep 3

# ---------- 验证 ----------
step "验证服务"
ACTIVE="$(systemctl is-active browsemind 2>/dev/null || echo unknown)"
if [ "$ACTIVE" = "active" ]; then
    ok "服务运行中（active）"
else
    echo -e "${RED}❌ 服务未运行（is-active: $ACTIVE）${NC}"
    echo
    echo "最近 40 行日志："
    journalctl -u browsemind -n 40 --no-pager || true
    echo
    echo "常见原因与修复："
    echo "  1) 依赖没装全     → $VENV_PY -m pip install -r requirements.txt"
    echo "  2) 端口被占用     → sudo ss -ltnp | grep $PORT"
    echo "  3) 数据库不可写   → sudo chown -R $RUN_USER $SCRIPT_DIR"
    echo "  4) .env 语法错误  → $VENV_PY -c \"from dotenv import dotenv_values; print(dotenv_values('.env'))\""
    echo "  完整自检          → cd $SCRIPT_DIR && sudo -u $RUN_USER ./venv/bin/python doctor.py"
    exit 1
fi

CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 8 "http://127.0.0.1:${PORT}/health" 2>/dev/null || echo 000)"
if [ "$CODE" = "200" ]; then
    ok "本机 /health 返回 200"
else
    warn "本机 /health 返回 $CODE（期望 200）"
    echo "   排查> sudo journalctl -u browsemind -n 50 --no-pager"
fi

# ---------- 收尾提示 ----------
ENABLED="$(systemctl is-enabled browsemind 2>/dev/null || echo unknown)"
echo
echo "════════════════════════════════════════════════════════"
ok "安装完成"
echo "════════════════════════════════════════════════════════"
echo "  开机自启    : $ENABLED"
echo "  崩溃自动重启: 已启用（Restart=always，间隔 5 秒）"
echo "  本机健康检查: http://127.0.0.1:${PORT}/health"
echo
echo -e "${YELLOW}⚠️  如果外网还是连不上（curl 超时），问题在网络层不在服务：${NC}"
echo "  1) 云控制台 → 安全组 → 入站规则 → 放行 TCP:${PORT}"
echo "  2) 本机防火墙: sudo ufw status && sudo ufw allow ${PORT}/tcp"
echo "  3) 确认监听的是 0.0.0.0 而不是 127.0.0.1：sudo ss -ltnp | grep ${PORT}"
echo
echo "常用命令："
echo "  看状态    sudo systemctl status browsemind --no-pager -l"
echo "  实时日志  sudo journalctl -u browsemind -f"
echo "  只看报错  sudo journalctl -u browsemind -p err -n 100 --no-pager"
echo "  重启      sudo systemctl restart browsemind"
echo "  全量自检  cd $SCRIPT_DIR && ./venv/bin/python doctor.py"
echo
echo "完整手册：$SCRIPT_DIR/OPERATIONS.md"
