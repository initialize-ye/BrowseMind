# BrowseMind 后端运维手册

> 面向**一个人维护**的个人自用项目。不上架、不考虑高并发，目标是：
> **能轻松部署、能一键启动、能自己诊断、能自动恢复。**

> 📁 当前线上部署目录是 `/home/ubuntu/BrowseMind/backend`，由 `browsemind.service`
> 以 `ubuntu` 用户运行；下文示例里的 `/var/www/browsemind` 请按实际路径替换。

---

## 目录

- [0. 30 秒速查](#0-30-秒速查)
- [1. 现在服务连不上？先看这里](#1-现在服务连不上先看这里)
- [2. 从零部署](#2-从零部署)
- [3. 配置 .env](#3-配置-env)
- [4. 启动方式](#4-启动方式)
- [5. 设置开机自启 + 崩溃自动重启（systemd）](#5-设置开机自启--崩溃自动重启systemd)
- [6. 日志查看](#6-日志查看)
- [7. 常见问题排查](#7-常见问题排查)
- [8. 数据库备份与恢复](#8-数据库备份与恢复)
- [9. 关于 HTTPS](#9-关于-https)
- [10. 日常维护清单](#10-日常维护清单)
- [附录：文件清单](#附录文件清单)

---

## 0. 30 秒速查

| 我想… | 命令 |
|---|---|
| **一键体检（先跑这个）** | `cd backend && ./venv/bin/python doctor.py` |
| 诊断「外网连不上」 | `./venv/bin/python doctor.py --remote 你的服务器IP` |
| 看服务状态 | `sudo systemctl status browsemind --no-pager -l` |
| 看实时日志 | `sudo journalctl -u browsemind -f` |
| 只看报错 | `sudo journalctl -u browsemind -p err -n 100 --no-pager` |
| 重启 | `sudo systemctl restart browsemind` |
| 备份数据库 | `bash backup_db.sh` |
| 恢复数据库 | `bash backup_db.sh --list` 然后 `--restore <文件>` |
| 前台启动（看报错最直观） | `bash start.sh` |
| 修好环境（venv/依赖/.env/systemd） | `sudo bash init_server.sh` |

---

## 1. 现在服务连不上？先看这里

### 第一步：分清是「网络层」还是「服务层」问题

在**你自己的电脑**上跑：

```bash
cd backend
python doctor.py --remote 119.29.55.112
```

它会告诉你卡在哪一层。**三种结果对应三种完全不同的修法**：

| doctor 输出 | 含义 | 怎么修 |
|---|---|---|
| `TCP 连接超时（包被丢弃）` | 包发出去没回应 → **防火墙/云安全组拦了** | [看这里](#情况-a-tcp-超时防火墙问题) |
| `连接被拒绝（端口可达但没人监听）` | 网络通的，但**服务没启动** | [看这里](#情况-b-连接被拒绝服务没启动) |
| `TCP 可连接` 但 HTTP 报错 | 服务在跑，是**应用层**问题（403/401/CORS） | [看第 7 节](#7-常见问题排查) |

> 💡 **关键经验**：`超时` 和 `被拒绝` 是两回事。
> - **超时** = 包被静默丢弃 → 几乎一定是安全组/防火墙
> - **被拒绝** = 收到 RST → 网络通的，服务没在监听
>
> 很多人把「超时」当成「服务没启动」，去重启服务，浪费时间。

### 情况 A：TCP 超时（防火墙问题）

**最常见**，尤其是新买的云服务器。按顺序查：

1. **云控制台安全组**（占 80% 的情况）
   云服务器（腾讯云/阿里云/华为云…）默认只放行 22/80/443，**8000 需要自己加**。
   - 登录云控制台 → 找到实例 → 安全组 / 防火墙 → 入站规则 → 添加
   - 协议 `TCP`，端口 `8000`，来源 `0.0.0.0/0`（自用；讲究点就填你家宽带的公网 IP）

2. **服务器本机防火墙**
   ```bash
   sudo ufw status                 # 看 8000 有没有放行
   sudo ufw allow 8000/tcp         # 没有就加
   ```

3. **确认服务监听的是 `0.0.0.0` 而不是 `127.0.0.1`**
   ```bash
   sudo ss -ltnp | grep 8000
   # 想要：0.0.0.0:8000   ← 对外可访问
   # 如果是 127.0.0.1:8000 ← 只有本机能访问，外网必然超时
   ```

### 情况 B：连接被拒绝（服务没启动）

登录服务器（SSH 能连说明机器活着）：

```bash
cd /var/www/browsemind/backend   # 换成你的实际路径
./venv/bin/python doctor.py      # 全量体检，直接告诉你哪一项坏了
```

常见原因与修法：

```bash
# 服务没起来
sudo systemctl status browsemind --no-pager -l
sudo journalctl -u browsemind -n 50 --no-pager   # 看真实报错

# 依赖没装全 / venv 丢了
sudo bash init_server.sh                          # 一键修好环境

# 根本没装 systemd 服务（服务器重启后就不会自己起来）
sudo bash install_service.sh

# 端口被别的东西占了
sudo ss -ltnp | grep 8000
```

### 情况 C：SSH 也连不上

服务器可能关机/重启中，或安全组连 22 都没放行。登录云控制台看实例状态。

---

## 2. 从零部署

### 前置

- 一台 Ubuntu 服务器（20.04 / 22.04 / 24.04 都行）
- 能 SSH 登录
- 代码已经传到服务器上

### 步骤

```bash
# 1) 把代码弄到服务器上（二选一）
git clone <你的仓库地址> /var/www/browsemind
# 或从本地 scp：
#   scp -r backend/ user@服务器IP:/var/www/browsemind/

# 2) 进 backend 目录
cd /var/www/browsemind/backend

# 3) 一键部署（系统包 + venv + 依赖 + .env + systemd + 防火墙）
sudo bash deploy.sh
```

`deploy.sh` 做完会**自动跑一次 doctor 自检**，并提示外网连不上时该查什么。

> ⚠️ `deploy.sh` 里有个**救命的设计**：启用 ufw 防火墙前会**先放行 22/tcp**。
> 否则默认策略拒绝入站，你会把自己锁在服务器外面，只能去云控制台用 VNC 救。

### 手动部署（不想用脚本）

```bash
sudo apt-get update
sudo apt-get install -y python3 python3-venv python3-pip curl

cd /var/www/browsemind/backend
python3 -m venv venv
./venv/bin/python -m pip install --upgrade pip
./venv/bin/python -m pip install -r requirements.txt

cp .env.example .env
nano .env                       # 填 AI_API_KEY

sudo bash install_service.sh    # 装 systemd，开机自启 + 崩溃重启
```

> ⚠️ **不要** `pip install -U` 升级依赖：`requirements.txt` 锁定了
> `httpx==0.27.2`、`openai==1.3.0`，升级会破坏现有测试。
> **不要**用 `gunicorn -w 4`：多进程同时写一个 SQLite 文件会频繁
> `database is locked`。单进程 uvicorn 对个人自用完全够。

---

## 3. 配置 .env

```bash
cd /var/www/browsemind/backend
cp .env.example .env
nano .env
chmod 600 .env          # 里面有 API Key，别让其他用户读到
```

### 最小配置（个人自用）

```ini
AI_API_KEY=sk-你的DeepSeek密钥
AUTH_BOOTSTRAP_TOKEN=用 secrets.token_urlsafe(32) 生成的随机值
ENV=development
```

`ENV=development` 意味着：
- **不强制 HTTPS**（直连 `http://IP:8000` 就能用）
- CORS 放行任意 Chrome 扩展源
- 读接口默认不强制 token（显式设置 `REQUIRE_TOKEN_FOR_READ=true` 可开启）

启动服务后，打开扩展仪表盘 →「设置 → 服务器接入认证」，把同一个
`AUTH_BOOTSTRAP_TOKEN` 填进去并点击“绑定访问令牌”。扩展会换取自己的
`X-Auth-Token` 并保存在本机；之后同步、目标、设置等写操作都靠它鉴权。
**不再支持客户端凭空自报 token 自动绑定。**

### 完整项说明

| 变量 | 默认 | 说明 |
|---|---|---|
| `AI_API_KEY` | 无 | **必填**。缺了 AI 分析和定时报告返回 500 |
| `AUTH_BOOTSTRAP_TOKEN` | 空 | **首次接入必填**。至少 32 字符的随机密钥；`/api/auth/token` 必须校验它才会签发扩展访问令牌 |
| `AI_MODEL` | `deepseek-flash` | 可用 `deepseek-flash` / `deepseek-v4-pro`。⚠️ `deepseek-chat`/`deepseek-reasoner` 已停用；`deepseek-v4-flash` 只是临时兼容别名 |
| `AI_PROVIDER` | `deepseek` | 固定 DeepSeek，**建议直接删掉这一行** |
| `ENV` | `development` | `development` 宽松 / `production` 严格 |
| `REQUIRE_HTTPS` | 跟随 ENV | `true` 时明文 HTTP 的写接口和 `/api/export` 返回 **403** |
| `REQUIRE_TOKEN_FOR_READ` | 开发 false / 生产 true | `true` 时读接口也要 `X-Auth-Token` |
| `TRUSTED_PROXY_IPS` | `127.0.0.1,::1` | 仅信任这些反代地址发来的 `X-Forwarded-Proto`；反代在别的机器时填它的 IP/CIDR |
| `ALLOWED_EXTENSION_IDS` | 空 | 32 位小写 a-p 的扩展 ID，逗号分隔 |
| `ALLOWED_ORIGINS` | 空 | 额外允许的网页源 |
| `DATA_RETENTION_DAYS` | `30` | 数据保留天数，每天 3 点自动清理 |
| `LOG_LEVEL` | `INFO` | `DEBUG`/`INFO`/`WARNING`/`ERROR` |

> ⚠️ **自用场景不需要 HTTPS 强制**。保持 `ENV=development` 即可，
> 否则直连 HTTP 会一路 403。详见[第 9 节](#9-关于-https)。

### 怎么拿扩展 ID

Chrome 打开 `chrome://extensions` → 开启开发者模式 → 找到 BrowseMind → 复制「ID」
（一串 32 位小写字母，范围 a-p）。

> 只有想**收紧** CORS 时才需要填。不填的话开发环境放行任意扩展，最省事。

---

## 4. 启动方式

### 方式一：systemd（推荐，长期运行）

```bash
sudo systemctl start browsemind
sudo systemctl status browsemind
```

### 方式二：前台启动（调试用，报错最直观）

```bash
cd /var/www/browsemind/backend
bash start.sh
```

启动前会自动检查：Python/venv → `.env` → 依赖 → 数据库写权限 → **端口占用**。
任何一项不对都会给中文报错 + 修复命令，不会闷头失败。

```bash
PORT=8001 bash start.sh          # 换端口
RELOAD=1 bash start.sh           # 开发模式，改代码自动重载
bash start.sh --check            # 只做检查不启动
```

### 方式三：Windows 本地开发

```bat
start.bat
start.bat --check
```

---

## 5. 设置开机自启 + 崩溃自动重启（systemd）

### 一键安装

```bash
cd /var/www/browsemind/backend
sudo bash install_service.sh
# 或指定参数：
sudo bash install_service.sh --user ubuntu --port 8000
```

脚本会：挑运行用户（优先目录属主，不用 root）→ 修权限 → 渲染模板 →
`daemon-reload` → `enable`（开机自启）→ 启动 → **验证 `/health` 返回 200**。

可以反复执行，幂等。

### 模板要点（`browsemind.service`）

| 配置 | 值 | 为什么 |
|---|---|---|
| `Restart=always` | 崩溃自动重启 | 一个人维护的核心：服务挂了不用你半夜爬起来 |
| `RestartSec=5` | 隔 5 秒重启 | 避免配置错误时疯狂刷日志 |
| `StartLimitBurst=5` / `IntervalSec=600` | 10 分钟内最多 5 次 | 防止无限崩溃循环 |
| `WorkingDirectory=<backend>` | **必须是 backend 目录** | `database.py` 用相对路径 `sqlite:///./browsemind.db`，工作目录不对会**悄悄建一个空库**，旧数据看起来像丢了 |
| `User=<普通用户>` | 不用 root | 权限最小化 |
| `EnvironmentFile=-<backend>/.env` | 前缀 `-` | 文件不存在也不报错 |
| `MemoryMax=1G` | 内存上限 | 异常时不会把机器拖死 |
| 单进程 uvicorn | 不用 gunicorn -w 4 | SQLite 单文件，多进程会抢写锁 |

> 🔴 **`WorkingDirectory` 是最容易踩的坑**。如果服务「启动了」但数据全没了，
> 第一件事就是检查它是不是在别的目录跑、另建了一个空 `browsemind.db`。

### 手动安装

把 `browsemind.service` 里的 `@@BACKEND_DIR@@` / `@@USER@@` / `@@PORT@@` / `@@HOST@@`
替换掉，存成 `/etc/systemd/system/browsemind.service`，然后：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now browsemind
```

### 卸载

```bash
sudo bash install_service.sh --uninstall
```

（只删服务，不动代码和数据库）

---

## 6. 日志查看

全部日志走 journald。

```bash
# 实时跟踪（排查时开着它）
sudo journalctl -u browsemind -f

# 最近 200 行
sudo journalctl -u browsemind -n 200 --no-pager

# 只看错误（最常用）
sudo journalctl -u browsemind -p err -n 100 --no-pager

# 只看警告及以上
sudo journalctl -u browsemind -p warning --no-pager

# 本次开机以来的日志
sudo journalctl -u browsemind -b --no-pager

# 上一次开机（服务崩溃重启前）的日志
sudo journalctl -u browsemind -b -1 --no-pager

# 指定时间段
sudo journalctl -u browsemind --since "2026-12-05 03:00" --until "2026-12-05 04:00"

# 搜关键词
sudo journalctl -u browsemind | grep -i "配置校验"
sudo journalctl -u browsemind | grep -i "CORS"

# 清历史日志（磁盘紧张时）
sudo journalctl --vacuum-size=200M
sudo journalctl --vacuum-time=7d
```

### 日志里有什么

| 关键字 | 含义 |
|---|---|
| `[配置校验]` | 启动时的配置检查结果，**警告不代表启动失败** |
| `CORS 策略:` | 启动时打印实际生效的 CORS 配置 |
| `拒绝明文 HTTP 请求` | `REQUIRE_HTTPS=true` 拦了请求 → 403 |
| `缺少认证 token` | 401 |
| `数据库初始化完成` | 迁移跑完了 |
| `迁移：已添加 xxx 列` | 增量迁移生效（幂等，重复执行安全） |

---

## 7. 常见问题排查

> 通用起手式：`./venv/bin/python doctor.py`

### 7.1 端口不通 / 外网连不上

见[第 1 节](#1-现在服务连不上先看这里)。记住口诀：
**超时查安全组，被拒绝查服务。**

### 7.2 CORS 被拒（浏览器控制台报 CORS error）

现象：扩展同步失败，F12 里看到
`Access to fetch at ... from origin 'chrome-extension://xxx' has been blocked by CORS policy`

原因与修法：

```bash
# 看当前生效的 CORS 策略
sudo journalctl -u browsemind | grep "CORS 策略"
```

- **配了 `ALLOWED_EXTENSION_IDS` 但 ID 不对** → 扩展 ID 必须是 32 位小写 a-p。
  重新从 `chrome://extensions` 复制，改完**重启服务**。
- **`ENV=production` 且没配 `ALLOWED_EXTENSION_IDS`** → 生产模式拒绝所有扩展源。
  要么加上你的扩展 ID，要么改成 `ENV=development`。
- **从网页（非扩展）访问** → 需要把网页源加进 `ALLOWED_ORIGINS`。

```bash
sudo systemctl restart browsemind    # 改完 .env 必须重启才生效
```

### 7.3 401 Unauthorized

401 = 认证问题。`/health`、`/`、`/docs` 是免认证的，**它们返回 401 说明前面有反代在鉴权**。

| 报错信息 | 原因 | 修法 |
|---|---|---|
| `缺少认证 token（X-Auth-Token header）` | 读鉴权已开启但请求没带 token，或扩展尚未绑定访问令牌 | 打开仪表盘「设置 → 服务器接入认证」，填写服务端 `AUTH_BOOTSTRAP_TOKEN` 并点击“绑定访问令牌” |
| `token 无效或已失效，请在仪表盘…重新绑定` | token 被吊销或不在库里 | 用同一接入密钥重新绑定；旧 token 不会再被自动注册 |
| `缺少或无效的服务端接入密钥（X-Bootstrap-Token）` | 扩展里填的接入密钥与服务端不一致 | 核对 `AUTH_BOOTSTRAP_TOKEN`，重启后端后重新绑定 |
| `服务端未配置 AUTH_BOOTSTRAP_TOKEN...` → 这是 503 | 服务端还没配置接入密钥 | 在 `.env` 配置至少 32 字符的 `AUTH_BOOTSTRAP_TOKEN` 并重启服务 |
| `token 与目标用户不匹配` → 这是 403 | 拿 A 的 token 访问 B 的数据 | 检查扩展里的 user_id |

`REQUIRE_TOKEN_FOR_READ=true` 时，**读接口**也会要 token。
生产环境默认就是 `true`；开发环境不想处理 token 时可显式设为 `false`（写接口仍然要求 token）。

```bash
# 手工用服务端接入密钥领取一个 token（把占位符换成 .env 里的值）
curl -X POST http://127.0.0.1:8000/api/auth/token \
  -H 'Content-Type: application/json' \
  -H 'X-Bootstrap-Token: 你的AUTH_BOOTSTRAP_TOKEN' \
  -d '{"user_id":"test-user"}'
```

### 7.4 403 Forbidden

两种可能，**看响应体区分**：

| 响应体 | 原因 | 修法 |
|---|---|---|
| `检测到明文 HTTP 传输，用户数据必须通过 HTTPS 上传` | `REQUIRE_HTTPS=true` 拦了 | 自用：`.env` 里设 `REQUIRE_HTTPS=false`（或 `ENV=development`）后重启 |
| `token 与目标用户不匹配` | 越权访问 | 检查 user_id 与 token 是否配对 |

```bash
# 确认当前是否强制 HTTPS
grep -E 'ENV|REQUIRE_HTTPS' .env
sudo journalctl -u browsemind | grep "拒绝明文 HTTP"
```

### 7.5 AI 功能返回 500

```bash
grep AI_API_KEY .env                            # 是不是空/占位符
sudo journalctl -u browsemind | grep -i "配置校验"
```

- `AI_API_KEY` 没配或还是 `your-...` → 填真实密钥
- `AI_MODEL` 是 `deepseek-chat`/`deepseek-reasoner` → 已停用，改 `deepseek-flash`；`deepseek-v4-flash` 也建议改成 `deepseek-flash`
- 配对了还 500 → 看日志里的具体异常（网络/额度/密钥失效）

> 注意：AI 不可用时会**回退到规则分析**，浏览记录同步不受影响。

### 7.6 `database is locked`

```bash
sudo systemctl stop browsemind
sleep 2
sudo systemctl start browsemind
```

别用多 worker（gunicorn -w 4）就不会反复出现。

### 7.7 数据「全没了」

大概率是 **`WorkingDirectory` 不对**，服务在别的目录另建了一个空库。

```bash
sudo systemctl show browsemind -p WorkingDirectory
# 必须是 backend 目录本身

# 全盘找一下真正的库在哪
sudo find / -name "browsemind.db" -size +100k 2>/dev/null
```

把有数据的那份挪到 backend 目录，或改 `WorkingDirectory` 后重启。

### 7.8 服务反复重启

```bash
sudo journalctl -u browsemind -p err -n 100 --no-pager
```

`StartLimitBurst=5` 会在 10 分钟内重启 5 次后放弃。看真实报错（依赖/端口/权限），
修好后 `sudo systemctl reset-failed browsemind && sudo systemctl start browsemind`。

### 7.9 改了 .env 不生效

`.env` 只在进程启动时读。**必须重启**：

```bash
sudo systemctl restart browsemind
```

### 7.10 定时任务/清理没跑

服务里每天 3 点清理过期数据（`DATA_RETENTION_DAYS`），并有定时周报/月报。
如果没跑，看启动日志有没有报错，或确认服务一直活着（没被反复重启打断）。

---

## 8. 数据库备份与恢复

### 为什么不能直接 `cp browsemind.db`

SQLite 在 WAL 模式下，最新的数据可能还留在 `browsemind.db-wal` 里**没合并进主文件**。
直接 `cp` 主文件会拿到一个**不完整的库**：能打开，但最近的数据丢了，严重时直接损坏。

`backup_db.sh` 用 SQLite 官方的**在线备份 API**（等价于 `sqlite3 .backup`），
会持锁保证一致性 —— **服务在跑也能安全备份**。备份完还会立刻做
`PRAGMA integrity_check`，不留「看起来成功其实损坏」的备份。

### 用法

```bash
cd /var/www/browsemind/backend

bash backup_db.sh                    # 备份到 ./backups/，自动校验
bash backup_db.sh --list             # 列出所有备份
bash backup_db.sh --verify           # 校验所有备份完整性
bash backup_db.sh --prune            # 只清理旧备份
bash backup_db.sh --keep 30          # 备份并保留最近 30 个（默认 14）
bash backup_db.sh --restore backups/browsemind_20261205_040000.db
```

### 恢复

```bash
bash backup_db.sh --list                      # 先看有哪些备份
bash backup_db.sh --restore <选中的备份文件>
```

恢复流程（脚本自动做）：
1. 校验备份文件完整性，**损坏就拒绝恢复**
2. 先把当前库备份成 `pre_restore_*.db`（恢复错了还能回退）
3. 停服务（避免恢复中被写）
4. 删掉 `-wal`/`-shm`，替换主文件
5. 重启服务

> 如果是 systemd 管的，脚本会自动停启；手动启动的话需要你自己重启。

### 备份频率建议

| 场景 | 频率 | 保留 |
|---|---|---|
| 每天用 | 每天 1 次 | 14 个（约两周） |
| 偶尔用 | 每周 1 次 | 8 个（两个月） |
| 换服务器/升级前 | 手动 1 次 | 长期留着 |

### 定时备份

```bash
crontab -e
```

加一行（每天凌晨 4 点）：

```cron
0 4 * * * cd /var/www/browsemind/backend && bash backup_db.sh >> /var/log/browsemind-backup.log 2>&1
```

### 异地备份（重要）

服务器上的备份在**同一块磁盘**上，磁盘坏了就一起没了。至少定期拉一份到本地：

```bash
# 在你自己电脑上执行
scp -r user@服务器IP:/var/www/browsemind/backend/backups/ ./browsemind-backups/
```

或者备份目录直接放另一块盘 / 对象存储。

### 别把备份提交到 git

仓库根 `.gitignore` 里确认有：

```
backups/
```

---

## 9. 关于 HTTPS

### 个人自用：不需要

保持 `ENV=development`，`REQUIRE_HTTPS` 就是关的。
直连 `http://服务器IP:8000` 一切正常。**别给自己找麻烦。**

> ⚠️ 如果误开了 `REQUIRE_HTTPS=true`，所有写接口和 `/api/export`
> 在明文 HTTP 下都返回 **403**，扩展同步全线失败。

### 想开 HTTPS（可选）

需要域名 + Nginx + Let's Encrypt。**最关键的一点：反代必须透传 `X-Forwarded-Proto`**，
否则后端以为请求是明文 HTTP，照样 403。

Nginx 配置要点：

```nginx
server {
    listen 443 ssl;
    server_name your-domain.com;

    ssl_certificate     /etc/letsencrypt/live/your-domain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/your-domain.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8000;

        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        # 🔴 必须有这一行，否则后端识别不出 HTTPS → 403
        proxy_set_header X-Forwarded-Proto $scheme;

        # 导出/上传可能较慢
        proxy_read_timeout 120s;
        proxy_send_timeout 120s;
    }
}
```

然后 `.env` 里：

```ini
ENV=production
REQUIRE_HTTPS=true
REQUIRE_TOKEN_FOR_READ=true
AUTH_BOOTSTRAP_TOKEN=你的随机接入密钥
TRUSTED_PROXY_IPS=127.0.0.1,::1
ALLOWED_EXTENSION_IDS=你的32位扩展ID
```

**开 HTTPS 的检查清单：**

- [ ] Nginx 有 `proxy_set_header X-Forwarded-Proto $scheme;`
- [ ] `ALLOWED_EXTENSION_IDS` 填了真实扩展 ID（生产模式默认拒绝所有扩展源）
- [ ] `REQUIRE_TOKEN_FOR_READ=true` 前，确认所有客户端都带了 `X-Auth-Token`
      （否则老客户端的读请求会全变 401）
- [ ] `AUTH_BOOTSTRAP_TOKEN` 已生成并只在服务器 `.env` 与扩展的接入设置中保存
- [ ] 反向代理不在本机时，`TRUSTED_PROXY_IPS` 已填写代理内网地址（否则后端不信任 `X-Forwarded-Proto`）
- [ ] 本机回环直连（`127.0.0.1`）不受 HTTPS 强制影响，健康检查照常可用
- [ ] 证书自动续期：`sudo certbot renew --dry-run`

```bash
# 验证反代透传是否生效
curl -I https://your-domain.com/health
curl -s http://127.0.0.1:8000/health     # 本机回环
sudo journalctl -u browsemind | grep "拒绝明文 HTTP"   # 有输出说明透传没生效
```

---

## 10. 日常维护清单

### 每周

```bash
cd /var/www/browsemind/backend
./venv/bin/python doctor.py     # 体检
bash backup_db.sh               # 顺手备份
```

### 每月

```bash
bash backup_db.sh --verify      # 确认备份真的能恢复
df -h                           # 磁盘
sudo journalctl --vacuum-time=30d   # 清老日志
```

### 升级代码后

```bash
cd /var/www/browsemind/backend
bash backup_db.sh                        # 先备份
git pull
./venv/bin/python -m pip install -r requirements.txt
sudo systemctl restart browsemind
./venv/bin/python doctor.py              # 确认没问题
```

> 数据库迁移是**幂等**的：`init_db()` 用 `create_all` + 逐条
> `ALTER TABLE`（重复执行会忽略 duplicate column）+ `CREATE INDEX IF NOT EXISTS`。
> 启动一次服务就自动补齐，重复启动安全。

> **安全升级提示**：旧版本可能通过匿名 `/api/auth/token` 或客户端自报 token
> 写入过无法追溯来源的 token。若服务曾暴露在公网，升级后请先停止服务，把
> `user_tokens.revoked` 全部置为 1（或清空 `user_tokens` 表），再重启服务，
> 并在 Dashboard「设置 → 服务器接入认证」用 `AUTH_BOOTSTRAP_TOKEN` 重新绑定本机。
> 否则旧 token 仍然有效。

### 跑测试

```bash
cd backend
python -m pip install -r requirements-dev.txt
python -m pytest test_unit.py -q --timeout=30 -n 4
# 期望：135 passed
```

> ⚠️ 不要升级 `httpx` / `openai`（`requirements.txt` 已锁定版本），会破坏测试。

---

## 附录：文件清单

| 文件 | 用途 |
|---|---|
| **`doctor.py`** | ⭐ 一键健康自检（纯标准库，服务崩了也能跑） |
| `doctor.sh` / `doctor.bat` | doctor 的 bash / Windows 包装器 |
| **`start.sh`** / `start.bat` | 加固版启动脚本（venv/依赖/.env/端口占用检查） |
| **`install_service.sh`** | 一键装 systemd 服务（自启 + 崩溃重启） |
| `browsemind.service` | systemd 服务模板（`@@占位符@@`） |
| **`backup_db.sh`** | 数据库在线备份 / 校验 / 恢复 |
| **`OPERATIONS.md`** | 本手册 |
| `deploy.sh` | 首次完整部署（系统包+环境+systemd+防火墙） |
| `init_server.sh` | 只修应用层环境（更快更安全） |
| `.env.example` | 配置模板 |

### doctor 能查什么

1. **运行环境** — Python 版本、操作系统、工作目录是否 backend（防「空库」坑）、虚拟环境
2. **配置 .env** — 文件存在/权限、`AI_API_KEY`（含占位符检测）、`AI_MODEL`（含停用模型检测）、`AUTH_BOOTSTRAP_TOKEN`、
   `ENV`、`REQUIRE_HTTPS`（会提醒 403 风险）、CORS 白名单格式校验
3. **依赖** — 10 个关键包能否 import、版本是否与 `requirements.txt` 一致、`pip check`
4. **数据库** — 存在性、读写权限、完整性、**表/列/索引是否需要迁移**、数据量
5. **端口与服务** — 8000 是否监听、谁占的、本机 `/health` 是否通（区分 403/503/端口被别的程序占）
6. **systemd** — 服务是否安装、是否 enable、是否 active、`Restart` 策略
7. **磁盘空间**
8. **冒烟测试**（`--smoke`）— `import main` 能否成功
9. **远程诊断**（`--remote IP`）— 区分超时/被拒绝/HTTP 层错误，精确定位「外网连不上」

每项都标 `OK` / `WARN` / `FAIL`，并给出**可直接复制的修复命令**。
退出码：0 = 无 FAIL，1 = 有 FAIL（可用于 CI）。
