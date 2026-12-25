"""
BrowseMind 后端 - 运行时配置、日志与安全策略

集中管理：
- 统一 logger（替代散落的 print，避免泄露 token 等敏感信息）
- 运行环境 / HTTPS 强制 / CORS 白名单策略
- 启动配置校验
"""

import logging
import os
import re
import sys

# ==================== 日志 ====================

LOG_LEVEL = (os.getenv('LOG_LEVEL') or 'INFO').strip().upper()

logger = logging.getLogger('browsemind')

if not logger.handlers:
    _handler = logging.StreamHandler(sys.stdout)
    _handler.setFormatter(logging.Formatter(
        '%(asctime)s [%(levelname)s] %(name)s: %(message)s',
        datefmt='%Y-%m-%d %H:%M:%S'
    ))
    logger.addHandler(_handler)

logger.setLevel(getattr(logging, LOG_LEVEL, logging.INFO))
logger.propagate = False


def mask_token(token) -> str:
    """掩码 token，用于日志输出，绝不打印完整 token。

    只保留前 4 个字符用于排查问题，其余全部替换为 *。
    """
    if not token:
        return '<empty>'
    t = str(token)
    if len(t) <= 4:
        return '*' * len(t)
    return f"{t[:4]}****(len={len(t)})"


def mask_user_id(user_id) -> str:
    """掩码 user_id（user_id 是客户端可读标识，日志中降采样展示）"""
    if not user_id:
        return '<empty>'
    t = str(user_id)
    if len(t) <= 6:
        return t[:2] + '***'
    return f"{t[:3]}***{t[-2:]}"


# ==================== 环境 ====================

def _env_bool(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None or raw.strip() == '':
        return default
    return raw.strip().lower() in ('1', 'true', 'yes', 'on')


def _env_list(name: str):
    raw = os.getenv(name) or ''
    return [p.strip() for p in raw.split(',') if p.strip()]


ENV = (os.getenv('ENV') or os.getenv('APP_ENV') or 'development').strip().lower()
IS_PRODUCTION = ENV in ('production', 'prod', 'release')

# 生产环境默认强制 HTTPS；可用 REQUIRE_HTTPS 显式覆盖
REQUIRE_HTTPS = _env_bool('REQUIRE_HTTPS', default=IS_PRODUCTION)

# 读接口是否也强制要求 token。
# 开发环境默认 false（向后兼容匿名只读）；生产环境默认 true，避免仅凭
# 可猜测的 user_id 读取/导出数据。可用 REQUIRE_TOKEN_FOR_READ 显式覆盖。
REQUIRE_TOKEN_FOR_READ = _env_bool('REQUIRE_TOKEN_FOR_READ', default=IS_PRODUCTION)

# 首次接入密钥：扩展用它向 /api/auth/token 换取本机访问令牌。
# 只允许管理员在服务端 .env 配置，绝不能通过接口下发或写入日志。
AUTH_BOOTSTRAP_TOKEN = (os.getenv('AUTH_BOOTSTRAP_TOKEN') or '').strip()

# 数据保留天数（与前端 dataRetentionDays 默认值对齐）
DATA_RETENTION_DAYS = int(os.environ.get('DATA_RETENTION_DAYS', '30') or '30')

# Chrome 扩展 ID 格式：32 位小写 a-p
_EXT_ID_RE = re.compile(r'^[a-p]{32}$')

# 本地开发源（仅开发模式使用）
LOCAL_ORIGIN_PATTERN = r"http://localhost:\d+|http://127\.0\.0\.1:\d+"


def parse_extension_ids(raw: str):
    """解析 ALLOWED_EXTENSION_IDS 环境变量。

    支持逗号分隔的纯 ID 或完整的 chrome-extension://<id> 形式。
    非法 ID 会被丢弃并记录警告（防止配置写错导致整条策略失效）。
    """
    ids = []
    for part in (raw or '').split(','):
        p = part.strip()
        if not p:
            continue
        if p.startswith('chrome-extension://'):
            p = p[len('chrome-extension://'):]
        if _EXT_ID_RE.match(p):
            if p not in ids:
                ids.append(p)
        else:
            logger.warning("ALLOWED_EXTENSION_IDS 含非法扩展 ID，已忽略: %r", part.strip()[:80])
    return ids


def build_cors_config():
    """根据环境变量构造 CORS 策略。

    规则：
    - 配置了 ALLOWED_EXTENSION_IDS：只放行白名单内的扩展源（生产/开发都一样严格）
    - 未配置：
        - 开发环境：保留宽松模式（任意 chrome-extension:// + 本地开发源）
        - 生产环境：拒绝所有扩展源，仅放行 ALLOWED_ORIGINS 显式列出的源
    - ALLOWED_ORIGINS：额外允许的完整源（如自建官网 https://browsemind.app）

    返回 dict：allow_origins / allow_origin_regex / extension_ids
    """
    ids = parse_extension_ids(os.getenv('ALLOWED_EXTENSION_IDS', ''))
    extra_origins = _env_list('ALLOWED_ORIGINS')

    patterns = []
    if ids:
        patterns.append(r"^chrome-extension://(" + "|".join(re.escape(i) for i in ids) + r")$")
        if not IS_PRODUCTION:
            patterns.append(LOCAL_ORIGIN_PATTERN)
    else:
        if not IS_PRODUCTION:
            patterns.append(r"chrome-extension://.*")
            patterns.append(LOCAL_ORIGIN_PATTERN)

    regex = "|".join(patterns) if patterns else None
    return {
        'allow_origins': extra_origins,
        'allow_origin_regex': regex,
        'extension_ids': ids,
    }


# ==================== 启动配置校验 ====================

def validate_config():
    """启动时校验关键配置，返回警告列表（不阻断启动，避免开发环境无法启动）。

    缺失项只记录清晰的 WARNING，不静默失败。
    """
    warnings = []

    if not os.getenv('AI_API_KEY'):
        warnings.append(
            "AI_API_KEY 未配置：/api/ai-analysis 与定时周报/月报将不可用（返回 500），"
            "请在 .env 或环境变量中设置 AI_API_KEY"
        )

    bootstrap = (os.getenv('AUTH_BOOTSTRAP_TOKEN') or '').strip()
    if not bootstrap:
        warnings.append(
            "AUTH_BOOTSTRAP_TOKEN 未配置：扩展无法领取访问令牌（/api/auth/token 不可用）；"
            "请在 .env 设置至少 32 字符的随机密钥"
        )
    elif len(bootstrap) < 32:
        warnings.append(
            "AUTH_BOOTSTRAP_TOKEN 过短（建议至少 32 字符）：请用 secrets.token_urlsafe(32) 重新生成"
        )

    # AI 服务固定为 DeepSeek，AI_PROVIDER 不再支持其他值（保留读取仅为给出迁移提示）
    provider = (os.getenv('AI_PROVIDER') or 'deepseek').strip().lower()
    if provider != 'deepseek':
        warnings.append(
            f"AI_PROVIDER={provider!r} 已不再支持：AI 服务固定使用 DeepSeek，"
            "请从 .env 删除 AI_PROVIDER"
        )

    model = (os.getenv('AI_MODEL') or '').strip()
    if model:
        if model in ('deepseek-chat', 'deepseek-reasoner'):
            warnings.append(
                f"AI_MODEL={model!r} 已于 2026-07-24 停用，请改为 deepseek-flash"
                "（非思考）或 deepseek-v4-pro（更强，支持思考模式）"
            )
        elif model == 'deepseek-v4-flash':
            warnings.append(
                "AI_MODEL='deepseek-v4-flash' 是旧的临时兼容别名，"
                "请改用官方当前模型 ID deepseek-flash"
            )
        elif model not in ('deepseek-flash', 'deepseek-v4-pro'):
            warnings.append(
                f"AI_MODEL={model!r} 不是 DeepSeek 当前有效模型名"
                "（可用：deepseek-flash / deepseek-v4-pro），调用将失败并回退到规则分析"
            )

    if IS_PRODUCTION:
        if not _env_bool('REQUIRE_HTTPS', default=True):
            warnings.append("生产环境 REQUIRE_HTTPS=false：用户数据将以明文 HTTP 传输，强烈建议开启")
        if not _env_bool('REQUIRE_TOKEN_FOR_READ', default=True):
            warnings.append(
                "生产环境 REQUIRE_TOKEN_FOR_READ=false：仅凭 user_id 即可读取/导出他人数据，"
                "建议设为 true（需确认所有客户端都已携带 X-Auth-Token）"
            )
        if not parse_extension_ids(os.getenv('ALLOWED_EXTENSION_IDS', '')):
            warnings.append(
                "生产环境未配置 ALLOWED_EXTENSION_IDS：所有 Chrome 扩展源将被 CORS 拒绝，"
                "请设置自己的扩展 ID 白名单（逗号分隔）"
            )
        if not extra_origins_configured():
            warnings.append("生产环境未配置 ALLOWED_ORIGINS：除扩展外的网页端将被 CORS 拒绝（如无需网页端可忽略）")

    for w in warnings:
        logger.warning("[配置校验] %s", w)

    if not warnings:
        logger.info("[配置校验] 关键配置检查通过（ENV=%s, REQUIRE_HTTPS=%s）", ENV, REQUIRE_HTTPS)

    return warnings


def extra_origins_configured() -> bool:
    return bool(_env_list('ALLOWED_ORIGINS'))
