# CLAUDE.md

本文件为 Claude Code（claude.ai/code）在此仓库中工作时提供指引。

## 常用命令

### Chrome 扩展开发
- 在 `chrome://extensions/` 中将仓库根目录作为”已解压的扩展程序”加载。
- 源文件使用 ES module 语法（import/export），需要先构建才能在浏览器中运行：`npm run build`（生成 `dist/` 目录下的三个 bundle）。
- 修改源文件后需重新运行 `npm run build`，然后在扩展管理页重新加载插件。
- 本地验证弹窗交互时，直接使用扩展弹窗。
- 验证仪表盘时，通过扩展入口打开 `dashboard.html`，或直接作为扩展页面访问。
- 语法检查：`node -c background.js && node -c popup.js && node -c dashboard.js && node -c dataSync.js && node -c dataProcessor.js && node -c shared.js`
- 前端测试：`node test_frontend.js`（109 个测试，覆盖 DataProcessor、WebsiteClassifier、StatisticsAnalyzer、LocalAdvancedAnalyzer、Background 工具函数等）

### 后端开发
```bash
cd backend
pip install -r requirements-dev.txt
python main.py
```

本地启动后，API 文档地址：
- `http://localhost:8000/docs`

后端测试（需要 Python 3.11 和 `requirements-dev.txt`）：
```bash
cd backend
python -m pytest test_unit.py -q --timeout=30 -n 4
```
当前基线：136 passed。测试和构建由 `.github/workflows/ci.yml` 执行；后端部署前必须通过 `backend-tests`。

### AI 配置
```bash
cd backend
cp .env.example .env
# 然后在 .env 中填写 AI 提供商的密钥
```

### 部署
- 后端通过 GitHub Actions 在 `.github/workflows/deploy.yml` 中部署。
- 工作流仅在 `backend/**` 发生变化时自动触发，也支持手动触发。
- 当前线上目录是 `/home/ubuntu/BrowseMind`。部署任务先跑 `backend-tests`；通过后由 CI 生成 git bundle 并 SCP 到服务器 `/tmp`，SSH 端备份 SQLite、`git fetch` 该发布包、`reset --hard`、安装 `requirements.txt`、systemd 重启并做 `/health` 检查。服务器访问 GitHub 可能超时，所以部署不依赖服务器直连 GitHub。
- 数据库变更需考虑向后兼容；浏览记录按 `(user_id, url, visit_time)` 唯一。

## 高层架构

BrowseMind 由 Chrome 扩展前端和 FastAPI 后端两部分组成。

### 扩展端
- `manifest.json` 定义了 Manifest V3 扩展，使用 service worker 形式的后台脚本（`dist/background.bundle.js`），声明 popup UI、storage/history/tab/alarms/notifications 权限，并通过严格 CSP 仅允许本地脚本。
- 源文件使用 ES module 语法，通过 esbuild 打包为 IIFE bundle（`npm run build`）。`chart.min.js` 作为外部依赖不参与打包，HTML 中单独加载。
- `shared.js` 是 popup/dashboard 共用的工具模块（日期工具、图表调色板、分类颜色、`extractDomain` 等）。由于使用 `window.matchMedia`，**不能在 background.js（service worker）中导入**。
- `shared.css` 是 popup/dashboard 共用的设计令牌（OKLCH 色彩系统）和基础组件样式。
- `background.js` 是数据采集核心。它监听标签切换、标签更新、窗口焦点变化，统计当前标签停留时间，将浏览记录写入 `chrome.storage.local`，安装时导入最近历史记录，并定时调用后端更新目标进度。
- `popup.html` + `popup.js` 是主扩展界面。弹窗从本地存储读取浏览数据，在前端完成分类与聚合，渲染图表，触发同步与 AI 分析，加载目标数据，并展示来自后端的高级分析结果。
- `dashboard.html` + `dashboard.js` 是更大的分析与操作界面。仪表盘仍以本地数据展示为主，同时提供同步、AI 分析、目标管理、导出/清空数据、后端地址配置等操作。
- `dataSync.js` 是前后端通信桥梁。它负责创建或复用 `userId`，把本地记录转换为后端需要的结构，上传浏览数据，拉取服务端分析/统计，并检测后端连通性。
- `dataProcessor.js` 以及 popup/dashboard 使用的分类与统计辅助逻辑，负责在渲染前完成本地数据清洗、分类和聚合。
- `chart.min.js` 为本地内置资源，因为扩展 CSP 不允许从 CDN 加载 Chart.js。
- `build.js` 是 esbuild 构建脚本，将三个入口（popup.js、dashboard.js、background.js）打包为 `dist/` 下的 IIFE bundle。

### 后端
- `backend/main.py` 是 FastAPI 入口，暴露上传、记录查询、聚合分析、AI 分析、高级分析、用户目标 CRUD、目标进度更新等接口。
- `backend/database.py` 定义了基于 SQLite 的 SQLAlchemy 模型：
  - `BrowsingRecord`：上传后的浏览事件
  - `AnalysisReport`：保存的 AI 分析结果
  - `UserGoal`：每日目标与通知状态
- `backend/schemas.py` 定义上传、分析、AI、目标相关接口共用的 Pydantic 请求/响应结构。
- `backend/ai_analyzer.py` 负责基于 LLM 的行为总结与建议生成。
- `backend/advanced_analyzer.py` 负责规则型高级分析，如时间黑洞检测和注意力曲线分析。
- 后端数据默认保存在 `backend/browsemind.db`（SQLite）。

## 数据流
- 浏览行为先由 `background.js` 采集并保存到 `chrome.storage.local`。
- popup 与 dashboard 的统计展示主要基于本地存储计算，因此即使不连后端也能完成本地可视化。
- 首次接入时，用户在仪表盘「设置 → 服务器接入认证」填写服务端 `.env` 的 `AUTH_BOOTSTRAP_TOKEN`；仪表盘调用 `POST /api/auth/token`（`X-Bootstrap-Token`）换取服务端签发的访问令牌并存入本机 `authToken`。
- 用户触发同步后，`dataSync.js` 会把标准化后的记录上传到 `/api/upload`。
- AI 分析、高级分析、云端目标进度、提醒等服务端功能依赖当前 `userId` 已同步到后端的数据。

## 项目实现注意事项
- 命名规范：JS 文件/函数/变量用 camelCase，类名用 PascalCase，常量用 SCREAMING_SNAKE_CASE，模块级私有变量用 `_` 前缀（如 `_prefsCache`）。后端 Python 用 snake_case。
- `dataProcessor.js` 包含 5 个类：`DataProcessor`（数据清洗）、`WebsiteClassifier`（域名分类）、`StatisticsAnalyzer`（统计分析）、`LocalAdvancedAnalyzer`（本地高级分析：时间黑洞+注意力曲线）、`HabitScorer`（习惯评分）。
- 默认后端地址是 `http://119.29.55.112:8000`（自用部署，指向自己的服务器；明文 HTTP 有被链路窃听的风险，配 HTTPS 域名更安全），popup、dashboard、background 都允许通过 `chrome.storage.local.apiBaseUrl` 覆盖。
- 目标进度更新接口使用 query 参数，不是 JSON body：`/api/goals/{user_id}/update-progress?date=YYYY-MM-DD`。
- 当当前 `userId` 在后端还没有同步数据时，高级分析接口返回 404 是正常情况；前端应将其视为空状态，而不是致命错误。
- 由于使用 Manifest V3 CSP，不要在扩展页面中引入内联事件处理器或 CDN 脚本。
- 如果修改会影响 popup 或 dashboard 的 UI/交互，需要同时验证本地数据路径和已连接后端路径。
