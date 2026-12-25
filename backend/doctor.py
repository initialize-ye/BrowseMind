#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
BrowseMind 后端一键健康自检（doctor）

设计目标：一个人维护时，跑一下就知道问题在哪，并且给出可以直接复制的修复命令。

特点：
- 只用 Python 标准库，不依赖任何第三方包（依赖坏了也能跑）
- 不 import 项目模块（main/config/database），所以服务本身崩了也能诊断
- Windows / Linux / macOS 通用
- 每项输出 OK / WARN / FAIL，并附带具体修复命令
- 退出码：0 = 没有 FAIL；1 = 至少一项 FAIL

用法：
    python doctor.py                       # 本机全量自检
    python doctor.py --remote 119.29.55.112   # 额外诊断「外网连不上」
    python doctor.py --port 8000
    python doctor.py --smoke               # 额外做一次 import main 冒烟测试
    python doctor.py --no-systemd          # 跳过 systemd 检查
"""

import argparse
import importlib
import importlib.metadata as importlib_metadata
import os
import platform
import re
import shutil
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request

# ==================== 输出 ====================

IS_WIN = os.name == 'nt'

# Windows 控制台默认可能是 GBK，强制 UTF-8 避免中文乱码
try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass


class C:
    OK = '\033[0;32m'
    WARN = '\033[1;33m'
    FAIL = '\033[0;31m'
    INFO = '\033[0;36m'
    DIM = '\033[2m'
    NC = '\033[0m'


if IS_WIN and not os.environ.get('WT_SESSION') and not os.environ.get('TERM'):
    # 老 cmd.exe 不支持 ANSI 颜色
    C.OK = C.WARN = C.FAIL = C.INFO = C.DIM = C.NC = ''

RESULTS = []  # (level, title)


def _emit(level, tag, title, detail='', fix=''):
    color = {'OK': C.OK, 'WARN': C.WARN, 'FAIL': C.FAIL, 'INFO': C.INFO, 'SKIP': C.DIM}[level]
    print(f"{color}[{tag}]{C.NC} {title}")
    for line in (detail or '').splitlines():
        if line.strip():
            print(f"      {line}")
    for line in (fix or '').splitlines():
        if line.strip():
            print(f"      {C.INFO}修复>{C.NC} {line}")
    RESULTS.append((level, title))


def ok(title, detail='', fix=''):
    _emit('OK', ' OK ', title, detail, fix)


def warn(title, detail='', fix=''):
    _emit('WARN', 'WARN', title, detail, fix)


def fail(title, detail='', fix=''):
    _emit('FAIL', 'FAIL', title, detail, fix)


def info(title, detail='', fix=''):
    _emit('INFO', 'INFO', title, detail, fix)


def skip(title, detail=''):
    _emit('SKIP', 'SKIP', title, detail)


def section(name):
    print()
    print(f"{C.INFO}── {name} {'─' * max(4, 56 - len(name))}{C.NC}")


def run(cmd, timeout=8):
    """执行命令，返回 (returncode, stdout+stderr)。失败不抛异常。"""
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=timeout, text=True,
                           errors='replace')
        return p.returncode, (p.stdout or '') + (p.stderr or '')
    except FileNotFoundError:
        return 127, 'command not found'
    except subprocess.TimeoutExpired:
        return 124, 'timeout'
    except Exception as e:  # noqa: BLE001
        return 1, str(e)


def which(name):
    return shutil.which(name)


# ==================== 路径 ====================

BACKEND_DIR = os.path.dirname(os.path.abspath(__file__))
DB_FILE = os.path.join(BACKEND_DIR, 'browsemind.db')
ENV_FILE = os.path.join(BACKEND_DIR, '.env')
ENV_EXAMPLE = os.path.join(BACKEND_DIR, '.env.example')
REQ_FILE = os.path.join(BACKEND_DIR, 'requirements.txt')

# 与 database.py 的模型保持一致
EXPECTED_TABLES = [
    'browsing_records', 'analysis_reports', 'user_goals', 'user_tokens',
    'user_settings', 'user_classification_rules', 'user_rules',
    'leaderboard_entries',
]
# database.py init_db() 里的幂等迁移项：缺了就说明需要跑一次迁移
EXPECTED_COLUMNS = [
    ('analysis_reports', 'top_domains'),
    ('user_tokens', 'source'),
    ('user_tokens', 'revoked'),
]
EXPECTED_INDEXES = [
    ('ix_reports_user_type_date', 'analysis_reports'),
    ('ix_user_tokens_user_revoked', 'user_tokens'),
]

# import 名 -> 发行包名（用于版本核对）
CRITICAL_IMPORTS = [
    ('fastapi', 'fastapi'),
    ('uvicorn', 'uvicorn'),
    ('pydantic', 'pydantic'),
    ('sqlalchemy', 'sqlalchemy'),
    ('dateutil', 'python-dateutil'),
    ('openai', 'openai'),
    ('httpx', 'httpx'),
    ('dotenv', 'python-dotenv'),
    ('apscheduler', 'apscheduler'),
    ('slowapi', 'slowapi'),
]


# ==================== 1. 运行环境 ====================

def check_runtime():
    section('1. 运行环境')
    v = sys.version_info
    detail = f"Python {v.major}.{v.minor}.{v.micro}  ({sys.executable})"
    if v < (3, 8):
        fail('Python 版本过低', detail + '\n需要 Python 3.8+（推荐 3.10/3.11）',
             '安装 Python 3.10+ 后重建虚拟环境：python3 -m venv venv')
    else:
        ok('Python 版本', detail)

    ok('操作系统', f"{platform.system()} {platform.release()} ({platform.machine()})")

    # database.py 用的是相对路径 sqlite:///./browsemind.db
    # 工作目录不对就会「悄悄建一个空库」，这是最隐蔽的坑之一
    cwd = os.path.abspath(os.getcwd())
    if os.path.normcase(cwd) != os.path.normcase(BACKEND_DIR):
        warn('当前工作目录不是 backend/',
             f"当前: {cwd}\nbackend: {BACKEND_DIR}\n"
             "database.py 使用相对路径 sqlite:///./browsemind.db，"
             "在别的目录启动会创建一个全新的空数据库，旧数据「看起来丢了」。",
             f"cd {BACKEND_DIR}")
    else:
        ok('工作目录', cwd)

    in_venv = sys.prefix != getattr(sys, 'base_prefix', sys.prefix)
    venv_dir = os.path.join(BACKEND_DIR, 'venv')
    if in_venv:
        ok('虚拟环境', f"已激活: {sys.prefix}")
    elif os.path.isdir(venv_dir):
        warn('未激活虚拟环境，但 backend/venv 存在',
             f"当前解释器: {sys.executable}",
             'source venv/bin/activate   # Linux/macOS\nvenv\\Scripts\\activate     # Windows')
    else:
        warn('未使用虚拟环境',
             f"当前解释器: {sys.executable}",
             'python3 -m venv venv && source venv/bin/activate\n'
             'python -m pip install -r requirements.txt')


# ==================== 2. 配置 ====================

def parse_env_file(path):
    """极简 .env 解析（不依赖 python-dotenv）。返回 dict。"""
    data = {}
    try:
        with open(path, 'r', encoding='utf-8-sig', errors='replace') as f:
            for raw in f:
                line = raw.strip()
                if not line or line.startswith('#'):
                    continue
                if line.lower().startswith('export '):
                    line = line[7:].strip()
                if '=' not in line:
                    continue
                k, val = line.split('=', 1)
                k = k.strip()
                val = val.strip()
                if len(val) >= 2 and val[0] == val[-1] and val[0] in ('"', "'"):
                    val = val[1:-1]
                if k:
                    data[k] = val
    except Exception:
        pass
    return data


def _mask(v):
    if not v:
        return '(空)'
    if len(v) <= 8:
        return '*' * len(v)
    return f"{v[:4]}****(len={len(v)})"


EXT_ID_RE = re.compile(r'^[a-p]{32}$')
DEPRECATED_MODELS = ('deepseek-chat', 'deepseek-reasoner')
LEGACY_MODELS = ('deepseek-v4-flash',)
VALID_MODELS = ('deepseek-flash', 'deepseek-v4-pro')


def check_config():
    section('2. 配置文件 .env')
    if not os.path.isfile(ENV_FILE):
        fail('.env 文件不存在',
             f"期望路径: {ENV_FILE}\n"
             "后果：AI_API_KEY 读不到，/api/ai-analysis 与定时周报/月报全部返回 500。",
             (f"cp {ENV_EXAMPLE} {ENV_FILE}\n"
              f"然后编辑 {ENV_FILE} 填入 AI_API_KEY=sk-...")
              if os.path.isfile(ENV_EXAMPLE) else f"手动创建 {ENV_FILE} 并写入 AI_API_KEY=sk-...")
        return {}

    ok('.env 文件存在', ENV_FILE)

    # 权限提醒（仅 POSIX）
    if not IS_WIN:
        try:
            mode = os.stat(ENV_FILE).st_mode & 0o777
            if mode & 0o077:
                warn('.env 权限过宽，其他用户可读（含 API Key）',
                     f"当前权限: {oct(mode)}",
                     f"chmod 600 {ENV_FILE}")
            else:
                ok('.env 权限', oct(mode))
        except Exception:
            pass

    env = parse_env_file(ENV_FILE)

    # --- AI_API_KEY ---
    key = env.get('AI_API_KEY', '')
    if not key:
        fail('AI_API_KEY 未配置',
             "后果：AI 分析与定时报告接口返回 500。",
             f"编辑 {ENV_FILE}，加入：AI_API_KEY=sk-你的DeepSeek密钥")
    elif key.startswith('your-') or key in ('sk-xxx', 'changeme', 'your-deepseek-api-key-here'):
        fail('AI_API_KEY 还是占位符，没有填真实密钥',
             f"当前值: {_mask(key)}",
             f"编辑 {ENV_FILE}，把 AI_API_KEY 换成 DeepSeek 控制台里的真实密钥")
    else:
        ok('AI_API_KEY 已配置', f"值: {_mask(key)}（已掩码）")

    # --- AUTH_BOOTSTRAP_TOKEN ---
    bootstrap = (env.get('AUTH_BOOTSTRAP_TOKEN') or '').strip()
    if not bootstrap:
        fail('AUTH_BOOTSTRAP_TOKEN 未配置',
             "后果：扩展无法领取访问令牌，/api/auth/token 会返回 503；新的扩展安装无法同步。",
             f"在服务器执行 python -c \"import secrets; print(secrets.token_urlsafe(32))\"，\n"
             f"把结果写入 {ENV_FILE} 的 AUTH_BOOTSTRAP_TOKEN=...，重启服务后在仪表盘绑定")
    elif len(bootstrap) < 32:
        warn('AUTH_BOOTSTRAP_TOKEN 过短',
             f"当前长度 {len(bootstrap)}，建议至少 32 字符。",
             f"重新生成一个随机密钥并更新 {ENV_FILE} 与扩展设置")
    else:
        ok('AUTH_BOOTSTRAP_TOKEN 已配置', f"值: {_mask(bootstrap)}（已掩码）")

    # --- AI_PROVIDER ---
    provider = (env.get('AI_PROVIDER') or 'deepseek').strip().lower()
    if provider != 'deepseek':
        warn(f'AI_PROVIDER={provider} 已不再支持',
             "AI 服务固定为 DeepSeek，其他值无效。",
             f"从 {ENV_FILE} 删除 AI_PROVIDER 这一行")
    else:
        ok('AI_PROVIDER', 'deepseek（默认）')

    # --- AI_MODEL ---
    model = (env.get('AI_MODEL') or '').strip()
    if not model:
        ok('AI_MODEL', '未显式配置，使用默认 deepseek-flash')
    elif model in DEPRECATED_MODELS:
        fail(f'AI_MODEL={model} 已于 2026-07-24 停用',
             "调用会失败并回退到规则分析。",
             f"把 {ENV_FILE} 里的 AI_MODEL 改为 deepseek-flash（或 deepseek-v4-pro）")
    elif model in LEGACY_MODELS:
        warn(f'AI_MODEL={model} 是旧的临时兼容别名',
             "官方当前模型 ID 为 deepseek-flash；旧别名只被暂时路由。",
             f"把 {ENV_FILE} 里的 AI_MODEL 改为 deepseek-flash")
    elif model not in VALID_MODELS:
        warn(f'AI_MODEL={model} 不是当前有效模型名',
             f"可用: {', '.join(VALID_MODELS)}",
             f"把 {ENV_FILE} 里的 AI_MODEL 改为 deepseek-flash")
    else:
        ok('AI_MODEL', model)

    # --- ENV / HTTPS ---
    env_mode = (env.get('ENV') or env.get('APP_ENV') or 'development').strip().lower()
    is_prod = env_mode in ('production', 'prod', 'release')
    ok('ENV', f"{env_mode}{'（生产：策略严格）' if is_prod else '（开发：策略宽松，个人自用推荐）'}")

    req_https_raw = env.get('REQUIRE_HTTPS')
    if req_https_raw is None or req_https_raw.strip() == '':
        effective = is_prod
        ok('REQUIRE_HTTPS', f"未显式配置 → 实际生效: {effective}"
                            + ('（生产默认强制 HTTPS）' if is_prod else '（不强制，个人自用 HTTP 即可）'))
    else:
        effective = req_https_raw.strip().lower() in ('1', 'true', 'yes', 'on')
        if effective:
            warn('REQUIRE_HTTPS=true：明文 HTTP 下写接口与 /api/export 会返回 403',
                 "如果你是直接用 http://IP:8000 访问扩展，这就是 403 的根因。\n"
                 "个人自用、不走 HTTPS 的话请关掉。",
                 f"把 {ENV_FILE} 里的 REQUIRE_HTTPS 改为 false，或删除该行并设 ENV=development")
        else:
            ok('REQUIRE_HTTPS', 'false（不强制 HTTPS）')

    read_auth_raw = env.get('REQUIRE_TOKEN_FOR_READ')
    if read_auth_raw is None or read_auth_raw.strip() == '':
        effective_read_auth = is_prod
        ok('REQUIRE_TOKEN_FOR_READ',
           f"未显式配置 → 实际生效: {effective_read_auth}"
           + ('（生产默认强制读鉴权）' if is_prod else '（开发默认允许匿名只读）'))
    else:
        effective_read_auth = read_auth_raw.strip().lower() in ('1', 'true', 'yes', 'on')
        if is_prod and not effective_read_auth:
            warn('生产环境 REQUIRE_TOKEN_FOR_READ=false',
                 '读接口仍允许匿名访问；知道 user_id 就能读取/导出数据。',
                 f"在 {ENV_FILE} 设置 REQUIRE_TOKEN_FOR_READ=true，并确认扩展已绑定访问令牌")
        else:
            ok('REQUIRE_TOKEN_FOR_READ', str(effective_read_auth).lower())

    # --- CORS ---
    ext_ids_raw = env.get('ALLOWED_EXTENSION_IDS', '')
    if ext_ids_raw.strip():
        good, bad = [], []
        for part in ext_ids_raw.split(','):
            p = part.strip()
            if p.startswith('chrome-extension://'):
                p = p[len('chrome-extension://'):]
            if not p:
                continue
            (good if EXT_ID_RE.match(p) else bad).append(p)
        if bad:
            warn('ALLOWED_EXTENSION_IDS 含非法扩展 ID（已忽略）',
                 '非法: ' + ', '.join(x[:40] for x in bad) + '\n'
                 '合法格式：32 位小写字母 a-p，例如 abcdefghijklmnopabcdefghijklmnop',
                 f"修正 {ENV_FILE} 中的 ALLOWED_EXTENSION_IDS")
        if good:
            ok('ALLOWED_EXTENSION_IDS', f"{len(good)} 个白名单扩展（只放行这些扩展源）")
        if is_prod and not good:
            fail('生产环境但没有有效扩展 ID',
                 "所有 Chrome 扩展请求都会被 CORS 拒绝。",
                 f"在 {ENV_FILE} 设置 ALLOWED_EXTENSION_IDS=你的32位扩展ID")
    else:
        if is_prod:
            fail('生产环境未配置 ALLOWED_EXTENSION_IDS',
                 "后果：所有 Chrome 扩展源被 CORS 拒绝，扩展同步全部失败。",
                 f"在 {ENV_FILE} 设置 ALLOWED_EXTENSION_IDS=你的32位扩展ID")
        else:
            ok('ALLOWED_EXTENSION_IDS', '未配置 → 开发环境放行任意 chrome-extension:// 源')

    origins = env.get('ALLOWED_ORIGINS', '')
    if origins.strip():
        ok('ALLOWED_ORIGINS', origins.strip()[:120])
    else:
        info('ALLOWED_ORIGINS 未配置', '除 Chrome 扩展外的网页端会被 CORS 拒绝（自用无网页端可忽略）')

    # --- 其他 ---
    for name, default in (('DATA_RETENTION_DAYS', '30'), ('LOG_LEVEL', 'INFO')):
        val = env.get(name)
        if val is None or val.strip() == '':
            info(f'{name} 未配置', f"使用默认值 {default}")
        else:
            ok(name, val.strip())

    return env


# ==================== 3. 依赖 ====================

def parse_requirements(path):
    pins = {}
    try:
        with open(path, 'r', encoding='utf-8-sig', errors='replace') as f:
            for raw in f:
                line = raw.split('#', 1)[0].strip()
                if not line or line.startswith('-'):
                    continue
                m = re.match(r'^([A-Za-z0-9_.\-]+)\s*(?:\[[^\]]*\])?\s*==\s*([^\s;]+)', line)
                if m:
                    pins[m.group(1).lower().replace('_', '-')] = m.group(2)
    except Exception:
        pass
    return pins


def check_dependencies():
    section('3. Python 依赖')
    pins = parse_requirements(REQ_FILE)
    if not pins:
        warn('requirements.txt 缺失或无法解析', REQ_FILE)
    else:
        ok('requirements.txt', f"{len(pins)} 个锁定版本")

    missing, broken, mismatched = [], [], []
    for mod, dist in CRITICAL_IMPORTS:
        try:
            importlib.import_module(mod)
        except Exception as e:  # noqa: BLE001
            broken.append((mod, dist, f"{type(e).__name__}: {e}"))
            continue
        try:
            ver = importlib_metadata.version(dist)
        except Exception:
            ver = None
        want = pins.get(dist.lower().replace('_', '-'))
        if want and ver and ver != want:
            mismatched.append((dist, ver, want))

    if broken:
        lines = '\n'.join(f"{m}（{d}）导入失败: {err}" for m, d, err in broken)
        fail(f'{len(broken)} 个关键依赖无法导入', lines,
             'python -m pip install -r requirements.txt\n'
             '（若仍失败：python -m pip install --force-reinstall -r requirements.txt）')
    else:
        ok(f'{len(CRITICAL_IMPORTS)} 个关键依赖均可正常导入',
           ', '.join(m for m, _ in CRITICAL_IMPORTS))

    if mismatched:
        lines = '\n'.join(f"{d}: 已装 {v}，requirements.txt 锁定 {w}" for d, v, w in mismatched)
        warn('部分依赖版本与 requirements.txt 不一致', lines,
             'python -m pip install -r requirements.txt\n'
             '⚠️ 不要执行 pip install -U：httpx/openai 升级会破坏现有测试')
    elif pins and not broken:
        ok('依赖版本与 requirements.txt 一致')

    # pip check（可选，Linux 上更有意义）
    if which('python') or which('python3'):
        py = sys.executable
        rc, out = run([py, '-m', 'pip', 'check'], timeout=60)
        if rc == 0:
            ok('pip check', '依赖关系无冲突')
        elif rc == 127:
            skip('pip check', '当前解释器没有 pip')
        else:
            warn('pip check 报告依赖冲突', (out or '').strip()[:600],
                 'python -m pip install -r requirements.txt')


# ==================== 4. 数据库 ====================

def check_database():
    section('4. 数据库 (SQLite)')
    if not os.path.isfile(DB_FILE):
        warn('数据库文件不存在（首次部署属正常）',
             f"期望路径: {DB_FILE}\n"
             "服务首次启动时 init_db() 会自动建表，无需手动创建。",
             '启动一次服务即可自动创建：python main.py')
        return

    size = os.path.getsize(DB_FILE)
    ok('数据库文件存在', f"{DB_FILE}\n大小: {size / 1024 / 1024:.2f} MB")

    # 读写权限
    r = os.access(DB_FILE, os.R_OK)
    w = os.access(DB_FILE, os.W_OK)
    d_w = os.access(BACKEND_DIR, os.W_OK)
    if r and w and d_w:
        ok('数据库读写权限', '文件与所在目录均可读写')
    else:
        fail('数据库权限不足',
             f"读: {r}  写: {w}  目录可写: {d_w}\n"
             "后果：服务启动或写入时抛 sqlite3.OperationalError: attempt to write a readonly database",
             f"sudo chown -R $(whoami) {BACKEND_DIR}\n"
             f"chmod 664 {DB_FILE} && chmod 775 {BACKEND_DIR}")

    # WAL / SHM 残留
    wal = DB_FILE + '-wal'
    shm = DB_FILE + '-shm'
    if os.path.isfile(wal) and os.path.getsize(wal) > 0:
        info('存在 -wal 日志文件',
             f"{wal} ({os.path.getsize(wal) / 1024:.1f} KB)\n"
             "服务正在运行或上次未正常关闭时会出现，属正常现象；备份时请用 backup_db.sh（不要直接 cp）。")

    # 打开并检查
    try:
        conn = sqlite3.connect(DB_FILE, timeout=5)
    except Exception as e:  # noqa: BLE001
        fail('数据库无法打开', f"{type(e).__name__}: {e}",
             '检查文件是否损坏；必要时从备份恢复：bash backup_db.sh --restore <备份文件>')
        return

    try:
        # 完整性
        try:
            rows = conn.execute('PRAGMA integrity_check').fetchall()
            verdict = rows[0][0] if rows else 'unknown'
            if verdict == 'ok':
                ok('完整性检查 (integrity_check)', 'ok')
            else:
                fail('数据库完整性检查失败', str(verdict)[:300],
                     '从备份恢复：bash backup_db.sh --list 查看可用备份\n'
                     'bash backup_db.sh --restore <备份文件>')
        except Exception as e:  # noqa: BLE001
            warn('无法执行 integrity_check', str(e))

        # 表
        try:
            have = {r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        except Exception as e:  # noqa: BLE001
            fail('无法读取表清单', str(e))
            return

        missing_tables = [t for t in EXPECTED_TABLES if t not in have]
        if missing_tables:
            warn(f'缺少 {len(missing_tables)} 张表（需要跑一次迁移）',
                 '缺少: ' + ', '.join(missing_tables) + '\n'
                 'init_db() 是幂等的，启动一次服务就会自动补齐。',
                 'python main.py   # 或 sudo systemctl restart browsemind')
        else:
            ok('表结构', f"{len(EXPECTED_TABLES)} 张表齐全")

        # 列（对应 database.py 的幂等迁移）
        missing_cols = []
        for table, col in EXPECTED_COLUMNS:
            if table not in have:
                continue
            try:
                cols = {r[1] for r in conn.execute(f'PRAGMA table_info({table})').fetchall()}
            except Exception:
                continue
            if col not in cols:
                missing_cols.append(f'{table}.{col}')
        if missing_cols:
            warn(f'缺少 {len(missing_cols)} 个新增列（需要跑一次迁移）',
                 '缺少: ' + ', '.join(missing_cols) + '\n'
                 'init_db() 会自动 ALTER TABLE 补列，幂等安全。',
                 'python main.py   # 或 sudo systemctl restart browsemind')
        else:
            ok('列迁移', 'analysis_reports.top_domains / user_tokens.source / user_tokens.revoked 均已就位')

        # 索引
        try:
            idx = {r[0] for r in conn.execute(
                "SELECT name FROM sqlite_master WHERE type='index'").fetchall()}
            missing_idx = [n for n, _ in EXPECTED_INDEXES if n not in idx]
            if missing_idx:
                warn(f'缺少 {len(missing_idx)} 个索引', '缺少: ' + ', '.join(missing_idx),
                     '启动一次服务会自动补建（CREATE INDEX IF NOT EXISTS）')
            else:
                ok('索引', '关键索引齐全')
        except Exception:
            pass

        # 数据量（只统计行数，不读取内容）
        try:
            if 'browsing_records' in have:
                n = conn.execute('SELECT COUNT(*) FROM browsing_records').fetchone()[0]
                ok('数据量', f"browsing_records: {n} 行")
        except Exception:
            pass
    finally:
        conn.close()


# ==================== 5. 端口与服务 ====================

def _tcp_probe(host, port, timeout=3.0):
    """返回 (状态, 错误信息)。状态: open / refused / timeout / error"""
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(timeout)
    try:
        s.connect((host, port))
        return 'open', ''
    except socket.timeout:
        return 'timeout', 'timeout'
    except ConnectionRefusedError:
        return 'refused', 'connection refused'
    except OSError as e:
        return 'error', str(e)
    finally:
        try:
            s.close()
        except Exception:
            pass


def _find_listener(port):
    """尽力找出谁在监听端口（跨平台，失败就返回空字符串）。"""
    if IS_WIN:
        rc, out = run(['netstat', '-ano'], timeout=10)
        if rc == 0:
            for line in out.splitlines():
                if f':{port}' in line and 'LISTENING' in line.upper():
                    return line.strip()
        return ''
    for cmd in (['ss', '-ltnp'], ['netstat', '-ltnp'], ['lsof', '-nP', '-iTCP:%d' % port, '-sTCP:LISTEN']):
        if not which(cmd[0]):
            continue
        rc, out = run(cmd, timeout=10)
        if rc == 0:
            for line in out.splitlines():
                if f':{port}' in line or f':{port} ' in line:
                    return line.strip()
    return ''


def check_port(port):
    section(f'5. 端口 {port} 与本机服务')
    status, err = _tcp_probe('127.0.0.1', port)
    listener = _find_listener(port)

    if status == 'open':
        ok(f'端口 {port} 已被监听（本机）',
           listener or '（未能识别监听进程，不影响）')
    elif status == 'refused':
        fail(f'端口 {port} 没有服务在监听（本机连接被拒绝）',
             "这就是「外网连不上」最常见的原因：服务根本没在跑。\n"
             + (f"当前占用信息: {listener}" if listener else ''),
             'sudo systemctl restart browsemind && sudo systemctl status browsemind\n'
             '或前台启动看报错：python main.py\n'
             '日志：sudo journalctl -u browsemind -n 50 --no-pager')
    elif status == 'timeout':
        fail(f'端口 {port} 本机连接超时',
             '本机回环都超时，通常是本机防火墙（ufw/iptables）把 8000 也拦了。',
             'sudo ufw status\nsudo ufw allow 8000/tcp')
    else:
        fail(f'端口 {port} 探测失败', err,
             'sudo ufw status\nsudo systemctl status browsemind')

    # /health
    url = f'http://127.0.0.1:{port}/health'
    t0 = time.time()
    try:
        with urllib.request.urlopen(url, timeout=6) as resp:
            body = resp.read().decode('utf-8', 'replace')
            code = resp.getcode()
        dt = (time.time() - t0) * 1000
        if code == 200:
            ok('本机 /health 健康检查通过', f"HTTP {code}（{dt:.0f} ms）\n响应: {body[:200]}")
        else:
            warn(f'本机 /health 返回 HTTP {code}', f"响应: {body[:200]}",
                 'sudo journalctl -u browsemind -n 50 --no-pager')
    except urllib.error.HTTPError as e:
        body = ''
        try:
            body = e.read().decode('utf-8', 'replace')
        except Exception:
            pass
        if e.code == 403:
            fail('本机 /health 返回 403（被 HTTPS 中间件拦截）',
                 f"响应: {body[:200]}\n"
                 "注意：/health 在 AUTH_SKIP_PATHS 里，不可能是 401，多半是前置反代或 REQUIRE_HTTPS。",
                 '若直连 HTTP：把 .env 的 REQUIRE_HTTPS 设为 false\n'
                 '若走 Nginx：确认 proxy_set_header X-Forwarded-Proto $scheme;')
        else:
            fail(f'本机 /health 返回 HTTP {e.code}', f"响应: {body[:200]}",
                 'sudo journalctl -u browsemind -n 50 --no-pager')
    except Exception as e:  # noqa: BLE001
        if status == 'open':
            fail('本机 /health 请求失败（端口有监听但不是 BrowseMind）',
                 f"{type(e).__name__}: {e}\n"
                 f"端口 {port} 被别的程序占用了。",
                 f"查占用：sudo lsof -nP -iTCP:{port} -sTCP:LISTEN\n"
                 f"换端口启动：PORT=8001 python -m uvicorn main:app --host 0.0.0.0 --port 8001")
        else:
            info('本机 /health 无法连接', '端口没有服务，先把服务跑起来再测。')


# ==================== 6. systemd ====================

def check_systemd():
    section('6. systemd 服务（仅 Linux）')
    if IS_WIN:
        skip('systemd 检查', '当前是 Windows，不适用')
        return
    if not which('systemctl'):
        skip('systemd 检查', '未找到 systemctl（可能是容器或非 systemd 发行版）')
        return

    rc, out = run(['systemctl', 'list-unit-files'], timeout=15)
    if rc != 0:
        skip('systemd 检查', f"无法列出 unit（可能需要 sudo）: {out.strip()[:120]}")
        return
    if 'browsemind.service' not in out:
        warn('未安装 browsemind.service（不会开机自启、崩溃不重启）',
             "后果：服务器重启后服务不会自动起来 —— 这很可能就是你现在连不上的原因。",
             'bash install_service.sh\n'
             '（或手动：见 OPERATIONS.md「设置 systemd 开机自启」）')
        return

    ok('browsemind.service 已安装')

    rc, out = run(['systemctl', 'is-enabled', 'browsemind'], timeout=10)
    enabled = out.strip()
    if enabled == 'enabled':
        ok('开机自启', 'enabled')
    else:
        warn('未设置开机自启', f"is-enabled: {enabled or '(未知)'}",
             'sudo systemctl enable browsemind')

    rc, out = run(['systemctl', 'is-active', 'browsemind'], timeout=10)
    active = out.strip()
    if active == 'active':
        ok('服务运行状态', 'active (running)')
    else:
        fail(f'服务未在运行（is-active: {active}）',
             '常见原因：.env 缺失、依赖没装、端口被占、数据库无写权限。',
             'sudo systemctl restart browsemind\n'
             'sudo systemctl status browsemind --no-pager -l\n'
             'sudo journalctl -u browsemind -n 50 --no-pager')

    # Restart 策略
    rc, out = run(['systemctl', 'show', 'browsemind', '-p', 'Restart'], timeout=10)
    if rc == 0 and 'always' in out:
        ok('崩溃自动重启', out.strip())
    elif rc == 0:
        warn('崩溃不会自动重启', out.strip(),
             '把 browsemind.service 的 Restart 改为 always，然后 daemon-reload + restart')


# ==================== 7. 磁盘 ====================

def check_disk():
    section('7. 磁盘空间')
    try:
        u = shutil.disk_usage(BACKEND_DIR)
    except Exception as e:  # noqa: BLE001
        warn('无法读取磁盘信息', str(e))
        return
    free_gb = u.free / 1024 ** 3
    total_gb = u.total / 1024 ** 3
    used_pct = u.used / u.total * 100 if u.total else 0
    detail = f"可用 {free_gb:.2f} GB / 总 {total_gb:.1f} GB（已用 {used_pct:.0f}%）"
    if free_gb < 0.5:
        fail('磁盘空间严重不足', detail,
             '清理旧备份与日志：bash backup_db.sh --prune\n'
             'sudo journalctl --vacuum-size=200M')
    elif free_gb < 2:
        warn('磁盘空间偏紧', detail,
             'bash backup_db.sh --prune\nsudo journalctl --vacuum-size=500M')
    else:
        ok('磁盘空间', detail)


# ==================== 8. 冒烟测试 ====================

def check_smoke():
    section('8. 冒烟测试（import main）')
    rc, out = run([sys.executable, '-c',
                   'import main; print("import main OK, app =", type(main.app).__name__)'],
                  timeout=90)
    if rc == 0:
        ok('应用可正常导入', out.strip()[:300])
    else:
        fail('import main 失败（服务必然启动不了）',
             (out or '').strip()[-1200:],
             '按上面的报错修；通常是依赖缺失或 .env 语法问题\n'
             'python -m pip install -r requirements.txt')


# ==================== 9. 远程诊断 ====================

def check_remote(host, port):
    section(f'9. 远程连通性诊断 → {host}:{port}')
    print(f"      {C.DIM}目标：从当前这台机器去连服务器，判断「外网连不上」到底卡在哪一层。{C.NC}")

    # 先看主机是否活着（SSH 22）
    s22, e22 = _tcp_probe(host, 22, timeout=5)
    if s22 == 'open':
        ok(f'主机 {host} 在线（22 端口可连）', '说明服务器开机了、网络通、SSH 正常')
    elif s22 == 'timeout':
        warn(f'主机 {host} 的 22 端口超时',
             '服务器可能已关机/重启中，或你的网络/安全组只放行了部分端口。',
             '登录云控制台确认实例状态与安全组规则')
    else:
        warn(f'主机 {host} 的 22 端口不可达', f"{s22}: {e22}",
             '登录云控制台确认实例状态与安全组规则')

    status, err = _tcp_probe(host, port, timeout=8)
    if status == 'open':
        ok(f'{host}:{port} TCP 可连接', '网络层没问题，接着看 HTTP 层')
    elif status == 'timeout':
        fail(f'{host}:{port} TCP 连接超时（包被丢弃）',
             "这是「连接不上」最典型的形态：包发出去没有任何回应。\n"
             "两种可能，按顺序排查：\n"
             "  1) 云厂商安全组没放行 8000（最常见！云服务器默认只开 22/80/443）\n"
             "  2) 服务器本机防火墙 ufw/iptables 拦了 8000\n"
             "  3) 服务只监听了 127.0.0.1（但那样通常是 refused 而不是 timeout）\n"
             "注意：服务没启动一般表现为「连接被拒绝」，不是超时。",
             f"① 云控制台 → 安全组 → 入站规则 → 添加 TCP:{port} 允许 0.0.0.0/0\n"
             f"② 登录服务器：sudo ufw status && sudo ufw allow {port}/tcp\n"
             f"③ 登录服务器跑本脚本：python doctor.py（看服务是否在监听 0.0.0.0:{port}）")
    elif status == 'refused':
        fail(f'{host}:{port} 连接被拒绝（端口可达但没人监听）',
             "网络与安全组都是通的（能收到 RST），问题在服务本身：没启动，或只绑了 127.0.0.1。",
             f"登录服务器：python doctor.py\n"
             f"sudo systemctl restart browsemind\n"
             f"确认绑定 0.0.0.0：sudo ss -ltnp | grep {port}")
    else:
        fail(f'{host}:{port} 连接异常', f"{status}: {err}",
             '检查本机网络、DNS 与代理设置')

    if status != 'open':
        info('跳过 HTTP 层检查', 'TCP 都没通，HTTP 不用测了')
        return

    # HTTP 层
    for path in ('/health', '/'):
        url = f'http://{host}:{port}{path}'
        try:
            with urllib.request.urlopen(url, timeout=8) as resp:
                body = resp.read().decode('utf-8', 'replace')
                ok(f'远程 {path} 返回 HTTP {resp.getcode()}', body[:200])
        except urllib.error.HTTPError as e:
            body = ''
            try:
                body = e.read().decode('utf-8', 'replace')
            except Exception:
                pass
            if e.code == 403:
                fail(f'远程 {path} 返回 403',
                     f"响应: {body[:200]}\n"
                     "大概率是 REQUIRE_HTTPS=true 拦截了明文 HTTP。",
                     '把 .env 的 REQUIRE_HTTPS 改为 false（自用 HTTP 场景）\n'
                     '或走 Nginx + HTTPS，并透传 X-Forwarded-Proto')
            elif e.code == 401:
                fail(f'远程 {path} 返回 401（缺 X-Auth-Token）',
                     f"响应: {body[:200]}\n"
                     f"注意：{path} 属于免认证路径，返回 401 说明前面还有一层反代/网关在鉴权。",
                     '检查 Nginx 是否多加了 auth 指令；确认没有多余的 proxy 认证')
            else:
                warn(f'远程 {path} 返回 HTTP {e.code}', body[:200])
        except Exception as e:  # noqa: BLE001
            warn(f'远程 {path} 请求失败', f"{type(e).__name__}: {e}")


# ==================== 汇总 ====================

def summary():
    fails = [t for lv, t in RESULTS if lv == 'FAIL']
    warns = [t for lv, t in RESULTS if lv == 'WARN']
    print()
    print('=' * 62)
    if fails:
        print(f"{C.FAIL}❌ 发现 {len(fails)} 个必须修的问题：{C.NC}")
        for i, t in enumerate(fails, 1):
            print(f"   {i}. {t}")
        if warns:
            print(f"{C.WARN}另有 {len(warns)} 个警告（建议顺手处理）：{C.NC}")
            for t in warns:
                print(f"   - {t}")
        print()
        print('处理顺序建议：先解决上面 FAIL 的第 1 项，再重跑 python doctor.py')
    elif warns:
        print(f"{C.WARN}⚠️  没有致命问题，但有 {len(warns)} 个警告：{C.NC}")
        for t in warns:
            print(f"   - {t}")
    else:
        print(f"{C.OK}✅ 全部检查通过，后端状态良好。{C.NC}")
    print('=' * 62)
    return 1 if fails else 0


def main():
    ap = argparse.ArgumentParser(description='BrowseMind 后端一键健康自检')
    ap.add_argument('--port', type=int, default=int(os.environ.get('PORT') or 8000),
                    help='服务端口（默认 8000）')
    ap.add_argument('--remote', metavar='HOST',
                    help='额外诊断：从本机连接该服务器，判断外网连不上的原因')
    ap.add_argument('--smoke', action='store_true',
                    help='额外执行 import main 冒烟测试（较慢）')
    ap.add_argument('--no-systemd', action='store_true', help='跳过 systemd 检查')
    args = ap.parse_args()

    print('=' * 62)
    print('🩺 BrowseMind 后端健康自检 (doctor)')
    print(f"   时间: {time.strftime('%Y-%m-%d %H:%M:%S')}   目录: {BACKEND_DIR}")
    print('=' * 62)

    check_runtime()
    check_config()
    check_dependencies()
    check_database()
    check_port(args.port)
    if not args.no_systemd:
        check_systemd()
    check_disk()
    if args.smoke:
        check_smoke()
    if args.remote:
        check_remote(args.remote, args.port)

    code = summary()
    print()
    print(f"{C.DIM}常用命令：{C.NC}")
    print('  看日志      sudo journalctl -u browsemind -f')
    print('  重启服务    sudo systemctl restart browsemind')
    print('  备份数据库  bash backup_db.sh')
    print('  完整手册    backend/OPERATIONS.md')
    sys.exit(code)


if __name__ == '__main__':
    main()
