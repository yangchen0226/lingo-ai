# 灵果（Lingo AI）管理后台生产级架构方案

> 本方案只做设计，不含代码改动。所有配置键命名统一为 `域.子域.字段`，落库时直接作为 `system_configs.config_key` 主键，环境变量映射关系在每行「现状来源」列标注。

---

## 一、总体架构与 P0 安全隔离设计

### 1.1 分层架构

```
                         ┌───────────────────────────────────────────────┐
  公网用户 / 访客        │  Edge: Nginx (TLS, 限流, 安全响应头)           │
                         └──────────────┬────────────────────────────────┘
                                        │ 按 Host 分流
      ┌─────────────────────────────────┼──────────────────────────────────┐
      │                                 │                                  │
      ▼                                 ▼                                  ▼
 app.lingo.app                    preview.lingo.app                  admin.lingo.app
 ┌──────────────────────┐   ┌───────────────────────────┐   ┌──────────────────────────┐
 │ React 主站 SPA        │   │ 纯静态/沙箱原型渲染         │   │ 管理后台 SPA（独立包）     │
 │ /           首屏      │   │ /s/:slug/*  (无 Cookie 域)  │   │ /admin/*                  │
 │ /p/:slug    画布      │   │ 强制 CSP sandbox           │   │ 独立 Cookie 作用域        │
 │ /login /register     │   │ 无 /api/admin 可达          │   │ 强制 MFA + IP 白名单       │
 └──────────┬───────────┘   └───────────┬───────────────┘   └────────────┬─────────────┘
            │ /api/*                     │ 仅 GET 静态资源 + 心跳          │ /api/admin/v1/*
            │                            │                                │
            └────────────┬───────────────┴────────────────────────────────┘
                         ▼
            ┌──────────────────────────────────────────────────────────┐
            │ Express + TypeScript 应用层                                │
            │ ┌────────────┬────────────┬────────────┬───────────────┐ │
            │ │ 公共 API    │ 作者 API    │ 管理 API    │ 内部任务/Worker│ │
            │ │ 访客面      │ JWT 会话    │ admin 会话  │ GC/扫描/备份   │ │
            │ └────────────┴────────────┴────────────┴───────────────┘ │
            │ 中间件链：Host 校验 → 安全头 → 限流 → 鉴权 → 权限 → 审计  │
            └────────────┬─────────────────────────────────────────────┘
                         ▼
      ┌──────────────────┴───────────────────┐
      │ 服务层                                │
      │ ConfigService(缓存+版本)  AuthService   │
      │ QuotaService              AIService    │
      │ UploadSandbox             SmsService   │
      │ AuditWriter               RiskEngine   │
      └──────────────────┬───────────────────┘
                         ▼
      ┌──────────────────┴───────────────────┐
      │ 数据层：PostgreSQL(生产) / sql.js(本地) │
      │ + 存储：本地磁盘 / S3 / OSS / COS       │
      │ + 缓存：进程内 / Redis（多实例时）       │
      └──────────────────────────────────────┘
```

### 1.2 域名与 Origin 隔离策略

三域模型是 P0 的根本解法，而不是可选项。

| 域 | 承载 | Cookie 域 | 允许访问的 API | 关键响应头 |
|---|---|---|---|---|
| `APP_ORIGIN`（app.lingo.app） | 主站、画布、登录、作者 API | `lingo.app`（`Domain=.lingo.app` 仅用于 app 子域会话） | `/api/*` | 常规 CSP |
| `PREVIEW_ORIGIN`（preview.lingo.app） | `/s/:slug/*` 原型静态资源 | **不设任何 Cookie** | 仅 `GET` 静态 + `POST /api/p/heartbeat`（跨域 `credentials: omit`） | `Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-modals; default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'`（**不含 allow-same-origin**） |
| `ADMIN_ORIGIN`（admin.lingo.app） | 管理后台 SPA + `/api/admin/v1/*` | `admin_session` **Host-Only**（不设 Domain） | 仅 `/api/admin/v1/*` | `Strict-Transport-Security`、`X-Frame-Options: DENY`、`Cross-Origin-Opener-Policy: same-origin` |

三层防护叠加：

1. **网络层**：`PREVIEW_ORIGIN` 的 Nginx server 块直接 `deny` 掉 `/api/admin/`（返回 404），从路由上抹掉可达性。
2. **应用层**：所有 `/api/admin/v1/*` 校验 `Host ∈ admin_origin` 且 `Origin === ADMIN_ORIGIN` 且 `Sec-Fetch-Site ∈ {same-origin, none}`；`admin_session` Cookie 为 `SameSite=Strict; HttpOnly; Secure; Path=/; __Host-` 前缀。
3. **浏览器层**：原型永远在 opaque origin 的 sandbox iframe 或独立域中运行，读不到 admin Cookie，也发不出带凭据的跨域请求；即使 `allow-same-origin` 被误加，独立域也保证 Cookie 不共享。

**三域模式下访客门禁与 Overlay API 协同**：
- 访客访问 `app.lingo.app/p/:slug` 完成口令校验后，服务端签发针对该项目的短时预览令牌（`preview_token`，作用域仅限单项目，不携带用户 `lingo_session`），重定向至 `preview.lingo.app/s/:slug/`；
- 原型内注入的 Overlay（批注、PRD 抽屉、访客问原型）携带该 `preview_token` 跨域调用 `app.lingo.app/api/public/projects/:id/*`（`credentials: 'omit'`，严格白名单 CORS），彻底杜绝在 `preview.lingo.app` 域出现任何用户或管理员 Cookie。

**现有 `docker-compose.yml` 需补齐透传的环境变量**：
当前 `docker-compose.yml` 遗漏了 `FREE_PROJECT_QUOTA`、`MAX_UPLOAD_MB_FREE`、`MAX_UPLOAD_MB_PRO`、`RATE_LIMIT_ENABLED` 四个已支持变量，P0 迁移配置中心时一并收口并补齐 `CONFIG_MASTER_KEY`、`APP_ORIGIN`、`PREVIEW_ORIGIN`、`ADMIN_ORIGIN`。

**本地单端口开发模式的兼容**：`APP_ORIGIN`/`PREVIEW_ORIGIN`/`ADMIN_ORIGIN` 三者相等（如 `http://localhost:3100`）时，自动切换到 Path 隔离模式：

- 原型走 iframe，`sandbox="allow-scripts allow-forms allow-popups"`（严格不带 `allow-same-origin`），因此仍是 opaque origin；
- `admin_session` Cookie 设 `Path=/api/admin/v1`，同一 Origin 下其他路径不可见；
- `/api/admin/v1/*` 额外要求自定义头 `X-Admin-Token`（从内存读取，不落 Cookie）做双提交，与 `SameSite=Strict` 共同阻断同源脚本伪造；
- 启动时若 `NODE_ENV=production` 且三域相同，**拒绝启动**并打印明确错误。

### 1.3 管理后台独立鉴权

| 机制 | 设计 |
|---|---|
| 会话载体 | `admin_session` JWT，独立签发密钥（`admin.session_secret`，与用户 `JWT_SECRET` 完全隔离），payload 含 `sub / role / perm_hash / tv(admin token_version) / sid` |
| 有效期 | 空闲 120 分钟 + 绝对上限 8 小时，两者取先到 |
| 第二因子 | TOTP 强制（`admin.mfa_required=true` 且生产不可关闭）；绑定后生成 10 个一次性恢复码 |
| 准入 | IP 白名单（CIDR 列表）+ 可选设备指纹；白名单外一律 404（不暴露存在性） |
| CSRF | Origin/Referer 强校验 + `X-Admin-Token` 双提交 + 所有写操作 `POST/PATCH/DELETE` 不接受 `text/plain` |
| 危险操作梯级验证（step-up） | 高危动作前 5 分钟内需重新输入密码 + TOTP，签发 `stepup_token`（一次性，绑定 `action` 与 `resource_id`） |
| 踢下线 | `users.auth_token_version` / `admins.token_version` 自增，所有校验比对版本号 |
| 登录防爆破 | 独立计数器（IP + 账号双维度），失败 5 次锁 15 分钟，锁定期间恒定延迟 1.5s |

**管理员安全预览恶意原型**（双保险）：

- 方案 A（主）：管理员在后台点击"安全预览"，服务端签发 `preview_only` 作用域的一次性短票据（60 秒），前端在新窗口打开 `preview.lingo.app`——该域无 admin Cookie，风险归零。
- 方案 B（备用，单端口环境）：预览在 `sandbox` 无 `allow-same-origin` 的 iframe 中进行，且管理后台 SPA 的 admin API 调用改为**从内存变量携带 Bearer**（不使用 Cookie），彻底消除「同源脚本代发请求」路径。
- 同时后台"安全预览"页面默认关闭剪贴板、禁止 `window.opener`、禁止下载。

---

## 二、RBAC 权限模型与审计合规

### 2.1 角色定义

| 角色 | 定位 | 典型人员 |
|---|---|---|
| `super_admin` | 全权，唯一可授予角色、轮换主密钥、恢复备份 | 创始人 / 技术负责人 |
| `ops_admin` | 日常运营：用户、项目、配额、配置发布（非密钥类） | 运营负责人 |
| `safety_moderator` | 内容安全：举报、下架、批注审核、黑名单；不可看账单与密钥 | 内容审核 |
| `billing_quota_ops` | 套餐、订单、配额覆盖、AI/短信成本；不可下架内容 | 商务 / 财务 |
| `auditor` | **只读**全部日志与配置快照，可导出审计证据，无任何写权限 | 合规 / 外部审计 |

### 2.2 权限点矩阵（`resource:action`）

| 权限点 | super | ops | safety | billing | auditor |
|---|---|---|---|---|---|
| `user:read` | Y | Y | Y | Y | Y |
| `user:update` | Y | Y | — | — | — |
| `user:ban_temp` | Y | Y | Y | — | — |
| `user:ban_permanent` [S] | Y | — | — | — | — |
| `user:quota_override` [S] | Y | Y | — | Y | — |
| `user:plan_change` | Y | Y | — | Y | — |
| `user:kyc_read` | Y | Y | — | Y | Y |
| `project:read` | Y | Y | Y | Y | Y |
| `project:suspend` | Y | Y | Y | — | — |
| `project:delete` [S] | Y | Y | — | — | — |
| `project:purge` [S][2P] | Y | — | — | — | — |
| `project:restore` | Y | Y | — | — | — |
| `project:force_public` | Y | Y | Y | — | — |
| `version:read` | Y | Y | Y | Y | Y |
| `version:purge` [S] | Y | Y | — | — | — |
| `report:read` | Y | Y | Y | — | Y |
| `report:resolve` | Y | Y | Y | — | — |
| `content:takedown_451` [S] | Y | — | Y | — | — |
| `appeal:decide` [S] | Y | Y | Y | — | — |
| `pin:moderate` | Y | Y | Y | — | — |
| `pin:delete` | Y | Y | Y | — | — |
| `config:read` | Y | Y | — | — | Y |
| `config:edit_draft` | Y | Y | — | — | — |
| `config:publish` [S] | Y | Y | — | — | — |
| `config:publish_secret` [S][2P] | Y | — | — | — | — |
| `config:rollback` [S] | Y | Y | — | — | — |
| `secret:rotate` [S][2P] | Y | — | — | — | — |
| `plan:read` | Y | Y | — | Y | Y |
| `plan:edit` | Y | Y | — | Y | — |
| `plan:price_change` [S][2P] | Y | — | — | — | — |
| `ai:usage_read` | Y | Y | — | Y | Y |
| `ai:budget_set` [S] | Y | Y | — | Y | — |
| `ai:key_rotate` [S][2P] | Y | — | — | — | — |
| `sms:template_edit` | Y | Y | — | — | — |
| `sms:key_rotate` [S][2P] | Y | — | — | — | — |
| `risk:blacklist_edit` | Y | Y | Y | — | — |
| `ratelimit:override` | Y | Y | — | — | — |
| `audit:read` | Y | Y | — | — | Y |
| `audit:export` [S] | Y | — | — | — | Y |
| `op:backup_run` | Y | Y | — | — | — |
| `op:restore` [S][2P] | Y | — | — | — | — |
| `op:cache_flush` | Y | Y | — | — | — |
| `op:job_rerun` | Y | Y | — | — | — |
| `admin:user_manage` [S] | Y | — | — | — | — |
| `role:grant` [S][2P] | Y | — | — | — | — |

`[S]` = 必须填写 `operation_reason`（≥ 10 字）并做 step-up 2FA
`[2P]` = 双人复核（发起人 + 另一名具备同权限者批准，24 小时未批准自动作废）

### 2.3 审计日志规范

- **表结构**：`admin_audit_logs` 追加写，无 UPDATE/DELETE API；数据库层用 `REVOKE UPDATE, DELETE` 或触发器拒绝。
- **防篡改链**：每条记录 `prev_hash` = 上一条 `entry_hash`，`entry_hash = SHA256(prev_hash || canonical_json(payload))`；每日生成 `daily_digest` 并通过告警渠道外发，事后可验证完整性。
- **必记字段**：`actor_admin_id、actor_role、action、resource_type、resource_id、before_snapshot、after_snapshot、operation_reason、ip_masked、ua_hash、request_id、stepup_verified、result、created_at`。
- **脱敏**：`before/after` 中凡命中敏感键模式（`*_secret、*_key、*_password、*_token、*api_key*、dsn`）一律替换为 `"***"`，只记录 `enc:key_id + 末尾 4 位`。
- **访问**：`audit:read` 可在线查询 90 天，归档在对象存储保留 365 天（可配置）；`audit:export` 导出生成带签名的 CSV/JSON，并再次写入审计。
- **覆盖范围**：不仅是后台操作，还包括"系统自动动作"（自动封禁、自动下架、配额熔断），`actor_admin_id` 记 `system`。

---

## 三、12 大配置域完整矩阵

### 3.0 通用约定

- **状态列图例**：`env` = 现有环境变量；`hard` = 当前写死在 `server/config.ts`；`new` = 新增。
- **生效机制**：`热` = ConfigService 5 秒 TTL 缓存自动刷新，全实例通过 `pg LISTEN/NOTIFY`（多实例）或进程内事件（单实例）即时失效；`重启` = 需重启应用；`联动` = 需同时改 Nginx/DNS/Cookie 域，发布后在后台生成「待办工单」，未完成前配置标记为 `pending_apply`。
- **加密列**：`是` 表示以 AES-256-GCM 存 `system_configs.value_enc`，UI 仅回显掩码。

---

### 域 1｜站点基础、品牌、域名与维护模式

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `site.app_origin` | 主站 Origin，同时用于分享链接与 CORS 白名单 | new | url，必须 https（生产），无尾斜杠 | `https://app.lingo.app` | 否 | 联动 |
| `site.preview_origin` | 原型托管域；生产不得与 app 同域 | new | url；生产校验 `!= app_origin` | `https://preview.lingo.app` | 否 | 联动 |
| `site.admin_origin` | 后台域；生产校验 `!= app_origin && != preview_origin` | new | url | `https://admin.lingo.app` | 否 | 联动 |
| `site.public_base_url` | 对外拼接短链的基址（未配则回落 app_origin） | env:`PUBLIC_BASE_URL` | url 或空 | 空 | 否 | 热 |
| `site.brand_name` | 品牌名，用于页面标题与水印文字 | new | 1–24 字符 | `灵果` | 否 | 热 |
| `site.brand_logo_url` | 后台与邮件共用 Logo | new | 相对路径或 url | `/brand/logo.svg` | 否 | 热 |
| `site.brand_favicon_url` | favicon | new | 同上 | `/brand/favicon.svg` | 否 | 热 |
| `site.brand_primary_color` | 主色（珍珠白体系的强调色） | new | `#RRGGBB` | `#1F1F1F` | 否 | 热 |
| `site.support_email` | 页脚与申诉联系邮箱 | new | email | `support@lingo.app` | 否 | 热 |
| `site.icp_record` | ICP 备案号 | new | 0–40 字符 | 空 | 否 | 热 |
| `site.police_record` | 公安备案号 | new | 0–60 字符 | 空 | 否 | 热 |
| `site.copyright_text` | 页脚版权 | new | 0–80 字符 | `© 灵果` | 否 | 热 |
| `site.default_locale` | 默认语言 | new | 枚举 `zh-CN/en-US` | `zh-CN` | 否 | 热 |
| `site.timezone` | 业务时区（配额每日重置口径） | new | IANA 时区 | `Asia/Shanghai` | 否 | 热 |
| `site.force_https` | 强制跳转 HTTPS | new | boolean；生产锁 true | `true` | 否 | 联动 |
| `site.trust_proxy_hops` | 取真实 IP 的代理层数（影响全站限流与审计） | new | 0–5 整数 | `1` | 否 | 重启 |
| `site.registration_enabled` | 是否开放注册 | new | boolean | `true` | 否 | 热 |
| `site.invite_only` | 邀请码注册 | new | boolean | `false` | 否 | 热 |
| `site.maintenance_enabled` | 维护模式开关（API 返回 503，后台与健康检查除外） | new | boolean | `false` | 否 | 热 |
| `site.maintenance_message` | 维护提示文案 | new | 0–200 字符 | `系统升级中，请稍后访问` | 否 | 热 |
| `site.maintenance_allow_ips` | 维护期放行 IP/CIDR（逗号分隔） | new | CIDR 列表 ≤ 50 项 | 空 | 否 | 热 |
| `site.maintenance_until` | 预计恢复时间（展示用） | new | ISO8601 或空 | 空 | 否 | 热 |
| `site.cookie_domain` | 用户会话 Cookie Domain（后台 Cookie 永不使用此值） | new | 域名 | `app.lingo.app` | 否 | 联动 |
| `site.api_json_limit_mb` | Express JSON 请求体体积上限 | hard(`server/index.ts:21`: `2mb`) | 1–20 MB | `2` | 否 | 重启 |
| `infra.pg_pool_max` | PostgreSQL 连接池最大连接数 | hard(`server/db.ts:183` 未设) | 5–200 | `20` | 否 | 重启 |
| `infra.pg_pool_idle_timeout_ms` | PostgreSQL 空闲连接回收超时 | new | 5000–300000 | `30000` | 否 | 重启 |
| `infra.pg_pool_connect_timeout_ms` | PostgreSQL 建连超时 | new | 1000–30000 | `5000` | 否 | 重启 |

---

### 域 2｜认证、会话、密码策略与后台准入

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `auth.jwt_secret` | 用户会话签名密钥；生产禁用弱默认 | env:`JWT_SECRET` | 32–128 字节；生产校验非默认值且熵 ≥ 128bit | 随机生成 | 是 | 重启 |
| `auth.passcode_sign_secret` | 访问口令签名密钥 | env:`PASSCODE_SIGN_SECRET` | 同上 | 随机生成 | 是 | 重启 |
| `auth.session_ttl_days` | 用户会话有效期 | hard（当前 30 天） | 1–90 天 | `30` | 否 | 热 |
| `auth.session_idle_minutes` | 用户会话空闲超时（0 表示关闭） | new | 0–1440 | `0` | 否 | 热 |
| `auth.cookie_secure` | Cookie Secure 标记；生产锁 true | hard（当前未设） | boolean；生产锁 true | `true` | 否 | 重启 |
| `auth.cookie_same_site` | 用户 Cookie SameSite | new | 枚举 `Lax/Strict` | `Lax` | 否 | 重启 |
| `auth.password_min_length` | 密码最小长度（当前 6 位过弱） | hard（6） | 8–64 | `10` | 否 | 热 |
| `auth.password_require_classes` | 需覆盖的字符类数 | new | 2–4 | `3` | 否 | 热 |
| `auth.password_history_count` | 禁止复用的历史密码数 | new | 0–10 | `3` | 否 | 热 |
| `auth.password_max_age_days` | 强制改密周期（0 关闭） | new | 0–365 | `0` | 否 | 热 |
| `auth.scrypt_async_enabled` | 使用异步 scrypt 替代 `scryptSync`，避免阻塞事件循环 | hard（同步） | boolean；生产锁 true | `true` | 否 | 重启 |
| `auth.scrypt_cost_n` | scrypt 计算成本 | hard | 2^14–2^17 | `16384` | 否 | 重启 |
| `auth.login_max_failures` | 登录失败阈值（账号维度） | hard | 3–10 | `5` | 否 | 热 |
| `auth.login_lock_minutes` | 锁定时长 | hard | 5–1440 | `15` | 否 | 热 |
| `auth.token_version_bump_on` | 会话失效触发事件集合 | new | 枚举集合 | `password_change,ban,logout_all,role_change` | 否 | 热 |
| `auth.sms_code_ttl_sec` | 短信验证码有效期（同步修复 `api.ts:840` 硬编码 `expiresInSec: 300`） | hard(`SMS_CODE_TTL_MS=300000`) | 60–900 | `300` | 否 | 热 |
| `auth.sms_cooldown_sec` | 同手机号发送冷却 | hard(`SMS_COOLDOWN_MS=60000`) | 30–300 | `60` | 否 | 热 |
| `auth.sms_daily_cap_per_phone` | 单手机号日发上限 | new | 1–50 | `10` | 否 | 热 |
| `auth.sms_daily_cap_per_ip` | 单 IP 日发上限 | new | 1–200 | `30` | 否 | 热 |
| `auth.qr_login_enabled` | 扫码登录开关 | hard | boolean | `true` | 否 | 热 |
| `auth.qr_ticket_ttl_sec` | 扫码票据有效期 | hard(`QR_SESSION_TTL_MS=300000`) | 60–300 | `300` | 否 | 热 |
| `auth.demo_sms_echo_enabled` | 演示短信回显（同时承担扫码模拟确认）；生产强制 false | env:`ALLOW_DEMO_SMS_ECHO` | boolean；生产锁 false，UI 只读 | `false` | 否 | 重启 |
| `auth.demo_scan_confirm_enabled` | 扫码模拟确认（与上项拆分） | hard（共用开关） | boolean；生产锁 false | `false` | 否 | 重启 |
| `admin.session_secret` | 后台会话独立签名密钥（不得与用户 JWT 共用） | new | 32–128 字节 | 随机生成 | 是 | 重启 |
| `admin.session_ttl_minutes` | 后台空闲超时 | new | 15–480 | `120` | 否 | 热 |
| `admin.session_absolute_hours` | 后台绝对上限 | new | 1–24 | `8` | 否 | 热 |
| `admin.mfa_required` | 强制 TOTP；生产锁 true | new | boolean | `true` | 否 | 热 |
| `admin.mfa_window` | TOTP 允许漂移窗口 | new | 0–2 | `1` | 否 | 热 |
| `admin.ip_allowlist` | 后台准入 IP/CIDR；空表示不限制（不推荐） | new | CIDR 列表 ≤ 100 | 空 | 否 | 热 |
| `admin.password_min_length` | 管理员密码长度 | new | 12–64 | `16` | 否 | 热 |
| `admin.login_max_failures` | 后台登录失败阈值 | new | 3–10 | `5` | 否 | 热 |
| `admin.login_lock_minutes` | 后台锁定时长 | new | 5–1440 | `30` | 否 | 热 |
| `admin.stepup_ttl_minutes` | 高危操作二次认证有效期 | new | 1–30 | `5` | 否 | 热 |
| `admin.csrf_enforce` | Origin + 双提交强校验；生产锁 true | new | boolean | `true` | 否 | 重启 |

---

### 域 3｜短信通道与通知集成

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `sms.provider` | 通道选择 | env:`SMS_WEBHOOK_URL` 的隐含单一 webhook | 枚举 `mock/webhook/aliyun/tencent` | `webhook` | 否 | 热 |
| `sms.fallback_provider` | 主通道失败时的降级通道 | new | 同上或 `none` | `none` | 否 | 热 |
| `sms.webhook_url` | 通用 Webhook 网关地址 | env:`SMS_WEBHOOK_URL` | https url 或空 | 空 | 是 | 热 |
| `sms.webhook_hmac_secret` | 请求签名密钥 | new | 16–128 字节 | 随机 | 是 | 热 |
| `sms.webhook_timeout_ms` | 调用超时 | new | 1000–15000 | `5000` | 否 | 热 |
| `sms.webhook_retry` | 重试次数 | new | 0–3 | `1` | 否 | 热 |
| `sms.aliyun_access_key_id` | 阿里云 AccessKeyId | new | 16–64 | 空 | 是 | 热 |
| `sms.aliyun_access_key_secret` | 阿里云 AccessKeySecret | new | 16–128 | 空 | 是 | 热 |
| `sms.aliyun_sign_name` | 阿里云短信签名 | new | 2–20 字符 | 空 | 否 | 热 |
| `sms.aliyun_template_code` | 验证码模板 CODE | new | `SMS_\d+` | 空 | 否 | 热 |
| `sms.aliyun_region` | 接入地域 | new | 枚举 | `cn-hangzhou` | 否 | 热 |
| `sms.tencent_secret_id` | 腾讯云 SecretId | new | 16–64 | 空 | 是 | 热 |
| `sms.tencent_secret_key` | 腾讯云 SecretKey | new | 16–128 | 空 | 是 | 热 |
| `sms.tencent_sdk_app_id` | 短信应用 SdkAppId | new | `1400\d{6}` | 空 | 否 | 热 |
| `sms.tencent_sign_name` | 腾讯云签名 | new | 2–20 字符 | 空 | 否 | 热 |
| `sms.tencent_template_id` | 模板 ID | new | 数字串 | 空 | 否 | 热 |
| `sms.tencent_region` | 地域 | new | 枚举 | `ap-guangzhou` | 否 | 热 |
| `sms.unit_price_cny` | 单条成本（用于成本账本） | new | 0–1 元，4 位小数 | `0.045` | 否 | 热 |
| `sms.delivery_log_days` | 投递明细保留天数 | new | 7–365 | `90` | 否 | 热 |
| `sms.purpose_allowlist` | 允许的发送用途 | new | 枚举集合 | `login,register,rebind` | 否 | 热 |

---

### 域 4｜AI / LLM 多模型路由、采样、预算与熔断

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `ai.routes` | 任务到「provider + model + 参数」的路由表（JSON） | hard（单模型） | JSON，键 ∈ `pin_analyze/prd_generate/qa/owner_review` | 见下三行 | 否 | 热 |
| `ai.route.pin_analyze` | 批注分析路由 | hard | `{provider,model}` | `{openai,gpt-4o-mini}` | 否 | 热 |
| `ai.route.prd_generate` | PRD 生成路由（建议更强模型） | hard | 同上 | `{openai,gpt-4o}` | 否 | 热 |
| `ai.route.qa` | 问答路由 | hard | 同上 | `{openai,gpt-4o-mini}` | 否 | 热 |
| `ai.route.owner_review` | 作者侧全面评审路由（`POST /api/projects/:id/ai/review`） | hard(`server/aiService.ts:706`) | `{provider,model}` | `{openai,gpt-4o}` | 否 | 热 |
| `ai.response_format_json` | 是否下发 `response_format: json_object`（兼容部分不支持该字段的私部署模型） | hard(`server/aiService.ts:69,497`) | boolean | `true` | 否 | 热 |
| `ai.llm_api_key` | 主 Key | env:`LLM_API_KEY` | 8–256 字节 | 空 | 是 | 热 |
| `ai.llm_base_url` | 兼容 OpenAI 协议的 Base URL | env:`LLM_BASE_URL` | https url | `https://api.openai.com/v1` | 否 | 热 |
| `ai.llm_model_default` | 默认模型名 | env:`LLM_MODEL` | 1–64 字符 | `gpt-4o-mini` | 否 | 热 |
| `ai.temperature` | 采样温度 | hard（0.2） | 0–2，步长 0.05 | `0.2` | 否 | 热 |
| `ai.top_p` | 核采样 | hard（缺省） | 0.1–1 | `1` | 否 | 热 |
| `ai.max_tokens` | **单次输出上限（当前完全缺失，成本最大漏洞）** | 新增 | 256–8192 | `2048` | 否 | 热 |
| `ai.timeout_ms` | 请求超时 | hard（15000） | 3000–120000 | `30000` | 否 | 热 |
| `ai.retry_count` | 失败重试 | new | 0–3 | `1` | 否 | 热 |
| `ai.retry_backoff_ms` | 退避基数 | new | 200–5000 | `800` | 否 | 热 |
| `ai.context_token_budget` | 单次请求上下文 token 预算（超预算按重要性截断） | new | 1000–120000 | `12000` | 否 | 热 |
| `ai.pin_context_max_items` | 问答最多携带的批注条数 | new | 1–200 | `40` | 否 | 热 |
| `ai.pin_content_max_chars` | 单条批注进入上下文的截断长度 | new | 50–2000 | `400` | 否 | 热 |
| `ai.daily_tokens_free` | Free 用户每日 token 上限 | new | 1000–2000000 | `20000` | 否 | 热 |
| `ai.daily_tokens_pro` | Pro 用户每日 token 上限 | new | 同上 | `300000` | 否 | 热 |
| `ai.daily_tokens_team` | Team 每席位每日 token 上限 | new | 同上 | `500000` | 否 | 热 |
| `ai.daily_cost_cny_global` | 全站每日成本硬顶（超限全部降级） | new | 0–100000 | `500` | 否 | 热 |
| `ai.monthly_cost_cny_global` | 全站月度成本硬顶 | new | 0–3000000 | `10000` | 否 | 热 |
| `ai.circuit.failure_threshold` | 熔断失败阈值 | new | 3–50 | `10` | 否 | 热 |
| `ai.circuit.open_sec` | 熔断持续时长 | new | 10–900 | `120` | 否 | 热 |
| `ai.fallback_behavior` | 失败后的行为 | hard（静默降级无日志） | 枚举 `local_engine/error/best_effort` | `local_engine` | 否 | 热 |
| `ai.local_engine.enabled` | 本地/自建推理引擎开关 | new | boolean | `false` | 否 | 热 |
| `ai.local_engine.base_url` | 本地引擎地址 | new | http(s) url | `http://127.0.0.1:11434/v1` | 否 | 热 |
| `ai.local_engine.model` | 本地模型名 | new | 1–64 字符 | `qwen2.5:7b` | 否 | 热 |
| `ai.local_engine.timeout_ms` | 本地引擎超时 | new | 3000–180000 | `60000` | 否 | 热 |
| `ai.prompt_version` | 提示词版本号（用于回溯质量） | new | `v\d+\.\d+` | `v1.0` | 否 | 热 |
| `ai.log_prompt_enabled` | 是否记录提示词明文（隐私风险） | new | boolean；生产锁 false | `false` | 否 | 热 |
| `ai.log_content_max_chars` | 日志中内容截断长度 | new | 0–2000 | `200` | 否 | 热 |
| `ai.usage_log_days` | AI 用量明细保留天数 | new | 30–730 | `180` | 否 | 热 |
| `ai.local_rules.vague_min_chars` | 本地批注分诊：判定为“描述偏笼统”的最短字数 | hard(`server/aiService.ts:424`: `8`) | 3–30 | `8` | 否 | 热 |
| `ai.local_rules.dup_dice_threshold` | 本地批注去重：Dice 2-gram 相似度阈值 | hard(`server/aiService.ts:287`: `0.75`) | 0.5–0.98 | `0.75` | 否 | 热 |
| `ai.local_rules.max_findings` | 评审逻辑发现（findings）最大返回条数 | hard(`server/aiService.ts:611`: `6`) | 1–20 | `6` | 否 | 热 |
| `ai.local_rules.prd_base_rule_count` | PRD 提炼目标基础规范条数 | hard(`server/aiService.ts:38`: `4`) | 2–20 | `4` | 否 | 热 |
| `ai.local_rules.prompt_max_chars` | 批注生成实现提示词最大保留字数 | hard(`server/aiService.ts:348`: `2600`) | 500–6000 | `2600` | 否 | 热 |

---

### 域 5｜商业化套餐与用户级配额覆盖

套餐字段不在环境变量中，由 `plan_tiers` 表承载（见第五节），此处定义字段与默认档位。

| 字段 | 说明 | Free | Pro | Team | Enterprise |
|---|---|---|---|---|---|
| `max_projects` | 项目数上限 | 5 | 200 | 500/席位池 | 不限（9999） |
| `max_upload_mb` | 单个 zip 上传上限 | 50 | 200 | 500 | 可配 |
| `max_storage_bytes` | 存储总额 | 2 GB | 50 GB | 500 GB | 可配 |
| `max_versions_per_project` | 单项目版本上限 | 5 | 50 | 200 | 不限 |
| `version_retention_days` | 旧版本保留天数 | 7 | 90 | 365 | 可配 |
| `pins_per_version` | 单版本批注上限 | 50 | 1000 | 5000 | 不限 |
| `ai_tokens_per_day` | 每日 AI 额度 | 2 万 | 30 万 | 50 万/席位 | 可配 |
| `custom_slug_allowed` | 自定义短链 | 否 | 是 | 是 | 是 |
| `custom_domain_allowed` | 自定义域名 | 否 | 否 | 是 | 是 |
| `brand_badge_forced` | 强制品牌角标 | 是 | 是（可隐藏，见下） | 否 | 否 |
| `hide_brand_badge_override` | 允许付费隐藏角标 | 否 | 是 | 是 | 是 |
| `monthly_price_cny` | 月价 | 0 | 49 | 199/席位 | 合同 |

补充配置项：

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `plan.default_tier` | 新用户默认档（收口 `FREE_PROJECT_QUOTA=5` 与 `PRO_PROJECT_QUOTA=9999`） | env:`FREE_PROJECT_QUOTA` / hard:`PRO_PROJECT_QUOTA` | 枚举 | `free` | 否 | 热 |
| `plan.quota_override_enabled` | 允许用户级配额覆盖 | new | boolean | `true` | 否 | 热 |
| `plan.expiry_grace_days` | 套餐到期宽限天数 | new | 0–30 | `7` | 否 | 热 |
| `plan.over_quota_behavior` | 超额行为 | new | 枚举 `block_new/soft_warn/readonly` | `block_new` | 否 | 热 |
| `plan.downgrade_retention_days` | 降级后超量数据保留 | new | 0–90 | `30` | 否 | 热 |
| `plan.billing_provider` | 计费渠道 | new | 枚举 `manual/alipay/wechat/stripe` | `manual` | 否 | 热 |
| `plan.price_currency` | 计价币种 | new | `CNY/USD` | `CNY` | 否 | 热 |
| `plan.proration_enabled` | 升降级按比例折算 | new | boolean | `false` | 否 | 热 |

---

### 域 6｜文件上传、Zip 防炸弹沙箱与原型解析边界

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `upload.max_upload_mb_free` | Free 单包上限 | env:`MAX_UPLOAD_MB_FREE` | 1–500 | `50` | 否 | 热 |
| `upload.max_upload_mb_pro` | Pro 单包上限（同步校验 `deploy/nginx.conf` `client_max_body_size` 与 Multer 上限） | env:`MAX_UPLOAD_MB_PRO` | 1–2000 | `200` | 否 | 联动 |
| `upload.max_single_file_bytes` | **单文件解压后上限（当前缺失）** | 新增 | 1 MB–500 MB | `52428800` | 否 | 热 |
| `upload.max_unzipped_bytes` | 解压总量上限（与文档统一为单一真值） | hard（200MB） | 10 MB–5 GB | `209715200` | 否 | 热 |
| `upload.max_zip_files` | 解压条目数上限 | hard（2000） | 10–20000 | `2000` | 否 | 热 |
| `upload.max_compression_ratio` | **压缩比上限（防 Zip Bomb）** | 新增 | 10–200 | `100` | 否 | 热 |
| `upload.max_path_depth` | 目录层级上限 | 新增 | 3–32 | `12` | 否 | 热 |
| `upload.max_path_length` | 单路径长度上限 | 新增 | 64–1024 | `240` | 否 | 热 |
| `upload.allowed_extensions` | 扩展名白名单（JSON 数组，与文档单一真值对齐） | hard（30 种，文档写 18） | 数组，每项 `^\.[a-z0-9]{1,8}$` | 现有 30 种 | 否 | 热 |
| `upload.blocked_filenames` | 禁止的文件名/模式 | 新增 | 数组 | `.env,.git*,Thumbs.db,*.pem,*.key` | 否 | 热 |
| `upload.stream_decompress` | **流式边解压边计数，替代 `entry.getData()` 全量入内存** | hard（全量） | boolean；生产锁 true | `true` | 否 | 重启 |
| `upload.entropy_check_enabled` | 高熵/混淆脚本启发式检测 | 新增 | boolean | `true` | 否 | 热 |
| `upload.scan_mode` | 恶意内容扫描方式 | 新增 | 枚举 `none/heuristic/clamav/api` | `heuristic` | 否 | 热 |
| `upload.scan_api_url` | 外部扫描服务地址 | 新增 | url 或空 | 空 | 是 | 热 |
| `upload.scan_api_key` | 扫描服务密钥 | 新增 | 16–256 | 空 | 是 | 热 |
| `upload.scan_timeout_ms` | 扫描超时 | 新增 | 5000–120000 | `30000` | 否 | 热 |
| `upload.block_on_scan_hit` | 命中即拒绝并记录风险分 | 新增 | boolean | `true` | 否 | 热 |
| `upload.sha256_dedup_enabled` | 按内容哈希去重与黑名单拦截 | 新增 | boolean | `true` | 否 | 热 |
| `upload.hash_blocklist_sync_url` | 外部哈希黑名单同步地址 | 新增 | url 或空 | 空 | 否 | 热 |
| `upload.staging_ttl_ms` | 暂存目录存活时长 | hard（30m） | 5–120 分钟 | `1800000` | 否 | 热 |
| `upload.staging_sweep_ms` | 过期清理周期 | hard（无） | 60–3600 秒 | `300000` | 否 | 热 |
| `upload.parse_timeout_ms` | 原型依赖解析超时 | 新增 | 3000–120000 | `20000` | 否 | 热 |
| `upload.parse_max_files` | 解析阶段最多读取的文件数 | 新增 | 10–5000 | `1500` | 否 | 热 |
| `upload.blocked_segments` | 禁止解压的目录段（默认跳过） | hard(`server/zipEngine.ts:14`) | 字符串数组 | `["__MACOSX",".git",".svn","node_modules"]` | 否 | 热 |
| `upload.allow_symlinks` | 是否允许压缩包内符号链接（生产锁 false 防目录穿越） | new | boolean；生产锁 false | `false` | 否 | 热 |
| `upload.staging_gc_interval_ms` | 暂存目录定时清理周期 | hard(`server/index.ts:119`: `600000`) | 60000–3600000 | `600000` | 否 | 热 |
| `upload.staging_gc_grace_ms` | 暂存过期清理宽限期 | hard(`server/index.ts:96`: `300000`) | 60000–1800000 | `300000` | 否 | 热 |
| `upload.entry_file_priority` | 入口 HTML 文件识别优先级 | hard(`server/zipEngine.ts:104`) | 字符串数组 | `["index.html","index.htm","start.html","home.html","main.html"]` | 否 | 热 |
| `upload.parse_max_html_pages` | 全景图与 DOM 摘要最多分析的 HTML 页数 | hard(`server/zipEngine.ts:203`: `24`) | 5–200 | `24` | 否 | 热 |
| `upload.parse_max_elements_per_page` | 单页提取按钮/输入框/表头元素上限 | hard(`server/zipEngine.ts:229-250`: `8/10/10/12`) | JSON 对象 | `{"headings":8,"buttons":10,"inputs":10,"headers":12}` | 否 | 热 |

---

### 域 7｜外链默认安全策略、水印防篡改、短链保留字与网关

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `preview.sandbox_policy` | 预览 CSP sandbox 指令集 | hard（无） | 字符串；**禁止含 allow-same-origin** | `sandbox allow-scripts allow-forms allow-popups allow-modals` | 否 | 联动 |
| `preview.clean_param_policy` | `?clean=1` 隐藏角标的处置 | hard（访客可用） | 枚举 `disabled/authors_only/any` | `authors_only` | 否 | 热 |
| `preview.embed_param_policy` | `?embed=1` 与访问统计 | hard（绕过统计） | 枚举 `count_as_visit/ignore/disabled` | `count_as_visit` | 否 | 热 |
| `preview.watermark_enabled` | 水印总开关 | hard | boolean | `true` | 否 | 热 |
| `preview.watermark_text_tpl` | 水印文字模板 | hard | 0–64 字符 | `{{brand}} · {{viewer}} · {{time}}` | 否 | 热 |
| `preview.watermark_opacity` | 不透明度 | hard | 0.02–0.3 | `0.06` | 否 | 热 |
| `preview.watermark_position` | 排布方式 | hard | 枚举 `tile/corner` | `tile` | 否 | 热 |
| `preview.watermark_guard_enabled` | **防篡改守卫：除 `childList` 外必须监听 `attributes`（style/class）与 `characterData`** | hard（仅 childList） | boolean；生产锁 true | `true` | 否 | 热 |
| `preview.watermark_guard_interval_ms` | 兜底轮询校验周期 | hard | 200–5000 | `1000` | 否 | 热 |
| `preview.watermark_guard_scope` | 守卫观察器配置 | hard | 枚举 `document/body/element` | `document` | 否 | 热 |
| `preview.brand_badge_forced_plans` | 强制角标的套餐集合 | new | 数组 | `["free"]` | 否 | 热 |
| `preview.slug_reserved_words` | **保留字黑名单** | hard（无，可抢注 admin/api） | 数组 ≤ 500，小写 | 见 7.1 | 否 | 热 |
| `preview.slug_pattern` | 自定义短链正则 | new | 正则字符串 | `^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$` | 否 | 热 |
| `preview.slug_min_length` | 最短长度 | new | 2–8 | `2` | 否 | 热 |
| `preview.slug_max_length` | 最长长度 | new | 8–64 | `32` | 否 | 热 |
| `preview.slug_allow_numeric_only` | 允许纯数字 | new | boolean | `false` | 否 | 热 |
| `preview.cache.html_header` | HTML 页面缓存策略（保障封禁/热更新实时生效） | hard(`gateway.ts:124`) | 字符串 | `no-cache, max-age=0, must-revalidate` | 否 | 热 |
| `preview.cache.hashed_asset_ttl_sec` | 带哈希指纹静态资源缓存（immutable） | hard(`gateway.ts:129`: `31536000`) | 0–31536000 | `31536000` | 否 | 热 |
| `preview.cache.script_css_ttl_sec` | 普通 JS/CSS/JSON 缓存时长 | hard(`gateway.ts:134`: `3600`) | 0–86400 | `3600` | 否 | 热 |
| `preview.cache.media_font_ttl_sec` | 图片/字体/音视频缓存时长 | hard(`gateway.ts:136`: `86400`) | 0–604800 | `86400` | 否 | 热 |
| `preview.etag_enabled` | ETag | new | boolean | `true` | 否 | 联动 |
| `preview.heartbeat_interval_ms` | 心跳上报周期（统一 20s，消除 30s/20s 漂移） | hard（30/20 不一致） | 10000–120000 | `20000` | 否 | 热 |
| `preview.heartbeat_min_interval_ms` | 服务端最小接受间隔（防刷） | new | 1000–60000 | `10000` | 否 | 热 |
| `preview.visit_log_days` | 访问日志保留 | new | 7–365 | `90` | 否 | 热 |
| `preview.bot_ua_blocklist` | 统计过滤 UA | new | 数组 | 常见爬虫 | 否 | 热 |
| `preview.referer_tracking` | 记录 Referer 域名（脱敏） | new | boolean | `true` | 否 | 热 |
| `preview.anonymous_pin_enabled` | 允许匿名访客批注 | hard（允许且无审核） | boolean | `true` | 否 | 热 |
| `preview.pin_content_max_chars` | **批注正文长度上限（当前无限制）** | 新增 | 20–5000 | `1000` | 否 | 热 |
| `preview.pin_rate_limit_per_hour` | 单访客每小时批注上限 | hard（粗粒度） | 1–200 | `20` | 否 | 热 |
| `preview.default_access_mode` | 新建项目默认访问方式 | new | 枚举 `public/passcode` | `public` | 否 | 热 |
| `preview.default_expiry_days` | 新建项目默认分享有效天数（0 表示永久） | hard(`api.ts:499`: `7`) | 0–3650 | `7` | 否 | 热 |
| `preview.allowed_expiry_days` | 允许项目作者选择的有效期选项列表 | hard(`api.ts:1410`: `[0,7,30]`) | 整数数组 | `[0, 7, 30, 90]` | 否 | 热 |
| `preview.passcode_min_length` | 自定义访问口令最短位数 | hard(`api.ts:1395`: `4`) | 4–12 | `4` | 否 | 热 |
| `preview.passcode_max_length` | 自定义访问口令最长位数 | hard(`api.ts:1395`: `12`) | 4–32 | `12` | 否 | 热 |
| `preview.visitor_unlock_cookie_hours` | 访客输入口令后的解锁 Cookie 有效期 | hard(`gateway.ts:488`: `24h`) | 1–720 小时 | `24` | 否 | 热 |
| `preview.owner_preview_cookie_days` | 项目作者免密预览 Cookie 有效期 | hard(`api.ts:164`: `30d`) | 1–90 天 | `30` | 否 | 热 |
| `preview.heartbeat_max_duration_sec` | 单次访问心跳上报停留时长上限 | hard(`gateway.ts:501`: `3600`) | 300–86400 | `3600` | 否 | 热 |
| `preview.analytics_sample_limit` | 项目详情统计读取最近访问日志条数上限 | hard(`api.ts:411`: `200`) | 50–5000 | `200` | 否 | 热 |

**7.1 保留字基线（`preview.slug_reserved_words` 默认值）**：
`admin, api, app, auth, sso, oauth, login, logout, register, signup, dashboard, settings, account, billing, pay, payment, order, invoice, webhook, callback, notify, notice, status, health, healthz, metrics, internal, system, root, www, mail, ftp, test, dev, staging, preview, cdn, static, assets, img, file, files, download, upload, help, support, docs, blog, about, terms, privacy, legal, security, report, abuse, dmca, sitemap, robots, favicon, manifest, well-known, p, s, v1, v2`

校验规则：命中保留字（含变形如 `adm1n` 的 homograph 归一化后再比对）、与既有 slug 大小写不敏感冲突、纯数字、首尾连字符、连续连字符 —— 全部拒绝。

---

### 域 8｜全站限流与防爆破矩阵

存储与总体参数：

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `ratelimit.enabled` | 总开关 | env:`RATE_LIMIT_ENABLED` | boolean | `true` | 否 | 热 |
| `ratelimit.store` | 计数器存储 | hard（内存 Map） | 枚举 `memory/redis`；多实例生产锁 redis 或告警 | `memory` | 否 | 重启 |
| `ratelimit.redis_url` | Redis 连接串 | new | `redis(s)://` | 空 | 是 | 重启 |
| `ratelimit.key_prefix` | 键前缀 | new | 1–32 字符 | `rl:` | 否 | 重启 |
| `ratelimit.fail_open` | 存储不可用时是否放行 | new | boolean | `true` | 否 | 热 |
| `ratelimit.failure_key_max` | **内存计数器键上限（`failureByKey` 无上限会 OOM）** | hard（无上限） | 1000–1000000 | `50000` | 否 | 热 |
| `ratelimit.ban_escalation` | 连续超限的封禁梯度 | new | 数组 | `[5m,30m,6h,24h]` | 否 | 热 |
| `ratelimit.response_mode` | 超限响应 | new | 枚举 `429/block` | `429` | 否 | 热 |

端点细则（窗口秒 / 上限次）：

| 端点 | 维度键 | 现状 | 推荐值 | 说明 |
|---|---|---|---|---|
| `POST /api/auth/sms/send` | IP | 已有(`api.ts:776`) | 600s / 10 | 突发短信防刷 |
| `POST /api/auth/sms/send` | 手机号 | 已有(`api.ts:784`) | 3600s / 6 | 同步修正错误文案“今日”为“每小时” |
| `POST /api/auth/sms/verify` | IP + 手机号 | 已有(`api.ts:855`) | 900s 失败 8 次锁 900s | 短信验证码防爆破 |
| `POST /api/auth/password-login` | IP + 账号 | 已有(`api.ts:954`) | 900s 失败 8 次锁 900s | 密码防爆破 |
| `POST /p/:slug/unlock` | IP + 项目 | 已有(`gateway.ts:440`) | 600s 失败 5 次锁 600s | 4~12 位口令防穷举 |
| `POST /api/projects/:id/pins` | IP + 项目 | 已有(`api.ts:1642`) | 3600s / 30 | 匿名访客 UGC 限流 |
| `POST /api/projects/:id/ai/ask` | IP + 项目 | 已有(`api.ts:1953`) | 600s / 20 | 外部访客 AI 问答 |
| `POST /api/projects/:id/ai/review` | 用户 | 已有(`api.ts:2013`) | 3600s / 60 | 作者侧 AI 评审 |
| **`POST /api/upload`** | IP / 用户 | **缺失** | IP: 60s/5；用户: 3600s/30 | 防未登录暂存包打满 CPU/磁盘 |
| **`POST /api/upload/sample`** | IP / 用户 | **缺失** | 60s / 3 | 示例包防刷 |
| **`POST /api/projects/:id/pins/:pinId/analyze`** | 用户 + 项目 | **缺失** | 60s / 6 | **直接触发 LLM 扣费** |
| **`POST /api/projects/:id/prd/regenerate`** | 用户 + 项目 | **缺失** | 300s / 3 | 高成本全量 PRD 生成 |
| **`POST /api/auth/qr/create` & `/qr/poll`** | IP | **缺失** | create: 60s/10；poll: 60s/60 | 防 `qrSessions` 内存打爆 |
| **`POST /p/:slug/heartbeat`** | IP + 项目 | **缺失** | 10s / 1（联动 `heartbeat_min_interval_ms`） | 防 SQLite 高频落盘与刷时长 |

所有 14 条限流统一由 `ratelimit.rules`（JSON 数组，热生效）驱动，代码不硬编码阈值；超限写审计（`actor=system`）并在超限率异常时触发告警。

---

### 域 9｜存储引擎、磁盘水位熔断与数据生命周期

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `storage.driver` | 存储后端 | hard（仅本地） | 枚举 `local/s3/oss/cos` | `local` | 否 | 重启 |
| `storage.local_dir` | 本地根目录 | env:`STORAGE_DIR`（回落 `DATA_DIR/storage`） | 绝对路径 | `./data/storage` | 否 | 重启 |
| `storage.s3.endpoint` | S3 兼容端点 | new | url | 空 | 否 | 重启 |
| `storage.s3.region` | 区域 | new | 1–32 | 空 | 否 | 重启 |
| `storage.s3.bucket` | 桶名 | new | 3–63 | 空 | 否 | 重启 |
| `storage.s3.access_key_id` | AK | new | 16–128 | 空 | 是 | 重启 |
| `storage.s3.secret_access_key` | SK | new | 16–256 | 空 | 是 | 重启 |
| `storage.s3.force_path_style` | 路径风格寻址 | new | boolean | `true` | 否 | 重启 |
| `storage.oss.endpoint` | 阿里云 OSS 端点 | new | url | 空 | 否 | 重启 |
| `storage.oss.bucket` / `.access_key_id` / `.access_key_secret` | OSS 桶与凭据 | new | 同 S3 | 空 | AK/SK 加密 | 重启 |
| `storage.cos.region` / `.bucket` / `.secret_id` / `.secret_key` | 腾讯云 COS | new | 同上 | 空 | 密钥加密 | 重启 |
| `storage.public_base` | 对外下载基址（CDN） | new | url 或空 | 空 | 否 | 热 |
| `storage.disk_warn_percent` | 磁盘告警水位 | new | 50–95 | `80` | 否 | 热 |
| `storage.disk_freeze_percent` | **磁盘熔断水位：超过即拒绝新上传** | new | 60–99 | `90` | 否 | 热 |
| `storage.disk_check_interval_sec` | 水位检测周期 | new | 30–3600 | `300` | 否 | 热 |
| `storage.orphan_gc_hours` | 孤儿文件回收阈值 | new | 1–720 | `24` | 否 | 热 |
| `storage.trash_retention_days` | 软删除项目保留 | new | 1–90 | `30` | 否 | 热 |
| `storage.version_archive_days` | 版本归档转冷存 | new | 0–365 | `0`（关闭） | 否 | 热 |
| `storage.log_retention_days` | 通用日志保留 | new | 7–365 | `90` | 否 | 热 |
| `storage.audit_retention_days` | 审计日志保留；不得小于 180 | new | 180–3650 | `365` | 否 | 热 |
| `storage.account_delete_grace_days` | 注销冷静期 | new | 1–30 | `7` | 否 | 热 |
| `storage.export_ttl_hours` | 数据导出包有效期 | new | 1–72 | `24` | 否 | 热 |
| `storage.backup_enabled` | 自动备份 | new | boolean | `true` | 否 | 热 |
| `storage.backup_cron` | 备份周期 | new | cron 表达式 | `0 3 * * *` | 否 | 热 |
| `storage.backup_retention` | 备份保留份数 | new | 1–90 | `14` | 否 | 热 |
| `storage.backup_target` | 备份落点 | new | 枚举 `local/s3/oss/cos` | `s3` | 否 | 热 |

---

### 域 10｜内容安全、风控黑名单、举报与 451 下架申诉

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `safety.blacklist_domains` | 外链/嵌入黑名单域名 | new | 数组 ≤ 2000 | 空 | 否 | 热 |
| `safety.blacklist_keywords` | 批注与项目名关键词 | new | 数组 ≤ 5000 | 空 | 否 | 热 |
| `safety.risk_score_threshold` | 自动进入人工队列的分数 | new | 0–100 | `60` | 否 | 热 |
| `safety.auto_suspend_report_count` | 独立举报达阈值自动暂停 | new | 1–100 | `5` | 否 | 热 |
| `safety.report_rate_per_ip` | 举报接口限流（窗口 3600s） | new | 1–20 | `5` | 否 | 热 |
| `safety.report_require_contact` | 举报是否需留联系方式 | new | boolean | `true` | 否 | 热 |
| `safety.pin_moderation_mode` | 批注审核模式 | hard（无审核） | 枚举 `post/pre/none` | `post` | 否 | 热 |
| `safety.pin_auto_hide_keywords` | 命中即隐藏的词 | new | 数组 | 空 | 否 | 热 |
| `safety.takedown_451_enabled` | 下架页返回 451 | new | boolean | `true` | 否 | 热 |
| `safety.takedown_page_message` | 451 页说明文案 | new | 0–300 字符 | 默认模板 | 否 | 热 |
| `safety.appeal_window_days` | 申诉窗口 | new | 1–30 | `7` | 否 | 热 |
| `safety.appeal_auto_review` | 到期自动复审提醒 | new | boolean | `true` | 否 | 热 |
| `safety.notify_on_high_risk` | 高危事件通知渠道 | new | 枚举集合 | `feishu` | 否 | 热 |
| `safety.terms_version` | 当前服务条款版本（注册需同意） | new | `v\d+\.\d+` | `v1.0` | 否 | 热 |
| `safety.upload_blacklist_hash_sync_cron` | 哈希黑名单同步周期 | new | cron | `0 */6 * * *` | 否 | 热 |

---

### 域 11｜批注、锚点、PRD 业务校验与前端轮询统一收口

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `feature.pins_enabled` | 批注总开关 | hard | boolean | `true` | 否 | 热 |
| `feature.pins_per_version_limit` | 单版本批注上限（套餐维度的兜底） | new | 10–20000 | `1000` | 否 | 热 |
| `feature.pin_dedup_window_sec` | 同锚点同内容去重窗口 | new | 0–600 | `30` | 否 | 热 |
| `feature.anchor_strategy` | 锚点定位方式 | hard（未明示） | 枚举 `selector/xpath/offsets` | `selector` | 否 | 热 |
| `feature.anchor_fallback_fuzzy` | 锚点失效时模糊匹配 | new | boolean | `true` | 否 | 热 |
| `feature.anchor_selector_max_len` | DOM 锚点 CSS 选择器最大长度 | hard(`MAX_ANCHOR_SELECTOR_LEN=1024`) | 256–4096 | `1024` | 否 | 热 |
| `feature.anchor_route_key_max_len` | SPA 路由标识最大长度 | hard(`MAX_ROUTE_KEY_LEN=1024`) | 256–4096 | `1024` | 否 | 热 |
| `feature.anchor_text_max_len` | 锚点元素指纹文案最大长度 | hard(`MAX_ANCHOR_TEXT_LEN=160`) | 32–512 | `160` | 否 | 热 |
| `feature.pin_author_max_len` | 批注作者称呼最大长度 | hard(`api.ts:1702`: `32`) | 8–64 | `32` | 否 | 热 |
| `feature.prd_max_rules_per_doc` | 单份 PRD 最多手工/自动规范条数 | hard(`api.ts:1495`: `80`) | 10–300 | `80` | 否 | 热 |
| `feature.prd_rule_title_max_len` | 单条 PRD 规范标题最大字数 | hard(`api.ts:1515`: `160`) | 40–300 | `160` | 否 | 热 |
| `feature.prd_rule_desc_max_len` | 单条 PRD 规范描述最大字数 | hard(`api.ts:1516`: `2000`) | 200–10000 | `2000` | 否 | 热 |
| `feature.ai_ask_max_chars` | 访客 AI 提问最大字数 | hard(`api.ts:1958`: `500`) | 100–2000 | `500` | 否 | 热 |
| `feature.ai_review_focus_max_chars` | 作者侧 AI 评审聚焦输入最大字数 | hard(`api.ts:2023`: `300`) | 100–2000 | `300` | 否 | 热 |
| `feature.prd_enabled` | PRD 生成开关 | hard | boolean | `true` | 否 | 热 |
| `feature.prd_max_pins_per_doc` | 单份 PRD 引用批注上限 | new | 1–500 | `100` | 否 | 热 |
| `feature.prd_regenerate_cooldown_sec` | 重新生成冷却 | new | 30–3600 | `300` | 否 | 热 |
| `feature.prd_max_docs_per_version` | 单版本 PRD 份数上限 | new | 1–50 | `10` | 否 | 热 |
| `feature.poll_interval_ms` | **前端轮询统一周期（消除 30s/20s 漂移）** | hard（多处不一致） | 5000–120000 | `20000` | 否 | 热 |
| `feature.poll_backoff_max_ms` | 轮询退避上限 | new | 30000–600000 | `180000` | 否 | 热 |
| `feature.poll_pause_on_hidden` | 页面隐藏时暂停轮询 | new | boolean | `true` | 否 | 热 |
| `feature.qa_max_pins_context` | 问答携带批注上限（与 `ai.pin_context_max_items` 联动，取小值） | new | 1–200 | `40` | 否 | 热 |

---

### 域 12｜可观测性、监控告警与运维备份

| config_key | 名称与说明 | 现状来源 | 类型与校验 | 默认值 | 加密 | 生效 |
|---|---|---|---|---|---|---|
| `obs.log_level` | 日志级别 | new | 枚举 `debug/info/warn/error` | `info` | 否 | 热 |
| `obs.log_pii_masking` | 日志脱敏（手机号、邮箱、IP） | new | boolean；生产锁 true | `true` | 否 | 热 |
| `obs.slow_request_ms` | 慢请求阈值 | new | 100–30000 | `1500` | 否 | 热 |
| `obs.slow_query_ms` | 慢 SQL 阈值 | new | 50–10000 | `500` | 否 | 热 |
| `obs.trace_sample_rate` | 链路采样率 | new | 0–1 | `0.1` | 否 | 热 |
| `obs.health_public` | 公开健康端点（仅返回 ok/degraded） | new | boolean | `true` | 否 | 热 |
| `obs.alerts_channels` | 启用的告警渠道集合 | new | 枚举集合 | `feishu` | 否 | 热 |
| `obs.feishu_webhook` | 飞书机器人 | new | url | 空 | 是 | 热 |
| `obs.dingtalk_webhook` | 钉钉机器人 | new | url | 空 | 是 | 热 |
| `obs.wecom_webhook` | 企业微信机器人 | new | url | 空 | 是 | 热 |
| `obs.slack_webhook` | Slack Incoming Webhook | new | url | 空 | 是 | 热 |
| `obs.email_smtp_host` | 邮件 SMTP | new | host | 空 | 否 | 热 |
| `obs.email_smtp_port` | 端口 | new | 1–65535 | `465` | 否 | 热 |
| `obs.email_smtp_user` | 账号 | new | email | 空 | 否 | 热 |
| `obs.email_smtp_pass` | 密码 | new | 8–128 | 空 | 是 | 热 |
| `obs.email_to` | 收件人列表 | new | email 数组 | 空 | 否 | 热 |
| `obs.alert_rules` | 告警规则 JSON（CPU/内存/磁盘/5xx 率/P95/LLM 失败率/短信失败率/队列积压/证书到期） | new | JSON 数组 | 见 12.1 | 否 | 热 |
| `obs.alert_silence_min` | 同类告警静默窗口 | new | 1–1440 | `30` | 否 | 热 |
| `obs.sentry_dsn` | 前端错误采集 | new | url 或空 | 空 | 是 | 重启 |
| `obs.uptime_probe_token` | 外部探活共享令牌 | new | 32–128 | 随机 | 是 | 热 |

**12.1 默认告警规则集**：磁盘 > 80% 警告 / > 90% 熔断；5xx 率 5 分钟 > 1%；P95 > 2s；LLM 失败率 5 分钟 > 20%；LLM 单日成本 > 80% 预算；短信失败率 10 分钟 > 15%；上传队列积压 > 50；证书剩余 < 14 天；备份未成功 > 26 小时。

---

### 3.1 配置优先级链与安全底线护栏

解析顺序：

```
effective(key) =
    safety_floor(key)            // 生产环境强制覆盖，最高优先级
  ?? db_published(key)           // system_configs.value（加密项为 value_enc）
  ?? env_value(key)              // 兼容期双读，env 映射表
  ?? code_default(key)
```

规则细节：

1. **安全底线（`safety_floor`）**：一组在生产环境不可被 UI 或 DB 覆盖的键，值与理由写入代码常量表并在后台只读展示：
   `auth.demo_sms_echo_enabled=false`、`auth.demo_scan_confirm_enabled=false`、`auth.cookie_secure=true`、`admin.mfa_required=true`、`admin.csrf_enforce=true`、`preview.sandbox_policy` 不含 `allow-same-origin`、`upload.max_compression_ratio ≤ 200`、`storage.audit_retention_days ≥ 180`、`site.force_https=true`、`obs.log_pii_masking=true`。
2. **弱默认拦截**：`auth.jwt_secret`、`auth.passcode_sign_secret`、`admin.session_secret` 若等于内置默认值或长度 < 32，生产启动直接失败（fail-fast），不做降级。
3. **跨域一致性校验**：发布 `site.*_origin`、`site.cookie_domain`、`site.force_https` 时，先校验三者构成合法隔离关系，否则拒绝发布。
4. **环境变量兼容期**：P0 阶段 DB 为空时回落 env，界面显示"来源：环境变量"；一键「导入为配置」把有效 env 值写入 DB 草稿，避免双写歧义。P2 后 env 只保留启动必需项（`DATABASE_URL`、`DATA_DIR`、`CONFIG_MASTER_KEY`、`NODE_ENV`、`PORT`），其余全部迁入 DB。
5. **生效传播**：ConfigService 维护 `version`，发布后通过 `pg LISTEN/NOTIFY`（PostgreSQL）或进程内事件广播；每个进程缓存 5 秒并带版本比对，保证跨实例 5 秒内一致。标记「重启」或「联动」的键发布后进入 `pending_apply` 状态，后台顶部常驻待办条。

### 3.2 敏感配置加密与密钥管理

- **算法**：AES-256-GCM，12 字节随机 IV，16 字节认证标签，AAD = `config_key + ":" + revision_version`（防止密文跨键搬移）。
- **主密钥**：`CONFIG_MASTER_KEY` 仅从环境变量或容器 secret 注入，32 字节 base64，永不入库、永不进日志、永不返回前端。
- **存储格式**：`enc:v1:<key_id>:<base64(iv)>:<base64(tag)>:<base64(ciphertext)>`，`key_id` 为密钥指纹前 8 位。
- **轮换**：支持 `CONFIG_MASTER_KEY_PREV` 双钥解密；轮换流程为「写入新 key → 后台触发全量重加密任务 → 校验全部可解 → 移除 PREV」，重加密任务本身是双人复核动作。
- **UI 约束**：敏感键只回显 `sk-****a1b2`（末 4 位），无"查看明文"接口；修改只能整值覆盖，不允许部分编辑；写操作必记审计（新值以掩码记录）。
- **导出保护**：配置导出（用于灾备）时敏感项仅导出密文与 `key_id`，不含明文。

### 3.3 配置变更闭环：草稿 → Diff → 发布 → 回滚

```
编辑(POST /configs/draft)  →  system_config_revisions(status=draft, snapshot_json, actor, reason)
        │
        ▼
Diff 预览(GET /configs/revisions/:id/diff)  →  逐键展示 old/new、来源、影响范围、安全校验结果
        │
        ▼
发布(POST /configs/revisions/:id/publish)  →  校验护栏 → step-up 2FA → 生成新 version → 广播失效
        │                                          敏感键需 config:publish_secret + 双人复核
        ▼
回滚(POST /configs/rollback/:version)  →  以历史快照生成新 revision 再发布（不删旧记录，历史只增不改）
```

- 同一时刻只允许一个 `draft`，防止多人并发覆盖；他人有草稿时给出明确提示而非静默合并。
- 发布前自动执行「配置影响自检」：例如把 `ai.max_tokens` 调到 8192 时提示成本影响；把 `upload.max_upload_mb_pro` 调高时提示磁盘水位。
- 回滚不改变 `system_config_revisions` 的历史语义，只是产生新版本；任何一版都可追溯到提交人、原因、Diff。

---

## 四、管理后台信息架构与页面详设

视觉沿用珍珠白极简毛玻璃：`rgba(255,255,255,0.72)` 卡片 + `backdrop-filter: blur(24px)` + 1px `rgba(0,0,0,0.06)` 描边；主文字 `#1A1A1A`，次要 `#6B6B6B`；无阴影堆叠，用描边和留白分层；表格行高 48px，危险操作统一使用描边红按钮而非实心红。全站零 Emoji，图标用线性字符图标。

左侧导航（固定 240px，可折叠）：

```
概览
运营与健康总览          /admin/overview
用户与套餐治理          /admin/users
项目与版本治理          /admin/projects
合规审核与举报工单      /admin/review
系统配置中心            /admin/config
AI 与短信成本账本       /admin/cost
风控限流与黑名单        /admin/risk
审计日志与运维工具      /admin/audit
```

### 4.1 运营与健康总览
关键视图：四张指标卡（今日新增用户 / 活跃项目 / 24h 上传量 / 今日 AI 成本）+ 系统健康带（API 5xx、P95、磁盘水位、LLM 熔断状态、短信通道状态）+ 待办队列（待审举报数、待复核动作数、`pending_apply` 配置数）+ 近 7 日趋势折线。
高危防呆：只读页，无写操作。

### 4.2 用户与套餐治理
列表视图：手机号（掩码）、套餐、项目数/配额、存储用量、最近登录、状态标签（正常 / 临时封禁 / 永久封禁 / 待核验）。
批量操作：批量延长套餐、批量重置配额、批量发送站内通知。
高危防呆：永久封禁需填写原因 + step-up + 二次确认弹窗展示「该用户 N 个项目将同时不可访问」；配额覆盖表单显示当前值与覆盖后值对比。

### 4.3 项目与版本治理
列表：项目名、作者、槽位（slug）、版本数、存储占用、访问量、状态（active / suspended / frozen / under_review / deleted）。
详情页：版本时间线、存储构成、访问曲线、批注统计、举报记录、操作历史。
批量操作：批量暂停、批量转移归属、批量清理旧版本。
高危防呆：物理清除（purge）进入「回收站 → 二次确认 → 双人复核」三步，且必须输入项目 slug 才可提交。

### 4.4 合规审核与举报工单
工单列表按风险分排序，抽屉内直接渲染「安全预览」（独立域或 sandbox iframe），旁边是举报理由、命中黑名单项、历史同类处置。
批量操作：批量隐藏批注、批量 451 下架、批量加入哈希黑名单。
高危防呆：451 下架必须选择条款依据（枚举）+ 填写对外可见说明；申诉通过/驳回需记录裁决理由，进入审计。

### 4.5 系统配置中心
左侧 12 域导航，右侧配置表单按域分组，每个字段显示「当前生效值 / 来源（DB 或 env 或 默认）/ 上次修改人 / 生效方式标签」。
顶部固定动作条：`草稿(未发布 N 项)` / `查看 Diff` / `发布` / `历史版本`。
高危防呆：安全底线键灰显并标注「生产强制，不可修改」；发布前弹出 Diff 面板，敏感键显示掩码；发布需 step-up；涉及联动项时底部列出待执行的 Nginx 变更清单。

### 4.6 AI 与短信成本账本
双 Tab。
AI：按日/周/月的 token 与金额曲线，按任务类型（分析 / PRD / 问答）、按模型、按用户 Top N；预算进度条与熔断阈值标线；失败率与降级次数。
短信：发送量、成功率、失败原因分布、单条成本、按运营商/地域分布。
高危防呆：预算与熔断阈值修改属高危，需 step-up 并显示「当前 7 日均消耗 X 元，调整后预计触及上限时间」。

### 4.7 风控限流与黑名单
三个分区：限流规则表（端点 × 维度 × 窗口 × 上限，可临时覆盖并显示到期时间）、黑名单（域名 / 关键词 / 哈希，支持批量导入 CSV）、封禁记录（IP / 账号 / 设备，支持一键解封）。
高危防呆：把任一限流上限调高 2 倍以上时弹出成本/攻击面提示；批量导入前预览前 20 条与冲突项。

### 4.8 审计日志与运维工具
审计：多维筛选（操作人、动作、资源、时间、结果），详情抽屉展示 before/after Diff 与哈希链校验状态；导出按钮受 `audit:export` 控制。
运维工具：备份立即执行、备份列表与恢复（双人复核）、缓存刷新、定时任务列表与重跑、数据库健康、存储水位、配置导出。
高危防呆：恢复备份为双人复核 + 输入确认短语；重跑任务需选择时间范围并预览影响条数。

---

## 五、数据库 Schema 扩展与 Admin API 契约

### 5.1 双库兼容 DDL 原则

- 布尔统一 `INTEGER NOT NULL DEFAULT 0`（SQLite）/ `BOOLEAN`（PG），ORM 层通过 `BOOL_COLS` 归一化；**新增布尔列必须同步登记到 `BOOL_COLS`**，否则读出来是 `0/1` 导致真值判断错误。
- 数值型统计列（`total_storage_bytes`、`cost_micro_cny`、`token_count`）统一 `INTEGER/BIGINT`；**必须登记到 `NUM_COLS`**，否则 PG 返回字符串、SQLite 返回数字，两边行为不一致。
- 时间统一 `INTEGER` 存 epoch 毫秒（避免 SQLite 无时区类型），对外 API 转 ISO8601。
- JSON 字段统一 `TEXT` 存序列化字符串（SQLite 无 JSONB），PG 侧可用 `JSONB` 但读取路径必须统一为"文本解析"，不做 PG 特有操作符。
- 所有新增表主键用 `TEXT`（UUID v7）而非自增，便于跨库与分表。

### 5.2 新增表

| 表 | 关键列 | 索引 |
|---|---|---|
| `admin_users` | `id, username, password_hash, totp_secret_enc, totp_enabled, role, token_version, ip_allowlist, status, last_login_at, created_at` | `UNIQUE(username)` |
| `admin_audit_logs` | `id, actor_admin_id, actor_role, action, resource_type, resource_id, before_json, after_json, operation_reason, ip_masked, ua_hash, request_id, stepup_verified, result, prev_hash, entry_hash, created_at` | `(created_at)`, `(actor_admin_id, created_at)`, `(resource_type, resource_id)`, `UNIQUE(entry_hash)` |
| `system_configs` | `config_key PK, value_text, value_enc, value_type, is_secret, source, updated_by, updated_at` | PK |
| `system_config_revisions` | `id, version, status(draft/published/superseded), snapshot_json, diff_json, actor_admin_id, reason, approvals_json, created_at, published_at` | `(status)`, `(version)` |
| `plan_tiers` | `code PK, name, max_projects, max_upload_mb, max_storage_bytes, max_versions_per_project, version_retention_days, pins_per_version, ai_tokens_per_day, custom_slug_allowed, custom_domain_allowed, brand_badge_forced, hide_badge_allowed, price_cny_month, price_cny_year, is_active, sort_order` | PK, `(is_active, sort_order)` |
| `content_reports` | `id, target_type(project/pin/version), target_id, project_id, reporter_user_id, reporter_ip_masked, reason_code, detail, risk_score, status(open/processing/resolved/rejected), assignee_admin_id, resolution, resolved_at, created_at` | `(status, created_at)`, `(target_type, target_id)`, `(project_id)` |
| `risk_blacklists` | `id, kind(domain/keyword/hash/ip/phone), value, scope, severity, note, created_by, expires_at, created_at` | `UNIQUE(kind, value)`, `(expires_at)` |
| `ai_usage_logs` | `id, user_id, project_id, task_type, provider, model, prompt_tokens, completion_tokens, cost_micro_cny, latency_ms, status, error_code, created_at` | `(created_at)`, `(user_id, created_at)`, `(task_type, created_at)` |
| `system_notices` | `id, level, title, body, audience(all/user/plan), target_user_id, starts_at, ends_at, published_by, created_at` | `(audience, starts_at)` |
| `admin_stepup_tokens` | `id, admin_id, action, resource_id, expires_at, used_at` | `(admin_id, expires_at)` |
| `login_attempts` | `id, scope(admin/user), key_hash, ip_masked, success, created_at` | `(key_hash, created_at)` |

### 5.3 旧表扩展

| 表 | 新增列 | 说明 |
|---|---|---|
| `users` | `role TEXT DEFAULT 'user'`、`status TEXT DEFAULT 'active'`、`ban_reason TEXT`、`banned_until INTEGER`、`token_version INTEGER DEFAULT 0`、`plan_code TEXT DEFAULT 'free'`、`plan_expires_at INTEGER`、`quota_overrides_json TEXT`、`kyc_status TEXT DEFAULT 'none'`、`admin_note TEXT`、`last_login_ip_masked TEXT`、`deleted_at INTEGER` | `role`、`status` 在 `BOOL_COLS`? 否（文本）；`token_version`、`banned_until`、`plan_expires_at`、`deleted_at` 进 `NUM_COLS` |
| `sms_codes` | `provider TEXT`、`delivery_status TEXT`、`purpose TEXT`、`provider_msg_id TEXT`、`cost_micro_cny INTEGER`、`consumed_at INTEGER` | `cost_micro_cny`、`consumed_at` 进 `NUM_COLS`；新增 `(created_at)` 索引供定时清理 |
| `upload_stagings` | `uploader_ip_masked TEXT`、`expires_at INTEGER`、`bytes_received INTEGER`、`scan_status TEXT`、`content_sha256 TEXT` | `expires_at`、`bytes_received` 进 `NUM_COLS`；`(expires_at)` 索引 |
| `projects` | `status` 扩枚举（`suspended/frozen/under_review`）、`suspend_reason TEXT`、`risk_level INTEGER DEFAULT 0`、`hide_brand_badge INTEGER DEFAULT 0`、`custom_domain TEXT`、`total_storage_bytes INTEGER DEFAULT 0`、`last_visit_at INTEGER`、`deleted_at INTEGER` | 新布尔 `hide_brand_badge` 进 `BOOL_COLS`；数值进 `NUM_COLS` |
| `project_versions` | `archive_sha256 TEXT`、`is_purged INTEGER DEFAULT 0`、`scan_status TEXT`、`scan_detail TEXT`、`size_bytes INTEGER` | `is_purged` 进 `BOOL_COLS`，`size_bytes` 进 `NUM_COLS` |
| `review_pins` | `author_ip_masked TEXT`、`moderation_status TEXT DEFAULT 'visible'`、`is_hidden INTEGER DEFAULT 0`、`deleted_at INTEGER`、`risk_score INTEGER DEFAULT 0`、`author_user_id TEXT`、`content` 加长度校验（应用层 + `CHECK(length(content) <= 1000)`） | `is_hidden` 进 `BOOL_COLS`；`deleted_at`、`risk_score` 进 `NUM_COLS` |
| `visit_logs` | `visited_at INTEGER`（独立于 `created_at` 的全局索引）、`referer_domain TEXT`、`is_bot INTEGER DEFAULT 0`、`ip_masked TEXT` | `is_bot` 进 `BOOL_COLS`；`visited_at` 进 `NUM_COLS`；新增 `(visited_at)`、`(project_id, visited_at)` 索引 |
| `prd_documents` | `prompt_version TEXT`、`token_cost INTEGER`、`generated_by TEXT` | `token_cost` 进 `NUM_COLS` |

### 5.4 SQLite 高频写入优化

sql.js 每次写入全量落盘，写放大是主要瓶颈：

1. `visit_logs`、`ai_usage_logs`、`review_pins` 走**内存缓冲 + 200ms 去抖合并**，批量 `INSERT` 后单次落盘；进程退出前强制 flush。
2. 注意当前本地适配器使用 `sql.js`（WASM 内存库 + `db.export()` 整文件原子替换，而非原生磁盘文件 I/O，`PRAGMA journal_mode=WAL` 不会产生磁盘 WAL 效果）；本地优化重点为 **200ms 异步批量去抖落盘** + `fs.promises.writeFile` 原子写临时文件 rename + `SIGTERM/SIGINT` 优雅退出强制刷盘；若单机持久化需要真正 SQLite WAL，可替换为原生 `better-sqlite3` 或本地直连 Docker PostgreSQL。
3. 心跳类写入按 `(slug, ip)` 做内存聚合，30 秒窗口内只落一条（与 `preview.heartbeat_min_interval_ms` 对齐）。
4. 定时清理任务（`sms_codes` 过期、`upload_stagings` 过期、`visit_logs` 超期）用「删除 + 立即落盘一次」，避免逐条删导致多次全量写。
5. 上线前用真实数据量压测 `visit_logs` 写入；若单表超 200 万行，开发环境同样切 PostgreSQL，与生产保持一致。

### 5.5 Admin API 契约（`/api/admin/v1`）

统一约定：所有响应 `{ code, message, data, request_id }`；写操作需 `X-Admin-Token` 头 + Origin 校验；高危操作需 `X-Stepup-Token`；分页 `page/page_size(≤100)`；时间统一 ISO8601。

| 分组 | 端点 |
|---|---|
| 认证 | `POST /auth/login`、`POST /auth/mfa/verify`、`POST /auth/stepup`、`POST /auth/logout`、`GET /auth/me` |
| 总览 | `GET /overview/metrics`、`GET /overview/health`、`GET /overview/todos` |
| 用户 | `GET /users`、`GET /users/:id`、`PATCH /users/:id`、`POST /users/:id/ban`、`POST /users/:id/unban`、`POST /users/:id/plan`、`PUT /users/:id/quota-overrides`、`POST /users/:id/notify`、`DELETE /users/:id` |
| 项目 | `GET /projects`、`GET /projects/:id`、`PATCH /projects/:id`、`POST /projects/:id/suspend`、`POST /projects/:id/restore`、`POST /projects/:id/transfer`、`POST /projects/:id/delete`、`POST /projects/:id/purge`、`GET /projects/:id/versions`、`POST /versions/:id/purge` |
| 审核 | `GET /reports`、`GET /reports/:id`、`POST /reports/:id/assign`、`POST /reports/:id/resolve`、`POST /projects/:id/takedown`、`GET /appeals`、`POST /appeals/:id/decide`、`POST /pins/:id/hide`、`POST /pins/:id/delete` |
| 配置 | `GET /configs`、`GET /configs/:key`、`POST /configs/draft`、`GET /configs/revisions`、`GET /configs/revisions/:id/diff`、`POST /configs/revisions/:id/publish`、`POST /configs/rollback/:version`、`POST /configs/import-env` |
| 套餐 | `GET /plans`、`POST /plans`、`PATCH /plans/:code`、`POST /plans/:code/price` |
| 成本 | `GET /cost/ai/summary`、`GET /cost/ai/breakdown`、`GET /cost/sms/summary`、`PATCH /cost/budgets` |
| 风控 | `GET /risk/ratelimits`、`PUT /risk/ratelimits/:rule`、`GET /risk/blacklists`、`POST /risk/blacklists/import`、`DELETE /risk/blacklists/:id`、`GET /risk/bans`、`POST /risk/bans/:id/revoke` |
| 审计 | `GET /audit`、`GET /audit/:id`、`POST /audit/export`、`GET /audit/verify-chain` |
| 运维 | `GET /ops/backups`、`POST /ops/backups`、`POST /ops/restore`、`POST /ops/cache/flush`、`GET /ops/jobs`、`POST /ops/jobs/:id/rerun`、`GET /ops/storage` |
| 通知 | `GET /notices`、`POST /notices`、`PATCH /notices/:id`、`DELETE /notices/:id` |

---

## 六、分阶段路线图与关键权衡

### 6.1 阶段划分

**P0｜安全隔离与配置底座（必须先做，不与其他工作并行）**

1. 三域隔离 + `/api/admin/*` 路由级不可达 + 预览沙箱无 `allow-same-origin`；单端口模式降级为 Path + 双提交 + 内存 Bearer。
2. 管理后台骨架：独立鉴权、TOTP、IP 白名单、step-up、RBAC、审计（含哈希链）。
3. 配置中心最小可用：`system_configs` + 修订 + 发布 + 回滚 + 加密 + 安全底线护栏；把现有 env 与硬编码值全部迁入，关闭弱默认。
4. 紧急止血项：`ALLOW_DEMO_SMS_ECHO` 拆分并在生产关闭、Zip 流式解压 + 压缩比 + 单文件上限、补齐 5 处缺失限流、`ai.max_tokens` 与成本预算。
5. 数据表扩展（本节 5.2/5.3 全部列）与 `BOOL_COLS`/`NUM_COLS` 同步。

**P1｜治理与审核闭环**

1. 举报工单、451 下架与申诉、批注审核、黑名单与哈希拦截。
2. 用户封禁、套餐与配额覆盖、项目暂停/冻结/恢复。
3. 成本账本（AI/短信明细与预算熔断）、告警渠道接入。
4. 前端轮询与阈值统一收口（消除 6 处文档漂移），后台「一致性自检」页面列出代码/环境/文档三处不一致项。

**P2｜商业化与企业可观测**

1. 套餐完整落地（版本保留、存储上限、自定义域名、去角标、席位）、计费对接。
2. 对象存储（S3/OSS/COS）与磁盘水位熔断、备份与恢复演练。
3. 数据导出、注销合规、日志归档、链路追踪与全量告警规则。

### 6.2 关键权衡与推荐决策

**权衡 1：双域隔离 vs 单机部署复杂度**
拆成两个域意味着要两张证书、两套 Nginx server 块、一次 DNS 变更，运维成本确实上升。但不拆就无法从根上解决同源劫持——沙箱属性一旦被绕过（例如通过顶层打开而非 iframe），权限即刻失守。
**决策**：生产强制双域（app + preview），admin 挂在 app 之外的第三个域；本地开发保留单端口模式但强制 iframe 沙箱 + 内存 Bearer。不上"同源 + iframe 就够"的折中方案。

**权衡 2：配置进 DB vs 全部留在环境变量**
DB 化带来热更新和审计，也带来"配置被改坏导致无法启动"的风险（尤其数据库连接与主密钥本身）。
**决策**：分层。启动必需项（`DATABASE_URL`、`DATA_DIR`、`CONFIG_MASTER_KEY`、`NODE_ENV`、`PORT`）永远留在环境变量；其余全部进 DB。安全底线在代码里，DB 改不动。这样既拿到热更新，又保证"改坏了还能启动进后台改回来"。

**权衡 3：Zip 检查时机——先解压再查 vs 边解压边查**
现有 `entry.getData()` 先全量解压再检体积，Zip Bomb 直接 OOM，且这个错误无法用"调大内存"补救（攻击者可以构造任意倍率）。
**决策**：改成流式读取，边读边累计字节、条目数、路径深度与压缩比，任一超限立刻中止并丢弃部分结果。代价是解析代码重写，收益是把一类可用性事故变成一类可控的 4xx。

**权衡 4：套餐配额放代码还是放表**
代码常量改一次要发版，放表则要处理缓存与并发写入。
**决策**：放 `plan_tiers` 表并带 5 秒缓存，用户级覆盖单独存 `quota_overrides_json`。但所有配额计算走同一个 `QuotaService`，禁止各处自己读表——否则会重演现在"限额散落在四个文件"的问题。

**权衡 5：审计日志同步写 vs 异步写**
同步写保证不丢，但会给每个写请求加一次落盘；异步写有丢失窗口。
**决策**：同步写库 + 失败降级到本地文件（并在恢复后补写）。理由是审计的缺失本身就是合规事故，不能用"性能"换。同时审计表只追加、无更新删除权限，哈希链日摘要外发，形成可验证证据。

**权衡 6：多实例下的限流存储**
内存 Map 在多实例下失效，Redis 引入新依赖。
**决策**：单机部署阶段用内存 Map，但必须加上键上限（`ratelimit.failure_key_max`）与封禁梯度；一旦扩到多实例，`ratelimit.store` 切 Redis，并在后台检测到"多实例 + memory"组合时直接告警。这是"先正确、后可扩展"的取舍，不是妥协。