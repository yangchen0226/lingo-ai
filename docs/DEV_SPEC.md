# 灵果（Lingo AI）技术架构、数据库设计与生产部署文档（DEV SPEC v1.0）

## 1. 生产级技术栈选型

针对「高并发静态原型文件流式托管 + 动态网关安全注入 + AI DOM 解析与 AI 评审 + 极简高帧率前端动效」的真实业务特征，采用轻量、高吞吐、易运维的全栈 TypeScript 架构：

| 层级 | 技术选型 | 选型理由（真实业务考量） |
| :--- | :--- | :--- |
| **前端工作台** | **React 18 + TypeScript + Vite** | 极速构建，配合原生 CSS Spring 物理曲线与玻璃态渲染，实现零卡顿的滑动胶囊、固定尺寸主登录页与无限流转画布 |
| **国际化（i18n）** | 轻量响应式双语引擎（`zh-CN` / `en-US`） | 零运行时包体积膨胀，支持工作台、主登录页、访客门禁页及悬浮胶囊实时无刷新切换 |
| **后端网关与 API** | **Node.js 20 LTS + Express + TypeScript** | 原生擅长处理 Multipart 流式上传、静态资源动态路由映射（`/s/:slug/*`）及 HTML 响应流实时注入 |
| **包解析与安全引擎** | **Multer + AdmZip + Cheerio** | 流式解压校验防 Zip 炸弹與路径穿越（`../`）；使用 Cheerio 服务端高速提取 HTML DOM 树、表单控件与 `<a href>` / `onclick` 跳转关系，生成带触发文案的页面关联图谱 |
| **数据库层** | **PostgreSQL 16（生产首选） / SQLite（单机零配置兜底）** | 统一异步 SQL 仓储层：Docker Compose 生产环境默认挂载 **PostgreSQL 16**；单机裸跑或开发测试自动回退持久化 SQLite，开箱即用 |
| **认证与短信** | **JWT (`HttpOnly` Cookie + Bearer) + Scrypt 哈希 + 可插拔短信网关** | 支持阿里云/腾讯云短信通道配置，并提供限流防刷（60s/手机号，IP 速率限制） |
| **大模型接入** | **OpenAI 兼容接口（DeepSeek / Qwen / GPT / NewAPI）+ 本地规则引擎双模** | 配置 `LLM_API_KEY` 与 `LLM_BASE_URL` 即调用真实大模型生成 PRD 与 RAG 问答；未配置时自动启用高可用 DOM 规则引擎兜底 |
| **反向代理与部署** | **Docker + Docker Compose + Nginx** | 支持 HTTPS 证书卸载、Gzip/Brotli 静态加速、大文件上传流控，以及主站域与预览沙箱域隔离 |

---

## 2. 系统总体架构图

```text
                        ┌─────────────────────────────────────────┐
                        │           Nginx 反向代理 / HTTPS         │
                        │  app.domain.com (主站) / *.view (预览域) │
                        └───────────────────┬─────────────────────┘
                                            │
                        ┌───────────────────▼─────────────────────┐
                        │        Lingo AI Core Server (Node 20)   │
                        │                                         │
                        │  ┌─────────────┐  ┌──────────────────┐  │
                        │  │ Auth & SMS  │  │ Staging & Claim  │  │
                        │  │ 手机/密码认证│  │ 未登录暂存30m认领│  │
                        │  └─────────────┘  └──────────────────┘  │
                        │  ┌─────────────┐  ┌──────────────────┐  │
                        │  │ Zip Sandbox │  │ Edge HTML Inject │  │
                        │  │ 解压清洗寻址│  │ 口令门禁/Shadow层│  │
                        │  └─────────────┘  └──────────────────┘  │
                        │  ┌─────────────┐  ┌──────────────────┐  │
                        │  │ DOM->Graph  │  │ PRD & Lingo AI   │  │
                        │  │ 页面关联图  │  │ 规格同步与AI评审│  │
                        │  └─────────────┘  └──────────────────┘  │
                        └─────────┬─────────────────────┬─────────┘
                                  │                     │
                   ┌──────────────▼─────┐      ┌────────▼──────────────┐
                   │ PostgreSQL 16 / DB │      │ 持久化静态存储卷 / OSS│
                   │ 用户/项目/版本/批注│      │ /data/storage/        │
                   └────────────────────┘      │  ├─ stagings/{token}/ │
                                               │  └─ projects/{id}/v1/ │
                                               └───────────────────────┘
```

---

## 3. 数据库表结构设计（DDL）

### 3.1 `users`（用户与套餐表）
```sql
CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(36) PRIMARY KEY,
  phone VARCHAR(24) UNIQUE NOT NULL,
  email VARCHAR(120) UNIQUE,
  password_hash TEXT,
  nickname VARCHAR(64) NOT NULL,
  plan VARCHAR(16) NOT NULL DEFAULT 'free',       -- free | pro | team
  is_verified BOOLEAN NOT NULL DEFAULT TRUE,      -- 手机号实名验证标记
  preferred_lang VARCHAR(8) NOT NULL DEFAULT 'zh',
  created_at BIGINT NOT NULL,
  last_login_at BIGINT NOT NULL
);
```

### 3.2 `sms_codes`（短信验证码与防刷表）
```sql
CREATE TABLE IF NOT EXISTS sms_codes (
  id VARCHAR(36) PRIMARY KEY,
  phone VARCHAR(24) NOT NULL,
  code_hash VARCHAR(128) NOT NULL,
  ip_address VARCHAR(64),
  expires_at BIGINT NOT NULL,
  used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sms_phone ON sms_codes(phone, created_at);
```

### 3.3 `upload_stagings`（未登录预上传暂存表 · 30m TTL）
```sql
CREATE TABLE IF NOT EXISTS upload_stagings (
  id VARCHAR(36) PRIMARY KEY,                     -- stagingToken
  original_filename VARCHAR(255) NOT NULL,
  storage_dir TEXT NOT NULL,
  entry_file VARCHAR(255) NOT NULL,
  file_count INTEGER NOT NULL,
  size_bytes BIGINT NOT NULL,
  panorama_json TEXT NOT NULL,                    -- 预解析的页面节点与跳转边
  dom_digest_json TEXT NOT NULL,                  -- 预解析的页面字段与交互摘要
  claimed_by VARCHAR(36),
  expires_at BIGINT NOT NULL,                     -- 超时由后台 GC 自动清理目录
  created_at BIGINT NOT NULL
);
```

### 3.4 `projects`（原型项目与外链权限主表）
```sql
CREATE TABLE IF NOT EXISTS projects (
  id VARCHAR(36) PRIMARY KEY,
  owner_id VARCHAR(36) NOT NULL,
  slug VARCHAR(64) UNIQUE NOT NULL,               -- 永久短链后缀 /p/:slug
  name VARCHAR(128) NOT NULL,
  current_version INTEGER NOT NULL DEFAULT 1,
  passcode_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  passcode VARCHAR(16) NOT NULL DEFAULT '8821',
  watermark_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  watermark_text VARCHAR(120) NOT NULL DEFAULT 'Lingo AI · Confidential',
  expiry_days INTEGER NOT NULL DEFAULT 7,         -- 7 | 30 | 0(永久)
  expires_at BIGINT,
  status VARCHAR(16) NOT NULL DEFAULT 'active',   -- active | paused | deleted
  total_views INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id);
```

### 3.5 `project_versions`（多版本静态快照与全景数据表）
```sql
CREATE TABLE IF NOT EXISTS project_versions (
  id VARCHAR(36) PRIMARY KEY,
  project_id VARCHAR(36) NOT NULL,
  version_num INTEGER NOT NULL,
  original_filename VARCHAR(255) NOT NULL,
  storage_dir TEXT NOT NULL,
  entry_file VARCHAR(255) NOT NULL,
  file_count INTEGER NOT NULL,
  size_bytes BIGINT NOT NULL,
  panorama_json TEXT NOT NULL,
  dom_digest_json TEXT NOT NULL,
  changelog TEXT,
  created_at BIGINT NOT NULL,
  UNIQUE(project_id, version_num)
);
```

### 3.6 `review_pins`（上下文图钉评审批注表）
```sql
CREATE TABLE IF NOT EXISTS review_pins (
  id VARCHAR(36) PRIMARY KEY,
  project_id VARCHAR(36) NOT NULL,
  version_num INTEGER NOT NULL,
  pin_index INTEGER NOT NULL,
  page_path VARCHAR(255) NOT NULL,
  x_percent REAL NOT NULL,
  y_percent REAL NOT NULL,
  author_name VARCHAR(64) NOT NULL,
  content TEXT NOT NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'open',     -- open | synced | resolved
  ai_verdict VARCHAR(16),                         -- valid | duplicate | unclear | conflict
  ai_reason_zh TEXT,
  ai_reason_en TEXT,
  ai_prompt_zh TEXT,                              -- copyable implementation prompt
  ai_prompt_en TEXT,
  ai_analyzed_at BIGINT,
  owner_seen_at BIGINT,                           -- NULL = unread push for the owner
  created_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pins_project ON review_pins(project_id);
```

> 兼容旧库：服务启动时对缺失列执行幂等 `ALTER TABLE review_pins ADD COLUMN ...`，SQLite 与 PostgreSQL 共用同一份迁移列表；已读/未读由 `owner_seen_at` 单一字段表达，避免额外通知表。

### 3.7 `prd_documents` & `visit_logs`（结构化 PRD 表 & 访问统计表）
```sql
CREATE TABLE IF NOT EXISTS prd_documents (
  project_id VARCHAR(36) PRIMARY KEY,
  based_on_version INTEGER NOT NULL,
  title VARCHAR(200) NOT NULL,
  rules_json TEXT NOT NULL,                       -- 结构化需求条目数组
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS visit_logs (
  id VARCHAR(36) PRIMARY KEY,
  project_id VARCHAR(36) NOT NULL,
  version_num INTEGER NOT NULL,
  device_type VARCHAR(16) NOT NULL,
  duration_sec INTEGER NOT NULL DEFAULT 0,
  ip_masked VARCHAR(32),
  visited_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_visits_project ON visit_logs(project_id, visited_at);
```

---

## 4. 核心 API 接口契约

### 4.1 认证与账号（Auth）
* `POST /api/auth/sms/send` — 发送短信验证码（含 60s 频率校验；开发环境回显测试码或支持配置的网关下发）
* `POST /api/auth/phone-login` — 手机号 + 验证码免密登录（未注册自动创建账号，可同时传入 `stagingToken` 自动认领刚上传的原型包！）
* `POST /api/auth/password-login` — 手机号/邮箱 + 密码登录（同样支持传入 `stagingToken` 认领）
* `POST /api/auth/password/set` — 已登录用户设置/修改登录密码
* `GET  /api/auth/me` — 获取当前登录用户信息与配额使用情况（`activeCount / maxQuota`）
* `POST /api/auth/logout` — 清除认证会话

### 4.2 上传、暂存认领与版本管理（Deploy & Projects）
* `POST /api/upload` — 上传 `.zip` 或 `.html`：
  * 若未登录：解压清洗解析后写入 `upload_stagings`，返回 `{ requiresAuth: true, stagingToken, previewSummary }`，前端据此平滑唤起 **Lingo AI 主登录页**；
  * 若已登录（新建或传入 `projectId` 热更新）：直接创建项目或为原项目新增 `vN+1` 版本并生成同步 PRD，返回完整项目与短链信息。
* `POST /api/projects/claim` — 登录态下凭 `stagingToken` 认领未登录时上传的暂存包。
* `GET  /api/projects` — 获取当前用户的项目列表。
* `GET  /api/projects/:id` — 获取单个项目的详情、版本历史、全景图节点连线、评审批注、自动生成 PRD 及今日访问洞察。
* `PATCH /api/projects/:id/settings` — 实时开关访问口令、刷新/自定义口令、开关动态水印、修改有效期或自定义 `slug`。
* `POST /api/projects/:id/rollback` — 一键将线上短链切换指向指定历史版本 `versionNum`。

### 4.3 评审批注推送、AI 判断、PRD 生成与 AI 评审
* `POST /api/projects/:id/pins` — 在原型页面新增图钉批注（支持内部成员与拥有口令权限的外部评审方）；单 IP 单项目每小时 30 条限流。访客批注默认 `owner_seen_at = NULL` 进入未读推送，作者自建批注视为已读；写入后异步执行 AI 判断。
* `POST /api/projects/:id/pins/mark-seen` — 作者打开评审收件箱时将本项目未读批注批量标记为已读，返回 `{ marked }`。
* `POST /api/projects/:id/pins/:pinId/analyze` — 作者手动重新执行 AI 判断（合理性 / 重复 / 描述清晰度 / PRD 冲突 + 双语理由 + 可复制实现提示词），返回最新批注。
* `PATCH /api/projects/:id/pins/:pinId` — 更新批注状态（`open` 待处理 / `resolved` 已解决 / `synced` 已入档 PRD），同时补记已读；批注状态变化后自动重算 PRD，但会**保留 `manual: true` 的人工微调条目**。
* `PATCH /api/projects/:id/prd` — 产品经理在线微调 PRD：提交 `{ title?, rules: PrdRule[] }`（1-80 条，逐字段长度与标签校验，`sourcePage` 防目录穿越），保存后全部条目标记 `manual: true`，返回最新项目全量数据。
* `GET  /api/projects/:id/public-prd` — 访客悬浮栏只读 PRD 规范源（需项目访问口令 Cookie 或项目所有者身份），返回 `{ title, basedOnVersion, updatedAt, rules }`。
* `POST /api/projects/:id/prd/regenerate` — 基于最新原型 DOM + 已采纳批注重新生成/更新结构化 PRD。
* `POST /api/projects/:id/ai/ask` — 外链访客 AI 评审问答：结合当前页面、原型拓扑、DOM 字段摘要、PRD 条目与评审记录回答，返回 `{ answer, citations, findings }`；按 IP + 项目 10 分钟 20 次限流，并受访问口令与有效期约束。
* `POST /api/projects/:id/ai/review` — 作者侧 AI 评审：对当前版本做整体审阅（页面结构、跳转关系、PRD 覆盖、空状态与异常边界），返回结论、引用与评审发现（每用户每小时 60 次）。

> AI 判断与评审均采用「OpenAI 兼容接口 + 本地确定性规则」双模：未配置 `LLM_API_KEY` 时，重复批注用文本相似度识别、笼统批注用规则识别、缺失 PRD/孤立页面/流程终点/未处理批注用结构化检查输出，保证离线可用。

### 4.4 外部访客托管网关（Hosted Prototype Gateway）
* `GET  /p/:slug` — 外部访客短链主入口：
  1. 校验项目是否存在及是否过期（`expires_at`）；
  2. 若开启 `passcode_enabled` 且未携带合法解锁签名 Cookie，渲染极简双语磨砂口令解锁页；
  3. 校验通过后记录脱敏访问日志（`visit_logs`），重定向或直出 `/s/:slug/<entry_file>`。
* `POST /p/:slug/unlock` — 校验访客输入的口令并签发 `HttpOnly` 访问凭证 Cookie；连续 5 次错误锁定该 IP+项目 10 分钟（`429 + retryAfterSec`，即使后续输入正确口令也继续拒绝直至冷却结束）。
* `POST /p/:slug/heartbeat` — 静默上报访客停留时长（用于计算平均阅读时长）。
* `GET  /s/:slug/*` — 静态原型沙箱文件网关：针对 `.html` 文件动态注入 `X-Robots-Tag: noindex` 与 `<script src="/__lingo_overlay.js">`（Shadow DOM 隔离水印 + 桌面/手机套壳切换 + 图钉批注层 + PRD 规范抽屉 + AI 评审问答抽屉 + PLG 轻角标）。
* `GET  /*`（Referer 兜底）— 当托管原型仍向站点根请求 `/assets/...` 等路径时，按 `Referer` 中的 `/s/:slug/` 定位项目版本目录并返回真实资源；平台自身 `/assets` 与 `/api`、`/p`、`/s` 路径不参与该兜底。

#### 4.4.1 托管 HTML / CSS 智能改写（零配置兼容真实构建产物）

1. **HTML 改写**：`rewritePrototypeHtml(html, relPagePath)` 逐标签改写 `src / href / poster / action / formaction / data / srcset` 中的根绝对路径；按当前页面目录深度生成 `../` 前缀（根页面直接去掉前导 `/`），`http(s)://`、`//`、`data:`、`#` 与平台路径（`/api`、`/p`、`/s`、`/__lingo_overlay.js`）原样保留；`<script>/<style>` 内容不被误改。
2. **CSS 改写**：`rewritePrototypeCss(css, relCssPath)` 改写 `url(/...)` 与字符串形式 `@import "/..."`，确保字体、背景图、遮罩等资源相对样式表位置正确解析。
3. **SPA History 回退**：无扩展名的深层路径（如 `/s/:slug/orders/123`）按“向上寻找最近 `index.html` → 项目入口文件”回退，并注入 `<base href="/s/:slug/...">`；带扩展名的资源缺失保持 404。
4. **嵌套 iframe 去重**：`/__lingo_overlay.js` 在任意帧先写入 `window.__LINGO_OVERLAY_MOUNTED__`，子帧检测 `window.parent.__LINGO_OVERLAY_MOUNTED__` 为真时直接退出，仅主原型帧渲染悬浮胶囊、水印、批注层、PRD 与 AI 评审抽屉。

#### 4.4.2 沙箱响应头与缓存策略

| 资源类型 | Cache-Control | 附加头 |
| :--- | :--- | :--- |
| HTML（含注入脚本） | `no-cache, max-age=0, must-revalidate` | `Content-Security-Policy: frame-ancestors 'self'`、`X-Frame-Options: SAMEORIGIN`、`X-Content-Type-Options: nosniff`、`X-Robots-Tag: noindex, nofollow` |
| 哈希资源（如 `index-Ab12Cd34.js` / `chunk.9f3ab1.js`） | `public, max-age=31536000, immutable` | 同上 |
| 普通 JS / CSS / JSON / map | `public, max-age=3600` | 同上 |
| 图片 / 字体 / 媒体 | `public, max-age=86400` | 同上 |

> HTML 强制 `no-cache` 确保热更新、口令/水印开关秒级生效；CSP 仅限制 `frame-ancestors`，不限制脚本与样式，避免破坏任意旧原型。

---

## 5. 关键安全防线设计

1. **防 Zip 炸弹与目录穿越**：
   * 逐条校验 Zip Entry 路径：`path.normalize` 后严禁以 `..` 开头或逃逸出目标目录；
   * 累计解压字节数超过上限（如 `150MB`）或文件总数超过 `1,500` 个立即中断并清理临时目录。
2. **Cookie 与 XSS 隔离**：
   * 平台主会话 Cookie 设置 `HttpOnly; SameSite=Lax; Path=/api`，托管在 `/s/:slug/*`（或独立预览子域名 `preview.yourdomain.com`）下的任意用户上传 JS **无法读取主站 JWT Cookie**，彻底阻断恶意 HTML 原型窃取其他用户身份。
3. **过期暂存包自动回收（GC Worker）**：
   * 服务端内置定时清理协程（每 10 分钟执行一次），自动删除 `upload_stagings` 中超过 30 分钟未登录认领的数据库记录与物理磁盘文件夹，防止未授权上传耗尽服务器磁盘。
4. **限流与防爆破（`server/rateLimit.ts`，进程内滑动窗口，可通过 `RATE_LIMIT_ENABLED=false` 关闭）**：

| 场景 | 维度 | 阈值 | 超限行为 |
| :--- | :--- | :--- | :--- |
| `POST /api/auth/sms/send` | IP | 10 次 / 10 分钟 | `429 SMS_RATE_LIMITED` + `retryAfterSec` |
| `POST /api/auth/sms/send` | 手机号 | 6 次 / 60 分钟（叠加 60s 冷却） | 同上 |
| `POST /api/auth/phone-login` | IP + 手机号（仅失败计数） | 15 分钟内 8 次失败 | `429 LOGIN_LOCKED`，锁定 15 分钟 |
| `POST /api/auth/password-login` | IP + 账号（仅失败计数） | 15 分钟内 8 次失败 | 同上 |
| `POST /p/:slug/unlock` | IP + 项目（仅失败计数） | 10 分钟内 5 次失败 | `429 UNLOCK_LOCKED`，锁定 10 分钟 |

5. **统一异常处理**：全局错误中间件识别 `LIMIT_FILE_SIZE` / `LIMIT_UNEXPECTED_FILE` / `LIMIT_FILE_COUNT` / `entity.parse.failed` / 损坏 Zip（`INVALID_ARCHIVE`）等，统一返回结构化双语 JSON（`{ error, message }`），服务端堆栈仅写日志不外泄；`/api` 未知路由固定返回 `404 API_NOT_FOUND`。
6. **委托代理可信度**：`app.set('trust proxy', 1)`，在 Nginx 场景下 `req.ip` 取真实客户端 IP，限流与脱敏访问日志均以真实 IP 为准。

---

## 6. 公网服务器部署指南（Docker Compose 一键上线）

### 6.1 服务器环境要求
* 操作系统：Ubuntu 22.04 / Debian 12 / CentOS Stream 9（推荐 2C4G 及以上）
* 已安装 `Docker` 与 `Docker Compose Plugin`
* 域名解析：将 `lingo.yourdomain.com`（A 记录）解析至服务器公网 IP

### 6.2 一键启动流程
```bash
# 1. 上传或克隆代码至服务器
cd lingo-ai

# 2. 复制并修改生产环境变量（务必修改 JWT_SECRET、POSTGRES_PASSWORD、PUBLIC_BASE_URL）
cp .env.example .env

# 3. 构建镜像并后台启动（包含 PostgreSQL 16 + Lingo AI 服务 + Nginx 反向代理）
docker compose up -d --build

# 4. 查看运行状态与健康检查
docker compose ps
curl http://127.0.0.1:8080/api/health
```
