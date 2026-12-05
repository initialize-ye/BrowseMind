#!/usr/bin/env bash
# BrowseMind 数据库备份 / 恢复脚本（服务端）
#
# 为什么不能直接 cp browsemind.db？
#   SQLite 在 WAL 模式下，数据可能还留在 browsemind.db-wal 里没合并进主文件。
#   直接 cp 主文件会拿到一个「不完整」的库：能打开，但最近的数据丢了，
#   严重时直接损坏。本脚本用 SQLite 官方的 .backup（在线热备份 API），
#   它会持锁保证一致性，服务在跑也能安全备份。
#
# 用法：
#   bash backup_db.sh                     # 备份一次到 ./backups/
#   bash backup_db.sh --list              # 列出所有备份
#   bash backup_db.sh --prune             # 只清理旧备份（默认保留 14 个）
#   bash backup_db.sh --keep 30           # 备份并保留最近 30 个
#   bash backup_db.sh --verify            # 校验所有备份的完整性
#   bash backup_db.sh --restore <文件>    # 从备份恢复（会先自动备份当前库）
#
# 定时备份（每天凌晨 4 点，保留 14 天）：
#   crontab -e  然后加一行：
#   0 4 * * * cd /var/www/browsemind/backend && bash backup_db.sh >> /var/log/browsemind-backup.log 2>&1

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR" || exit 1

DB_FILE="$SCRIPT_DIR/browsemind.db"
BACKUP_DIR="${BACKUP_DIR:-$SCRIPT_DIR/backups}"
KEEP="${KEEP:-14}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'
die()  { echo -e "${RED}❌ $*${NC}"; exit 1; }
warn() { echo -e "${YELLOW}⚠️  $*${NC}"; }
ok()   { echo -e "${GREEN}✅ $*${NC}"; }
step() { echo -e "${CYAN}▶ $*${NC}"; }

ACTION="backup"
RESTORE_FILE=""

while [ $# -gt 0 ]; do
    case "$1" in
        --list)    ACTION="list"; shift ;;
        --prune)   ACTION="prune"; shift ;;
        --verify)  ACTION="verify"; shift ;;
        --restore) ACTION="restore"; RESTORE_FILE="${2:-}"; shift 2 ;;
        --keep)    KEEP="${2:-14}"; shift 2 ;;
        -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
        *) die "未知参数: $1（用 --help 看用法）" ;;
    esac
done

# ---------- 找 Python（用它做 sqlite3 备份，不依赖系统 sqlite3 命令） ----------
pick_python() {
    if [ -n "${VIRTUAL_ENV:-}" ] && [ -x "${VIRTUAL_ENV}/bin/python" ]; then
        echo "${VIRTUAL_ENV}/bin/python"; return
    fi
    [ -x "$SCRIPT_DIR/venv/bin/python" ] && { echo "$SCRIPT_DIR/venv/bin/python"; return; }
    command -v python3 2>/dev/null && return
    command -v python 2>/dev/null && return
    echo ""
}
PY="$(pick_python)"
[ -n "$PY" ] || die "找不到 Python 解释器
   修复> sudo apt install -y python3"

# 用 Python 标准库 sqlite3 的 backup API（等价于 sqlite3 .backup，在线一致性备份）
py_backup() {
    "$PY" - "$DB_FILE" "$1" <<'PYEOF'
import sqlite3, sys, os
src, dst = sys.argv[1], sys.argv[2]
if os.path.exists(dst):
    os.remove(dst)
s = sqlite3.connect(src, timeout=30)
try:
    d = sqlite3.connect(dst)
    try:
        s.backup(d)
        d.commit()
    finally:
        d.close()
finally:
    s.close()
print("ok")
PYEOF
}

py_verify() {
    "$PY" - "$1" <<'PYEOF'
import sqlite3, sys
p = sys.argv[1]
try:
    c = sqlite3.connect(f"file:{p}?mode=ro", uri=True, timeout=10)
    try:
        v = c.execute("PRAGMA integrity_check").fetchone()[0]
        n = c.execute("SELECT COUNT(*) FROM sqlite_master").fetchone()[0]
    finally:
        c.close()
    print(f"{v}|{n}")
except Exception as e:
    print(f"ERROR|{e}")
PYEOF
}

# ---------- --list ----------
if [ "$ACTION" = "list" ]; then
    step "备份列表（$BACKUP_DIR）"
    if [ ! -d "$BACKUP_DIR" ]; then
        warn "备份目录还不存在，先跑一次 bash backup_db.sh"
        exit 0
    fi
    ls -lht "$BACKUP_DIR"/browsemind_*.db 2>/dev/null | awk '{printf "  %-10s %s\n", $5, $9}' \
        || warn "没有找到任何备份"
    echo
    echo "共 $(ls -1 "$BACKUP_DIR"/browsemind_*.db 2>/dev/null | wc -l) 个备份"
    exit 0
fi

# ---------- --verify ----------
if [ "$ACTION" = "verify" ]; then
    step "校验所有备份的完整性"
    [ -d "$BACKUP_DIR" ] || die "备份目录不存在: $BACKUP_DIR"
    FAILED=0
    COUNT=0
    for f in "$BACKUP_DIR"/browsemind_*.db; do
        [ -f "$f" ] || continue
        COUNT=$((COUNT + 1))
        RES="$(py_verify "$f")"
        VERDICT="${RES%%|*}"
        if [ "$VERDICT" = "ok" ]; then
            echo -e "  ${GREEN}OK${NC}   $(basename "$f")"
        else
            echo -e "  ${RED}FAIL${NC} $(basename "$f")  → $RES"
            FAILED=$((FAILED + 1))
        fi
    done
    echo
    [ "$COUNT" -eq 0 ] && warn "没有备份可校验"
    [ "$FAILED" -gt 0 ] && die "$FAILED 个备份损坏，请从更早的备份恢复"
    ok "全部 $COUNT 个备份完整性检查通过"
    exit 0
fi

# ---------- --prune ----------
prune_old() {
    local keep="$1"
    local files
    files="$(ls -1t "$BACKUP_DIR"/browsemind_*.db 2>/dev/null || true)"
    [ -z "$files" ] && return 0
    local total
    total="$(echo "$files" | wc -l)"
    if [ "$total" -le "$keep" ]; then
        echo "   当前 $total 个备份，未超过保留数 $keep，无需清理"
        return 0
    fi
    local to_del
    to_del="$(echo "$files" | tail -n +$((keep + 1)))"
    echo "$to_del" | while read -r f; do
        [ -n "$f" ] && rm -f "$f" && echo "   已删除 $(basename "$f")"
    done
    echo "   清理完成，保留最近 $keep 个"
}

if [ "$ACTION" = "prune" ]; then
    step "清理旧备份（保留最近 $KEEP 个）"
    [ -d "$BACKUP_DIR" ] || { warn "备份目录不存在，无需清理"; exit 0; }
    prune_old "$KEEP"
    exit 0
fi

# ---------- --restore ----------
if [ "$ACTION" = "restore" ]; then
    [ -n "$RESTORE_FILE" ] || die "请指定备份文件：bash backup_db.sh --restore backups/browsemind_20260101_040000.db"
    [ -f "$RESTORE_FILE" ] || die "备份文件不存在: $RESTORE_FILE"

    step "校验备份文件"
    RES="$(py_verify "$RESTORE_FILE")"
    [ "${RES%%|*}" = "ok" ] || die "备份文件已损坏，拒绝恢复（$RES）
   修复> bash backup_db.sh --list 找一个更早的备份"

    step "恢复前先备份当前数据库（万一恢复错了还能回退）"
    if [ -f "$DB_FILE" ]; then
        mkdir -p "$BACKUP_DIR"
        STAMP="$(date +%Y%m%d_%H%M%S)"
        SAFETY="$BACKUP_DIR/pre_restore_${STAMP}.db"
        if py_backup "$SAFETY" >/dev/null 2>&1; then
            ok "当前库已备份到: $SAFETY"
        else
            warn "安全备份失败（继续恢复，但请先手动留一份当前库）"
        fi
    else
        warn "当前没有 browsemind.db，直接恢复"
    fi

    step "停止服务（避免恢复过程中被写入）"
    if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files 2>/dev/null | grep -q browsemind.service; then
        sudo systemctl stop browsemind 2>/dev/null || true
        echo "   已停止 browsemind"
        RESTART_AFTER=1
    else
        pkill -f "python.*main.py" 2>/dev/null || true
        pkill -f "uvicorn main:app" 2>/dev/null || true
        echo "   已尝试结束残留进程"
        RESTART_AFTER=0
    fi
    sleep 2

    step "替换数据库文件"
    rm -f "$DB_FILE-wal" "$DB_FILE-shm"
    cp "$RESTORE_FILE" "$DB_FILE" || die "复制失败"
    chmod 664 "$DB_FILE" 2>/dev/null || true
    ok "已恢复到 $(basename "$RESTORE_FILE")"

    if [ "${RESTART_AFTER:-0}" = "1" ]; then
        step "重新启动服务"
        sudo systemctl start browsemind 2>/dev/null || true
        sleep 3
        if systemctl is-active --quiet browsemind; then
            ok "服务已恢复运行"
        else
            warn "服务未起来，查看日志：sudo journalctl -u browsemind -n 50 --no-pager"
        fi
    else
        warn "请手动启动服务：sudo systemctl start browsemind 或 bash start.sh"
    fi

    echo
    ok "恢复完成。确认数据：cd $SCRIPT_DIR && ./venv/bin/python doctor.py"
    exit 0
fi

# ---------- 默认：备份 ----------
step "备份数据库"
[ -f "$DB_FILE" ] || die "数据库文件不存在: $DB_FILE
   如果是首次部署，启动一次服务就会自动创建。"

mkdir -p "$BACKUP_DIR" || die "无法创建备份目录: $BACKUP_DIR"

STAMP="$(date +%Y%m%d_%H%M%S)"
DEST="$BACKUP_DIR/browsemind_${STAMP}.db"

SIZE_SRC="$(du -h "$DB_FILE" 2>/dev/null | cut -f1)"
echo "   源文件: $DB_FILE ($SIZE_SRC)"
echo "   目标  : $DEST"

if ! py_backup "$DEST" >/dev/null 2>&1; then
    rm -f "$DEST"
    die "备份失败（数据库可能被锁或无读权限）
   修复> 确认服务状态：sudo systemctl status browsemind
   修复> 检查权限：ls -l $DB_FILE"
fi

# 立刻校验备份，不留「看起来成功其实损坏」的备份
RES="$(py_verify "$DEST")"
VERDICT="${RES%%|*}"
if [ "$VERDICT" != "ok" ]; then
    rm -f "$DEST"
    die "备份已生成但完整性校验失败，已删除（$RES）"
fi

SIZE_DST="$(du -h "$DEST" 2>/dev/null | cut -f1)"
ok "备份成功并通过完整性校验（$SIZE_DST）"
echo "   文件: $DEST"

step "清理旧备份（保留最近 $KEEP 个）"
prune_old "$KEEP"

# 提醒：备份目录不在 gitignore 里的话别提交
if [ -d "$SCRIPT_DIR/../.git" ] || [ -d "$SCRIPT_DIR/.git" ]; then
    if ! grep -qE '^\s*backups/?\s*$' "$SCRIPT_DIR/../.gitignore" 2>/dev/null; then
        warn "backups/ 可能没被 .gitignore 忽略，别把备份提交到 git"
        echo "   修复> 在仓库根 .gitignore 加一行：backups/"
    fi
fi

echo
echo "恢复方法：bash backup_db.sh --restore $DEST"
echo "查看全部：bash backup_db.sh --list"
echo "定时备份：crontab -e 后加  0 4 * * * cd $SCRIPT_DIR && bash backup_db.sh >> /var/log/browsemind-backup.log 2>&1"
