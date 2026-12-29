# 🧠 BrowseMind

一个智能的 Chrome 浏览行为分析插件，帮助你了解时间都花在哪里了。

![Version](https://img.shields.io/badge/version-1.3.0-blue)
![License](https://img.shields.io/badge/license-MIT-green)
![Chrome](https://img.shields.io/badge/chrome-extension-orange)

## 📦 环境要求

- Chrome 111+
- Node.js 18+ 与 npm（扩展必须先构建再加载）
- 后端推荐 Python 3.11；仓库锁定了 `pydantic==2.5.0` 等依赖，Python 3.13 可能无法安装

## ✨ 功能特性

### 📊 本地数据采集
- 自动记录浏览历史
- 实时追踪页面停留时间
- 空闲/锁屏 5 分钟后停止计时，恢复使用后重新开始
- 跨本地午夜的会话自动拆分到两天
- service worker 重启恢复最多补记 30 分钟，避免关机间隔被误计入
- 智能过滤系统页面
- 本地安全存储最近 7 天数据

### 🎯 智能分类
- **📚 学习**：教育、文档、知识类网站
- **💻 编程**：GitHub、LeetCode、技术博客
- **🎮 娱乐**：视频、游戏、音乐平台
- **💬 社交**：社交网络、聊天工具
- **🔧 工具**：搜索、邮件、办公软件

### 📈 数据可视化
- 饼图：分类占比一目了然
- 柱状图：24 小时活跃度分布
- 折线图：7 天浏览趋势
- Popup 与 Dashboard 双界面展示

### 🤖 AI 智能分析
- 基于 AI 的浏览行为分析
- 个性化问题识别
- 智能优化建议
- 支持 DeepSeek
- 历史分析报告存储

### ⏰ 高级分析
- **时间黑洞检测**：识别不知不觉浪费大量时间的网站
- **注意力曲线**：分析一天中的专注度变化，识别高效时段
- **自动空状态处理**：未同步云端数据时显示提示，不报错

### 🎯 目标与提醒
- 创建每日学习 / 编程目标
- 创建每日娱乐 / 社交时长限制
- 自动更新目标进度
- 达标或接近超标时弹出 Chrome 通知

### ☁️ 云端同步
- 数据上传到云端后端
- 支持 AI 分析与高级分析
- 支持目标进度云端计算
- 默认仅在本机统计，不设默认服务器。绑定后可手动同步，自动同步另行开启。

### 🧩 其他能力（最新版）
- 本地高级分析：后端不可用时仍可计算时间黑洞与专注曲线
- 专注会话、习惯评分与活跃热力图、周期对比、匿名学习排行榜
- 自定义分类规则与反馈、云端设置/规则同步、浏览记录搜索与时间线
- JSON/CSV 导出、数据导入、存储配额提示、自动备份与恢复
- 规则引擎、安静时段、每日摘要和右键快捷加入黑白名单

## 🚀 快速开始

### 1. 安装插件

1. 克隆或下载本仓库
```bash
git clone https://github.com/initialize-ye/BrowseMind.git
cd BrowseMind
npm ci
npm run build
```

2. 打开 Chrome 浏览器，访问 `chrome://extensions/`
3. 开启右上角“开发者模式”
4. 点击“加载已解压的扩展程序”
5. 选择 `BrowseMind` 仓库根目录（包含 `manifest.json` 的目录，不是 `dist`）
6. 完成后，点击工具栏中的 BrowseMind 图标即可使用

> 最新版 `manifest.json` 指向 `dist/background.bundle.js`，而 `dist/` 不进入版本库。
> 新克隆后必须先执行 `npm ci && npm run build`，否则 Chrome 会提示找不到后台脚本。
> 修改前端源码后也需要重新 `npm run build`，再在扩展管理页点击“重新加载”。

### 2. 启动后端（可选，但推荐）

如果只想看本地统计，后端不是必需的；如果要使用同步、AI 分析、目标和高级分析，则需要启动后端。
首次启动前，请先按下一节生成并填写 `.env` 中的 `AI_API_KEY` 与 `AUTH_BOOTSTRAP_TOKEN`。

```bash
cd backend
python -m venv venv
# Windows: venv\Scripts\activate
# macOS/Linux: source venv/bin/activate
pip install -r requirements.txt
cp .env.example .env
# 编辑 .env（见下一节）后启动：
python main.py
```

本地 API 文档：
- `http://localhost:8000/docs`

### 3. 配置后端与 AI

```bash
cd backend
# 编辑 .env：
#   AI_API_KEY=你的 DeepSeek API Key
#   AUTH_BOOTSTRAP_TOKEN=随机生成至少 32 字符的接入密钥
```

生成接入密钥：

```bash
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

`.env.example` 默认开启 `REQUIRE_TOKEN_FOR_READ=true`；开发调试时也可以显式设为 `false`。
无论是否开启读鉴权，写接口都需要扩展先完成“服务器接入认证”。

## 💡 使用指南

### Popup 弹窗能做什么

点击浏览器工具栏中的 BrowseMind 图标后，可以在弹窗中完成这些操作：

- 查看今日概览（访问次数、浏览时长）
- 查看 7 天统计（总访问、独立网站）
- 切换三种图表：分类占比 / 时间分布 / 每日趋势
- 查看今日分类与 7 天分类
- 查看最近访问记录
- 查看今日目标
- 查看时间黑洞与注意力曲线
- 执行刷新、打开仪表盘、同步、AI 分析

当前弹窗底部操作按钮为：
- **刷新**
- **仪表盘**
- **同步**
- **AI 分析**

### Dashboard 仪表盘能做什么

仪表盘是“数据展示为主，设置与操作为辅”的页面，适合更完整地查看最近 7 天数据：

- 今日访问 / 今日时长 / 7 天访问 / 独立网站
- 7 天趋势图
- 分类构成
- 时间分布
- 高频站点
- 同步、AI 分析、导出 JSON、清空本地数据
- 创建/删除今日目标
- 保存、恢复、测试后端 API 地址

### 本地使用流程

1. 安装扩展并正常浏览网页
2. 打开 popup 查看本地统计
3. 使用图表切换查看不同时段和分类分布
4. 如需更完整视图，点击“仪表盘”打开 Dashboard

即使没有后端，本地统计与图表仍然可以使用。

## ☁️ 云端同步

### 首次接入认证

服务端不再接受“任意客户端自报 token”。首次接入步骤：

1. 在服务器 `.env` 配置随机生成的 `AUTH_BOOTSTRAP_TOKEN` 并重启后端
2. 在仪表盘设置中填写 HTTPS 服务器地址（本机可用 http://localhost:8000），进入**服务器接入认证**
3. 填入同一个 `AUTH_BOOTSTRAP_TOKEN`，点击“绑定访问令牌”
4. 扩展会调用 `/api/auth/token` 换取独立的 `X-Auth-Token` 并只保存在本机

接入密钥仅用于本次绑定，不保存在扩展存储中，不会进入云端设置同步。若访问令牌失效，
重新按上述步骤绑定即可；无需把服务端密钥写进源码或提交到仓库。

### 首次同步

1. 确保后端服务已启动（本地或远程）
2. 点击 popup 或 dashboard 中的“同步 / 立即同步”按钮
3. 系统会自动生成用户 ID 并上传数据
4. 同步成功后，云端功能即可使用

### 同步后可用的功能

- AI 分析
- 时间黑洞检测
- 注意力曲线
- 今日目标进度更新
- 娱乐时间提醒 / 目标达成提醒

### 同步范围与升级

- 升级后，旧版令牌和自动同步标记不会自动授权联网。重新确认服务器并绑定后，才可连接。更换服务器或解除绑定会清除本机授权。解绑不会删除服务器已有数据或撤销服务器已发出的令牌。
- 绑定后可向该服务器发送用户 ID、网页域名与路径、标题、访问时间、时长、分类、选定偏好和规则。网址的查询参数、片段、账号密码、本地文件与快速笔记不随浏览记录上传。路径、标题和自定义规则仍可能含敏感内容，只绑定可信服务器。
- 同步不允许公网 HTTP 或重定向。服务器地址、令牌、自动同步开关、通知历史、本地保留天数不会随设置同步。

## 🤖 AI 智能分析

### 使用条件

- 后端服务已启动
- 已配置 DeepSeek API Key
- 已同步至少一部分浏览数据到云端

### 使用方式

1. 点击 popup 或 dashboard 中的“AI 分析”按钮
2. 等待约 5-10 秒
3. 查看分析结果：
   - **📝 行为总结**
   - **⚠️ 发现的问题**
   - **💡 优化建议**

### AI 分析示例

```text
📝 行为总结
你在过去7天主要浏览编程和学习类网站，占总时长的65%。
娱乐类网站占比30%，主要集中在晚上8点后。

⚠️ 发现的问题
• 娱乐时间过长，每天平均2.5小时
• 深夜浏览频繁，影响睡眠质量
• 社交网站访问过于分散，影响专注度

💡 优化建议
• 设置娱乐时间限制，每天不超过1.5小时
• 晚上10点后减少屏幕时间
• 使用番茄工作法，集中处理社交消息
```

## ⏰ 高级分析

高级分析现在是**自动加载**的，不再依赖单独的“刷新分析”或“高级分析”按钮。

### 时间黑洞检测

同步后，popup 会自动显示：
- 浪费时间占比
- 总浪费时间
- 前 3 个时间黑洞网站
- 长时间访问次数与最长单次停留

**什么是时间黑洞？**
- 单次访问超过 30 分钟的网站，通常会被识别为潜在时间黑洞。

### 注意力曲线

同步后，popup 会自动显示：
- 专注度分数
- 高效时段数量
- 个性化建议
- 24 小时注意力曲线图

**专注度计算方式：**
- 专注度 = 工作/学习类网站占比 × 100 - 娱乐类网站占比 × 50
- 分数越高表示越专注

### 无云端数据时的表现

如果当前用户还没有同步云端数据：
- 高级分析区域会显示空状态提示
- 不会把 404 当成致命错误
- 先同步后会自动更新

## 🎯 今日目标与提醒

### 创建目标

在 popup 或 dashboard 中都可以创建今日目标，可选类型包括：
- **每日学习时长**
- **每日娱乐时长限制**
- **每日编程时长**
- **每日社交时长限制**

创建时输入分钟数，系统会自动换算为秒并上传到后端。

### 目标追踪

- 后端根据已同步的浏览数据计算进度
- 后台脚本会定时更新目标进度
- 浏览记录变化后也会触发进度检查
- popup 和 dashboard 都会显示当前进度

### 自动提醒

系统会在以下情况下发送 Chrome 通知：
- 🎉 **目标达成**：学习 / 编程目标完成
- ⚠️ **时间提醒**：娱乐 / 社交时间接近限制或超标

## 📊 数据说明

### 数据存储
- **本地存储**：`chrome.storage.local`，默认保留最近 7 天
- **云端存储**：后端 SQLite 数据库 `backend/browsemind.db`
- **用户标识**：首次同步时自动生成 `userId`

### 数据采集规则
- 自动记录网页访问
- 忽略 `chrome://` 系统页面
- 忽略停留时间少于 3 秒的访问
- 每小时自动清理旧数据
- 安装后会尝试导入最近 7 天历史记录

### 分类规则

基于域名和关键词自动分类：
- **学习**：教育、文档、知识类网站
- **编程**：GitHub、LeetCode、技术博客
- **娱乐**：视频、游戏、音乐平台
- **社交**：社交网络、聊天工具
- **工具**：搜索、邮件、办公工具
- **其他**：未匹配的网站

## 🛠️ 技术栈

### 前端
- HTML5 + CSS3 + JavaScript
- 本地内置 `chart.min.js`
- Chrome Extension APIs
  - `chrome.storage`
  - `chrome.tabs`
  - `chrome.history`
  - `chrome.alarms`
  - `chrome.notifications`

### 后端
- FastAPI 0.104.1
- SQLAlchemy + SQLite
- Pydantic
- DeepSeek
- `httpx==0.27.2`

### 部署
- Ubuntu Server
- GitHub Actions CI/CD
- 通过 SSH 拉取代码、更新依赖、重启服务、健康检查

## ❓ 常见问题

### Q1: 插件无法加载？
**A:** 请确认：
1. Chrome 版本支持 Manifest V3
2. 已开启“开发者模式”
3. 选择的是包含 `manifest.json` 的仓库根目录

### Q2: 数据不显示？
**A:** 可能原因：
1. 刚安装插件，还没有足够浏览数据
2. 浏览时间太短（<3 秒）被过滤
3. 访问的是 `chrome://` 系统页面

**解决方法：**
- 正常浏览几个网页后再点“刷新”
- 打开 Dashboard 查看本地数据是否已累计

### Q3: 同步失败？
**A:** 检查：
1. 后端服务是否启动
2. 当前配置的 API 地址是否可访问
3. 浏览器控制台和后端日志是否有错误

**本地检查示例：**
```bash
curl http://localhost:8000
```

### Q4: AI 分析失败？
**A:** 可能原因：
1. 未配置 AI API Key
2. API Key 无效或额度不足
3. 后端依赖或网络异常

**解决方法：**
1. 检查 `.env` 文件
2. 检查后端依赖是否已正确安装
3. 查看后端启动日志

### Q5: 为什么高级分析没有结果？
**A:** 常见原因：
1. 还没有执行过云端同步
2. 当前 `userId` 在后端没有记录
3. 后端暂时不可达

**解决方法：**
1. 先点击“同步 / 立即同步”
2. 再重新打开 popup 或刷新 dashboard

### Q6: 目标进度不更新？
**A:** 可能原因：
1. 没有同步到云端
2. 后端服务未启动
3. 目标不是今天创建的

**解决方法：**
1. 执行一次同步
2. 确保后端地址正确
3. 删除旧目标并创建新的今日目标

### Q7: 通知不显示？
**A:** 请确认：
1. Chrome 通知权限已开启
2. 系统通知未被禁用
3. 已设置目标且后端可正常更新进度

### Q8: 时间统计为什么和真实感觉不完全一致？
**A:** 因为插件只能统计：
- 当前激活标签页的停留时间
- 浏览器处于前台时的使用时间

切换到其他应用、最小化浏览器、切换窗口焦点时不会继续计时。

## 🐛 故障排除

### 插件报错或界面异常
1. 打开 `chrome://extensions/`
2. 找到 BrowseMind
3. 点击“错误”查看日志
4. 点击“重新加载”重启扩展

### 后端无法启动
```bash
cd backend
pip install -r requirements.txt
python main.py
```

如果 8000 端口被占用，请先释放对应进程后再启动。

### 数据库异常
```bash
rm backend/browsemind.db
python backend/main.py
```

### GitHub Actions 部署失败
请检查：
1. GitHub Secrets 是否配置正确
2. 服务器 SSH 是否正常
3. Actions 日志中的依赖安装、服务重启、健康检查输出

## 📝 开发说明

### 扩展开发
1. 修改前端源文件后执行 `npm run build`
2. 去 `chrome://extensions/` 重新加载插件
3. 运行 `npm test`（当前 111 个前端测试）
4. 使用 Dashboard 验证本地数据路径和后端已连接路径

### 后端开发
```bash
cd backend
pip install -r requirements-dev.txt
uvicorn main:app --reload --host 0.0.0.0 --port 8000
```

本地文档：
- `http://localhost:8000/docs`

运行后端测试：

```bash
cd backend
python -m pytest test_unit.py -q --timeout=30 -n 4
```

当前基线：后端 136 passed、前端 111 passed。`.github/workflows/ci.yml` 会在推送和 PR 上执行前后端测试与构建；
后端部署工作流会先等待 `backend-tests` 通过。运维部署、排障和备份恢复请见 [backend/OPERATIONS.md](backend/OPERATIONS.md)。

### 关键文件

```text
BrowseMind/
├── manifest.json
├── background.js
├── popup.html
├── popup.js
├── dashboard.html
├── dashboard.js
├── dataSync.js
├── dataProcessor.js
├── chart.min.js
├── backend/
│   ├── main.py
│   ├── database.py
│   ├── schemas.py
│   ├── ai_analyzer.py
│   ├── advanced_analyzer.py
│   ├── requirements.txt
│   └── browsemind.db
└── .github/workflows/deploy.yml
```

## 📄 License

MIT
