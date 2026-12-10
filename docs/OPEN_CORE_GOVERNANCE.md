# Lingo AI 开源与商业治理规范（Open-Core Governance）

本文档明确 **Lingo AI（灵果）** 开源社区版（Community Edition）与官方托管云版（Lingo Cloud，`https://lingo.newpm.ai`）之间的许可边界、永久开源承诺、能力矩阵、代码扩展架构以及双轨仓库发布流程。

---

## 1. 开源与商业许可边界（Licensing Boundary）

- **100% 纯净 MIT 开源仓库**：公开仓库 `yangchen0226/lingo-ai` 中的全部代码均采用 [MIT License](../LICENSE) 发布。你可以自由用于商业项目、内部私有化部署、二次开发与分发，没有任何隐藏遥测、账号回传或“先开放后锁死”的许可陷阱。
- **云端扩展物理隔离**：官方托管服务专用的商业与运维扩展代码位于独立私有仓库 `yangchen0226/lingo-ai-cloud` 的以下路径中，从不混入公开 MIT 发行版：
  - `server/cloud/**`（后端云端扩展）
  - `src/cloud/**`（前端云端扩展）
  - `cloud/**`（云端配置、脚本与服务清单）
  - `deploy/prod/**`（线上生产集群编排与运维配置）
- **单向清晰边界**：开源核心层（Core）不依赖任何私有目录；删除全部私有目录后，公开仓库即可独立完成 TypeScript 类型检查、Vite 前端构建、后端编译及全量自动化测试。

---

## 2. 社区基线永久承诺（Community Baseline Commitment）

我们向社区郑重承诺：**v1.0 MIT 基线已发布的全部能力将永久保留在开源社区版中，绝不回溯阉割，也绝不通过 `LINGO_EDITION` 开关对其加锁降级**。永久开源基线包含：

1. **原型托管与热更新**：单 HTML / 多页 ZIP 拖拽与流式上传、大包安全解压、固定短链 `/p/:slug`、`v1 → v2 → v3` 同链热更新与一键回滚。
2. **交互式全景画布（Panorama Canvas）**：静态 HTML + JS 渲染双引擎页面关系解析、需求分组、平滑缩放平移、以及按版本持久化的卡片拖拽布局。
3. **访客批注与评审闭环**：Closed Shadow DOM 悬浮工具栏、真机/桌面视图切换、定点图钉批注与评审收件箱。
4. **双语活体 PRD 与 `prd-writer` Skill v1**：支持自带 OpenAI 兼容 API Key 驱动大模型生成，未配置 Key 时保留确定性本地规则引擎。
5. **Wiki 智能问答 v1**：基于原型源码与 PRD 的流式问答（`⌘J`）与引用溯源。
6. **原生远程 MCP Server（8 工具）与 `lgs_` 免登录源码拉取**：Streamable HTTP `/mcp`、`/skill.md`、零依赖 stdio 桥接包、`lgp_` 个人 PAT 以及 `lgs_` 项目独立源码鉴权码。
7. **访问安全与预览隔离**：独立无 Cookie 预览域（`PREVIEW_ORIGIN`）、4 位口令门禁、防篡改水印与安全沙箱隔离。
8. **管理后台（`/admin` v1）**：RBAC 权限矩阵、RFC 6238 TOTP 双因素认证、高危操作 Step-Up 二次验证、动态配置中心、基础配额档位与 SHA-256 审计链。

---

## 3. 能力矩阵对照（21-Key Capability Matrix）

前后端统一通过 21 个标准 `CapabilityMap` 键声明运行时能力，并通过 `/api/meta` 下发给前端。社区版内置的 10 个基线能力在运行时受代码级保护，不可被覆盖为 `false`。

### 3.1 21 项能力键完整对照

| 分类 | Capability Key | 社区版 (MIT) | Lingo Cloud (`lingo.newpm.ai`) | 状态与说明 |
| :--- | :--- | :---: | :---: | :--- |
| 社区基线 | `hosting` | ✅ 永久开源 | ✅ 支持 | 单页 HTML / 多页 ZIP 托管、同链热更新、历史回滚、大包流式上传 |
| 社区基线 | `panorama` | ✅ 永久开源 | ✅ 支持 | 全景页面关系解析、需求分组、画布拖拽布局持久化 |
| 社区基线 | `prd` | ✅ 永久开源 | ✅ 支持 | 双语活体 PRD 与 `prd-writer` Skill v1（社区版 BYOK / 本地规则） |
| 社区基线 | `wikiAgent` | ✅ 永久开源 | ✅ 支持 | 原型 Wiki 检索与流式问答 v1（`⌘J`） |
| 社区基线 | `mcp` | ✅ 永久开源 | ✅ 支持 | 远程 MCP Server（8 工具）、`/skill.md`、`lgp_` 与 `lgs_` 鉴权 |
| 社区基线 | `adminConsole` | ✅ 永久开源 | ✅ 支持 | `/admin` v1（RBAC、TOTP MFA、Step-Up、动态配置中心、基础审计链） |
| 社区基线 | `previewDomains` | ✅ 永久开源 | ✅ 支持 | 单独立无 Cookie 预览域（`PREVIEW_ORIGIN`）配置与缓存隔离 |
| 社区基线 | `passcode` | ✅ 永久开源 | ✅ 支持 | 4 位访问口令门禁与不透明沙箱隔离 |
| 社区基线 | `watermark` | ✅ 永久开源 | ✅ 支持 | 防篡改水印与 `MutationObserver` 守护 |
| 社区基线 | `quotaTiers` | ✅ 永久开源 | ✅ 支持 | 基础用户档位、项目数与单包上传大小配额管理 |
| 深度 AI 引擎 | `hostedAiCompute` | —（需自备 Key） | ✅ 云端能力 | 官方托管 AI 算力池，开箱即用免配置 API Key |
| 深度 AI 引擎 | `aiFailoverCluster` | — | 🔄 云端演进 | 多模型 / 多供应商自动故障切换、限流保护与路由降级（通过云端 `aiPlan` 扩展接入） |
| 深度 AI 引擎 | `aiQuotaMetering` | — | 🔄 云端演进 | 面向租户/套餐的 AI Token 与调用额度细粒度计量（通过云端 `quota` 扩展接入） |
| 运营与治理 | `costLedgerV2` | — | 🔄 云端演进 | 跨模型成本台账 v2、用量归因与异常消耗告警 |
| 运营与治理 | `auditChainRemoteAnchor` | — | 🔄 云端演进 | 审计链异地不可篡改锚定与合规留存归档 |
| 运营与治理 | `takedownWorkflowV2` | — | 🔄 云端演进 | 托管场景的内容风控、申诉处置与下架工单流 v2 |
| 托管基础设施 | `previewDomainFleet` | — | 🔄 云端演进 | 官方托管独立预览域运维，持续演进多区域域名池与边缘分发 |
| 品牌与外发 | `whiteLabelBranding` | —（自托管完全自主） | ✅ 云端策略 | 托管版按套餐管理品牌角标隐藏与白标外发分享策略 |
| 组织与商业化 | `teamWorkspaces` | — | 🗓️ 规划中（Cloud） | 多人团队工作空间、项目级角色协作与成员权限管理 |
| 组织与商业化 | `sso` | — | 🗓️ 规划中（Cloud） | 企业单点登录（OIDC / SAML 2.0）与目录同步 |
| 组织与商业化 | `billing` | — | 🗓️ 规划中（Cloud） | 订阅计费、自助升降配额、发票与用量账单中心 |

> 注：表格中标记为 `🔄 云端演进` / `🗓️ 规划中` 的条目归属 Lingo Cloud 私有扩展轨道，随线上版本持续迭代交付；社区版 `src/edition.ts` 与 `server/edition.ts` 在 `community` 模式下始终将全部 11 个云端增量键锁定为 `false`。

### 3.2 商业定位的四大支柱

Lingo Cloud 聚焦于**团队无需自建运维的托管体验**与**企业级规模化治理**，与开源社区版形成互补而非替代：

1. **深度 AI 引擎与托管算力（Deep AI Engine）**：省去团队自采模型 Key、处理限流与多模型路由的运维成本，提供开箱即用的托管推理、自动容灾切换与精细化额度计量。
2. **企业级运营与合规治理（Enterprise Ops & Governance）**：面向多租户公共/企业托管场景，提供成本台账 v2、审计链异地锚定、风控下架工单流 v2 以及规划中的团队工作空间、SSO 与计费体系。
3. **品牌白标与外分享策略（Branding & Share Policy）**：支持对外交付原型的白标化展示与组织级外分享策略控制。
4. **全托管基础设施（Hosted Infrastructure）**：托管多区域独立预览域集群、证书轮换、CDN 缓存与持续安全升级，零运维 3 秒交付。

---

## 4. 扩展架构边界（Extension Boundary & Build Optionality）

为了确保开源核心与私有云端扩展保持**零编译耦合（Zero-Coupling Leaf Architecture）**，前后端均采用“能力声明叶模块 + 可选动态加载”设计：

### 4.1 零耦合叶模块设计

- **后端 `server/edition.ts`**：
  - 作为无业务循环依赖的叶模块，统一维护 `Edition`、`CapabilityMap` 与社区基线保护逻辑。
  - 通过**动态字符串路径**（Dynamic string-specifier `require`）在运行期按需探测并加载 `server/cloud`；当 `server/cloud` 被物理移除时，TypeScript 编译（`tsc`）与运行时均零报错、自动回落为纯社区版。
- **前端 `src/edition.ts`**：
  - 导出 `Edition`、`Capabilities`、`COMMUNITY_CAPABILITIES`、`setEditionInfo`、`editionInfo`、`hasCapability` 与 `loadCloudExtensions`。
  - 借助 Vite 的 `import.meta.glob('./cloud/**/*.{ts,tsx}')` 声明可选扩展发现点；仅当 `/api/meta` 返回 `edition === 'cloud'` 时才执行动态加载，并按 `requires` 校验能力位与按 `id` 去重。
  - 当 `src/cloud/` 目录被物理删除时，`import.meta.glob` 编译为空对象 `{}`，不会产生任何 TypeScript 报错、Vite 构建警告或多余产物 Chunk。

### 4.2 标准扩展挂点（Extension Hooks）

后端云端扩展注册点：
- `aiPlan`：托管 AI 模型路由、容灾集群与配额计量策略。
- `prdSkill`：云端增强版 PRD 生成与编排能力。
- `quota`：云端套餐配额与用量策略覆盖。
- `registerApi`：挂载云端专用 HTTP API 路由。
- `registerAdmin`：挂载云端运营与治理后台 API。
- `decorateMeta`：在 `/api/meta` 响应中补充 `edition`、`capabilities` 与 `cloud` 元数据。

前端云端扩展契约：
- `CloudFrontendExtension`（`{ id: string; requires?: string[]; mount?: (ctx: CloudMountContext) => void | (() => void) }`）：在 `App.tsx` 完成 `/api/meta` 水合后自动按需挂载，并在组件卸载时安全执行清理回调。

后续预留扩展点：
- `server/routes/gateway.ts`（预览域路由与白标外发策略挂点）
- `src/admin/AdminApp.tsx`（后台控制台云端扩展面板与导航挂点）

---

## 5. 双轨仓库治理与发布流程（Dual-Track Git & Maintainer Release Checklist）

### 5.1 远程仓库布局

维护者本地采用**私有主库 + 公开镜像发版**的双轨结构：

- `origin`：私有云端主仓库（`yangchen0226/lingo-ai-cloud`），承载完整开源核心 + 云端私有扩展与日常开发提交。
- `public`：公开 MIT 开源仓库（`yangchen0226/lingo-ai`），仅接收经过脱敏、裁剪与边界校验的开源社区版快照。

### 5.2 历史与发版铁律

- **绝不改写公开历史**：禁止对 `public` 执行 `git push --force` 或重写已发布的 MIT 提交历史。
- **单向干净快照发版**：每次开源发布统一在**私有主仓库检出目录**中通过维护者同步脚本生成干净的前进提交（Forward Snapshot Commit）并推送（下列 `oss:check` / `oss:sync` / `hooks:install` 脚本仅存在于私有主仓库，在公开 MIT 导出包中会自动剔除）：

```bash
# 仅在私有主仓库（origin）中执行
npm run oss:sync -- --push --with-tests
```

### 5.3 自动化防泄漏护栏（Guardrails）

每次开源导出与本地推送均受四层护栏约束：

1. **私有路径清单（Private Manifest）**：导出流程自动剔除私有清单中声明的所有目录与文件（如 `server/cloud/**`、`src/cloud/**`、`cloud/**`、`deploy/prod/**` 等）。
2. **边界泄漏扫描器（Boundary Leak Scanner）**：扫描导出树，阻断任何指向私有目录的 `import`/`require`、内网 IP、密钥片段及违规标注。
3. **本地 Git Pre-Push 钩子（`.githooks/pre-push`）**：通过 `npm run hooks:install` 安装，防止维护者误把私有分支直接推送到 `public` 远程。
4. **云端专用代码标记策略**：私有仓库中若存在仅限云端使用的敏感片段或校验标记，统一打上约定的云端专用代码标记，供边界扫描器在发版前强制拦截，避免任何云端内部实现意外流入公开仓。

### 5.4 维护者首次初始化清单（First-Time Maintainer Setup）

从原单仓迁移为双轨开发工作流时，按顺序执行：

```bash
# 1. 将现有公开仓远程重命名为 public
git remote rename origin public

# 2. 安装防误推 Git Hooks
npm run hooks:install

# 3. 在 GitHub 创建私有仓库 yangchen0226/lingo-ai-cloud 后，添加为 origin
git remote add origin git@github.com:yangchen0226/lingo-ai-cloud.git

# 4. 将完整主分支推送至私有 origin
git push -u origin main

# 5. 日常完成开源功能并验收后，使用同步脚本向 public 发出新的 MIT 快照版本
npm run oss:sync -- --push --with-tests
```

---

## 6. 社区贡献政策（Contribution Policy）

- **开源 PR 永久保持 MIT**：提交到公开仓库 `yangchen0226/lingo-ai` 的 Pull Request 经合并后归属社区基线，继续按 MIT License 开放，不会在未告知的情况下移出社区版。
- **云端特性隔离开发**：涉及托管算力、计费、白标运营等云端专属能力仅在私有仓库开发维护。
- **通用修复持续回流**：在 Lingo Cloud 线上运营中发现的通用 Bug 修复、安全加固、性能优化与核心体验改进，将持续、有选择地同步回流至公开 MIT 版本，与社区共享核心质量红利。
