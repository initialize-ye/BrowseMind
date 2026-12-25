"""
BrowseMind 后端服务 - 数据库模型
"""

import json

from sqlalchemy import create_engine, Column, Integer, String, Float, DateTime, Text, Index, text
from sqlalchemy.ext.declarative import declarative_base
from sqlalchemy.orm import sessionmaker
from datetime import datetime

from config import logger


def local_now():
    """返回当前本地时间（朴素 datetime）。

    全后端统一使用本地朴素时间作为时间基准：浏览记录的 visit_time 由
    datetime.fromtimestamp() 写入（本地时间），date 字段由前端按本地日期
    生成，查询也用本地时间比较。所有创建/更新时间都必须走这里，避免再出现
    utcnow()（UTC）与 now()/fromtimestamp()（本地）混用导致的 8 小时偏差。
    """
    return datetime.now()


Base = declarative_base()


class BrowsingRecord(Base):
    """浏览记录模型"""
    __tablename__ = 'browsing_records'
    __table_args__ = (
        Index('ix_browsing_records_user_time', 'user_id', 'visit_time'),
        Index('ix_browsing_records_user_date', 'user_id', 'date'),
        Index('ix_browsing_records_user_url_time', 'user_id', 'url', 'visit_time', unique=True),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String(100), nullable=False, index=True)  # 用户标识
    url = Column(Text, nullable=False)
    title = Column(Text)
    domain = Column(String(255), index=True)
    category = Column(String(50), index=True)
    visit_time = Column(DateTime, nullable=False, index=True)
    duration = Column(Integer, default=0)  # 停留时间（秒）
    date = Column(String(10), index=True)  # YYYY-MM-DD
    created_at = Column(DateTime, default=local_now)

    def to_dict(self):
        """转换为字典"""
        return {
            'id': self.id,
            'user_id': self.user_id,
            'url': self.url,
            'title': self.title,
            'domain': self.domain,
            'category': self.category,
            'visit_time': self.visit_time.isoformat() if self.visit_time else None,
            'duration': self.duration,
            'date': self.date,
            'created_at': self.created_at.isoformat() if self.created_at else None
        }


class AnalysisReport(Base):
    """分析报告模型"""
    __tablename__ = 'analysis_reports'
    __table_args__ = (
        # 定时报告去重查询（user_id + report_type + report_date）与历史报告列表查询
        Index('ix_reports_user_type_date', 'user_id', 'report_type', 'report_date'),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String(100), nullable=False, index=True)
    report_date = Column(String(10), nullable=False, index=True)  # YYYY-MM-DD
    report_type = Column(String(50), default='daily')  # daily, weekly, monthly

    # 统计数据
    total_visits = Column(Integer, default=0)
    total_duration = Column(Integer, default=0)  # 秒
    unique_domains = Column(Integer, default=0)

    # 分类统计（JSON格式存储）
    category_stats = Column(Text)  # JSON string

    # AI分析结果
    ai_summary = Column(Text)  # AI生成的总结
    ai_issues = Column(Text)  # AI识别的问题
    ai_suggestions = Column(Text)  # AI建议

    # 热门网站（JSON格式存储）
    top_domains = Column(Text)  # JSON string

    created_at = Column(DateTime, default=local_now)

    def to_dict(self):
        """转换为字典"""
        return {
            'id': self.id,
            'user_id': self.user_id,
            'report_date': self.report_date,
            'report_type': self.report_type,
            'total_visits': self.total_visits,
            'total_duration': self.total_duration,
            'unique_domains': self.unique_domains,
            'category_stats': json.loads(self.category_stats) if self.category_stats else {},
            'ai_summary': self.ai_summary,
            'ai_issues': self.ai_issues,
            'ai_suggestions': self.ai_suggestions,
            'top_domains': json.loads(self.top_domains) if self.top_domains else [],
            'created_at': self.created_at.isoformat() if self.created_at else None
        }


class UserGoal(Base):
    """用户目标模型"""
    __tablename__ = 'user_goals'
    __table_args__ = (
        Index('ix_user_goals_user_date_active', 'user_id', 'date', 'is_active'),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String(100), nullable=False, index=True)
    goal_type = Column(String(50), nullable=False)  # daily_learning, daily_entertainment, etc.
    category = Column(String(50))  # 关联的分类（learning, entertainment等）
    target_duration = Column(Integer, nullable=False)  # 目标时长（秒）
    current_progress = Column(Integer, default=0)  # 当前进度（秒）
    date = Column(String(10), nullable=False, index=True)  # YYYY-MM-DD
    is_active = Column(Integer, default=1)  # 是否激活（1=是，0=否）
    notified = Column(Integer, default=0)  # 是否已通知（1=是，0=否）
    created_at = Column(DateTime, default=local_now)
    updated_at = Column(DateTime, default=local_now, onupdate=local_now)

    def to_dict(self):
        """转换为字典"""
        return {
            'id': self.id,
            'user_id': self.user_id,
            'goal_type': self.goal_type,
            'category': self.category,
            'target_duration': self.target_duration,
            'current_progress': self.current_progress,
            'date': self.date,
            'is_active': self.is_active,
            'notified': self.notified,
            'progress_percentage': round((self.current_progress / self.target_duration * 100), 1) if self.target_duration > 0 else 0,
            'created_at': self.created_at.isoformat() if self.created_at else None,
            'updated_at': self.updated_at.isoformat() if self.updated_at else None
        }


class UserToken(Base):
    """用户认证 Token

    token 来源：
    - source='server'：由 /api/auth/token 校验接入密钥后签发（高熵）
    - source='client'：旧版本留下的已绑定 token（仅作历史兼容，不再新增）

    revoked=1 表示该 token 已被吊销，认证中间件会直接拒绝。
    """
    __tablename__ = 'user_tokens'
    __table_args__ = (
        Index('ix_user_tokens_user_revoked', 'user_id', 'revoked'),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    token = Column(String(64), unique=True, nullable=False, index=True)
    user_id = Column(String(100), nullable=False, index=True)
    # token 来源：server=服务端签发，client=历史遗留的客户端自报 token
    source = Column(String(16), nullable=False, default='client', server_default='client')
    # 是否已吊销（0=有效，1=已吊销）
    revoked = Column(Integer, nullable=False, default=0, server_default='0')
    created_at = Column(DateTime, default=local_now)
    last_used_at = Column(DateTime, default=local_now)

    @property
    def is_active(self) -> bool:
        return not self.revoked


class UserSettings(Base):
    """用户设置（云端同步）"""
    __tablename__ = 'user_settings'

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String(100), unique=True, nullable=False, index=True)
    settings_json = Column(Text, nullable=False, default='{}')
    updated_at = Column(DateTime, default=local_now, onupdate=local_now)


class UserClassificationRule(Base):
    """用户分类规则（云端同步）"""
    __tablename__ = 'user_classification_rules'

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String(100), unique=True, nullable=False, index=True)
    rules_json = Column(Text, nullable=False, default='{}')
    updated_at = Column(DateTime, default=local_now, onupdate=local_now)


class UserRule(Base):
    """用户规则引擎规则（云端同步）"""
    __tablename__ = 'user_rules'

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String(100), unique=True, nullable=False, index=True)
    rules_json = Column(Text, nullable=False, default='[]')
    updated_at = Column(DateTime, default=local_now, onupdate=local_now)


class LeaderboardEntry(Base):
    """排行榜条目（匿名，opt-in）"""
    __tablename__ = 'leaderboard_entries'
    __table_args__ = (
        Index('ix_leaderboard_user_week', 'user_id', 'week_start', unique=True),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String(100), nullable=False, index=True)
    display_name = Column(String(50), default='匿名用户')
    week_start = Column(String(10), nullable=False, index=True)  # YYYY-MM-DD (Monday)
    learning_duration = Column(Integer, default=0)  # 学习时长（秒）
    focus_duration = Column(Integer, default=0)  # 专注时长（秒）
    focus_sessions = Column(Integer, default=0)  # 专注次数
    total_duration = Column(Integer, default=0)  # 总浏览时长（秒）
    created_at = Column(DateTime, default=local_now)
    updated_at = Column(DateTime, default=local_now, onupdate=local_now)

    def to_dict(self):
        return {
            'id': self.id,
            'display_name': self.display_name,
            'week_start': self.week_start,
            'learning_duration': self.learning_duration,
            'focus_duration': self.focus_duration,
            'focus_sessions': self.focus_sessions,
            'total_duration': self.total_duration,
            'updated_at': self.updated_at.isoformat() if self.updated_at else None
        }


# 数据库引擎和会话
DATABASE_URL = "sqlite:///./browsemind.db"
engine = create_engine(DATABASE_URL, connect_args={"check_same_thread": False})
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


def init_db():
    """初始化数据库"""
    Base.metadata.create_all(bind=engine)

    # 增量迁移：为已有表补上新增列（create_all 不会 ALTER）
    # 每个 (表, 列, 列定义) 独立尝试，重复执行是安全的
    migrations = [
        ('analysis_reports', 'top_domains', 'TEXT'),
        ('user_tokens', 'source', "VARCHAR(16) NOT NULL DEFAULT 'client'"),
        ('user_tokens', 'revoked', 'INTEGER NOT NULL DEFAULT 0'),
    ]
    with engine.connect() as conn:
        for table, column, ddl in migrations:
            try:
                conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {column} {ddl}"))
                conn.commit()
                logger.info("迁移：已添加 %s.%s 列", table, column)
            except Exception as e:
                conn.rollback()
                if "duplicate column" not in str(e).lower() and "already exists" not in str(e).lower():
                    logger.warning("迁移警告 (%s.%s): %s", table, column, e)

        # 增量迁移：为已有库补建新索引（create_all 不会给已存在的表加索引）
        indexes = [
            ('ix_reports_user_type_date', 'analysis_reports', 'user_id, report_type, report_date'),
            ('ix_user_tokens_user_revoked', 'user_tokens', 'user_id, revoked'),
        ]
        for name, table, cols in indexes:
            try:
                conn.execute(text(f"CREATE INDEX IF NOT EXISTS {name} ON {table} ({cols})"))
                conn.commit()
            except Exception as e:
                conn.rollback()
                logger.warning("索引迁移警告 (%s): %s", name, e)

        # 旧库去重并把 (user_id, url, visit_time) 升级为唯一索引：
        # 防止同一用户重复上传或遗留数据再次产生同一访问的副本。
        try:
            merged = conn.execute(text("""
                UPDATE browsing_records
                SET duration = (
                    SELECT MAX(b2.duration) FROM browsing_records b2
                    WHERE b2.user_id = browsing_records.user_id
                      AND b2.url = browsing_records.url
                      AND b2.visit_time = browsing_records.visit_time
                )
                WHERE id IN (
                    SELECT MIN(id) FROM browsing_records
                    GROUP BY user_id, url, visit_time
                    HAVING COUNT(*) > 1
                )
            """))
            if merged.rowcount and merged.rowcount > 0:
                logger.info("迁移：合并 %s 组重复记录的停留时长", merged.rowcount)
            removed = conn.execute(text("""
                DELETE FROM browsing_records
                WHERE id NOT IN (
                    SELECT MIN(id) FROM browsing_records
                    GROUP BY user_id, url, visit_time
                )
            """))
            if removed.rowcount and removed.rowcount > 0:
                logger.info("迁移：清理 %s 条重复浏览记录", removed.rowcount)
            index_rows = conn.exec_driver_sql("PRAGMA index_list('browsing_records')").fetchall()
            idx = next((r for r in index_rows if len(r) > 2 and r[1] == 'ix_browsing_records_user_url_time'), None)
            if idx is None or idx[2] != 1:
                conn.execute(text("DROP INDEX IF EXISTS ix_browsing_records_user_url_time"))
                conn.execute(text(
                    "CREATE UNIQUE INDEX ix_browsing_records_user_url_time "
                    "ON browsing_records (user_id, url, visit_time)"
                ))
            conn.commit()
        except Exception as e:
            conn.rollback()
            logger.warning("唯一索引迁移警告: %s", e)

    logger.info("数据库初始化完成")


def get_db():
    """获取数据库会话"""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
