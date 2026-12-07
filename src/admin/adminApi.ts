/**
 * Lingo AI (灵果) Admin Console Typed API Client (/api/admin/v1/*)
 *
 * Security notes:
 * - Never stores admin tokens in localStorage (XSS isolation).
 * - Keeps double-submit X-Admin-Token in module memory, with optional
 *   tab-scoped sessionStorage recovery + GET /api/admin/v1/auth/me hydration.
 * - Sends credentials: 'include' for Host-Only / Path-scoped HttpOnly admin_session Cookie.
 * - Attaches X-Stepup-Token for [S] / [2P] high-risk mutations.
 */

export type AdminRole =
  | 'super_admin'
  | 'ops_admin'
  | 'safety_moderator'
  | 'billing_quota_ops'
  | 'auditor';

export type AdminPermission =
  | 'user:read'
  | 'user:update'
  | 'user:ban_temp'
  | 'user:ban_permanent'
  | 'user:quota_override'
  | 'user:plan_change'
  | 'user:kyc_read'
  | 'project:read'
  | 'project:suspend'
  | 'project:delete'
  | 'project:purge'
  | 'project:restore'
  | 'project:force_public'
  | 'version:read'
  | 'version:purge'
  | 'report:read'
  | 'report:resolve'
  | 'content:takedown_451'
  | 'appeal:decide'
  | 'pin:moderate'
  | 'pin:delete'
  | 'config:read'
  | 'config:edit_draft'
  | 'config:publish'
  | 'config:publish_secret'
  | 'config:rollback'
  | 'secret:rotate'
  | 'plan:read'
  | 'plan:edit'
  | 'plan:price_change'
  | 'ai:usage_read'
  | 'ai:budget_set'
  | 'ai:key_rotate'
  | 'sms:template_edit'
  | 'sms:key_rotate'
  | 'risk:blacklist_edit'
  | 'ratelimit:override'
  | 'audit:read'
  | 'audit:export'
  | 'op:backup_run'
  | 'op:restore'
  | 'op:cache_flush'
  | 'op:job_rerun'
  | 'admin:user_manage'
  | 'role:grant'
  | '*';

export const ADMIN_ROLE_LABELS: Record<AdminRole, string> = {
  super_admin: '超级管理员',
  ops_admin: '运营管理员',
  safety_moderator: '内容安全审核',
  billing_quota_ops: '商业与配额运营',
  auditor: '合规审计员'
};

export interface AdminProfile {
  id: string;
  username: string;
  role: AdminRole;
  permissions: AdminPermission[];
  totpEnabled?: boolean;
  status?: 'active' | 'disabled' | 'locked';
  ipAllowlist?: string[];
  lastLoginAt?: string | number | null;
  createdAt?: string | number | null;
}

export function hasAdminPermission(
  admin: AdminProfile | null | undefined,
  perm: AdminPermission | AdminPermission[]
): boolean {
  if (!admin) return false;
  if (admin.role === 'super_admin') return true;
  const perms = admin.permissions || [];
  if (perms.includes('*')) return true;
  if (Array.isArray(perm)) {
    return perm.some((p) => perms.includes(p));
  }
  return perms.includes(perm);
}

// ==================== Common Envelope & Pagination ====================

export interface AdminEnvelope<T> {
  code: number;
  message: string;
  data: T;
  request_id?: string;
}

export interface PaginatedResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages?: number;
}

export class AdminApiError extends Error {
  status: number;
  code: number | string;
  requestId?: string;
  details?: unknown;

  constructor(
    message: string,
    status: number,
    code: number | string = status,
    requestId?: string,
    details?: unknown
  ) {
    super(message);
    this.name = 'AdminApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
    this.details = details;
  }
}

// ==================== Auth & MFA ====================

export interface MfaSetupResponse {
  secret: string;
  otpauthUrl: string;
  qrUri?: string;
  issuer?: string;
  accountName?: string;
  challengeToken?: string;
}

export interface AdminLoginResponse {
  status?: 'ok' | 'authenticated' | 'mfa_required' | 'mfa_setup_required';
  nextStep?: 'done' | 'mfa_verify' | 'mfa_setup';
  mfaRequired?: boolean;
  mfaSetupRequired?: boolean;
  requiresMfa?: boolean;
  requiresMfaSetup?: boolean;
  challengeToken?: string;
  adminToken?: string;
  csrfToken?: string;
  sessionToken?: string;
  accessToken?: string;
  admin?: AdminProfile;
  totpSetup?: MfaSetupResponse;
}

export interface VerifyMfaResponse {
  ok?: boolean;
  admin: AdminProfile;
  adminToken?: string;
  csrfToken?: string;
  sessionToken?: string;
  accessToken?: string;
  recoveryCodeUsed?: boolean;
  remainingRecoveryCodes?: number;
}

export interface ConfirmMfaSetupResponse {
  ok?: boolean;
  admin?: AdminProfile;
  adminToken?: string;
  csrfToken?: string;
  sessionToken?: string;
  accessToken?: string;
  recoveryCodes: string[];
}

export interface StepUpResponse {
  stepUpToken: string;
  stepupToken?: string;
  token?: string;
  action?: string;
  resourceId?: string | null;
  expiresAt: string | number;
  ttlSec?: number;
}

export interface AdminMeResponse {
  admin: AdminProfile;
  adminToken?: string;
  csrfToken?: string;
  sessionToken?: string;
  pendingApplyCount?: number;
  pendingApprovalsCount?: number;
  singlePortMode?: boolean;
  environment?: string;
  isolationMode?: 'three_domain' | 'single_port';
}

// ==================== Overview ====================

export interface OverviewTrendPoint {
  date: string;
  newUsers?: number;
  activeProjects?: number;
  uploads?: number;
  aiCostCny?: number;
  views?: number;
}

export interface OverviewMetrics {
  todayNewUsers: number;
  todayNewUsersDelta?: number;
  totalUsers?: number;
  activeProjects: number;
  activeProjectsDelta?: number;
  totalProjects?: number;
  uploads24h: number;
  uploads24hBytes?: number;
  uploads24hDelta?: number;
  todayAiCostCny: number;
  todayAiTokens?: number;
  aiDailyBudgetCny?: number;
  todaySmsCount?: number;
  todaySmsCostCny?: number;
  trends7d: OverviewTrendPoint[];
}

export type HealthLevel = 'ok' | 'healthy' | 'warn' | 'degraded' | 'error' | 'critical' | 'unknown';

export interface OverviewHealth {
  overall: HealthLevel;
  api5xxRate: number;
  p95LatencyMs: number;
  diskUsagePercent: number;
  diskWarnPercent?: number;
  diskFreezePercent?: number;
  diskUsedBytes?: number;
  diskTotalBytes?: number;
  llmCircuitState: 'closed' | 'open' | 'half_open';
  llmFailureRate?: number;
  smsProvider: string;
  smsChannelStatus: HealthLevel;
  smsFailureRate?: number;
  dbDriver?: string;
  dbStatus?: HealthLevel;
  uptimeSec?: number;
  checkedAt?: string;
}

export interface OverviewTodoItem {
  id: string;
  kind: 'report' | 'approval' | 'pending_apply' | 'appeal' | 'backup' | 'alert';
  title: string;
  description?: string;
  severity?: 'low' | 'medium' | 'high' | 'critical';
  targetTab?: string;
  resourceId?: string;
  createdAt?: string;
}

export interface OverviewTodos {
  openReportsCount: number;
  pendingApprovalsCount: number;
  pendingApplyConfigsCount: number;
  openAppealsCount?: number;
  pendingApplyKeys?: string[];
  items?: OverviewTodoItem[];
}

// ==================== Users & Plans ====================

export type UserStatus = 'active' | 'banned_temp' | 'banned_permanent' | 'pending_verify' | 'deleted';

export interface UserQuotaOverrides {
  maxProjects?: number | null;
  maxUploadMb?: number | null;
  maxStorageBytes?: number | null;
  maxVersionsPerProject?: number | null;
  versionRetentionDays?: number | null;
  pinsPerVersion?: number | null;
  aiTokensPerDay?: number | null;
  customSlugAllowed?: boolean | null;
  customDomainAllowed?: boolean | null;
  hideBrandBadge?: boolean | null;
}

export interface AdminUserItem {
  id: string;
  email?: string | null;
  emailMasked?: string;
  phoneMasked?: string;
  phone?: string | null;
  nickname: string;
  role?: string;
  planCode: string;
  planName?: string;
  planExpiresAt?: string | number | null;
  status: UserStatus;
  banReason?: string | null;
  bannedUntil?: string | number | null;
  kycStatus?: string;
  projectCount: number;
  projectQuota: number;
  storageBytes: number;
  storageQuotaBytes?: number;
  aiTokensToday?: number;
  aiTokensDailyQuota?: number;
  quotaOverrides?: UserQuotaOverrides | null;
  adminNote?: string | null;
  lastLoginAt?: string | number | null;
  lastLoginIpMasked?: string | null;
  createdAt: string | number;
  deletedAt?: string | number | null;
}

export interface AdminUserDetail extends AdminUserItem {
  effectiveQuota?: {
    maxProjects: number;
    maxUploadMb: number;
    maxStorageBytes: number;
    maxVersionsPerProject: number;
    versionRetentionDays?: number;
    pinsPerVersion: number;
    aiTokensPerDay: number;
  };
  projects?: Array<{
    id: string;
    name: string;
    slug: string;
    status: string;
    totalStorageBytes: number;
    totalViews: number;
    updatedAt: string | number;
  }>;
  recentAudits?: AuditLogItem[];
}

export interface UserListParams {
  page?: number;
  pageSize?: number;
  q?: string;
  status?: string;
  plan?: string;
  sort?: string;
}

export interface UpdateUserPayload {
  nickname?: string;
  email?: string | null;
  kycStatus?: string;
  adminNote?: string;
  reason?: string;
}

export interface BanUserPayload {
  type: 'temp' | 'permanent';
  durationHours?: number;
  bannedUntil?: string;
  reason: string;
  revokeSessions?: boolean;
}

export interface ChangeUserPlanPayload {
  planCode: string;
  expiresAt?: string | null;
  extendDays?: number;
  reason: string;
}

export interface NotifyUserPayload {
  level?: 'info' | 'warn' | 'critical';
  title: string;
  body: string;
}

export interface PlanTier {
  code: string;
  name: string;
  maxProjects: number;
  maxUploadMb: number;
  maxStorageBytes: number;
  maxVersionsPerProject: number;
  versionRetentionDays: number;
  pinsPerVersion: number;
  aiTokensPerDay: number;
  customSlugAllowed: boolean;
  customDomainAllowed: boolean;
  brandBadgeForced: boolean;
  hideBadgeAllowed: boolean;
  priceCnyMonth: number;
  priceCnyYear: number;
  isActive: boolean;
  sortOrder: number;
  userCount?: number;
}

export type CreatePlanPayload = Omit<PlanTier, 'userCount'>;
export type UpdatePlanPayload = Partial<Omit<PlanTier, 'code' | 'userCount'>> & { reason?: string };

export interface UpdatePlanPricePayload {
  priceCnyMonth: number;
  priceCnyYear: number;
  reason: string;
}

// ==================== Projects & Versions ====================

export type AdminProjectStatus = 'active' | 'suspended' | 'frozen' | 'under_review' | 'takedown_451' | 'deleted';

export interface AdminProjectItem {
  id: string;
  name: string;
  slug: string;
  ownerId: string;
  ownerName?: string;
  ownerPhoneMasked?: string;
  status: AdminProjectStatus;
  suspendReason?: string | null;
  riskLevel?: number;
  currentVersion: number;
  versionCount: number;
  totalStorageBytes: number;
  totalViews: number;
  pinCount?: number;
  openReportCount?: number;
  passcodeEnabled?: boolean;
  watermarkEnabled?: boolean;
  hideBrandBadge?: boolean;
  customDomain?: string | null;
  shareUrl?: string;
  lastVisitAt?: string | number | null;
  createdAt: string | number;
  updatedAt: string | number;
  deletedAt?: string | number | null;
}

export interface AdminProjectVersion {
  id: string;
  projectId: string;
  versionNum: number;
  originalFilename: string;
  entryFile: string;
  fileCount: number;
  sizeBytes: number;
  archiveSha256?: string | null;
  isPurged: boolean;
  scanStatus?: string | null;
  scanDetail?: string | null;
  changelog?: string | null;
  createdAt: string | number;
}

export interface AdminProjectDetail extends AdminProjectItem {
  versions: AdminProjectVersion[];
  visitSeries?: Array<{ date: string; views: number }>;
  pinsSummary?: {
    total: number;
    open: number;
    resolved: number;
    hidden: number;
  };
  reports?: ContentReportItem[];
  recentAudits?: AuditLogItem[];
}

export interface ProjectListParams {
  page?: number;
  pageSize?: number;
  q?: string;
  status?: string;
  ownerId?: string;
  minRisk?: number;
  sort?: string;
}

export interface UpdateAdminProjectPayload {
  name?: string;
  slug?: string;
  hideBrandBadge?: boolean;
  watermarkEnabled?: boolean;
  passcodeEnabled?: boolean;
  customDomain?: string | null;
  riskLevel?: number;
  reason?: string;
}

export interface SafePreviewTicket {
  ticket: string;
  previewUrl: string;
  expiresAt: string | number;
  sandboxPolicy: string;
  isolatedOrigin?: boolean;
}

// ==================== Review, Reports, Appeals & Pins ====================

export type ReportStatus = 'open' | 'processing' | 'resolved' | 'rejected';

export interface ContentReportItem {
  id: string;
  targetType: 'project' | 'pin' | 'version';
  targetId: string;
  projectId?: string | null;
  projectName?: string | null;
  projectSlug?: string | null;
  reporterUserId?: string | null;
  reporterIpMasked?: string | null;
  reporterContact?: string | null;
  reasonCode: string;
  detail: string;
  riskScore: number;
  matchedBlacklists?: string[];
  status: ReportStatus;
  assigneeAdminId?: string | null;
  assigneeUsername?: string | null;
  resolution?: string | null;
  resolvedAt?: string | number | null;
  createdAt: string | number;
}

export interface ContentReportDetail extends ContentReportItem {
  project?: AdminProjectItem | null;
  pin?: {
    id: string;
    content: string;
    authorName: string;
    authorIpMasked?: string | null;
    isHidden: boolean;
    moderationStatus?: string;
    riskScore?: number;
    createdAt: string | number;
  } | null;
  historyCount?: number;
  similarActions?: Array<{ id: string; action: string; resolution: string; createdAt: string | number }>;
}

export interface ReportListParams {
  page?: number;
  pageSize?: number;
  status?: string;
  targetType?: string;
  minRisk?: number;
  q?: string;
}

export interface ResolveReportPayload {
  decision: 'resolve' | 'reject' | 'suspend_project' | 'hide_pin' | 'delete_pin' | 'takedown_451' | 'dismiss';
  resolution: string;
  addHashToBlacklist?: boolean;
  clauseCode?: string;
  publicMessage?: string;
  reason?: string;
}

export interface Takedown451Payload {
  clauseCode: string;
  publicMessage: string;
  reason: string;
  addHashBlacklist?: boolean;
}

export interface AppealItem {
  id: string;
  projectId?: string | null;
  projectName?: string | null;
  projectSlug?: string | null;
  userId?: string | null;
  userPhoneMasked?: string | null;
  targetType?: string;
  targetId?: string;
  reason: string;
  evidence?: string | null;
  status: 'open' | 'approved' | 'rejected';
  decisionNote?: string | null;
  decidedBy?: string | null;
  decidedAt?: string | number | null;
  createdAt: string | number;
}

export interface AppealListParams {
  page?: number;
  pageSize?: number;
  status?: string;
  q?: string;
}

export interface DecideAppealPayload {
  decision: 'approve' | 'reject';
  note: string;
  reason: string;
}

// ==================== 12-Domain System Config Center ====================

export type ConfigSource = 'safety_floor' | 'db' | 'env' | 'default';
export type ConfigEffect = 'hot' | 'restart' | 'linked';

export interface SystemConfigItem {
  configKey: string;
  domain: string;
  domainLabel?: string;
  label: string;
  description?: string;
  valueType: 'string' | 'number' | 'boolean' | 'json' | 'enum' | 'array' | 'url' | 'cidr';
  value: unknown;
  defaultValue?: unknown;
  envName?: string | null;
  envValue?: unknown;
  isSecret: boolean;
  maskedValue?: string | null;
  source: ConfigSource;
  effect: ConfigEffect;
  pendingApply?: boolean;
  locked?: boolean;
  lockedReason?: string | null;
  options?: string[];
  validation?: {
    min?: number;
    max?: number;
    pattern?: string;
    maxItems?: number;
  };
  updatedBy?: string | null;
  updatedAt?: string | number | null;
}

export interface ConfigDraft {
  id: string;
  version?: number;
  status: 'draft';
  changes: Record<string, unknown>;
  fingerprint?: string;
  reason?: string | null;
  actorAdminId?: string;
  actorUsername?: string;
  createdAt: string | number;
  updatedAt?: string | number;
}

export interface ConfigDiffEntry {
  configKey: string;
  label?: string;
  domain?: string;
  oldValue: unknown;
  newValue: unknown;
  oldSource?: ConfigSource;
  isSecret?: boolean;
  effect: ConfigEffect;
  requiresDualApproval?: boolean;
  impactWarning?: string | null;
  guardPassed: boolean;
  guardError?: string | null;
}

export interface ConfigRevision {
  id: string;
  version: number;
  status: 'draft' | 'published' | 'superseded' | 'pending_approval';
  actorAdminId?: string;
  actorUsername?: string;
  reason?: string | null;
  changedKeys?: string[];
  diffCount?: number;
  approvals?: Array<{ adminId: string; username?: string; decision: string; decidedAt: string }>;
  createdAt: string | number;
  publishedAt?: string | number | null;
}

export interface ConfigRevisionDiff {
  revision: ConfigRevision;
  fingerprint?: string;
  entries: ConfigDiffEntry[];
  warnings: string[];
  guardErrors: string[];
  requiresDualApproval: boolean;
  nginxChecklist?: string[];
}

export interface ConsistencyCheckItem {
  id: string;
  key: string;
  severity: 'ok' | 'warn' | 'error';
  category: 'origin' | 'secret' | 'env_drift' | 'limit' | 'ratelimit' | 'safety_floor';
  title: string;
  detail: string;
  codeValue?: string;
  envValue?: string;
  dbValue?: string;
  recommendation?: string;
}

export interface ConsistencyCheckResult {
  checkedAt: string;
  passed: boolean;
  errorCount: number;
  warnCount: number;
  items: ConsistencyCheckItem[];
}

export interface AiConnectionTestPayload {
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  localEngine?: boolean;
}

export interface AiConnectionTestResult {
  ok: boolean;
  status: number;
  latencyMs: number;
  model: string;
  baseUrl: string;
  preview?: string;
  error?: string;
}

export type AiModelProvider =
  | 'deepseek'
  | 'qwen'
  | 'openai'
  | 'zhipu'
  | 'moonshot'
  | 'ollama'
  | 'custom';

export type AiSceneKey = 'pin_analyze' | 'prd_generate' | 'qa' | 'owner_review';
export type AiSceneMode = 'default' | 'model' | 'local_rules';

export interface AiModelItem {
  id: string;
  name: string;
  provider: AiModelProvider | string;
  baseUrl: string;
  modelId: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
  keyDecryptError?: boolean;
  isLocal: boolean;
  isDefault: boolean;
  enabled: boolean;
  temperature: number | null;
  maxTokens: number | null;
  timeoutMs: number | null;
  note: string | null;
  lastTestStatus: 'ok' | 'error' | null;
  lastTestLatencyMs: number | null;
  lastTestError: string | null;
  lastTestAt: number | null;
  boundScenes: string[];
  createdAt: number;
  updatedAt: number;
}

export interface CreateAiModelPayload {
  name: string;
  provider: string;
  baseUrl: string;
  modelId: string;
  apiKey?: string;
  isLocal?: boolean;
  isDefault?: boolean;
  enabled?: boolean;
  temperature?: number | null;
  maxTokens?: number | null;
  timeoutMs?: number | null;
  note?: string | null;
}

export interface UpdateAiModelPayload extends Partial<CreateAiModelPayload> {
  clearApiKey?: boolean;
}

export interface AiModelPendingApprovalResponse {
  ok?: boolean;
  status: 'pending_approval';
  approvalId?: string;
}

export type AiModelSaveResponse = AiModelItem | AiModelPendingApprovalResponse;

export interface AiModelDeleteResponse {
  ok?: boolean;
  clearedScenes?: string[];
  status?: 'deleted' | 'pending_approval' | string;
  approvalId?: string;
}

export interface AiSceneEffectiveModel {
  source: 'scene_model' | 'default_model' | 'legacy_config' | 'local_rules' | 'unconfigured';
  id?: string;
  name: string;
  provider: string;
  modelId: string;
  enabled: boolean;
}

export interface AiSceneItem {
  sceneKey: AiSceneKey;
  name: string;
  description: string;
  mode: AiSceneMode;
  primaryModelId: string | null;
  fallbackModelId: string | null;
  temperature: number | null;
  maxTokens: number | null;
  effectiveModel: AiSceneEffectiveModel;
  updatedBy: string | null;
  updatedAt: number;
}

export interface UpdateAiScenePayload {
  mode: AiSceneMode;
  primaryModelId?: string | null;
  fallbackModelId?: string | null;
  temperature?: number | null;
  maxTokens?: number | null;
}

export interface QuickApplyConfigPayload {
  changes?: Record<string, unknown>;
  resetKeys?: string[];
  reason?: string;
}

export interface QuickApplyConfigResult {
  ok: boolean;
  changed: boolean;
  version: number;
  status?: 'published' | 'pending_approval';
  approvalId?: string;
  changedKeys: string[];
  pendingApplyKeys?: string[];
}

// ==================== Cost Ledger (AI & SMS) ====================

export type CostRange = '24h' | '7d' | '30d' | '90d' | 'month';

export interface AiCostSummary {
  range: string;
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  totalCostCny: number;
  todayCostCny: number;
  monthCostCny: number;
  dailyBudgetCny: number;
  monthlyBudgetCny: number;
  avg7dDailyCostCny?: number;
  requestCount: number;
  failureCount: number;
  failureRate: number;
  fallbackCount: number;
  circuitState: 'closed' | 'open' | 'half_open';
  circuitFailureThreshold?: number;
  circuitOpenSec?: number;
  series: Array<{
    date: string;
    tokens: number;
    costCny: number;
    requests: number;
    failures: number;
    fallbacks?: number;
  }>;
}

export interface AiCostBreakdown {
  range: string;
  byTask: Array<{
    taskType: string;
    requests: number;
    tokens: number;
    costCny: number;
    failureRate?: number;
  }>;
  byModel: Array<{
    provider: string;
    model: string;
    requests: number;
    tokens: number;
    costCny: number;
    avgLatencyMs?: number;
  }>;
  topUsers: Array<{
    userId: string;
    nickname?: string;
    email?: string | null;
    emailMasked?: string;
    phoneMasked?: string;
    planCode?: string;
    requests: number;
    tokens: number;
    costCny: number;
  }>;
}

export interface SmsCostSummary {
  range: string;
  provider: string;
  unitPriceCny: number;
  totalSent: number;
  successCount: number;
  failureCount: number;
  successRate: number;
  totalCostCny: number;
  series: Array<{
    date: string;
    sent: number;
    success: number;
    failed: number;
    costCny: number;
  }>;
  byFailureReason: Array<{ reason: string; count: number }>;
  byPurpose?: Array<{ purpose: string; count: number; costCny?: number }>;
  byProvider?: Array<{ provider: string; count: number; successRate: number; costCny: number }>;
}

export interface UpdateBudgetsPayload {
  dailyCostCnyGlobal?: number;
  monthlyCostCnyGlobal?: number;
  circuitFailureThreshold?: number;
  circuitOpenSec?: number;
  dailyTokensFree?: number;
  dailyTokensPro?: number;
  dailyTokensTeam?: number;
  reason: string;
}

// ==================== Risk, Rate Limits & Blacklists ====================

export interface RateLimitRule {
  id: string;
  endpoint: string;
  dimension: string;
  windowSec: number;
  limit: number;
  defaultWindowSec?: number;
  defaultLimit?: number;
  lockSec?: number;
  enabled: boolean;
  overrideUntil?: string | number | null;
  hitCount24h?: number;
  blockedCount24h?: number;
  description?: string;
}

export interface UpdateRateLimitPayload {
  windowSec: number;
  limit: number;
  lockSec?: number;
  enabled?: boolean;
  overrideUntil?: string | null;
  reason: string;
}

export type BlacklistKind = 'domain' | 'keyword' | 'hash' | 'ip' | 'phone' | 'email';

export interface BlacklistItem {
  id: string;
  kind: BlacklistKind;
  value: string;
  scope?: string;
  severity: 'low' | 'medium' | 'high' | 'critical';
  note?: string | null;
  createdBy?: string | null;
  expiresAt?: string | number | null;
  createdAt: string | number;
}

export interface BlacklistListParams {
  page?: number;
  pageSize?: number;
  kind?: BlacklistKind | '';
  q?: string;
}

export interface AddBlacklistPayload {
  kind: BlacklistKind;
  value: string;
  scope?: string;
  severity?: 'low' | 'medium' | 'high' | 'critical';
  note?: string;
  expiresAt?: string | null;
}

export interface RiskBanRecord {
  id: string;
  subjectType: 'ip' | 'user' | 'device' | 'phone' | 'email';
  subjectValue: string;
  reason: string;
  source?: 'manual' | 'auto_ratelimit' | 'auto_risk';
  bannedBy?: string | null;
  expiresAt?: string | number | null;
  createdAt: string | number;
  active: boolean;
}

// ==================== Audit, Ops, Notices & Approvals ====================

export interface AuditLogItem {
  id: string;
  actorAdminId: string;
  actorUsername?: string;
  actorRole: string;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  beforeJson?: unknown;
  afterJson?: unknown;
  operationReason?: string | null;
  ipMasked?: string | null;
  uaHash?: string | null;
  requestId?: string | null;
  stepupVerified: boolean;
  result: 'ok' | 'success' | 'denied' | 'error';
  prevHash?: string | null;
  entryHash?: string | null;
  createdAt: string | number;
}

export interface AuditLogListParams {
  page?: number;
  pageSize?: number;
  actor?: string;
  action?: string;
  resourceType?: string;
  resourceId?: string;
  result?: string;
  since?: string;
  until?: string;
  q?: string;
}

export interface AuditChainVerifyResult {
  valid: boolean;
  checkedCount: number;
  brokenAtId?: string | null;
  brokenReason?: string | null;
  latestEntryHash?: string | null;
  verifiedAt: string;
}

export interface AuditExportResult {
  format: 'csv' | 'json';
  filename: string;
  content?: string;
  downloadUrl?: string;
  signature?: string;
  rowCount?: number;
}

export interface BackupItem {
  id: string;
  filename: string;
  target: string;
  sizeBytes: number;
  sha256?: string;
  status: 'ok' | 'running' | 'failed';
  createdBy?: string;
  createdAt: string | number;
}

export interface OpsJobItem {
  id: string;
  name: string;
  description?: string;
  cron?: string;
  status: 'idle' | 'running' | 'ok' | 'failed';
  lastRunAt?: string | number | null;
  lastDurationMs?: number | null;
  lastAffectedCount?: number | null;
  lastError?: string | null;
  nextRunAt?: string | number | null;
}

export interface StorageStats {
  driver: string;
  localDir?: string;
  totalBytes: number;
  usedBytes: number;
  freeBytes: number;
  usagePercent: number;
  warnPercent: number;
  freezePercent: number;
  uploadsFrozen: boolean;
  projectStorageBytes: number;
  stagingBytes: number;
  backupBytes: number;
  orphanFileCount?: number;
  orphanBytes?: number;
  dbSizeBytes?: number;
  dbDriver?: string;
}

export interface SystemNotice {
  id: string;
  level: 'info' | 'warn' | 'critical';
  title: string;
  body: string;
  audience: 'all' | 'user' | 'plan';
  targetUserId?: string | null;
  targetPlan?: string | null;
  startsAt?: string | number | null;
  endsAt?: string | number | null;
  publishedBy?: string | null;
  createdAt: string | number;
}

export interface NoticePayload {
  level: 'info' | 'warn' | 'critical';
  title: string;
  body: string;
  audience: 'all' | 'user' | 'plan';
  targetUserId?: string | null;
  targetPlan?: string | null;
  startsAt?: string | null;
  endsAt?: string | null;
}

export interface DualApprovalItem {
  id: string;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  summary: string;
  payloadJson?: unknown;
  reason?: string | null;
  requesterAdminId: string;
  requesterUsername?: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  approverAdminId?: string | null;
  approverUsername?: string | null;
  decisionNote?: string | null;
  expiresAt: string | number;
  createdAt: string | number;
  decidedAt?: string | number | null;
}

// ==================== In-Memory Token Store ====================

const SESSION_TOKEN_KEY = 'lingo_admin_x_token';
let adminTokenMemory: string | null = null;
let adminBearerMemory: string | null = null;

type UnauthorizedListener = () => void;
const unauthorizedListeners = new Set<UnauthorizedListener>();

export function onAdminUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export function getAdminToken(): string | null {
  if (adminTokenMemory) return adminTokenMemory;
  try {
    const saved = window.sessionStorage.getItem(SESSION_TOKEN_KEY);
    if (saved) {
      adminTokenMemory = saved;
      return saved;
    }
  } catch {
    // Ignore storage access errors in restricted sandboxes
  }
  return null;
}

export function setAdminToken(token: string | null, bearer?: string | null): void {
  adminTokenMemory = token || null;
  if (bearer !== undefined) {
    adminBearerMemory = bearer || null;
  }
  try {
    if (token) {
      window.sessionStorage.setItem(SESSION_TOKEN_KEY, token);
    } else {
      window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
    }
  } catch {
    // Ignore sessionStorage errors
  }
}

export function clearAdminToken(): void {
  adminTokenMemory = null;
  adminBearerMemory = null;
  try {
    window.sessionStorage.removeItem(SESSION_TOKEN_KEY);
  } catch {
    // Ignore sessionStorage errors
  }
}

function captureAuthTokens(payload: unknown): void {
  if (!payload || typeof payload !== 'object') return;
  const obj = payload as Record<string, unknown>;
  const isMfaChallenge =
    Boolean(obj.mfaRequired) ||
    Boolean(obj.mfaSetupRequired) ||
    Boolean(obj.requiresMfa) ||
    Boolean(obj.requiresMfaSetup) ||
    obj.status === 'mfa_required' ||
    obj.status === 'mfa_setup_required';

  const csrf =
    (typeof obj.adminToken === 'string' && obj.adminToken) ||
    (typeof obj.admin_token === 'string' && obj.admin_token) ||
    (typeof obj.csrfToken === 'string' && obj.csrfToken) ||
    (typeof obj.csrf_token === 'string' && obj.csrf_token) ||
    (!isMfaChallenge && typeof obj.token === 'string' && obj.token) ||
    null;
  const bearer =
    (typeof obj.sessionToken === 'string' && obj.sessionToken) ||
    (typeof obj.accessToken === 'string' && obj.accessToken) ||
    (typeof obj.bearerToken === 'string' && obj.bearerToken) ||
    undefined;
  if (csrf || bearer) {
    setAdminToken(csrf || getAdminToken(), bearer);
  }
}

const KNOWN_ERROR_MESSAGES: Record<string, string> = {
  ADMIN_AUTH_REQUIRED: '管理员登录状态已失效，请重新登录',
  ADMIN_PERMISSION_DENIED: '当前管理员角色无权执行此操作',
  ADMIN_ORIGIN_DENIED: '非法来源请求，已被安全策略拦截',
  ADMIN_CONTENT_TYPE_REQUIRED: '请求内容类型不受支持',
  ADMIN_OPERATION_REASON_REQUIRED: '请填写不少于 10 个字的操作原因',
  ADMIN_STEPUP_REQUIRED: '高危操作二次验证令牌无效或已过期，请重新验证'
};

// ==================== Core HTTP Client ====================

const ADMIN_API_BASE = '/api/admin/v1';

function enc(segment: string): string {
  return encodeURIComponent(segment);
}

function buildQuery(params?: Record<string, unknown>): string {
  if (!params) return '';
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      if (value.length > 0) search.set(key, value.join(','));
    } else {
      search.set(key, String(value));
    }
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

interface AdminFetchOptions extends Omit<RequestInit, 'body'> {
  body?: unknown;
  stepUpToken?: string;
  captureAuth?: boolean;
  suppressUnauthorizedEvent?: boolean;
}

async function adminFetch<T>(path: string, opts: AdminFetchOptions = {}): Promise<T> {
  const {
    body,
    stepUpToken,
    captureAuth = false,
    suppressUnauthorizedEvent = false,
    headers: customHeaders,
    ...rest
  } = opts;

  const method = (rest.method || 'GET').toUpperCase();
  const isReadMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

  const headers: Record<string, string> = {
    Accept: 'application/json'
  };

  if (!(body instanceof FormData) && (!isReadMethod || body !== undefined)) {
    headers['Content-Type'] = 'application/json';
  }

  const token = getAdminToken();
  if (token) {
    headers['X-Admin-Token'] = token;
  }
  if (adminBearerMemory) {
    headers['Authorization'] = `Bearer ${adminBearerMemory}`;
  }
  if (stepUpToken) {
    headers['X-Stepup-Token'] = stepUpToken;
  }

  if (customHeaders) {
    const merged = new Headers(customHeaders);
    merged.forEach((v, k) => {
      headers[k] = v;
    });
  }

  const serializedBody =
    body instanceof FormData
      ? body
      : body !== undefined
        ? JSON.stringify(body)
        : !isReadMethod
          ? '{}'
          : undefined;

  const res = await fetch(`${ADMIN_API_BASE}${path}`, {
    credentials: 'include',
    ...rest,
    method,
    headers,
    body: serializedBody
  });

  const headerToken = res.headers.get('x-admin-token');
  if (headerToken) {
    setAdminToken(headerToken);
  }

  const contentType = res.headers.get('content-type') || '';
  let parsed: unknown = null;
  if (contentType.includes('application/json')) {
    parsed = await res.json().catch(() => null);
  } else {
    const text = await res.text().catch(() => '');
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }
  }

  const isEnvelope =
    parsed !== null &&
    typeof parsed === 'object' &&
    ('data' in (parsed as Record<string, unknown>) ||
      'code' in (parsed as Record<string, unknown>) ||
      'request_id' in (parsed as Record<string, unknown>));

  const envObj = isEnvelope ? (parsed as Record<string, unknown>) : null;
  const requestId =
    (envObj && typeof envObj.request_id === 'string' && envObj.request_id) ||
    res.headers.get('x-request-id') ||
    undefined;

  const envelopeErrorCode =
    envObj && typeof envObj.code === 'number' && envObj.code !== 0 && envObj.code !== 200
      ? envObj.code
      : null;

  if (!res.ok || envelopeErrorCode !== null) {
    const rawCode =
      (envObj && (typeof envObj.code === 'string' || typeof envObj.code === 'number')
        ? envObj.code
        : null) ?? res.status;
    const rawMsg =
      (envObj && typeof envObj.message === 'string' && envObj.message) ||
      (parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).error === 'string'
        ? String((parsed as Record<string, unknown>).error)
        : '') ||
      (typeof parsed === 'string' && parsed.trim()) ||
      `请求失败 (HTTP ${res.status})`;
    const errMsg =
      (typeof rawCode === 'string' && rawMsg === rawCode && KNOWN_ERROR_MESSAGES[rawCode]) ||
      KNOWN_ERROR_MESSAGES[rawMsg] ||
      rawMsg;

    if (res.status === 401 && !suppressUnauthorizedEvent) {
      clearAdminToken();
      unauthorizedListeners.forEach((fn) => {
        try {
          fn();
        } catch {
          // ignore listener failures
        }
      });
    }

    throw new AdminApiError(
      errMsg,
      res.status,
      envelopeErrorCode ?? rawCode,
      requestId,
      envObj?.data ?? parsed
    );
  }

  const payload =
    envObj && 'data' in envObj && envObj.data !== undefined ? envObj.data : parsed;

  if (captureAuth) {
    captureAuthTokens(payload);
  }

  return payload as T;
}

// ==================== Exported Admin API Client ====================

export const adminApi = {
  // ---- 1. Authentication & MFA ----
  login: (username: string, password: string) =>
    adminFetch<AdminLoginResponse>('/auth/login', {
      method: 'POST',
      body: { username, password },
      captureAuth: true,
      suppressUnauthorizedEvent: true
    }),

  verifyMfa: (challengeToken: string, code: string) =>
    adminFetch<VerifyMfaResponse>('/auth/mfa/verify', {
      method: 'POST',
      body: { challengeToken, code },
      captureAuth: true,
      suppressUnauthorizedEvent: true
    }),

  setupMfa: (challengeToken?: string) =>
    adminFetch<MfaSetupResponse>('/auth/mfa/setup', {
      method: 'POST',
      body: challengeToken ? { challengeToken } : {},
      suppressUnauthorizedEvent: true
    }),

  confirmMfaSetup: (code: string, challengeToken?: string) =>
    adminFetch<ConfirmMfaSetupResponse>('/auth/mfa/confirm', {
      method: 'POST',
      body: challengeToken ? { code, challengeToken } : { code },
      captureAuth: true,
      suppressUnauthorizedEvent: true
    }),

  stepUp: async (
    password: string,
    totpCode: string,
    action: string,
    resourceId?: string
  ): Promise<StepUpResponse> => {
    const res = await adminFetch<StepUpResponse>('/auth/stepup', {
      method: 'POST',
      body: {
        password,
        totpCode,
        action,
        ...(resourceId ? { resourceId } : {})
      },
      suppressUnauthorizedEvent: true
    });
    const normalizedToken = res.stepUpToken || res.stepupToken || res.token || '';
    return {
      ...res,
      stepUpToken: normalizedToken
    };
  },

  logout: async () => {
    try {
      const res = await adminFetch<{ ok: boolean }>('/auth/logout', {
        method: 'POST',
        suppressUnauthorizedEvent: true
      });
      clearAdminToken();
      return res;
    } catch (err) {
      if (err instanceof AdminApiError && err.status === 401) {
        clearAdminToken();
        return { ok: true };
      }
      throw err;
    }
  },

  getMe: () =>
    adminFetch<AdminMeResponse>('/auth/me', {
      method: 'GET',
      captureAuth: true,
      suppressUnauthorizedEvent: true
    }),

  // ---- 2. Overview ----
  getOverviewMetrics: () =>
    adminFetch<OverviewMetrics>('/overview/metrics', { method: 'GET' }),

  getOverviewHealth: () =>
    adminFetch<OverviewHealth>('/overview/health', { method: 'GET' }),

  getOverviewTodos: () =>
    adminFetch<OverviewTodos>('/overview/todos', { method: 'GET' }),

  // ---- 3. Users & Plans ----
  listUsers: (params?: UserListParams) =>
    adminFetch<PaginatedResult<AdminUserItem>>(
      `/users${buildQuery(params as Record<string, unknown> | undefined)}`,
      { method: 'GET' }
    ),

  getUser: (id: string) =>
    adminFetch<AdminUserDetail>(`/users/${enc(id)}`, { method: 'GET' }),

  updateUser: (id: string, data: UpdateUserPayload) =>
    adminFetch<AdminUserDetail>(`/users/${enc(id)}`, {
      method: 'PATCH',
      body: data
    }),

  banUser: (id: string, data: BanUserPayload, stepUpToken?: string) =>
    adminFetch<{ ok: boolean; user?: AdminUserItem; affectedProjects?: number }>(
      `/users/${enc(id)}/ban`,
      {
        method: 'POST',
        body: data,
        stepUpToken
      }
    ),

  unbanUser: (id: string, reason: string) =>
    adminFetch<{ ok: boolean; user?: AdminUserItem }>(`/users/${enc(id)}/unban`, {
      method: 'POST',
      body: { reason }
    }),

  changeUserPlan: (id: string, data: ChangeUserPlanPayload) =>
    adminFetch<{ ok: boolean; user?: AdminUserItem }>(`/users/${enc(id)}/plan`, {
      method: 'POST',
      body: data
    }),

  setUserQuotaOverrides: (
    id: string,
    overrides: UserQuotaOverrides,
    reason: string,
    stepUpToken: string
  ) =>
    adminFetch<{ ok: boolean; user?: AdminUserDetail }>(`/users/${enc(id)}/quota-overrides`, {
      method: 'PUT',
      body: { overrides, reason },
      stepUpToken
    }),

  notifyUser: (id: string, data: NotifyUserPayload) =>
    adminFetch<{ ok: boolean; noticeId?: string }>(`/users/${enc(id)}/notify`, {
      method: 'POST',
      body: data
    }),

  deleteUser: (id: string, reason: string, stepUpToken: string) =>
    adminFetch<{ ok: boolean }>(`/users/${enc(id)}`, {
      method: 'DELETE',
      body: { reason },
      stepUpToken
    }),

  listPlans: () =>
    adminFetch<{ items: PlanTier[] } | PlanTier[]>('/plans', { method: 'GET' }),

  createPlan: (data: CreatePlanPayload) =>
    adminFetch<PlanTier>('/plans', {
      method: 'POST',
      body: data
    }),

  updatePlan: (code: string, data: UpdatePlanPayload) =>
    adminFetch<PlanTier>(`/plans/${enc(code)}`, {
      method: 'PATCH',
      body: data
    }),

  updatePlanPrice: (code: string, data: UpdatePlanPricePayload, stepUpToken: string) =>
    adminFetch<{ ok: boolean; plan?: PlanTier; approvalId?: string; status?: string }>(
      `/plans/${enc(code)}/price`,
      {
        method: 'POST',
        body: data,
        stepUpToken
      }
    ),

  // ---- 4. Projects & Versions ----
  listProjects: (params?: ProjectListParams) =>
    adminFetch<PaginatedResult<AdminProjectItem>>(
      `/projects${buildQuery(params as Record<string, unknown> | undefined)}`,
      { method: 'GET' }
    ),

  getProject: (id: string) =>
    adminFetch<AdminProjectDetail>(`/projects/${enc(id)}`, { method: 'GET' }),

  updateProject: (id: string, data: UpdateAdminProjectPayload) =>
    adminFetch<AdminProjectDetail>(`/projects/${enc(id)}`, {
      method: 'PATCH',
      body: data
    }),

  suspendProject: (id: string, reason: string) =>
    adminFetch<{ ok: boolean; project?: AdminProjectItem }>(`/projects/${enc(id)}/suspend`, {
      method: 'POST',
      body: { reason }
    }),

  restoreProject: (id: string, reason: string) =>
    adminFetch<{ ok: boolean; project?: AdminProjectItem }>(`/projects/${enc(id)}/restore`, {
      method: 'POST',
      body: { reason }
    }),

  transferProject: (id: string, newOwnerId: string, reason: string) =>
    adminFetch<{ ok: boolean; project?: AdminProjectItem }>(`/projects/${enc(id)}/transfer`, {
      method: 'POST',
      body: { newOwnerId, reason }
    }),

  deleteProject: (id: string, reason: string, stepUpToken: string) =>
    adminFetch<{ ok: boolean }>(`/projects/${enc(id)}/delete`, {
      method: 'POST',
      body: { reason },
      stepUpToken
    }),

  purgeProject: (id: string, confirmSlug: string, reason: string, stepUpToken: string) =>
    adminFetch<{ ok: boolean; approvalId?: string; status?: string }>(
      `/projects/${enc(id)}/purge`,
      {
        method: 'POST',
        body: { confirmSlug, reason },
        stepUpToken
      }
    ),

  listProjectVersions: (id: string) =>
    adminFetch<{ items: AdminProjectVersion[] } | AdminProjectVersion[]>(
      `/projects/${enc(id)}/versions`,
      { method: 'GET' }
    ),

  purgeVersion: (versionId: string, reason: string, stepUpToken: string) =>
    adminFetch<{ ok: boolean }>(`/versions/${enc(versionId)}/purge`, {
      method: 'POST',
      body: { reason },
      stepUpToken
    }),

  createSafePreviewTicket: (projectId: string) =>
    adminFetch<SafePreviewTicket>(`/projects/${enc(projectId)}/safe-preview`, {
      method: 'POST',
      body: {}
    }),

  // ---- 5. Review, Reports, Appeals & Pins ----
  listReports: (params?: ReportListParams) =>
    adminFetch<PaginatedResult<ContentReportItem>>(
      `/reports${buildQuery(params as Record<string, unknown> | undefined)}`,
      { method: 'GET' }
    ),

  getReport: (id: string) =>
    adminFetch<ContentReportDetail>(`/reports/${enc(id)}`, { method: 'GET' }),

  assignReport: (id: string, assigneeId: string) =>
    adminFetch<{ ok: boolean; report?: ContentReportItem }>(`/reports/${enc(id)}/assign`, {
      method: 'POST',
      body: { assigneeId }
    }),

  resolveReport: (id: string, data: ResolveReportPayload, stepUpToken?: string) =>
    adminFetch<{ ok: boolean; report?: ContentReportItem }>(`/reports/${enc(id)}/resolve`, {
      method: 'POST',
      body: data,
      stepUpToken
    }),

  takedownProject451: (projectId: string, data: Takedown451Payload, stepUpToken: string) =>
    adminFetch<{ ok: boolean; project?: AdminProjectItem }>(`/projects/${enc(projectId)}/takedown`, {
      method: 'POST',
      body: data,
      stepUpToken
    }),

  listAppeals: (params?: AppealListParams) =>
    adminFetch<PaginatedResult<AppealItem>>(
      `/appeals${buildQuery(params as Record<string, unknown> | undefined)}`,
      { method: 'GET' }
    ),

  decideAppeal: (id: string, data: DecideAppealPayload, stepUpToken: string) =>
    adminFetch<{ ok: boolean; appeal?: AppealItem }>(`/appeals/${enc(id)}/decide`, {
      method: 'POST',
      body: data,
      stepUpToken
    }),

  hidePin: (pinId: string, hidden: boolean, reason: string) =>
    adminFetch<{ ok: boolean }>(`/pins/${enc(pinId)}/hide`, {
      method: 'POST',
      body: { hidden, reason }
    }),

  deletePin: (pinId: string, reason: string) =>
    adminFetch<{ ok: boolean }>(`/pins/${enc(pinId)}/delete`, {
      method: 'POST',
      body: { reason }
    }),

  // ---- 6. 12-Domain System Config Center ----
  listConfigs: (domain?: string) =>
    adminFetch<{
      items: SystemConfigItem[];
      domains?: Array<{ id: string; label: string; count: number }>;
      pendingApplyKeys?: string[];
      activeDraft?: ConfigDraft | null;
      currentVersion?: number;
    }>(`/configs${buildQuery(domain ? { domain } : undefined)}`, { method: 'GET' }),

  getConfig: (key: string) =>
    adminFetch<SystemConfigItem>(`/configs/${enc(key)}`, { method: 'GET' }),

  getDraft: () =>
    adminFetch<{ draft: ConfigDraft | null }>('/configs/draft', { method: 'GET' }),

  saveDraft: (
    changes: Record<string, unknown>,
    reason: string,
    removeKeys?: string[],
    expectedFingerprint?: string
  ) =>
    adminFetch<{ draft: ConfigDraft | null }>('/configs/draft', {
      method: 'POST',
      body: {
        changes,
        reason,
        ...(removeKeys && removeKeys.length > 0 ? { removeKeys } : {}),
        ...(expectedFingerprint !== undefined ? { expectedFingerprint } : {})
      }
    }),

  discardDraft: () =>
    adminFetch<{ ok: boolean }>('/configs/draft', {
      method: 'DELETE'
    }),

  listRevisions: () =>
    adminFetch<{ items: ConfigRevision[] } | ConfigRevision[]>('/configs/revisions', {
      method: 'GET'
    }),

  getRevisionDiff: (id: string) =>
    adminFetch<ConfigRevisionDiff>(`/configs/revisions/${enc(id)}/diff`, { method: 'GET' }),

  publishRevision: (
    id: string,
    stepUpToken: string,
    reason?: string,
    expectedFingerprint?: string
  ) =>
    adminFetch<{
      ok: boolean;
      version?: number;
      status?: string;
      approvalId?: string;
      pendingApplyKeys?: string[];
    }>(`/configs/revisions/${enc(id)}/publish`, {
      method: 'POST',
      body: {
        ...(reason ? { reason } : {}),
        ...(expectedFingerprint !== undefined ? { expectedFingerprint } : {})
      },
      stepUpToken
    }),

  rollbackConfig: (version: number, reason: string, stepUpToken: string) =>
    adminFetch<{
      ok: boolean;
      version?: number;
      status?: string;
      approvalId?: string;
      pendingApplyKeys?: string[];
    }>(
      `/configs/rollback/${enc(String(version))}`,
      {
        method: 'POST',
        body: { reason },
        stepUpToken
      }
    ),

  importEnvToDraft: () =>
    adminFetch<{ draft: ConfigDraft; importedKeys: string[] }>('/configs/import-env', {
      method: 'POST',
      body: {}
    }),

  getConsistencyCheck: () =>
    adminFetch<ConsistencyCheckResult>('/configs/consistency', { method: 'GET' }),

  quickApplyConfig: (payload: QuickApplyConfigPayload) =>
    adminFetch<QuickApplyConfigResult>('/configs/quick-apply', {
      method: 'POST',
      body: payload
    }),

  testAiConnection: (data: AiConnectionTestPayload = {}) =>
    adminFetch<AiConnectionTestResult>('/ai/test-connection', {
      method: 'POST',
      body: data
    }),

  listAiModels: () =>
    adminFetch<{ items: AiModelItem[] }>('/ai/models', { method: 'GET' }),

  createAiModel: (data: CreateAiModelPayload) =>
    adminFetch<AiModelSaveResponse>('/ai/models', { method: 'POST', body: data }),

  updateAiModel: (id: string, data: UpdateAiModelPayload) =>
    adminFetch<AiModelSaveResponse>(`/ai/models/${enc(id)}`, { method: 'PATCH', body: data }),

  deleteAiModel: (id: string, force = false) =>
    adminFetch<AiModelDeleteResponse>(
      `/ai/models/${enc(id)}${force ? '?force=true' : ''}`,
      { method: 'DELETE', body: { force } }
    ),

  testSavedAiModel: (id: string) =>
    adminFetch<AiConnectionTestResult>(`/ai/models/${enc(id)}/test`, {
      method: 'POST',
      body: {}
    }),

  listAiScenes: () =>
    adminFetch<{ items: AiSceneItem[] }>('/ai/scenes', { method: 'GET' }),

  updateAiScene: (sceneKey: AiSceneKey, data: UpdateAiScenePayload) =>
    adminFetch<AiSceneItem>(`/ai/scenes/${enc(sceneKey)}`, { method: 'PUT', body: data }),

  // ---- 7. Cost Ledger ----
  getAiCostSummary: (range: CostRange = '7d') =>
    adminFetch<AiCostSummary>(`/cost/ai/summary${buildQuery({ range })}`, { method: 'GET' }),

  getAiCostBreakdown: (range: CostRange = '7d') =>
    adminFetch<AiCostBreakdown>(`/cost/ai/breakdown${buildQuery({ range })}`, { method: 'GET' }),

  getSmsCostSummary: (range: CostRange = '7d') =>
    adminFetch<SmsCostSummary>(`/cost/sms/summary${buildQuery({ range })}`, { method: 'GET' }),

  updateBudgets: (data: UpdateBudgetsPayload, stepUpToken: string) =>
    adminFetch<{ ok: boolean; updatedKeys?: string[] }>('/cost/budgets', {
      method: 'PATCH',
      body: data,
      stepUpToken
    }),

  // ---- 8. Risk, Rate Limits & Blacklists ----
  listRateLimits: () =>
    adminFetch<{ items: RateLimitRule[] } | RateLimitRule[]>('/risk/ratelimits', {
      method: 'GET'
    }),

  updateRateLimit: (ruleId: string, data: UpdateRateLimitPayload) =>
    adminFetch<{ ok: boolean; rule?: RateLimitRule }>(`/risk/ratelimits/${enc(ruleId)}`, {
      method: 'PUT',
      body: data
    }),

  listBlacklists: (params?: BlacklistListParams) =>
    adminFetch<PaginatedResult<BlacklistItem>>(
      `/risk/blacklists${buildQuery(params as Record<string, unknown> | undefined)}`,
      { method: 'GET' }
    ),

  addBlacklist: (data: AddBlacklistPayload) =>
    adminFetch<BlacklistItem>('/risk/blacklists', {
      method: 'POST',
      body: data
    }),

  importBlacklists: (items: AddBlacklistPayload[]) =>
    adminFetch<{ ok: boolean; inserted: number; skipped: number; conflicts?: string[] }>(
      '/risk/blacklists/import',
      {
        method: 'POST',
        body: { items }
      }
    ),

  deleteBlacklist: (id: string) =>
    adminFetch<{ ok: boolean }>(`/risk/blacklists/${enc(id)}`, {
      method: 'DELETE'
    }),

  listBans: () =>
    adminFetch<{ items: RiskBanRecord[] } | RiskBanRecord[]>('/risk/bans', { method: 'GET' }),

  revokeBan: (id: string, reason: string) =>
    adminFetch<{ ok: boolean }>(`/risk/bans/${enc(id)}/revoke`, {
      method: 'POST',
      body: { reason }
    }),

  // ---- 9. Audit, Ops, Notices & Approvals ----
  listAuditLogs: (params?: AuditLogListParams) =>
    adminFetch<PaginatedResult<AuditLogItem>>(
      `/audit${buildQuery(params as Record<string, unknown> | undefined)}`,
      { method: 'GET' }
    ),

  getAuditLog: (id: string) =>
    adminFetch<AuditLogItem>(`/audit/${enc(id)}`, { method: 'GET' }),

  exportAuditLogs: async (
    params: AuditLogListParams,
    format: 'csv' | 'json',
    stepUpToken: string,
    reason?: string
  ): Promise<AuditExportResult> => {
    const result = await adminFetch<AuditExportResult | string>('/audit/export', {
      method: 'POST',
      body: { ...params, format, ...(reason ? { reason } : {}) },
      stepUpToken
    });
    if (typeof result === 'string') {
      return {
        format,
        filename: `lingo-audit-${new Date().toISOString().slice(0, 10)}.${format}`,
        content: result
      };
    }
    return result;
  },

  verifyAuditChain: () =>
    adminFetch<AuditChainVerifyResult>('/audit/verify-chain', { method: 'GET' }),

  listBackups: () =>
    adminFetch<{ items: BackupItem[] } | BackupItem[]>('/ops/backups', { method: 'GET' }),

  runBackup: () =>
    adminFetch<{ ok: boolean; backup?: BackupItem }>('/ops/backups', {
      method: 'POST',
      body: {}
    }),

  restoreBackup: (id: string, phrase: string, stepUpToken: string, reason?: string) =>
    adminFetch<{ ok: boolean; approvalId?: string; status?: string }>('/ops/restore', {
      method: 'POST',
      body: { backupId: id, id, confirmPhrase: phrase, phrase, ...(reason ? { reason } : {}) },
      stepUpToken
    }),

  flushCache: () =>
    adminFetch<{ ok: boolean; clearedAt?: string }>('/ops/cache/flush', {
      method: 'POST',
      body: {}
    }),

  listJobs: () =>
    adminFetch<{ items: OpsJobItem[] } | OpsJobItem[]>('/ops/jobs', { method: 'GET' }),

  rerunJob: (id: string, params?: { since?: string; until?: string; dryRun?: boolean }) =>
    adminFetch<{ ok: boolean; affectedCount?: number; message?: string }>(
      `/ops/jobs/${enc(id)}/rerun`,
      {
        method: 'POST',
        body: params || {}
      }
    ),

  getStorageStats: () =>
    adminFetch<StorageStats>('/ops/storage', { method: 'GET' }),

  listNotices: () =>
    adminFetch<{ items: SystemNotice[] } | SystemNotice[]>('/notices', { method: 'GET' }),

  createNotice: (data: NoticePayload) =>
    adminFetch<SystemNotice>('/notices', {
      method: 'POST',
      body: data
    }),

  updateNotice: (id: string, data: Partial<NoticePayload>) =>
    adminFetch<SystemNotice>(`/notices/${enc(id)}`, {
      method: 'PATCH',
      body: data
    }),

  deleteNotice: (id: string) =>
    adminFetch<{ ok: boolean }>(`/notices/${enc(id)}`, {
      method: 'DELETE'
    }),

  listApprovals: () =>
    adminFetch<{ items: DualApprovalItem[] } | DualApprovalItem[]>('/approvals', {
      method: 'GET'
    }),

  decideApproval: (
    id: string,
    decision: 'approve' | 'reject',
    note?: string,
    stepUpToken?: string,
    reason?: string
  ) =>
    adminFetch<{ ok: boolean; approval?: DualApprovalItem }>(`/approvals/${enc(id)}/decide`, {
      method: 'POST',
      body: {
        decision,
        note,
        ...(reason ? { reason } : {})
      },
      stepUpToken
    })
};
