# 灵果 Lingo AI

> **AI 编程时代的产品原型托管、全景画布、AI 评审与 MCP 协同平台**
>
> 把 Claude Code / Cursor / Codex 生成的 HTML / ZIP 原型拖进来，3 秒拿到永久分享链接、交互式页面关系全景图、访客定点批注、自动同步的双语 PRD，以及可被任意 AI Agent 双向读写的远程 MCP Server。

<p align="center">
  <a href="https://lingo.newpm.ai"><strong>在线体验 Live Demo</strong></a> ·
  <a href="https://lingo.newpm.ai/mcp-guide"><strong>MCP / Skill 接入指南</strong></a> ·
  <a href="./docs/OPEN_CORE_GOVERNANCE.md"><strong>开源与商业治理</strong></a> ·
  <a href="./README.en.md"><strong>English README</strong></a> ·
  <a href="./SECURITY.md"><strong>安全说明</strong></a>
</p>

<p align="center">
  <img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-10B981.svg" />
  <img alt="Node.js 20+" src="https://img.shields.io/badge/Node.js-20%2B-339933.svg" />
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.7-3178C6.svg" />
  <img alt="MCP Streamable HTTP" src="https://img.shields.io/badge/MCP-Streamable%20HTTP-0F172A.svg" />
  <img alt="E2E Suites" src="https://img.shields.io/badge/E2E%20Suites-32%20Passing-10B981.svg" />
</p>

---

## 版本形态：开源社区版 vs Lingo Cloud 线上版

Lingo AI 采用清晰透明的 **Open-Core** 架构：公开社区发行版（`yangchen0226/lingo-ai`）100% 以 **MIT License** 开源，v1.0 基线功能永久开放；官方托管的 **[Lingo Cloud](https://lingo.newpm.ai)** 则为追求“零运维开箱即用、托管 AI 算力与企业级治理”的团队提供全托管云服务（云端私有扩展仅存在于独立私仓，不改变社区版 MIT 协议）。

| 能力维度 | 开源社区版（Self-Hosted · MIT） | Lingo Cloud 线上版（`lingo.newpm.ai`） |
| :--- | :--- | :--- |
| **开源许可** | 公开社区版 100% MIT License（可商用、自托管、自由二次开发） | 官方全托管 SaaS（独立私有云端扩展，不修改社区核心 MIT 协议） |
| **核心托管 / 全景画布 / 双语 PRD / 远程 MCP / 管理后台 v1** | ✅ 全量永久开源（含 8 工具 MCP、`lgs_` 源码拉取、口令与水印、`/admin` v1） | ✅ 全量包含并持续同步核心升级 |
| **AI 算力与多模型引擎** | 自备 OpenAI 兼容 API Key（BYOK）；无 Key 时使用本地确定性规则引擎 | ✅ 官方内置托管 AI 算力开箱即用，持续演进多模型容灾路由与额度计量 |
| **存储与配额** | 自有服务器磁盘与自定义基础配额档位 | ✅ 官方托管存储、更高套餐配额与云端用量/成本治理演进 |
| **独立预览域运维** | 自行配置独立预览域（`PREVIEW_ORIGIN`）、HTTPS 证书与反代 | ✅ 官方已托管独立无 Cookie 预览域与证书运维，面向多域集群扩展 |
| **品牌角标与白标** | 完全自主可控（无强制代码锁） | ✅ 托管版按套餐管理品牌角标与白标策略，持续增强风控与审计治理 |
| **团队协作 / SSO / 计费** | 单实例用户与基础角色权限 | 🗓️ 团队工作空间、企业 SSO（OIDC / SAML）与订阅账单中心（Cloud 规划中） |

**为什么团队选择 [Lingo Cloud (`https://lingo.newpm.ai`)](https://lingo.newpm.ai)？** 无需准备服务器、HTTPS 预览域名或采购调试大模型 API，打开即享 3 秒上线、内置托管 AI 评审与稳定外发体验；如果你需要完全内网私有化部署，直接按下方「快速开始」一键拉起即可。完整 21 项能力边界与治理承诺详见 [开源与商业治理规范](./docs/OPEN_CORE_GOVERNANCE.md)。

---

## 为什么做 Lingo AI？

在 Vibe Coding / AI 辅助产品设计时代，用 Claude Code、Cursor、Codex、v0 等工具几分钟就能做出高保真 HTML 多页原型，但**交付与评审的「最后一公里」依然很痛**：

- **发给老板/研发看很麻烦**：发 ZIP 解压路径错乱，发静态页又没有批注、密码保护、水印和版本管理；
- **多页原型看不清全局结构**：尤其是 JS 渲染壳、动态侧栏路由的多页原型，点来点去找不到全貌；
- **评审意见无法回流给 AI**：飞书/微信里截完图说“这里改一下”，研发和 AI Agent 还是得手动定位文件、对齐 PRD；
- **外部研发拉源码不安全**：想让协作者用 MCP 拉原型源码开发，却不想把整套账号权限或历史版本/评审记录全部暴露。

**Lingo AI（灵果）把整条链路做成了一个可私有化部署的轻量开源系统**，零外部依赖即可跑起来，开箱支持中 / EN 双语。

---

## 核心特性

### 1. 极速托管、永久短链与版本热更新
- **拖拽即上线**：支持直接拖入单个 `.html` 或多页 `.zip` 原型包（含 Vite / React / Vue 构建产物）；未登录先进入 30 分钟安全暂存，登录后自动认领成链。
- **同链热更新 & 一键回滚**：同一项目多次推送自动升级 `v1 → v2 → v3`，对外分享短链 `/p/:slug` 保持不变，随时回滚历史版本。
- **自动路径重写与 SPA 兜底**：自动将根绝对路径 `/assets/...`、CSS `url(/...)` 改写为相对路径，并支持 SPA History 路由刷新兜底。

### 2. 交互式全景画布（Panorama Canvas）
- **静态 HTML + JS 渲染双引擎解析**：不仅识别 `<a href>`，还内置线性词法扫描器解析内联/外部 JS 侧栏路由与页面守卫，自动划分需求分组与带文案的页面流转连线。
- **丝滑画布交互**：支持鼠标滚轮/双指捏合围绕光标缩放、画布拖拽平移、点击直达对应真机/桌面预览页。
- **卡片拖拽位置持久化**：按版本保存拖拽后的卡片布局到数据库（支持重置），热更新发布新版本时自动继承仍存在页面的位置。

### 3. 访客定点批注、AI 评审与双语活体 PRD
- **Closed Shadow DOM 悬浮工具栏**：访客在分享链接内即可切换手机视图、定点插图钉批注、查看 PRD 规范，或按 `⌘J` 直接向 AI 追问当前原型与 PRD 规则。
- **评审收件箱 + AI 合理性分析**：访客批注实时推送给作者，AI 自动识别合理性、重复项、模糊描述及与 PRD 的冲突，并生成可直接粘贴给 Coding Agent 的修改提示词。
- **双引擎 LLM 适配**：`LLM_MODEL` 默认 `deepseek-v4.1-flash`。支持 OpenAI 兼容接口与 SSE 流式输出，未配置 API Key 时使用本地确定性规则引擎。

### 4. 原生远程 MCP Server & Agent Skill（`Claude Code` / `Cursor` / `Codex`）
- **开箱即用**：内置 Streamable HTTP MCP 端点 `/mcp`、一键可读的 `/skill.md` 和零依赖 stdio 桥接包 `lingo-mcp-bridge.mjs`。
- **8 个核心 MCP 工具**：
  - 超过几 MB 的 ZIP 使用 `lingo_prepare_upload`，按返回的 curl 示例将本地文件直传到 `/api/mcp/upload`。使用一次性 `lup_` 票据，不传个人 PAT 或内联大段 base64。首次发布省略项目标识；同链接更新传原 `projectId` 或 `slug`。回执列出跳过的文件，并单独统计忽略的系统杂项。
  - `lingo_list_projects` / `lingo_get_project` / `lingo_list_files` / `lingo_pull_prototype` / `lingo_push_prototype`（个人 PAT `lgp_...`，读写自有项目、同链发布、读取 PRD 与批注）
  - `lingo_update_project_settings`：无需重新发布，即可分别开关访客悬浮工具栏（`shareToolbarEnabled`）和底部问答（`shareAiChatEnabled`），或调整水印、密码和有效期。
  - **`lingo_pull_shared_source`**（访客链接独立鉴权拉取源码）
- **独立 `lgs_` 源码鉴权码（免注册拉取）**：
  - 项目独立生成 288-bit `lgs_...` 源码鉴权码（数据库仅存 SHA-256 哈希，明文仅展示一次，与 4 位访问口令完全解耦，随时开关/重置/撤销）。
  - **免账号直连**：外部研发直接把 `lgs_...` 填作 MCP `Authorization: Bearer` 即可连接 `/mcp` 与大包 ZIP 下载（`GET /api/share/:slug/download`）。
  - **严格最小暴露面**：仅返回当前版本源文件与页面结构，**不暴露** PRD、批注、历史版本、访问统计或写入权限。

### 5. 独立无 Cookie 预览域与企业级安全架构
- **独立预览域加速（`PREVIEW_ORIGIN`）**：公开原型运行于独立无 Cookie 的预览域名，启用版本化路径 `/s/:slug/__v{n}/` 永久 `immutable` 缓存与悬停预取（Hover Prefetch），同时彻底隔离主站会话与同站 CSRF。
- **口令门禁与防篡改水印**：口令保护原型与后台只读安全预览严格留在不透明沙箱（无 `allow-same-origin`、`private, no-store`），内置 `MutationObserver` 守护防控制台删除水印。
- **完整企业级管理后台（`/admin`）**：RBAC 权限矩阵、RFC 6238 TOTP 双因素认证、高危操作二次验证（Step-Up）、动态配置中心（草稿 → Diff → 发布）、用户套餐/配额覆盖、风控申诉与防篡改 SHA-256 审计链。

---

## 系统架构

```mermaid
flowchart LR
  User["产品经理 / 访客浏览器"] --> App["主站 APP_ORIGIN\n工作台 · 鉴权 · API · /admin"]
  Agent["Claude Code / Cursor / Codex"] -->|"Bearer lgp_ / lgs_"| MCP["远程 MCP Server\nPOST /mcp · /skill.md"]
  User -->|"公开原型 /s/:slug/__vN/"| Preview["独立预览域 PREVIEW_ORIGIN\n无 Cookie · immutable 缓存 · 悬停预取"]
  App --> Core["Express + TypeScript 核心服务"]
  MCP --> Core
  Preview --> Core
  Core --> DB["SQLite (零配置) / PostgreSQL 16"]
  Core --> Storage["版本化原型文件存储 (DATA_DIR)"]
  Core --> LLM["OpenAI 兼容大模型 / 本地规则引擎"]
```

---

## 快速开始

### 方式一：本地零依赖启动（嵌入式 SQLite）

前置要求：**Node.js 20+**

```bash
git clone https://github.com/yangchen0226/lingo-ai.git
cd lingo-ai
npm install

# 1. 开发模式（前后端热重载）
npm run dev:server   # 后端默认 http://127.0.0.1:3100
npm run dev:client   # 前端默认 http://127.0.0.1:5173

# 2. 生产构建并启动
npm run build
PORT=3100 npm start
```

不配置 `DATABASE_URL` 时，系统自动使用嵌入式 SQLite 并持久化到 `data/lingo.sqlite`。

### 方式二：Docker Compose 生产部署（PostgreSQL 16 + Nginx）

```bash
git clone https://github.com/yangchen0226/lingo-ai.git
cd lingo-ai

# 1. 复制并配置环境变量（务必替换所有随机密钥、数据库密码和域名）
cp .env.example .env

# 2. 构建并后台启动
docker compose up -d --build

# 3. 健康检查
curl http://127.0.0.1/api/health
```

> 生产环境上线前请务必阅读 [SECURITY.md](./SECURITY.md)，开启 `STRICT_PROD_GUARD=true` 并为公开原型配置独立的 `PREVIEW_ORIGIN` HTTPS 域名。

---

## 接入 AI Agent（MCP / Skill）

### 给任意支持 Skill 的 Agent 一句话安装
直接把你部署实例的 `/skill.md` 发给 Agent（例如 Claude Code / Codex / Cursor）：

```text
请读取 https://your-domain.com/skill.md 并帮我配置 Lingo AI MCP
```

### Claude Code / Cursor 远程 HTTP 配置示例

```json
{
  "mcpServers": {
    "lingo": {
      "type": "http",
      "url": "https://your-domain.com/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_LGP_OR_LGS_TOKEN"
      }
    }
  }
}
```

- 填入个人 PAT（`lgp_...`）：可列举、拉取、查看批注/PRD 并同链热更新自己的原型，也可传 `shareUrl` + `authCode` 拉取他人分享源码。
- 填入项目独立源码鉴权码（`lgs_...`）：**无需注册灵果账号**，只读拉取该单个项目当前版本的源文件与页面结构。

---

## 自动化测试

项目内置 **32 组端到端（E2E）测试套件**（在独立临时目录运行，不影响本地 `data/lingo.sqlite`）：

```bash
npm test
```

覆盖安全解压与防路径穿越、邮箱认证、口令门禁、热更新与回滚、JS 渲染型多页全景图提取、画布布局持久化、AI 流式评审、独立预览域缓存隔离与同站 CSRF 防护、RBAC/TOTP 后台、远程 MCP、独立 `lgs_` 源码拉取、以及历史备份恢复兼容性。

---

## 文档与参与贡献

- 产品需求文档：[docs/PRD.md](./docs/PRD.md)
- 技术架构与安全规范：[docs/DEV_SPEC.md](./docs/DEV_SPEC.md)
- 后台控制台设计：[docs/ADMIN_DESIGN.md](./docs/ADMIN_DESIGN.md)
- 开源与商业治理规范：[docs/OPEN_CORE_GOVERNANCE.md](./docs/OPEN_CORE_GOVERNANCE.md)
- 安全策略与生产检查清单：[SECURITY.md](./SECURITY.md)
- 贡献指南：[CONTRIBUTING.md](./CONTRIBUTING.md)

欢迎提交 Issue 和 Pull Request！如果 Lingo AI 对你的产品设计与 AI 研发工作流有帮助，欢迎点一个 **Star** ⭐

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
