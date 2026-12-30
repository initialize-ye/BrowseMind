// BrowseMind 数据处理模块 - 清洗、分类、统计

// 日期工具（本地时间，不能用 toISOString 因为它返回 UTC）
export function _toLocalDate(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ==================== 关键词匹配（带词边界） ====================
// 旧实现用 text.includes(keyword)，'ai' 会命中 "daily"/"email"、'tv' 会命中
// "activity"，造成大量误分类。改为要求关键词两侧不是 ASCII 字母或数字
// （中文、标点、空格均可作为边界）。
const _keywordRegexCache = new Map();

function _keywordRegex(keyword) {
  const kw = String(keyword == null ? '' : keyword).toLowerCase();
  if (!kw) return null;
  let re = _keywordRegexCache.get(kw);
  if (!re) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i');
    _keywordRegexCache.set(kw, re);
  }
  return re;
}

/**
 * 判断文本是否命中关键词（要求词边界）。
 * @param {string} text
 * @param {string} keyword
 * @returns {boolean}
 */
export function matchesKeyword(text, keyword) {
  const re = _keywordRegex(keyword);
  if (!re) return false;
  return re.test(String(text == null ? '' : text).toLowerCase());
}

// browsingData 的「读-改-写」跨上下文互斥锁。
// 扩展页面与 service worker 同属一个 chrome-extension:// origin，Web Locks
// 可以串行化它们的写入；环境不支持时回退到模块内 Promise 队列。
let _browsingDataLockFallback = Promise.resolve();
export function withBrowsingDataLock(fn) {
  if (typeof navigator !== 'undefined' && navigator.locks && typeof navigator.locks.request === 'function') {
    return navigator.locks.request('browsemind:browsingData', { mode: 'exclusive' }, () => fn());
  }
  const previous = _browsingDataLockFallback;
  let release;
  _browsingDataLockFallback = new Promise(resolve => { release = resolve; });
  return previous.then(() => fn()).finally(() => release());
}

/**
 * 把一段跨本地午夜的停留时间切成多条记录（纯函数）。
 * 每段 duration 之和严格等于传入的秒数（余数补到最后一段）。
 * @param {number} startTime 起始时间戳（毫秒）
 * @param {number} durationSeconds 停留秒数
 * @returns {Array<{visitTime:number, duration:number, date:string}>}
 */
export function splitSpanByLocalMidnight(startTime, durationSeconds) {
  const start = Number(startTime);
  const total = Math.max(0, Math.floor(Number(durationSeconds) || 0));
  if (!Number.isFinite(start) || start <= 0) return [];
  if (total === 0) return [{ visitTime: start, duration: 0, date: _toLocalDate(start) }];

  const end = start + total * 1000;
  const segments = [];
  let cursor = start;
  let guard = 0;
  while (cursor < end && guard++ < 400) {
    const d = new Date(cursor);
    const nextMidnight = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime();
    const segEnd = Math.min(end, nextMidnight);
    segments.push({
      visitTime: cursor,
      duration: Math.max(0, Math.floor((segEnd - cursor) / 1000)),
      date: _toLocalDate(cursor)
    });
    if (segEnd <= cursor) break;
    cursor = segEnd;
  }
  if (!segments.length) return [];
  const allocated = segments.reduce((sum, seg) => sum + seg.duration, 0);
  segments[segments.length - 1].duration += total - allocated;
  return segments;
}

/**
 * 判断一个标签页 URL 是否属于「可统计的用户浏览页面」。
 * 扩展自身页面（popup/dashboard/focus/blocked）、浏览器内部页面都不可统计。
 * @param {string} url
 * @returns {boolean}
 */
export function isTrackableTabUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (url.startsWith('chrome-extension://')) return false;
  if (url.startsWith('chrome://')) return false;
  if (url.startsWith('devtools://')) return false;
  if (url.startsWith('edge://')) return false;
  if (url.startsWith('view-source:')) return false;
  if (url.startsWith('about:')) return false;
  try {
    const protocol = new URL(url).protocol;
    return protocol === 'http:' || protocol === 'https:' || protocol === 'file:';
  } catch {
    return false;
  }
}

/**
 * 数据清洗：提取域名、去重、分组
 */
export function analysisWindow(records, days, now = Date.now()) {
  const end = new Date(now);
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - Math.max(1, Math.trunc(days) || 7) + 1);
  return records.filter(r => r.visitTime >= start.getTime() && r.visitTime <= end.getTime());
}

export class DataProcessor {
  constructor(rawData) {
    this.rawData = rawData;
    this.processedData = [];
  }

  // 提取域名
  extractDomain(url) {
    try {
      const urlObj = new URL(url);
      return WebsiteClassifier.normalizeDomain(urlObj.hostname);
    } catch {
      return null;
    }
  }

  // 清洗数据
  clean() {
    const MAX_SESSION_SECONDS = 24 * 60 * 60; // 单次访问最长 24 小时
    this.processedData = this.rawData
      .filter(record => record.url && !record.url.startsWith('chrome://'))
      .map(record => ({
        ...record,
        domain: this.extractDomain(record.url),
        category: null // 稍后分类
      }))
      .filter(record => record.domain)
      .filter(record => !record.duration || record.duration <= MAX_SESSION_SECONDS); // 过滤异常时长

    return this;
  }

  // 按天分组
  groupByDay() {
    const grouped = {};

    this.processedData.forEach(record => {
      const date = record.date;
      if (!grouped[date]) {
        grouped[date] = [];
      }
      grouped[date].push(record);
    });

    return grouped;
  }

  // 按域名分组并统计
  groupByDomain() {
    const domainStats = {};

    this.processedData.forEach(record => {
      const domain = record.domain;
      if (!domainStats[domain]) {
        domainStats[domain] = {
          domain,
          visits: 0,
          totalDuration: 0,
          titles: new Set()
        };
      }

      domainStats[domain].visits++;
      domainStats[domain].totalDuration += record.duration || 0;
      domainStats[domain].titles.add(record.title);
    });

    // 转换为数组并排序
    return Object.values(domainStats)
      .map(stat => ({
        ...stat,
        titles: Array.from(stat.titles),
        avgDuration: stat.totalDuration / stat.visits
      }))
      .sort((a, b) => b.totalDuration - a.totalDuration);
  }

  // 去重（相同域名在同一天只保留最长停留时间的记录）
  deduplicate() {
    const uniqueMap = new Map();

    this.processedData.forEach(record => {
      const key = `${record.domain}-${record.date}`;
      const existing = uniqueMap.get(key);

      if (!existing || record.duration > existing.duration) {
        uniqueMap.set(key, record);
      }
    });

    this.processedData = Array.from(uniqueMap.values());
    return this;
  }

  getData() {
    return this.processedData;
  }
}

/**
 * 网站分类器 - 基于规则的分类系统
 */
export class WebsiteClassifier {
  // 分类名称映射
  static CATEGORY_NAMES = { entertainment: '娱乐', social: '社交', learning: '学习', coding: '编程', tools: '工具', other: '其他' };
  static CATEGORIES = ['learning', 'coding', 'entertainment', 'social', 'tools', 'other'];
  // 黑洞类型标签
  static BLACKHOLE_TYPE_LABELS = { long_session: '长时间沉浸', high_frequency: '频繁访问', both: '沉浸 + 频繁' };
  // popup 用的简短版本
  static BLACKHOLE_TYPE_LABELS_SHORT = { long_session: '沉浸', high_frequency: '频繁', both: '沉浸+频繁' };

  // 分类 SVG 图标（16×16，currentColor 继承文字颜色，静态硬编码无用户输入，XSS 安全）
  static SVG = {
    learning: `<svg class="cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12.5V3a1 1 0 011-1h4.5L12 6.5V12.5"/><path d="M7.5 2v4.5H12"/><path d="M4.5 9h3"/><path d="M4.5 11.5h5"/></svg>`,
    coding: `<svg class="cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4L1.5 8L5 12"/><path d="M11 4l3.5 4-3.5 4"/><path d="M9.5 2.5L6.5 13.5"/></svg>`,
    entertainment: `<svg class="cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6"/><path d="M6.5 5.5l4 2.5-4 2.5V5.5z" fill="currentColor" stroke="none"/></svg>`,
    social: `<svg class="cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3h12v8H6L2 14V3z"/></svg>`,
    tools: `<svg class="cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2L2 6l3 3-1.5 4.5L8 10l4.5 1.5L14 7l-4-4"/><circle cx="11" cy="5" r="1" fill="currentColor" stroke="none"/></svg>`,
    other: `<svg class="cat-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="12" height="10" rx="1"/><path d="M5 4V2.5A1.5 1.5 0 016.5 1h3A1.5 1.5 0 0111 2.5V4"/><path d="M2 8h12"/></svg>`
  };

  // 通用 UI SVG 图标（currentColor 继承文字颜色）
  static UI_ICONS = {
    // 品牌标识（脑形）
    brain: `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a7 7 0 00-4.6 1.7A5.5 5.5 0 003 9a5.5 5.5 0 002.2 4.5A4.5 4.5 0 009.5 18h1a.5.5 0 00.5-.5V16a2 2 0 012-2h0a2 2 0 012 2v1.5a.5.5 0 00.5.5h1a4.5 4.5 0 004.3-4.5A5.5 5.5 0 0021 9a5.5 5.5 0 00-4.4-5.3A7 7 0 0012 2z"/><path d="M9 13v-1a3 3 0 016 0v1"/></svg>`,
    // 菜单（三条横线）
    menu: `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 7h16M4 12h16M4 17h16"/></svg>`,
    // 关闭（X）
    close: `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>`,
    // 太阳
    sun: `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/></svg>`,
    // 月亮
    moon: `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1111.21 3a7 7 0 009.79 9.79z"/></svg>`,
    // 跟随系统
    system: `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>`,
    // 成功（对勾圆）
    check: `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9 12l2 2 4-4"/></svg>`,
    // 错误（X圆）
    error: `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M15 9l-6 6M9 9l6 6"/></svg>`,
    // 警告（三角感叹号）
    warning: `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>`,
    // 庆祝（彩带）
    celebrate: `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M5.8 11.3L2 22l10.7-3.79"/><path d="M4 3h.01M22 8h.01M15 2h.01M22 20h.01M22 2l-2.24.75a2.9 2.9 0 00-1.96 1.96L17 7l2.24-.75a2.9 2.9 0 001.96-1.96L22 2z"/><path d="M11.38 8.87a2.9 2.9 0 00-1.96 1.96l-.75 2.24 2.24-.75a2.9 2.9 0 001.96-1.96l.75-2.24-2.24.75z"/></svg>`,
    // 信息（i圆）
    info: `<svg class="ui-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/></svg>`
  };

  static iconFor(category) {
    return WebsiteClassifier.SVG[category] || WebsiteClassifier.SVG.other;
  }

  // 路径级分类规则：域名 + 路径前缀 → 分类
  static PATH_RULES = [
    { domain: 'youtube.com', path: '/feed/subscriptions', category: 'social' },
    { domain: 'github.com', path: '/trending', category: 'learning' },
    { domain: 'github.com', path: '/explore', category: 'learning' },
    { domain: 'bilibili.com', path: '/cheese', category: 'learning' },
    { domain: 'bilibili.com', path: '/read', category: 'learning' },
    { domain: 'zhihu.com', path: '/courses', category: 'learning' },
    { domain: 'douyin.com', path: '/learning', category: 'learning' },
    { domain: 'google.com', path: '/scholar', category: 'learning' },
    { domain: 'google.com', path: '/maps', category: 'tools' },
    { domain: 'google.com', path: '/translate', category: 'tools' },
    { domain: 'notion.so', path: '/wiki', category: 'learning' },
  ];

  constructor(overrides = {}, feedback = {}) {
    // 同一主域可能同时设置了父级和子域规则，具体的子域优先。
    this.overrides = new Map();
    for (const [raw, category] of Object.entries(overrides || {})) {
      const domain = WebsiteClassifier.normalizeDomain(raw);
      if (domain && WebsiteClassifier.CATEGORIES.includes(category)) this.overrides.set(domain, category);
    }
    this.feedback = feedback; // { domain: { category, count, lastTime }, ... }
    this.rules = {
      learning: {
        name: '学习',
        icon: WebsiteClassifier.SVG.learning,
        domains: [
          'wikipedia.org', 'wikihow.com', 'zhihu.com', 'quora.com', 'stackoverflow.com',
          'medium.com', 'dev.to', 'hashnode.dev', 'csdn.net', 'juejin.cn',
          'segmentfault.com', 'cnblogs.com', 'jianshu.com', 'oschina.net', 'infoq.cn',
          'developer.mozilla.org', 'web.dev', 'docs.python.org', 'readthedocs.io',
          'coursera.org', 'udemy.com', 'edx.org', 'khanacademy.org', 'arxiv.org',
          'scholar.google.com', 'researchgate.net', 'paperswithcode.com', 'towardsdatascience.com',
          'runoob.com', 'liaoxuefeng.com', 'geeksforgeeks.org', 'freecodecamp.org'
        ],
        strongKeywords: [
          'tutorial', 'course', 'lesson', 'lecture', 'documentation', 'docs', 'guide',
          'reference', 'manual', 'how to', 'learn', 'learning', 'paper', 'research',
          'thesis', 'arxiv', 'scholar', 'wiki', '知识', '教程', '文档', '课程',
          '学习', '论文', '百科', '指南', '手册', '笔记', '题解', '讲义'
        ],
        weakKeywords: [
          'blog', 'article', 'explained', 'introduction', 'overview', 'example',
          'best practice', 'case study', '分享', '详解', '入门', '实践', '总结'
        ]
      },
      coding: {
        name: '编程',
        icon: WebsiteClassifier.SVG.coding,
        domains: [
          'github.com', 'gitlab.com', 'bitbucket.org', 'gitee.com', 'coding.net',
          'leetcode.com', 'leetcode.cn', 'hackerrank.com', 'codewars.com', 'codeforces.com',
          'atcoder.jp', 'nowcoder.com', 'luogu.com.cn', 'replit.com', 'codesandbox.io',
          'stackblitz.com', 'codepen.io', 'npmjs.com', 'pypi.org', 'mvnrepository.com',
          'crates.io', 'pkg.go.dev', 'nodejs.org', 'deno.com', 'bun.sh', 'docker.com',
          'kubernetes.io', 'vercel.com', 'netlify.com', 'cloudflare.com', 'huggingface.co'
        ],
        strongKeywords: [
          'github', 'gitlab', 'repository', 'repo', 'pull request', 'commit', 'issue',
          'code', 'coding', 'programming', 'developer', 'debug', 'api', 'sdk', 'cli',
          'npm', 'pypi', 'package', 'framework', 'library', 'docker', 'kubernetes',
          'deploy', 'build', 'algorithm', 'leetcode', '代码', '开发', '编程', '仓库',
          '提交', '调试', '接口', '算法', '刷题', '源码', '部署'
        ],
        weakKeywords: [
          'javascript', 'typescript', 'python', 'java', 'golang', 'rust', 'react',
          'vue', 'node', 'fastapi', 'django', 'flask', 'sql', 'database', '数据库',
          '前端', '后端', '全栈', '脚本', '组件'
        ]
      },
      entertainment: {
        name: '娱乐',
        icon: WebsiteClassifier.SVG.entertainment,
        domains: [
          'youtube.com', 'youtu.be', 'bilibili.com', 'douyin.com', 'tiktok.com',
          'netflix.com', 'iqiyi.com', 'youku.com', 'v.qq.com', 'mgtv.com', 'twitch.tv',
          'huya.com', 'douyu.com', 'steamcommunity.com', 'store.steampowered.com',
          'epicgames.com', 'ea.com', 'xbox.com', 'playstation.com', 'nintendo.com',
          'music.163.com', 'y.qq.com', 'spotify.com', 'soundcloud.com', 'douban.fm'
        ],
        strongKeywords: [
          'video', 'movie', 'film', 'tv', 'music', 'game', 'gaming', 'stream',
          'netflix', 'youtube', 'bilibili', 'douyin', 'tiktok', 'anime', 'manga',
          'podcast', 'trailer', 'live', '直播', '视频', '音乐', '综艺', '番剧',
          '电影', '游戏', '手游', '网游', '追剧', '娱乐', '动漫'
        ],
        weakKeywords: [
          'watch', 'play', 'episode', 'season', 'clip', 'shorts', 'reaction',
          '观看', '播放', '剧集', '剪辑', '解说'
        ]
      },
      social: {
        name: '社交',
        icon: WebsiteClassifier.SVG.social,
        domains: [
          'twitter.com', 'x.com', 'facebook.com', 'instagram.com', 'threads.net',
          'weibo.com', 'douban.com', 'xiaohongshu.com', 'reddit.com', 'v2ex.com',
          'hostloc.com', 'tieba.baidu.com', 'discord.com', 'discord.gg', 'slack.com',
          'teams.microsoft.com', 't.me', 'web.telegram.org', 'web.whatsapp.com',
          'linkedin.com', 'mastodon.social'
        ],
        strongKeywords: [
          'chat', 'message', 'social', 'friend', 'community', 'forum', 'discuss',
          'wechat', 'telegram', 'whatsapp', 'discord', 'slack', 'teams', 'reddit',
          'twitter', 'weibo', 'dm', '社交', '社区', '论坛', '帖子', '聊天', '消息',
          '群组', '私信', '评论'
        ],
        weakKeywords: [
          'talk', 'reply', 'share', 'following', 'followers', '动态', '关注',
          '讨论', '回复', '分享'
        ]
      },
      tools: {
        name: '工具',
        icon: WebsiteClassifier.SVG.tools,
        domains: [
          'google.com', 'baidu.com', 'bing.com', 'duckduckgo.com', 'gmail.com',
          'outlook.com', 'mail.qq.com', 'notion.so', 'trello.com', 'asana.com',
          'monday.com', 'linear.app', 'jira.com', 'atlassian.net', 'figma.com',
          'canva.com', 'photopea.com', 'miro.com', 'translate.google.com', 'deepl.com',
          'drive.google.com', 'docs.google.com', 'sheets.google.com', 'calendar.google.com',
          'chatgpt.com', 'claude.ai', 'perplexity.ai', 'openai.com', 'gemini.google.com',
          'poe.com', 'copy.ai', 'zapier.com', 'dropbox.com', 'onedrive.live.com'
        ],
        strongKeywords: [
          'mail', 'email', 'calendar', 'drive', 'storage', 'translate', 'map',
          'weather', 'search', 'notion', 'trello', 'jira', 'workspace', 'office',
          'design', 'figma', 'dashboard', 'editor', 'document', 'sheet', 'meeting',
          'ai', 'assistant', 'chatgpt', 'claude', 'perplexity', '邮箱', '日历',
          '翻译', '网盘', '设计', '搜索', '协作', '助手', '会议', '文档', '表格', '看板'
        ],
        weakKeywords: [
          'tool', 'tools', 'productivity', 'workflow', 'automation', 'convert',
          'generator', '管理', '工具', '效率', '自动化', '生成器'
        ]
      }
    };
    // 先快速排除整组未命中的词表，再按原权重累计命中数。
    for (const rule of Object.values(this.rules)) {
      rule.strong = rule.strongKeywords.map(_keywordRegex);
      rule.weak = rule.weakKeywords.map(_keywordRegex);
      rule.anyStrong = new RegExp(rule.strong.map(re => re.source).join('|'), 'i');
      rule.anyWeak = new RegExp(rule.weak.map(re => re.source).join('|'), 'i');
    }
    // 分类最低置信度分数 — 低于此值归为 'other'
    this.minimumScore = 28;
    // 需特殊处理的模糊域名 — 内容平台需根据标题二次判断
    this.ambiguousDomains = ['google.com', 'baidu.com', 'bing.com', 'youtube.com', 'bilibili.com', 'reddit.com', 'zhihu.com', 'medium.com', 'douban.com'];
  }

  static normalizeDomain(domain = '') {
    return (domain || '')
      .toLowerCase()
      .trim()
      .replace(/^https?:\/\//, '')
      .split('/')[0]
      .split(':')[0]
      .replace(/^www\./, '')
      .replace(/^m\./, '');
  }

  matchesDomain(hostname, ruleDomain) {
    return hostname === ruleDomain || (hostname.endsWith('.' + ruleDomain));
  }

  includesAny(text, keywords = []) {
    return (keywords || []).some(keyword => matchesKeyword(text, keyword));
  }

  // 根据规则计算分类得分：域名(90) > 主机名关键词(45) > 标题强关键词(28/个) > 标题弱关键词(12/个) > 路径关键词(18)
  calculateRuleScore(rule, hostname, title, path) {
    let score = 0;
    let matchedBy = [];

    // 域名匹配 — 最高权重，域名是分类的最强信号
    if (rule.domains.some(ruleDomain => this.matchesDomain(hostname, ruleDomain))) {
      score += 90;
      matchedBy.push('domain');
    }

    // 已计入固定域名的站点不再重复计算品牌词。嵌在其他站点中的域名也不算。
    if (!score && !/\.(?:com|org|net|cn|io)\./.test(hostname) && rule.anyStrong.test(hostname)) {
      score += 45;
      matchedBy.push('hostname');
    }

    // 标题强关键词 — 每命中一个加 28 分，上限 60
    let strongTitleHits = 0;
    if (rule.anyStrong.test(title)) {
      for (const re of rule.strong) if (re.test(title) && ++strongTitleHits === 3) break;
    }
    if (strongTitleHits) {
      score += Math.min(60, strongTitleHits * 28);
      matchedBy.push('title');
    }

    // 标题弱关键词 — 每命中一个加 12 分，上限 30
    let weakTitleHits = 0;
    if (rule.anyWeak.test(title)) {
      for (const re of rule.weak) if (re.test(title) && ++weakTitleHits === 3) break;
    }
    if (weakTitleHits) {
      score += Math.min(30, weakTitleHits * 12);
      matchedBy.push('title');
    }

    // 路径关键词 — URL 路径中包含关键词
    if (path && rule.anyStrong.test(path)) {
      score += 18;
      matchedBy.push('path');
    }

    return { score, matchedBy };
  }

  parseInput(domain, url = '') {
    const source = url || domain || '';
    try {
      const urlObj = source.includes('://') ? new URL(source) : new URL(`https://${source}`);
      let path = urlObj.pathname;
      try { path = decodeURI(path); } catch { /* 保留不完整的转义 */ }
      return { hostname: WebsiteClassifier.normalizeDomain(urlObj.hostname), path: path.toLowerCase() };
    } catch {
      return { hostname: WebsiteClassifier.normalizeDomain(domain), path: '' };
    }
  }

  // 对模糊域名（youtube/bilibili/reddit 等）根据标题关键词调整分类得分
  applyAmbiguousOverrides(scores, hostname, title) {
    const video = ['youtube.com', 'youtu.be', 'bilibili.com'].some(d => this.matchesDomain(hostname, d));
    const discussion = ['reddit.com', 'zhihu.com', 'medium.com'].some(d => this.matchesDomain(hostname, d));
    if (this.matchesDomain(hostname, 'github.com')) {
      scores.coding.score += 80;
      scores.coding.matchedBy.push('platform');
    }
    if (!video && !discussion) return;
    const isVideoLearning = this.includesAny(title, [
      '考研', '真题', '精讲', '讲义', '期末复习', '公开课', '高等数学', '线性代数', '数据结构', '计算机组成原理',
      '微积分', '听力练习', '词汇课', 'tutorials', 'lectures', 'calculus',
      'tutorial', 'course', 'lesson', 'lecture', 'how to', 'learn', '教程', '课程', '学习', '讲解'
    ]);
    const isTechnical = this.includesAny(title, [
      'github', 'code', 'api', 'sdk', 'programming', 'javascript', 'python', 'react', 'vue', 'docker',
      '代码', '编程', '开发', '算法', '接口', '源码'
    ]);

    // 视频学习标题 → 提升 learning 分（技术内容 +130，非技术 +110），降低 entertainment 分
    const gameplay = /游戏攻略|通关攻略|上分|连招|实况|gameplay|walkthrough/i.test(title);
    if (video && isVideoLearning && (!gameplay || isTechnical)) {
      scores.learning.score += isTechnical ? 130 : 110;
      scores.learning.matchedBy.push('ambiguous-title');
      scores.entertainment.score = Math.min(85, Math.max(0, scores.entertainment.score - 35));
    }

    // 技术讨论标题 → 提升 learning 分 +120，降低 social 分
    if (discussion && (isTechnical || isVideoLearning)) {
      scores.learning.score += 120;
      scores.learning.matchedBy.push('ambiguous-title');
      scores.social.score = Math.max(0, scores.social.score - 30);
    }

  }

  // 分类决策树：用户覆盖 > 路径规则 > 评分规则 > 模糊域名调整 > 反馈学习 > 最低置信度检查
  classifyDetailed(domain, title = '', url = '') {
    return this._classifyParsed(this.parseInput(domain, url), title);
  }

  _classifyParsed({ hostname, path }, title) {
    const lowerTitle = String(title || '').toLowerCase();

    if (!hostname) {
      return { category: 'other', confidence: 0, matchedBy: 'none', reason: 'invalid-domain' };
    }

    for (let parent = hostname; parent; ) {
      if (this.overrides.has(parent)) {
        return { category: this.overrides.get(parent), confidence: 100, matchedBy: 'user-override', reason: parent };
      }
      const dot = parent.indexOf('.');
      if (dot < 0) break;
      parent = parent.slice(dot + 1);
    }

    // Check path-level rules (domain + path prefix)
    const urlPath = path;
    for (const rule of WebsiteClassifier.PATH_RULES) {
      if (this.matchesDomain(hostname, rule.domain) && (urlPath === rule.path || urlPath.startsWith(rule.path + '/'))) {
        return { category: rule.category, confidence: 95, matchedBy: 'path-rule', reason: `${hostname}${rule.path}` };
      }
    }

    const scores = {};
    for (const [category, rule] of Object.entries(this.rules)) {
      scores[category] = this.calculateRuleScore(rule, hostname, lowerTitle, path);
    }
    this.applyAmbiguousOverrides(scores, hostname, lowerTitle);

    // 反馈学习：被用户修正 3 次以上的域名，提升对应分类得分
    const fb = this.feedback[hostname];
    if (fb && fb.count >= 3 && Object.hasOwn(scores, fb.category)) {
      scores[fb.category].score += 40;
      scores[fb.category].matchedBy.push('feedback');
    }

    const ranked = Object.entries(scores)
      .map(([category, result]) => ({ category, ...result }))
      .sort((a, b) => b.score - a.score);

    const best = ranked[0];
    const runnerUp = ranked[1];
    const isAmbiguous = this.ambiguousDomains.some(ruleDomain => this.matchesDomain(hostname, ruleDomain));
    const requiredScore = isAmbiguous ? this.minimumScore + 12 : this.minimumScore;

    if (!best || best.score < requiredScore || (runnerUp && best.score - runnerUp.score < 8 && best.score < 90)) {
      return { category: 'other', confidence: Math.min(best?.score || 0, 100), matchedBy: 'low-confidence', reason: hostname };
    }

    return {
      category: best.category,
      confidence: Math.min(100, best.score),
      matchedBy: [...new Set(best.matchedBy)].join(',') || 'rule',
      reason: hostname
    };
  }

  // 分类单个网站
  classify(domain, title = '', url = '') {
    return this.classifyDetailed(domain, title, url).category;
  }

  // 清洗与分类只解析一次 URL；不再同时持有两份加工后的访问对象。
  classifyVisits(records) {
    const visits = [];
    for (const record of records) {
      if (typeof record?.url !== 'string' || !/^https?:\/\//i.test(record.url)) continue;
      const duration = Number(record.duration ?? 0);
      if (!Number.isFinite(duration) || duration < 0 || duration > 86400 || !Number.isFinite(record.visitTime)) continue;
      const parsed = this.parseInput('', record.url);
      if (!parsed.hostname || parsed.hostname.includes('/')) continue;
      const category = this._classifyParsed(parsed, record.title).category;
      visits.push({ ...record, domain: parsed.hostname, category, duration, date: record.date || _toLocalDate(record.visitTime) });
    }
    return visits;
  }

  // 批量分类
  classifyBatch(records) {
    return records.map(record => {
      const domain = WebsiteClassifier.normalizeDomain(record.domain || this.extractDomainFromUrl(record.url) || '');
      return {
        ...record,
        domain,
        category: this.classify(domain, record.title || '', record.url || '')
      };
    });
  }

  extractDomainFromUrl(url) {
    try {
      return WebsiteClassifier.normalizeDomain(new URL(url).hostname);
    } catch {
      return null;
    }
  }

  // 获取分类信息
  getCategoryInfo(category) {
    return this.rules[category] || { name: '其他', icon: WebsiteClassifier.SVG.other };
  }

  // 获取所有分类
  getAllCategories() {
    return {
      ...this.rules,
      other: { name: '其他', icon: WebsiteClassifier.SVG.other, domains: [], strongKeywords: [], weakKeywords: [] }
    };
  }
}

/**
 * 统计分析器
 */
export class StatisticsAnalyzer {
  constructor(data) {
    this.data = data;
    this._cache = null;
  }

  // 单次遍历计算所有统计（缓存结果）
  _computeAll() {
    if (this._cache) return this._cache;
    const today = _toLocalDate(Date.now());
    const categoryStats = Object.create(null);
    const todayCategoryStats = Object.create(null);
    const hourlyStats = Array(24).fill(0).map((_, hour) => ({ hour, duration: 0, visits: 0 }));

    for (const record of this.data) {
      const category = record.category || 'other';
      const duration = record.duration || 0;
      const hour = new Date(record.visitTime).getHours();

      // 分类统计
      if (!categoryStats[category]) {
        categoryStats[category] = { category, visits: 0, totalDuration: 0, domains: new Set() };
      }
      categoryStats[category].visits++;
      categoryStats[category].totalDuration += duration;
      categoryStats[category].domains.add(record.domain);

      // 今日分类统计
      if (record.date === today) {
        if (!todayCategoryStats[category]) {
          todayCategoryStats[category] = { category, visits: 0, totalDuration: 0, domains: new Set() };
        }
        todayCategoryStats[category].visits++;
        todayCategoryStats[category].totalDuration += duration;
        todayCategoryStats[category].domains.add(record.domain);
      }

      // 一次访问只计一次；跨小时的秒数分配给实际经过的时段。
      if (!Number.isFinite(hour)) continue;
      hourlyStats[hour].visits++;
      let remaining = Math.min(86400, Number(duration) || 0);
      const cursor = new Date(record.visitTime);
      while (remaining > 0) {
        const seconds = Math.min(remaining, 3600 - cursor.getMinutes() * 60 - cursor.getSeconds());
        hourlyStats[cursor.getHours()].duration += seconds;
        remaining -= seconds;
        cursor.setTime(cursor.getTime() + seconds * 1000);
      }
    }

    // 计算占比
    const totalDuration = Object.values(categoryStats).reduce((s, st) => s + st.totalDuration, 0);
    const todayTotalDuration = Object.values(todayCategoryStats).reduce((s, st) => s + st.totalDuration, 0);

    const format = (stats, total) => Object.entries(stats).map(([cat, st]) => ({
      category: cat, visits: st.visits, totalDuration: st.totalDuration,
      percentage: total > 0 ? (st.totalDuration / total * 100).toFixed(1) : 0,
      uniqueDomains: st.domains.size
    })).sort((a, b) => b.totalDuration - a.totalDuration);

    this._cache = {
      categoryStats: format(categoryStats, totalDuration),
      todayStats: format(todayCategoryStats, todayTotalDuration),
      hourlyStats
    };
    return this._cache;
  }

  analyzeByCategory() { return this._computeAll().categoryStats; }
  getTodayStats() { return this._computeAll().todayStats; }
  getHourlyDistribution() { return this._computeAll().hourlyStats; }
}

/**
 * 本地高级分析器（后端不可用时的 fallback）
 * 移植自 backend/advanced_analyzer.py
 */
export class LocalAdvancedAnalyzer {
  static DISTRACTION_CATEGORIES = new Set(['entertainment', 'social']); // 干扰类分类
  static FOCUS_CATEGORIES = new Set(['learning', 'coding', 'tools']); // 专注类分类
  static HIGH_FREQUENCY_VISITS = 10; // 高频访问阈值（次/天）

  constructor(thresholdMinutes = 30) {
    this.thresholdSeconds = thresholdMinutes * 60;
  }

  // 时间黑洞检测：识别长时间单次访问或高频访问的域名
  // 娱乐/社交类域名权重 1.5x，排序更靠前
  detectBlackholes(records) {
    const MAX_SESSION_SECONDS = 24 * 60 * 60; // 单次访问最长 24 小时
    const blackholes = [];
    let totalDuration = 0;
    const domainStats = {};

    for (const record of records) {
      const domain = record.domain || '';
      const duration = record.duration || 0;
      if (duration > MAX_SESSION_SECONDS) continue; // 跳过异常时长
      totalDuration += duration;
      if (!domain) continue;

      if (!domainStats[domain]) {
        domainStats[domain] = { domain, totalDuration: 0, visitCount: 0, longSessions: [], category: '' };
      }
      const s = domainStats[domain];
      s.totalDuration += duration;
      s.visitCount++;
      s.category = record.category || 'other';

      if (duration >= this.thresholdSeconds) {
        s.longSessions.push({ duration, date: record.date || '', title: record.title || '', url: record.url || '' });
      }
    }

    for (const stats of Object.values(domainStats)) {
      const isLong = stats.longSessions.length > 0;
      const isHighFreq = stats.visitCount >= LocalAdvancedAnalyzer.HIGH_FREQUENCY_VISITS && stats.totalDuration >= this.thresholdSeconds;
      if (!isLong && !isHighFreq) continue;

      const blackholeType = isLong && isHighFreq ? 'both' : isLong ? 'long_session' : 'high_frequency';
      blackholes.push({
        domain: stats.domain,
        category: stats.category,
        totalDuration: stats.totalDuration,
        visitCount: stats.visitCount,
        longSessionsCount: stats.longSessions.length,
        longestSession: stats.longSessions.length ? Math.max(...stats.longSessions.map(s => s.duration)) : 0,
        sessions: stats.longSessions.slice(0, 5),
        blackholeType
      });
    }

    blackholes.sort((a, b) => {
      const wa = LocalAdvancedAnalyzer.DISTRACTION_CATEGORIES.has(a.category) ? 1.5 : 1;
      const wb = LocalAdvancedAnalyzer.DISTRACTION_CATEGORIES.has(b.category) ? 1.5 : 1;
      return (b.totalDuration * wb) - (a.totalDuration * wa);
    });

    const blackholeTime = blackholes.reduce((s, b) => s + b.totalDuration, 0);
    return {
      blackholes,
      totalWastedTime: blackholeTime,
      wastePercentage: totalDuration > 0 ? Math.round(blackholeTime / totalDuration * 1000) / 10 : 0,
      topBlackholes: blackholes.slice(0, 5),
      thresholdMinutes: this.thresholdSeconds / 60
    };
  }

  // 注意力曲线分析：按小时统计专注/娱乐时长，计算每小时注意力分数
  // 分数公式：focusRatio * 100 - entRatio * 50（专注占比越高分越高，娱乐越多扣分越多）
  analyzeAttention(records) {
    const MAX_SESSION_SECONDS = 24 * 60 * 60;
    const hourlyStats = Array(24).fill(null).map(() => ({
      totalDuration: 0, focusDuration: 0, entertainmentDuration: 0, otherDuration: 0
    }));

    for (const record of records) {
      if (record.duration > MAX_SESSION_SECONDS) continue; // 跳过异常时长
      const vt = record.visitTime;
      let hour;
      if (typeof vt === 'number') {
        hour = new Date(vt).getHours();
      } else if (typeof vt === 'string') {
        const d = new Date(vt);
        if (isNaN(d)) continue;
        hour = d.getHours();
      } else {
        continue;
      }

      const duration = record.duration || 0;
      const category = record.category || 'other';
      hourlyStats[hour].totalDuration += duration;

      if (LocalAdvancedAnalyzer.FOCUS_CATEGORIES.has(category)) {
        hourlyStats[hour].focusDuration += duration;
      } else if (LocalAdvancedAnalyzer.DISTRACTION_CATEGORIES.has(category)) {
        hourlyStats[hour].entertainmentDuration += duration;
      } else {
        hourlyStats[hour].otherDuration += duration;
      }
    }

    const hourlyFocus = hourlyStats.map((s, hour) => {
      let score = 0;
      if (s.totalDuration > 0) {
        const focusRatio = s.focusDuration / s.totalDuration;
        const entRatio = s.entertainmentDuration / s.totalDuration;
        score = Math.max(0, Math.min(100, focusRatio * 100 - entRatio * 50));
      }
      return {
        hour,
        score: Math.round(score * 10) / 10,
        totalDuration: s.totalDuration,
        focusDuration: s.focusDuration,
        entertainmentDuration: s.entertainmentDuration
      };
    });

    const activeHours = hourlyFocus.filter(h => h.totalDuration > 0);
    let avgScore = 0, peakHours = [], lowHours = [];

    if (activeHours.length) {
      avgScore = activeHours.reduce((s, h) => s + h.score, 0) / activeHours.length;
      peakHours = activeHours.filter(h => h.score >= avgScore + 20);
      lowHours = activeHours.filter(h => h.score <= avgScore - 20);
    }

    const recommendations = this._generateRecommendations(peakHours, lowHours, hourlyFocus);

    return {
      hourlyFocus,
      peakHours: peakHours.map(h => h.hour),
      lowHours: lowHours.map(h => h.hour),
      focusScore: Math.round(avgScore * 10) / 10,
      recommendations
    };
  }

  _generateRecommendations(peakHours, lowHours, hourlyFocus) {
    const recs = [];
    if (peakHours.length) {
      recs.push(`你的高效时段是 ${this._formatTimeRanges(peakHours.map(h => h.hour))}，建议在这些时间处理重要工作`);
    }
    if (lowHours.length) {
      recs.push(`你在 ${this._formatTimeRanges(lowHours.map(h => h.hour))} 容易分心，建议减少娱乐网站访问`);
    }
    const morning = hourlyFocus.filter(h => h.hour >= 6 && h.hour <= 11 && h.totalDuration > 0);
    if (morning.length) {
      const morningAvg = morning.reduce((s, h) => s + h.score, 0) / morning.length;
      if (morningAvg < 50) recs.push('早晨效率较低，建议调整作息或减少早晨的娱乐时间');
    }
    const lateNight = hourlyFocus.filter(h => h.hour >= 23 || h.hour <= 2);
    const lateDuration = lateNight.reduce((s, h) => s + h.totalDuration, 0);
    if (lateDuration > 3600) recs.push('深夜浏览时间较长，建议早点休息以保证第二天效率');
    if (!recs.length) recs.push('保持当前的浏览习惯，继续加油！');
    return recs;
  }

  _formatTimeRanges(hours) {
    if (!hours.length) return '';
    hours = [...hours].sort((a, b) => a - b);
    const ranges = [];
    let start = hours[0], end = hours[0];
    for (let i = 1; i < hours.length; i++) {
      if (hours[i] === end + 1) { end = hours[i]; }
      else { ranges.push(`${start}:00-${end + 1}:00`); start = end = hours[i]; }
    }
    ranges.push(`${start}:00-${end + 1}:00`);
    return ranges.join('、');
  }

  // 整合分析
  analyzeAll(records, thresholdMinutes) {
    const detector = new LocalAdvancedAnalyzer(thresholdMinutes || this.thresholdSeconds / 60);
    return {
      blackholes: detector.detectBlackholes(records),
      attentionCurve: detector.analyzeAttention(records)
    };
  }
}

// ==================== 习惯评分 ====================
export class HabitScorer {
  constructor(browsingData, focusSessions = []) {
    this.data = browsingData;
    this.focusSessions = focusSessions;
    this._blackholeDetector = new LocalAdvancedAnalyzer(30);
    // Pre-group data by date for O(1) lookups
    this._dateMap = new Map();
    for (const r of browsingData) {
      const d = r.date;
      if (!this._dateMap.has(d)) this._dateMap.set(d, []);
      this._dateMap.get(d).push(r);
    }
  }

  _getDayData(date) {
    return this._dateMap.get(date) || [];
  }

  // 每日评分（满分 100）：学习比例(0-40) + 专注完成率(0-25) + 黑洞惩罚(0-20) + 浏览分散度(0-15)
  computeDailyScore(date) {
    const dayData = this._getDayData(date);
    if (!dayData.length) return null;
    const totalDuration = dayData.reduce((s, r) => s + (r.duration || 0), 0);
    if (totalDuration < 300) return null;

    const focusCats = new Set(['learning', 'coding']);
    const learningDuration = dayData
      .filter(r => focusCats.has(r.category))
      .reduce((s, r) => s + (r.duration || 0), 0);

    // 学习比例 (0-40)
    const learningRatio = learningDuration / totalDuration;
    const learningScore = Math.min(40, Math.round(learningRatio * 50));

    // 专注完成率 (0-25)
    const daySessions = this.focusSessions.filter(s => _toLocalDate(s.startTime) === date);
    const completionRate = daySessions.length > 0
      ? daySessions.filter(s => s.completed).length / daySessions.length
      : 0;
    const focusScore = Math.round(completionRate * 25);

    // 时间黑洞惩罚 (0-20)
    const blackholes = this._blackholeDetector.detectBlackholes(dayData);
    const blackholePenalty = Math.min(20, (blackholes.blackholes?.length || 0) * 5);
    const blackholeScore = 20 - blackholePenalty;

    // 浏览分散度 (0-15)
    const activeHours = new Set(dayData.map(r => new Date(r.visitTime).getHours()));
    const consistencyScore = Math.min(15, Math.round(activeHours.size * 1.5));

    return Math.min(100, Math.max(0, learningScore + focusScore + blackholeScore + consistencyScore));
  }

  // 生产力指数：过去 N 天的专注时长 / 总时长 * 100
  computeProductivityIndex(days = 7) {
    const today = new Date();
    let totalFocus = 0, totalTime = 0;
    for (let i = 0; i < days; i++) {
      const dateStr = _toLocalDate(today - i * 86400000);
      const dayData = this._getDayData(dateStr);
      const t = dayData.reduce((s, r) => s + (r.duration || 0), 0);
      const f = dayData.filter(r => r.category === 'learning' || r.category === 'coding')
        .reduce((s, r) => s + (r.duration || 0), 0);
      totalTime += t;
      totalFocus += f;
    }
    return totalTime > 0 ? totalFocus / totalTime : 0;
  }

  computeScoreHistory(days = 14) {
    const today = new Date();
    const history = [];
    for (let i = days - 1; i >= 0; i--) {
      const dateStr = _toLocalDate(today - i * 86400000);
      const score = this.computeDailyScore(dateStr);
      if (score !== null) history.push({ date: dateStr, score });
    }
    return history;
  }

  getRecommendation(score) {
    if (score === null || score === undefined) return '数据不足，继续浏览后即可获得评分';
    if (score >= 80) return '保持当前节奏，浏览习惯很健康！';
    if (score >= 60) return '尝试增加专注会话，减少娱乐时间占比';
    if (score >= 40) return '学习时间偏低，建议设定每日学习目标';
    return '浏览习惯需要改善，建议开启专注模式和干预提醒';
  }

  // 本周 vs 上周对比：返回 {thisWeek, lastWeek, diff} 各含 totalDuration/focusDuration/focusRatio/avgScore
  computeWeeklyComparison() {
    const today = new Date();
    const dayOfWeek = today.getDay() || 7; // 1=Mon, 7=Sun
    const thisWeekStart = new Date(today); thisWeekStart.setDate(today.getDate() - dayOfWeek + 1);
    const lastWeekStart = new Date(thisWeekStart); lastWeekStart.setDate(thisWeekStart.getDate() - 7);

    const weekStats = (start, end) => {
      let total = 0, focus = 0, scores = [];
      const startTime = start.getTime();
      const endTime = end.getTime();
      for (let t = startTime; t < endTime; t += 86400000) {
        const ds = _toLocalDate(new Date(t));
        const dayData = this._getDayData(ds);
        total += dayData.reduce((s, r) => s + (r.duration || 0), 0);
        focus += dayData.filter(r => r.category === 'learning' || r.category === 'coding').reduce((s, r) => s + (r.duration || 0), 0);
        const score = this.computeDailyScore(ds);
        if (score !== null) scores.push(score);
      }
      return {
        totalDuration: total,
        focusDuration: focus,
        focusRatio: total > 0 ? Math.round(focus / total * 100) : 0,
        avgScore: scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : 0,
        days: scores.length
      };
    };

    const thisWeek = weekStats(thisWeekStart, today);
    const lastWeek = weekStats(lastWeekStart, thisWeekStart);
    const diff = {
      totalChange: lastWeek.totalDuration > 0 ? Math.round((thisWeek.totalDuration - lastWeek.totalDuration) / lastWeek.totalDuration * 100) : 0,
      focusChange: lastWeek.focusDuration > 0 ? Math.round((thisWeek.focusDuration - lastWeek.focusDuration) / lastWeek.focusDuration * 100) : 0,
      ratioChange: thisWeek.focusRatio - lastWeek.focusRatio,
      scoreChange: thisWeek.avgScore - lastWeek.avgScore
    };
    return { thisWeek, lastWeek, diff };
  }
}

// ==================== 数据可靠性：完整性 / 备份 / 恢复（纯函数，无副作用） ====================

// chrome.storage.local 配额（未申请 unlimitedStorage 时的硬上限）
export const STORAGE_QUOTA_BYTES = 10 * 1024 * 1024;
// 备份保留份数与总预算（备份本身占配额，必须留出主数据空间）
export const BACKUP_MAX_SNAPSHOTS = 3;
export const BACKUP_BUDGET_BYTES = 2 * 1024 * 1024;
// 自动备份节流：距上次备份至少间隔一天，或数据量变化达到阈值
export const BACKUP_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const BACKUP_CHANGE_THRESHOLD = 200;
// 配额水位
export const QUOTA_WARN_RATIO = 0.75;
export const QUOTA_CRITICAL_RATIO = 0.9;

/**
 * 估算字符串的 UTF-8 字节数（不依赖 TextEncoder，service worker / vm 沙箱均可用）
 * @param {string} str
 * @returns {number}
 */
export function estimateUtf8Bytes(str) {
  if (typeof str !== 'string' || !str.length) return 0;
  let bytes = 0;
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) { bytes += 4; i++; } // 代理对
    else bytes += 3;
  }
  return bytes;
}

/**
 * 估算任意可 JSON 序列化值的存储字节数
 * @param {*} value
 * @returns {number}
 */
export function estimateJsonBytes(value) {
  try { return estimateUtf8Bytes(JSON.stringify(value)); } catch { return 0; }
}

/**
 * 记录指纹（校验和用）：覆盖会参与恢复的关键字段。
 * 同时兼容完整记录（url/visitTime/...）与备份压缩记录（u/v/...），
 * 保证 buildBackupSnapshot 与 verifyBackupSnapshot 算出同一个值。
 * @param {object} r
 * @returns {string}
 */
function _checksumLine(r) {
  const pick = (full, short) => (r[full] !== undefined ? r[full] : r[short]);
  return `${pick('url', 'u')}|${pick('visitTime', 'v')}|${pick('duration', 's') || 0}|${pick('date', 'dt') || ''}|${pick('domain', 'd') || ''}|${pick('category', 'c') || ''}`;
}

/**
 * 计算记录数组的校验和（FNV-1a 32 位），用于检测存储损坏
 * @param {Array} records
 * @returns {string} 8 位十六进制
 */
export function computeRecordsChecksum(records) {
  const list = Array.isArray(records) ? records : [];
  let hash = 0x811c9dc5;
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    const line = (r && typeof r === 'object') ? _checksumLine(r) : '\0';
    for (let j = 0; j < line.length; j++) {
      hash ^= line.charCodeAt(j);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    hash ^= 0x0a;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * 清洗并修复浏览记录数组：损坏条目被隔离（丢弃并计数），可修复字段被补齐。
 * 永不抛错 —— 调用方据此判断是否需要从备份恢复。
 * @param {*} records
 * @returns {{records:Array, repaired:number, dropped:number, corrupted:boolean, reasons:object}}
 */
export function sanitizeBrowsingRecords(records) {
  const out = { records: [], repaired: 0, dropped: 0, corrupted: false, reasons: {} };
  if (!Array.isArray(records)) { out.corrupted = true; out.reasons.not_array = 1; return out; }
  const _drop = (reason) => { out.dropped++; out.reasons[reason] = (out.reasons[reason] || 0) + 1; };

  for (const r of records) {
    if (!r || typeof r !== 'object' || Array.isArray(r)) { _drop('not_object'); continue; }
    if (typeof r.url !== 'string' || !r.url) { _drop('missing_url'); continue; }
    const visitTime = Number(r.visitTime);
    if (!Number.isFinite(visitTime) || visitTime <= 0) { _drop('invalid_visitTime'); continue; }

    const rec = { ...r, visitTime };
    let fixed = false;
    if (typeof rec.duration !== 'number' || !Number.isFinite(rec.duration) || rec.duration < 0) {
      rec.duration = 0; fixed = true;
    }
    if (typeof rec.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(rec.date)) {
      try { rec.date = _toLocalDate(visitTime); } catch { rec.date = _toLocalDate(Date.now()); }
      fixed = true;
    }
    if (!rec.domain) {
      try { rec.domain = WebsiteClassifier.normalizeDomain(new URL(rec.url).hostname); } catch { rec.domain = null; }
      fixed = true;
    }
    if (!rec.category) { rec.category = 'other'; fixed = true; }
    if (typeof rec.title !== 'string') { rec.title = rec.title == null ? '' : String(rec.title); fixed = true; }

    if (fixed) out.repaired++;
    out.records.push(rec);
  }
  return out;
}

// 备份压缩：缩短键名以节省配额（可完整还原）
const _PACK_FIELDS = [['url', 'u'], ['title', 't'], ['domain', 'd'], ['category', 'c'], ['visitTime', 'v'], ['duration', 's'], ['date', 'dt']];

/**
 * 打包记录用于备份存储（缩短键名）
 * @param {Array} records
 * @returns {Array}
 */
export function packRecordsForBackup(records) {
  const list = Array.isArray(records) ? records : [];
  return list.map(r => {
    const packed = {};
    for (const [from, to] of _PACK_FIELDS) {
      if (r && r[from] !== undefined && r[from] !== null) packed[to] = r[from];
    }
    return packed;
  });
}

/**
 * 解包备份记录，恢复完整字段名
 * @param {Array} packed
 * @returns {Array}
 */
export function unpackRecordsFromBackup(packed) {
  const list = Array.isArray(packed) ? packed : [];
  return list.map(p => {
    const r = {};
    if (!p || typeof p !== 'object') return r;
    for (const [from, to] of _PACK_FIELDS) {
      if (p[to] !== undefined) r[from] = p[to];
    }
    return r;
  });
}

/**
 * 构建备份快照（含校验和与体积）
 * @param {Array} records 完整记录数组
 * @param {number} [now]
 * @returns {{version:number, createdAt:number, count:number, bytes:number, checksum:string, records:Array}}
 */
export function buildBackupSnapshot(records, now = Date.now()) {
  const list = Array.isArray(records) ? records : [];
  const packed = packRecordsForBackup(list);
  return {
    version: 1,
    createdAt: now,
    count: list.length,
    bytes: estimateJsonBytes(packed),
    checksum: computeRecordsChecksum(packed),
    records: packed
  };
}

/**
 * 校验备份快照并还原完整记录
 * @param {*} snapshot
 * @returns {{ok:boolean, reason:string, records:Array, count:number}}
 */
export function verifyBackupSnapshot(snapshot) {
  const fail = (reason, extra) => ({ ok: false, reason, records: [], count: 0, ...(extra || {}) });
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return fail('not_object');
  if (!Array.isArray(snapshot.records)) return fail('records_not_array');
  if (typeof snapshot.checksum !== 'string' || !snapshot.checksum) return fail('missing_checksum');
  const actual = computeRecordsChecksum(snapshot.records);
  if (actual !== snapshot.checksum) return fail('checksum_mismatch', { expected: snapshot.checksum, actual });
  const records = unpackRecordsFromBackup(snapshot.records);
  return { ok: true, reason: 'ok', records, count: records.length };
}

/**
 * 判断是否应当创建新备份（低开销：防抖 + 变化量阈值）
 * @param {{hasBackup?:boolean, lastBackupAt?:number, lastBackupCount?:number, currentCount?:number}} state
 * @param {number} [now]
 * @param {{minIntervalMs?:number, changeThreshold?:number}} [opts]
 * @returns {{should:boolean, reason:string}}
 */
export function shouldCreateBackup(state = {}, now = Date.now(), opts = {}) {
  const minInterval = Number.isFinite(opts.minIntervalMs) ? opts.minIntervalMs : BACKUP_MIN_INTERVAL_MS;
  const threshold = Number.isFinite(opts.changeThreshold) ? opts.changeThreshold : BACKUP_CHANGE_THRESHOLD;
  const currentCount = Number(state.currentCount) || 0;
  const lastBackupAt = Number(state.lastBackupAt) || 0;
  const lastBackupCount = Number(state.lastBackupCount) || 0;

  if (!state.hasBackup) return { should: true, reason: 'no_backup' };
  if (currentCount <= 0) return { should: false, reason: 'empty_data' };
  const delta = currentCount - lastBackupCount;
  if (Math.abs(delta) >= threshold) return { should: true, reason: 'change_threshold' };
  if (now - lastBackupAt >= minInterval) return { should: true, reason: 'interval' };
  return { should: false, reason: 'not_due' };
}

/**
 * 备份保留计划：按时间倒序保留最近 maxCount 份，且总字节不超过预算。
 * 至少保留最新一份 —— 绝不把唯一备份裁掉。
 * @param {Array} snapshots
 * @param {number} [maxCount]
 * @param {number} [budgetBytes]
 * @returns {{keep:Array, drop:Array, totalBytes:number}}
 */
export function planBackupRetention(snapshots, maxCount = BACKUP_MAX_SNAPSHOTS, budgetBytes = BACKUP_BUDGET_BYTES) {
  const list = (Array.isArray(snapshots) ? snapshots : [])
    .filter(s => s && typeof s === 'object')
    .slice()
    .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
  const keep = [];
  const keepIds = new Set();
  let totalBytes = 0;
  for (const snap of list) {
    const bytes = Number(snap.bytes) || 0;
    if (keep.length >= maxCount) break;
    if (totalBytes + bytes > budgetBytes && keep.length > 0) continue;
    keep.push(snap);
    keepIds.add(snap.createdAt);
    totalBytes += bytes;
  }
  return { keep, drop: list.filter(s => !keepIds.has(s.createdAt)), totalBytes };
}

/**
 * 配额水位判定
 * @param {number} usageBytes
 * @param {number} [quotaBytes]
 * @returns {'ok'|'warning'|'critical'}
 */
export function computeStorageLevel(usageBytes, quotaBytes = STORAGE_QUOTA_BYTES) {
  const usage = Number(usageBytes) || 0;
  const quota = Number(quotaBytes) || STORAGE_QUOTA_BYTES;
  const ratio = quota > 0 ? usage / quota : 0;
  if (ratio >= QUOTA_CRITICAL_RATIO) return 'critical';
  if (ratio >= QUOTA_WARN_RATIO) return 'warning';
  return 'ok';
}

/**
 * 合并两组记录（按 url+visitTime 去重，已有记录优先）。
 * 恢复与导入共用：只增不减，绝不覆盖已有数据。
 * @param {Array} existing
 * @param {Array} incoming
 * @returns {{records:Array, added:number, skipped:number}}
 */
export function mergeBrowsingRecords(existing, incoming) {
  const base = Array.isArray(existing) ? existing : [];
  const add = Array.isArray(incoming) ? incoming : [];
  const seen = new Set(base.map(r => `${r.url}-${r.visitTime}`));
  const appended = [];
  let skipped = 0;
  for (const r of add) {
    const key = `${r.url}-${r.visitTime}`;
    if (seen.has(key)) { skipped++; continue; }
    seen.add(key);
    appended.push(r);
  }
  return { records: base.concat(appended), added: appended.length, skipped };
}
