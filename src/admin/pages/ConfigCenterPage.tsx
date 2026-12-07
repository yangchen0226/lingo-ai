import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AdminPageProps } from '../AdminApp';
import {
  adminApi,
  AdminApiError,
  ConfigDraft,
  ConfigEffect,
  ConfigRevision,
  ConfigRevisionDiff,
  ConfigSource,
  ConsistencyCheckItem,
  ConsistencyCheckResult,
  hasAdminPermission,
  SystemConfigItem
} from '../adminApi';

// ==================== Domain Catalog, Common Groups & Display Labels ====================

interface DomainMeta {
  id: string;
  label: string;
  count: number;
}

const CANONICAL_DOMAINS: Array<{ id: string; label: string }> = [
  { id: 'site', label: '站点、品牌、域名与维护' },
  { id: 'auth', label: '认证、会话与后台准入' },
  { id: 'sms', label: '短信通道与通知' },
  { id: 'ai', label: 'AI 路由、预算与熔断' },
  { id: 'plan', label: '商业套餐与配额' },
  { id: 'upload', label: '上传与原型解析' },
  { id: 'preview', label: '预览、水印与分享网关' },
  { id: 'ratelimit', label: '限流与防爆破' },
  { id: 'storage', label: '存储与数据生命周期' },
  { id: 'safety', label: '内容安全与申诉' },
  { id: 'feature', label: '批注、PRD 与轮询' },
  { id: 'obs', label: '监控、告警与运维' }
];

interface CommonConfigGroup {
  id: string;
  title: string;
  subtitle: string;
  keys: string[];
  showAiShortcut?: boolean;
}

const COMMON_CONFIG_GROUPS: CommonConfigGroup[] = [
  {
    id: 'basic',
    title: '基础与维护',
    subtitle: '品牌展示、开放注册与站点维护开关',
    keys: [
      'site.brand_name',
      'site.public_base_url',
      'site.registration_enabled',
      'site.invite_only',
      'site.maintenance_enabled',
      'site.maintenance_message',
      'site.support_email'
    ]
  },
  {
    id: 'upload_share',
    title: '上传与分享',
    subtitle: '原型包上传上限、安全扫描、水印与分享默认策略',
    keys: [
      'upload.max_upload_mb_free',
      'upload.max_upload_mb_pro',
      'upload.scan_mode',
      'preview.watermark_enabled',
      'preview.watermark_text_tpl',
      'preview.anonymous_pin_enabled',
      'preview.default_access_mode',
      'preview.default_expiry_days'
    ]
  },
  {
    id: 'security_limit',
    title: '安全与限流',
    subtitle: '全站限流、防爆破锁定与内容审核策略',
    keys: [
      'ratelimit.enabled',
      'auth.login_max_failures',
      'auth.login_lock_minutes',
      'auth.qr_login_enabled',
      'safety.pin_moderation_mode',
      'safety.auto_suspend_report_count'
    ]
  },
  {
    id: 'ai_notify',
    title: 'AI 与通知',
    subtitle: '核心 AI 预算降级、短信通道与机器人告警',
    showAiShortcut: true,
    keys: [
      'ai.llm_model_default',
      'ai.daily_cost_cny_global',
      'ai.fallback_behavior',
      'sms.provider',
      'obs.alerts_channels',
      'obs.feishu_webhook'
    ]
  },
  {
    id: 'ops_storage',
    title: '运维与存储',
    subtitle: '磁盘告警水位、自动备份与日志级别',
    keys: [
      'storage.disk_warn_percent',
      'storage.disk_freeze_percent',
      'storage.backup_enabled',
      'storage.backup_retention',
      'obs.log_level'
    ]
  }
];

const SOURCE_LABELS: Record<string, string> = {
  safety_floor: '安全底线',
  floor: '安全底线',
  db: '已自定义',
  env: '环境变量',
  default: '默认'
};

const EFFECT_LABELS: Record<string, string> = {
  hot: '热生效',
  restart: '需重启',
  linked: '需同步 Nginx',
  sync_infra: '需同步 Nginx'
};

const CONSISTENCY_CATEGORY_LABELS: Record<string, string> = {
  origin: '多域隔离',
  secret: '密钥强度与隔离',
  env_drift: '环境变量漂移',
  limit: '阈值关系',
  ratelimit: '限流策略',
  safety_floor: '安全底线'
};

const REVISION_STATUS_LABELS: Record<string, { label: string; tone: string }> = {
  published: { label: '已发布', tone: 'is-emerald' },
  draft: { label: '草稿', tone: 'is-indigo' },
  superseded: { label: '历史版本', tone: 'is-slate' },
  pending_approval: { label: '待双人复核', tone: 'is-amber' }
};

type ViewMode = 'common' | 'all';
type QuickFilter = 'all' | 'dirty' | 'secret' | 'locked' | 'pending';

// ==================== Inline 1.75px Stroke SVG Icons ====================

function SvgIcon({
  name,
  size = 14,
  className
}: {
  name:
    | 'search'
    | 'refresh'
    | 'download'
    | 'history'
    | 'shieldCheck'
    | 'lock'
    | 'key'
    | 'eye'
    | 'eyeOff'
    | 'undo'
    | 'save'
    | 'diff'
    | 'close'
    | 'alert'
    | 'check'
    | 'rollback'
    | 'sliders'
    | 'sparkles'
    | 'chevronRight';
  size?: number;
  className?: string;
}) {
  const paths: Record<string, React.ReactNode> = {
    search: (
      <>
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </>
    ),
    refresh: (
      <>
        <path d="M20 12a8 8 0 1 1-2.6-5.9" />
        <path d="M20 4v5h-5" />
      </>
    ),
    download: (
      <>
        <path d="M12 4v12" />
        <path d="M7 11l5 5 5-5" />
        <path d="M4 20h16" />
      </>
    ),
    history: (
      <>
        <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
        <path d="M3 3v5h5" />
        <path d="M12 7v5l3 2" />
      </>
    ),
    shieldCheck: (
      <>
        <path d="M12 3l7 3v5.5c0 4.4-2.9 7.4-7 9.5-4.1-2.1-7-5.1-7-9.5V6l7-3z" />
        <path d="m9 12 2 2 4-4" />
      </>
    ),
    lock: (
      <>
        <rect x="5" y="11" width="14" height="9" rx="2" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      </>
    ),
    key: (
      <>
        <circle cx="8.5" cy="14.5" r="4" />
        <path d="M11.5 11.5 20 3" />
        <path d="M16 7l3 3" />
        <path d="M18 5l2 2" />
      </>
    ),
    eye: (
      <>
        <path d="M2 12s3.8-6 10-6 10 6 10 6-3.8 6-10 6-10-6-10-6z" />
        <circle cx="12" cy="12" r="2.6" />
      </>
    ),
    eyeOff: (
      <>
        <path d="M3 3l18 18" />
        <path d="M10.6 10.6a2.5 2.5 0 0 0 3.5 3.5" />
        <path d="M6.4 6.7C4 8.3 2 12 2 12s3.8 6 10 6c1.9 0 3.6-.5 5-1.3" />
        <path d="M9.9 6.2A10.7 10.7 0 0 1 12 6c6.2 0 10 6 10 6a16.8 16.8 0 0 1-2.6 3.2" />
      </>
    ),
    undo: (
      <>
        <path d="M9 14 4 9l5-5" />
        <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
      </>
    ),
    save: (
      <>
        <path d="M5 4h11l3 3v13H5z" />
        <path d="M8 4v5h7V4" />
        <path d="M8 20v-6h8v6" />
      </>
    ),
    diff: (
      <>
        <path d="M12 5v6" />
        <path d="M9 8h6" />
        <path d="M9 17h6" />
        <rect x="4" y="3" width="16" height="18" rx="2" />
      </>
    ),
    close: (
      <>
        <path d="M6 6l12 12" />
        <path d="M18 6 6 18" />
      </>
    ),
    alert: (
      <>
        <path d="M12 3 2.5 19.5h19L12 3z" />
        <path d="M12 9.5v4.5" />
        <circle cx="12" cy="16.8" r="0.6" fill="currentColor" />
      </>
    ),
    check: <path d="M5 12.5 9.8 17.2 19 8" />,
    rollback: (
      <>
        <path d="M3 10h11a5 5 0 0 1 0 10H9" />
        <path d="M7 6 3 10l4 4" />
      </>
    ),
    sliders: (
      <>
        <path d="M4 7h6" />
        <path d="M14 7h6" />
        <circle cx="12" cy="7" r="2" />
        <path d="M4 17h10" />
        <path d="M18 17h2" />
        <circle cx="16" cy="17" r="2" />
      </>
    ),
    sparkles: <path d="M12 3.5 14 9l5.5 2-5.5 2-2 5.5-2-5.5-5.5-2L10 9l2-5.5z" />,
    chevronRight: <path d="M9 5l7 7-7 7" />
  };

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={className}
    >
      {paths[name]}
    </svg>
  );
}

// ==================== Helpers ====================

function toList<T>(input: { items?: T[] } | T[] | null | undefined): T[] {
  if (!input) return [];
  if (Array.isArray(input)) return input;
  return Array.isArray(input.items) ? input.items : [];
}

function getErrMsg(err: unknown, fallback: string): string {
  if (err instanceof AdminApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function formatDateTime(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === '') return '-';
  const d = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toLocaleString('zh-CN', { hour12: false });
}

function normalizeSource(source: string | undefined): ConfigSource {
  if (source === 'floor' || source === 'safety_floor') return 'safety_floor';
  if (source === 'db' || source === 'env' || source === 'default') return source;
  return 'default';
}

function normalizeEffect(effect: string | undefined): ConfigEffect {
  if (effect === 'sync_infra' || effect === 'linked') return 'linked';
  if (effect === 'restart') return 'restart';
  return 'hot';
}

function normalizeValueType(raw: string | undefined): SystemConfigItem['valueType'] {
  if (raw === 'string_array') return 'array';
  if (raw === 'cidr_list') return 'cidr';
  if (
    raw === 'string' ||
    raw === 'number' ||
    raw === 'boolean' ||
    raw === 'json' ||
    raw === 'enum' ||
    raw === 'array' ||
    raw === 'url' ||
    raw === 'cidr'
  ) {
    return raw;
  }
  return 'string';
}

function isSafetyLocked(item: SystemConfigItem): boolean {
  return Boolean(item.locked || normalizeSource(item.source) === 'safety_floor');
}

function formatDisplayValue(val: unknown, isSecret?: boolean): string {
  if (val === undefined || val === null || val === '') {
    return isSecret ? '(空密钥)' : '(空)';
  }
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') return String(val);
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function valueToRawText(item: SystemConfigItem, val: unknown): string {
  const vt = normalizeValueType(item.valueType);
  if (vt === 'array' || vt === 'cidr') {
    if (Array.isArray(val)) return val.map((x) => String(x)).join('\n');
    return val == null ? '' : String(val);
  }
  if (vt === 'json') {
    if (typeof val === 'string') return val;
    try {
      return JSON.stringify(val ?? {}, null, 2);
    } catch {
      return '';
    }
  }
  if (val === undefined || val === null) return '';
  return String(val);
}

function parseArrayText(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number' && Number.isNaN(a) && Number.isNaN(b)) {
    return true;
  }
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function utf8ByteLength(str: string): number {
  try {
    return new TextEncoder().encode(str).length;
  } catch {
    return str.length;
  }
}

function extractOrigin(urlStr: string): string | null {
  const trimmed = urlStr.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

function validateSecretInput(item: SystemConfigItem, rawVal: string): string | null {
  const trimmed = rawVal.trim();
  if (!trimmed) return null;
  if (/^\*{4}/.test(trimmed)) {
    return '请勿填写脱敏占位符，需输入完整明文密钥';
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return '密钥不能包含换行或控制字符';
  }
  const bytes = utf8ByteLength(trimmed);
  if (item.validation?.min !== undefined && bytes < item.validation.min) {
    return `密钥长度不能少于 ${item.validation.min} 字节`;
  }
  if (item.validation?.max !== undefined && bytes > item.validation.max) {
    return `密钥长度不能超过 ${item.validation.max} 字节`;
  }
  return null;
}

function validateItemValue(
  item: SystemConfigItem,
  rawText: string | undefined,
  currentVal: unknown
): string | null {
  if (item.isSecret) {
    return null;
  }
  const vt = normalizeValueType(item.valueType);
  if (vt === 'number') {
    const str = rawText !== undefined ? rawText.trim() : String(currentVal ?? '');
    if (str === '') return '请输入有效数值';
    const num = Number(str);
    if (!Number.isFinite(num)) return '数值格式不正确';
    if (item.validation?.min !== undefined && num < item.validation.min) {
      return `不能小于 ${item.validation.min}`;
    }
    if (item.validation?.max !== undefined && num > item.validation.max) {
      return `不能大于 ${item.validation.max}`;
    }
    return null;
  }
  if (vt === 'json') {
    const str = rawText !== undefined ? rawText : valueToRawText(item, currentVal);
    try {
      JSON.parse(str);
      return null;
    } catch (e) {
      return `JSON 语法错误：${e instanceof Error ? e.message : '无法解析'}`;
    }
  }
  if (vt === 'array' || vt === 'cidr') {
    const arr =
      rawText !== undefined
        ? parseArrayText(rawText)
        : Array.isArray(currentVal)
          ? currentVal
          : [];
    if (item.validation?.maxItems !== undefined && arr.length > item.validation.maxItems) {
      return `条目数超出上限（最多 ${item.validation.maxItems} 项）`;
    }
    return null;
  }
  if ((vt === 'string' || vt === 'url') && item.validation?.pattern) {
    const str = String(currentVal ?? '');
    if (str) {
      try {
        const re = new RegExp(item.validation.pattern);
        if (!re.test(str)) {
          return `格式不符合要求（${item.validation.pattern}）`;
        }
      } catch {
        // ignore invalid regex
      }
    }
  }
  return null;
}

// ==================== Main Component ====================

export function ConfigCenterPage({ admin, onToast, onNavigate, requestStepUp }: AdminPageProps) {
  const canRead = hasAdminPermission(admin, 'config:read');
  const canEditDraft = hasAdminPermission(admin, 'config:edit_draft');
  const canPublish = hasAdminPermission(admin, 'config:publish');
  const canPublishSecret = hasAdminPermission(admin, 'config:publish_secret');
  const canRollback = hasAdminPermission(admin, 'config:rollback');

  // Server state
  const [items, setItems] = useState<SystemConfigItem[]>([]);
  const [serverDomains, setServerDomains] = useState<DomainMeta[]>([]);
  const [currentVersion, setCurrentVersion] = useState<number>(0);
  const [pendingApplyKeys, setPendingApplyKeys] = useState<string[]>([]);
  const [activeDraft, setActiveDraft] = useState<ConfigDraft | null>(null);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  // Dual view mode: 'common' (recommended ~32 keys) vs 'all' (12-domain full 293 keys)
  const [viewMode, setViewMode] = useState<ViewMode>('common');
  const [activeDomain, setActiveDomain] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [quickFilter, setQuickFilter] = useState<QuickFilter>('all');

  // Local editing state
  const [localChanges, setLocalChanges] = useState<Record<string, unknown>>({});
  const [rawTexts, setRawTexts] = useState<Record<string, string>>({});
  const [resetKeys, setResetKeys] = useState<Set<string>>(() => new Set());
  // Secret inputs: always starts empty (''), NEVER prefilled with masked '****'
  const [secretInputs, setSecretInputs] = useState<Record<string, string>>({});
  const [secretVisible, setSecretVisible] = useState<Record<string, boolean>>({});
  const [changeReason, setChangeReason] = useState('');

  // Action busy flags
  const [quickApplying, setQuickApplying] = useState(false);
  const [savingDraft, setSavingDraft] = useState(false);
  const [discardingDraft, setDiscardingDraft] = useState(false);
  const [importingEnv, setImportingEnv] = useState(false);
  const [openingDiff, setOpeningDiff] = useState(false);
  const [publishing, setPublishing] = useState(false);

  // Diff & Publish Modal
  const [diffModal, setDiffModal] = useState<{
    open: boolean;
    readOnly: boolean;
    data: ConfigRevisionDiff | null;
    fingerprint?: string;
    loading: boolean;
    error: string;
  }>({ open: false, readOnly: false, data: null, fingerprint: undefined, loading: false, error: '' });

  // Revisions History Drawer
  const [historyOpen, setHistoryOpen] = useState(false);
  const [revisions, setRevisions] = useState<ConfigRevision[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState('');
  const [rollingBackVer, setRollingBackVer] = useState<number | null>(null);

  // Consistency Check Drawer
  const [consistencyOpen, setConsistencyOpen] = useState(false);
  const [consistencyData, setConsistencyData] = useState<ConsistencyCheckResult | null>(null);
  const [consistencyLoading, setConsistencyLoading] = useState(false);
  const [consistencyError, setConsistencyError] = useState('');

  // Unsaved-edits guard modals
  const [leaveToAiModalOpen, setLeaveToAiModalOpen] = useState(false);
  const [confirmRefreshOpen, setConfirmRefreshOpen] = useState(false);

  // Cloud API key origin binding refs (prevent sending stale key to new cloud provider origin)
  const prevCloudOriginRef = useRef<string | null>(null);
  const cloudKeyBoundOriginRef = useRef<string | null>(null);

  const syncLocalStateFromDraft = useCallback(
    (loadedItems: SystemConfigItem[], draft: ConfigDraft | null) => {
      const nextLocal: Record<string, unknown> = {};
      const nextRaw: Record<string, string> = {};
      const itemMap = new Map(loadedItems.map((it) => [it.configKey, it]));

      if (draft?.changes && typeof draft.changes === 'object') {
        for (const [k, v] of Object.entries(draft.changes)) {
          const meta = itemMap.get(k);
          // Never seed secret masked placeholders into editable secret inputs
          if (meta?.isSecret) continue;
          nextLocal[k] = v;
          if (meta) {
            const vt = normalizeValueType(meta.valueType);
            if (vt === 'number' || vt === 'json' || vt === 'array' || vt === 'cidr') {
              nextRaw[k] = valueToRawText(meta, v);
            }
          }
        }
      }
      const cloudUrlMeta = itemMap.get('ai.llm_base_url');
      const initialCloudUrl = Object.prototype.hasOwnProperty.call(nextLocal, 'ai.llm_base_url')
        ? String(nextLocal['ai.llm_base_url'] ?? '')
        : String(cloudUrlMeta?.value ?? '');
      prevCloudOriginRef.current = extractOrigin(initialCloudUrl);
      cloudKeyBoundOriginRef.current = null;

      setLocalChanges(nextLocal);
      setRawTexts(nextRaw);
      setResetKeys(new Set());
      setSecretInputs({});
      setSecretVisible({});
      setChangeReason(draft?.reason || '');
    },
    []
  );

  const loadConfigs = useCallback(
    async (preserveLocal = false, opts?: { throwOnError?: boolean }) => {
      const throwOnError = Boolean(opts?.throwOnError);
      setLoading(true);
      if (!throwOnError) {
        setLoadError('');
      }
      try {
        const [cfgRes, draftRes] = await Promise.all([
          adminApi.listConfigs(),
          adminApi.getDraft().catch(() => ({ draft: null }))
        ]);

        const loadedItems = toList<SystemConfigItem>(cfgRes);
        const draft = cfgRes.activeDraft ?? draftRes?.draft ?? null;

        setItems(loadedItems);
        setServerDomains(Array.isArray(cfgRes.domains) ? cfgRes.domains : []);
        setCurrentVersion(typeof cfgRes.currentVersion === 'number' ? cfgRes.currentVersion : 0);
        setPendingApplyKeys(Array.isArray(cfgRes.pendingApplyKeys) ? cfgRes.pendingApplyKeys : []);
        setActiveDraft(draft);
        setLoadError('');

        if (!preserveLocal) {
          syncLocalStateFromDraft(loadedItems, draft);
        }
      } catch (err) {
        if (throwOnError) {
          throw err;
        }
        setLoadError(getErrMsg(err, '加载系统配置失败'));
      } finally {
        setLoading(false);
      }
    },
    [syncLocalStateFromDraft]
  );

  useEffect(() => {
    if (canRead) {
      void loadConfigs(false);
    } else {
      setLoading(false);
    }
  }, [canRead, loadConfigs]);

  const itemByKey = useMemo(() => {
    const map = new Map<string, SystemConfigItem>();
    for (const item of items) map.set(item.configKey, item);
    return map;
  }, [items]);

  const domainLabelMap = useMemo(() => {
    const map = new Map<string, string>(CANONICAL_DOMAINS.map((d) => [d.id, d.label]));
    for (const sd of serverDomains) {
      if (sd.label) map.set(sd.id, sd.label);
    }
    for (const it of items) {
      if (it.domainLabel && !map.has(it.domain)) map.set(it.domain, it.domainLabel);
    }
    return map;
  }, [serverDomains, items]);

  const pendingApplySet = useMemo(() => {
    const set = new Set<string>(pendingApplyKeys);
    for (const item of items) {
      if (item.pendingApply) set.add(item.configKey);
    }
    return set;
  }, [items, pendingApplyKeys]);

  const serverDraftKeys = useMemo(() => {
    const set = new Set<string>();
    if (activeDraft?.changes && typeof activeDraft.changes === 'object') {
      for (const k of Object.keys(activeDraft.changes)) set.add(k);
    }
    return set;
  }, [activeDraft]);

  const isOwnDraft =
    !activeDraft || !activeDraft.actorAdminId || activeDraft.actorAdminId === admin.id;
  const isOtherAdminDraft = Boolean(activeDraft && !isOwnDraft);
  const canDiscardDraft = Boolean(
    activeDraft && canEditDraft && (isOwnDraft || admin.role === 'super_admin')
  );

  // Cloud LLM base URL & API key cross-origin tracking
  const serverCloudBaseUrlItem = itemByKey.get('ai.llm_base_url');
  const serverCloudBaseUrl = String(serverCloudBaseUrlItem?.value ?? '').trim();
  const effectiveCloudOrigin = extractOrigin(serverCloudBaseUrl);
  const cloudApiKeyItem = itemByKey.get('ai.llm_api_key');
  const hasEffectiveCloudApiKey = Boolean(
    (cloudApiKeyItem?.maskedValue && cloudApiKeyItem.maskedValue.length > 0) ||
      (typeof cloudApiKeyItem?.value === 'string' && cloudApiKeyItem.value.length > 0)
  );
  const formCloudBaseUrl = resetKeys.has('ai.llm_base_url')
    ? String(serverCloudBaseUrlItem?.defaultValue ?? '')
    : Object.prototype.hasOwnProperty.call(localChanges, 'ai.llm_base_url')
      ? String(localChanges['ai.llm_base_url'] ?? '')
      : serverCloudBaseUrl;
  const formCloudOrigin = extractOrigin(formCloudBaseUrl);

  const checkCloudKeyOriginGuard = useCallback(
    (opts: {
      targetCloudUrl: string;
      isUrlReset: boolean;
      newPlainApiKey: string;
      allowDraftApiKeyCarryover: boolean;
      removingApiKeyFromDraft?: boolean;
      resettingApiKey?: boolean;
    }): string | null => {
      const targetOrigin = extractOrigin(opts.targetCloudUrl);
      const trimmedNewKey = opts.newPlainApiKey.trim();

      // If admin typed a plaintext cloud API key, its bound origin MUST match the target base URL origin
      if (trimmedNewKey.length > 0) {
        if (targetOrigin === null || cloudKeyBoundOriginRef.current !== targetOrigin) {
          return '当前填写的云端 API Key 与目标模型服务地址来源不一致，请重新填写与新服务商匹配的明文密钥';
        }
      }

      const crossOriginFromEffective = Boolean(
        effectiveCloudOrigin &&
          ((targetOrigin !== null && targetOrigin !== effectiveCloudOrigin) ||
            (opts.isUrlReset && targetOrigin !== effectiveCloudOrigin))
      );

      if (!crossOriginFromEffective || !hasEffectiveCloudApiKey) {
        return null;
      }

      // Fresh plaintext key bound to the exact new origin satisfies the guard
      if (
        trimmedNewKey.length > 0 &&
        !opts.resettingApiKey &&
        targetOrigin !== null &&
        cloudKeyBoundOriginRef.current === targetOrigin
      ) {
        return null;
      }

      // In draft mode, if the draft already stores ai.llm_api_key for the SAME target origin and we are not removing it, allow saving unrelated keys
      if (opts.allowDraftApiKeyCarryover && !opts.removingApiKeyFromDraft && !opts.resettingApiKey) {
        const draftChanges = activeDraft?.changes;
        const draftHasKey = Boolean(
          draftChanges && Object.prototype.hasOwnProperty.call(draftChanges, 'ai.llm_api_key')
        );
        const draftUrl =
          draftChanges && Object.prototype.hasOwnProperty.call(draftChanges, 'ai.llm_base_url')
            ? String(draftChanges['ai.llm_base_url'] ?? '')
            : null;
        const draftOrigin = draftUrl !== null ? extractOrigin(draftUrl) : null;
        if (draftHasKey && draftOrigin !== null && targetOrigin === draftOrigin) {
          return null;
        }
      }

      return '修改云端模型服务地址（ai.llm_base_url）切换了服务商来源，出于安全保护不会复用旧密钥，请同步填写与新服务商匹配的明文 API Key（ai.llm_api_key）';
    },
    [effectiveCloudOrigin, hasEffectiveCloudApiKey, activeDraft]
  );

  // All modified keys (local edits + typed secret inputs + resetKeys + server draft secrets)
  const modifiedKeySet = useMemo(() => {
    const set = new Set<string>();
    for (const [k, val] of Object.entries(localChanges)) {
      if (resetKeys.has(k)) continue;
      const meta = itemByKey.get(k);
      if (!meta || meta.isSecret) continue;
      if (!valuesEqual(val, meta.value)) set.add(k);
    }
    for (const [k, secretVal] of Object.entries(secretInputs)) {
      if (secretVal.trim().length > 0) set.add(k);
    }
    for (const k of resetKeys) {
      set.add(k);
    }
    for (const k of serverDraftKeys) {
      const meta = itemByKey.get(k);
      if (meta?.isSecret) set.add(k);
    }
    return set;
  }, [localChanges, secretInputs, resetKeys, itemByKey, serverDraftKeys]);

  // Local edits diverging from activeDraft (or from effective server state when no draft)
  const unsavedLocalEditCount = useMemo(() => {
    let count = 0;
    const draftChanges = activeDraft?.changes || {};
    const allNonSecretKeys = new Set<string>([
      ...Object.keys(localChanges),
      ...Object.keys(draftChanges).filter((k) => !itemByKey.get(k)?.isSecret)
    ]);
    for (const k of allNonSecretKeys) {
      const meta = itemByKey.get(k);
      if (!meta || meta.isSecret) continue;
      const inLocal =
        !resetKeys.has(k) &&
        Object.prototype.hasOwnProperty.call(localChanges, k) &&
        !valuesEqual(localChanges[k], meta.value);
      const inDraft =
        Object.prototype.hasOwnProperty.call(draftChanges, k) &&
        !valuesEqual(draftChanges[k], meta.value);
      if (inLocal !== inDraft) {
        count++;
      } else if (inLocal && inDraft && !valuesEqual(localChanges[k], draftChanges[k])) {
        count++;
      }
    }
    for (const val of Object.values(secretInputs)) {
      if (val.trim().length > 0) count++;
    }
    count += resetKeys.size;
    return count;
  }, [activeDraft, localChanges, secretInputs, resetKeys, itemByKey]);

  const hasUnsavedLocalEdits = unsavedLocalEditCount > 0;

  // Validation errors across modified keys (non-reset) + cross-origin cloud API key guard
  const validationErrors = useMemo(() => {
    const errs: Record<string, string> = {};
    for (const k of modifiedKeySet) {
      if (resetKeys.has(k)) continue;
      const meta = itemByKey.get(k);
      if (!meta) continue;
      if (meta.isSecret) {
        const sVal = secretInputs[k] || '';
        if (sVal.trim().length > 0) {
          const sErr = validateSecretInput(meta, sVal);
          if (sErr) errs[k] = sErr;
        }
        continue;
      }
      const currentVal = Object.prototype.hasOwnProperty.call(localChanges, k)
        ? localChanges[k]
        : meta.value;
      const err = validateItemValue(meta, rawTexts[k], currentVal);
      if (err) errs[k] = err;
    }

    if (
      !isOtherAdminDraft &&
      (modifiedKeySet.has('ai.llm_base_url') ||
        resetKeys.has('ai.llm_base_url') ||
        Boolean((secretInputs['ai.llm_api_key'] || '').trim()))
    ) {
      const originErr = checkCloudKeyOriginGuard({
        targetCloudUrl: formCloudBaseUrl,
        isUrlReset: resetKeys.has('ai.llm_base_url'),
        newPlainApiKey: secretInputs['ai.llm_api_key'] || '',
        allowDraftApiKeyCarryover: Boolean(activeDraft),
        resettingApiKey: resetKeys.has('ai.llm_api_key')
      });
      if (originErr) {
        if (!errs['ai.llm_api_key']) errs['ai.llm_api_key'] = originErr;
        if (!errs['ai.llm_base_url']) errs['ai.llm_base_url'] = originErr;
      }
    }

    return errs;
  }, [
    modifiedKeySet,
    resetKeys,
    itemByKey,
    secretInputs,
    localChanges,
    rawTexts,
    isOtherAdminDraft,
    checkCloudKeyOriginGuard,
    formCloudBaseUrl,
    activeDraft
  ]);

  const validationErrorCount = Object.keys(validationErrors).length;

  // Ordered 12-domain navigation list
  const domainList = useMemo(() => {
    const counts = new Map<string, number>();
    const dirtyCounts = new Map<string, number>();

    for (const item of items) {
      const dom = item.domain || 'other';
      counts.set(dom, (counts.get(dom) || 0) + 1);
      if (modifiedKeySet.has(item.configKey)) {
        dirtyCounts.set(dom, (dirtyCounts.get(dom) || 0) + 1);
      }
    }

    const orderedIds: string[] = [];
    for (const d of CANONICAL_DOMAINS) {
      if (counts.has(d.id) || serverDomains.some((s) => s.id === d.id)) {
        orderedIds.push(d.id);
      }
    }
    for (const sd of serverDomains) {
      if (!orderedIds.includes(sd.id)) orderedIds.push(sd.id);
    }
    for (const dom of counts.keys()) {
      if (!orderedIds.includes(dom)) orderedIds.push(dom);
    }

    return orderedIds.map((id) => ({
      id,
      label: domainLabelMap.get(id) || id,
      count: counts.get(id) ?? serverDomains.find((s) => s.id === id)?.count ?? 0,
      dirtyCount: dirtyCounts.get(id) ?? 0
    }));
  }, [items, serverDomains, modifiedKeySet, domainLabelMap]);

  // Global cross-12-domain instant search (works in BOTH common and all modes!)
  const trimmedSearch = searchQuery.trim().toLowerCase();
  const isGlobalSearching = trimmedSearch.length > 0;

  const globalSearchItems = useMemo(() => {
    if (!trimmedSearch) return [];
    return items.filter((item) => {
      const domLabel = domainLabelMap.get(item.domain) || item.domainLabel || '';
      const hay = [
        item.configKey,
        item.label,
        item.description || '',
        item.envName || '',
        item.domain,
        domLabel
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(trimmedSearch);
    });
  }, [items, trimmedSearch, domainLabelMap]);

  // Filtered items in 'all' mode (when not searching)
  const allModeFilteredItems = useMemo(() => {
    return items.filter((item) => {
      if (activeDomain !== 'all' && item.domain !== activeDomain) return false;
      if (quickFilter === 'dirty' && !modifiedKeySet.has(item.configKey)) return false;
      if (quickFilter === 'secret' && !item.isSecret) return false;
      if (quickFilter === 'locked' && !isSafetyLocked(item)) return false;
      if (quickFilter === 'pending' && !pendingApplySet.has(item.configKey)) return false;
      return true;
    });
  }, [items, activeDomain, quickFilter, modifiedKeySet, pendingApplySet]);

  // Curated common config groups resolved against live items
  const resolvedCommonGroups = useMemo(() => {
    return COMMON_CONFIG_GROUPS.map((group) => ({
      ...group,
      items: group.keys
        .map((k) => itemByKey.get(k))
        .filter((it): it is SystemConfigItem => Boolean(it))
    })).filter((g) => g.items.length > 0);
  }, [itemByKey]);

  const commonTotalCount = useMemo(
    () => resolvedCommonGroups.reduce((sum, g) => sum + g.items.length, 0),
    [resolvedCommonGroups]
  );

  // Quick filter counts (for 'all' mode)
  const filterCounts = useMemo(() => {
    let secret = 0;
    let locked = 0;
    let pending = 0;
    for (const item of items) {
      if (item.isSecret) secret++;
      if (isSafetyLocked(item)) locked++;
      if (pendingApplySet.has(item.configKey)) pending++;
    }
    return {
      all: items.length,
      dirty: modifiedKeySet.size,
      secret,
      locked,
      pending
    };
  }, [items, modifiedKeySet, pendingApplySet]);

  const isBusy =
    quickApplying || savingDraft || discardingDraft || openingDiff || publishing || importingEnv;

  // ==================== Field Edit Handlers ====================

  function clearCloudSecretInput() {
    setSecretInputs((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, 'ai.llm_api_key')) return prev;
      const next = { ...prev };
      delete next['ai.llm_api_key'];
      return next;
    });
    setSecretVisible((prev) => {
      if (!prev['ai.llm_api_key']) return prev;
      const next = { ...prev };
      delete next['ai.llm_api_key'];
      return next;
    });
    cloudKeyBoundOriginRef.current = null;
  }

  function handleCloudBaseUrlOriginTransition(nextBaseUrl: string, forceClear = false) {
    const nextOrigin = extractOrigin(nextBaseUrl);
    const originChangedFromPrev = nextOrigin !== prevCloudOriginRef.current;
    const originChangedFromBound =
      cloudKeyBoundOriginRef.current !== null && nextOrigin !== cloudKeyBoundOriginRef.current;
    if (forceClear || originChangedFromPrev || originChangedFromBound) {
      clearCloudSecretInput();
    }
    prevCloudOriginRef.current = nextOrigin;
  }

  function clearLocalPendingEdits() {
    setLocalChanges({});
    setRawTexts({});
    setResetKeys(new Set());
    setSecretInputs({});
    setSecretVisible({});
    setChangeReason('');
    cloudKeyBoundOriginRef.current = null;
    prevCloudOriginRef.current = effectiveCloudOrigin;
  }

  function updateNonSecretValue(item: SystemConfigItem, nextVal: unknown, rawText?: string) {
    if (isBusy || isOtherAdminDraft) return;
    setResetKeys((prev) => {
      if (!prev.has(item.configKey)) return prev;
      const next = new Set(prev);
      next.delete(item.configKey);
      return next;
    });
    setLocalChanges((prev) => {
      const next = { ...prev };
      if (valuesEqual(nextVal, item.value) && rawText === undefined) {
        delete next[item.configKey];
      } else {
        next[item.configKey] = nextVal;
      }
      return next;
    });
    if (rawText !== undefined) {
      setRawTexts((prev) => ({ ...prev, [item.configKey]: rawText }));
    } else {
      setRawTexts((prev) => {
        if (!Object.prototype.hasOwnProperty.call(prev, item.configKey)) return prev;
        const next = { ...prev };
        delete next[item.configKey];
        return next;
      });
    }
    if (item.configKey === 'ai.llm_base_url') {
      handleCloudBaseUrlOriginTransition(String(nextVal ?? ''));
    }
  }

  function updateSecretValue(item: SystemConfigItem, nextVal: string) {
    if (isBusy || isOtherAdminDraft || !canPublishSecret) return;
    setResetKeys((prev) => {
      if (!prev.has(item.configKey)) return prev;
      const next = new Set(prev);
      next.delete(item.configKey);
      return next;
    });
    setSecretInputs((prev) => {
      const next = { ...prev };
      if (nextVal.length === 0) {
        delete next[item.configKey];
      } else {
        next[item.configKey] = nextVal;
      }
      return next;
    });
    if (item.configKey === 'ai.llm_api_key') {
      const hasVal = nextVal.trim().length > 0;
      cloudKeyBoundOriginRef.current = hasVal ? formCloudOrigin : null;
      if (!hasVal) {
        setSecretVisible((prev) => {
          if (!prev['ai.llm_api_key']) return prev;
          const next = { ...prev };
          delete next['ai.llm_api_key'];
          return next;
        });
      }
    }
  }

  function markResetToDefault(item: SystemConfigItem) {
    if (isBusy || isOtherAdminDraft || isSafetyLocked(item)) return;
    if (item.isSecret && !canPublishSecret) {
      onToast('恢复密钥默认值需要超级管理员权限（config:publish_secret）', 'error');
      return;
    }
    setLocalChanges((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, item.configKey)) return prev;
      const next = { ...prev };
      delete next[item.configKey];
      return next;
    });
    setRawTexts((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, item.configKey)) return prev;
      const next = { ...prev };
      delete next[item.configKey];
      return next;
    });
    setSecretInputs((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, item.configKey)) return prev;
      const next = { ...prev };
      delete next[item.configKey];
      return next;
    });
    if (item.isSecret) {
      setSecretVisible((prev) => {
        if (!prev[item.configKey]) return prev;
        const next = { ...prev };
        delete next[item.configKey];
        return next;
      });
    }
    if (normalizeSource(item.source) === 'db') {
      setResetKeys((prev) => {
        const next = new Set(prev);
        next.add(item.configKey);
        return next;
      });
    }
    if (item.configKey === 'ai.llm_base_url') {
      // Resetting DB override may fall back to env or defaultValue with a different origin
      handleCloudBaseUrlOriginTransition(String(item.defaultValue ?? ''), Boolean(item.envName));
    } else if (item.configKey === 'ai.llm_api_key') {
      cloudKeyBoundOriginRef.current = null;
    }
  }

  function undoRowChange(item: SystemConfigItem) {
    if (isBusy || isOtherAdminDraft) return;
    setResetKeys((prev) => {
      if (!prev.has(item.configKey)) return prev;
      const next = new Set(prev);
      next.delete(item.configKey);
      return next;
    });
    if (item.isSecret) {
      setSecretInputs((prev) => {
        const next = { ...prev };
        delete next[item.configKey];
        return next;
      });
      setSecretVisible((prev) => {
        const next = { ...prev };
        delete next[item.configKey];
        return next;
      });
      if (item.configKey === 'ai.llm_api_key') {
        cloudKeyBoundOriginRef.current = null;
      }
      return;
    }
    setLocalChanges((prev) => {
      const next = { ...prev };
      delete next[item.configKey];
      return next;
    });
    setRawTexts((prev) => {
      const next = { ...prev };
      delete next[item.configKey];
      return next;
    });
    if (item.configKey === 'ai.llm_base_url') {
      handleCloudBaseUrlOriginTransition(serverCloudBaseUrl);
    }
  }

  function discardAllUnsaved() {
    syncLocalStateFromDraft(items, activeDraft);
    onToast('已放弃本地未保存的编辑', 'info');
  }

  function handleRefreshClick() {
    if (loading || isBusy) return;
    if (hasUnsavedLocalEdits) {
      setConfirmRefreshOpen(true);
      return;
    }
    void loadConfigs(false);
  }

  // ==================== Payload Builders ====================

  function buildChangesPayload(): {
    payload: Record<string, unknown>;
    removeKeys: string[];
    resetList: string[];
    error?: string;
  } {
    const payload: Record<string, unknown> = {};
    const removeKeySet = new Set<string>();
    const draftChanges =
      activeDraft?.changes && typeof activeDraft.changes === 'object'
        ? activeDraft.changes
        : {};

    for (const [k, rawVal] of Object.entries(localChanges)) {
      if (resetKeys.has(k)) continue;
      const meta = itemByKey.get(k);
      if (!meta || meta.isSecret || isSafetyLocked(meta)) continue;
      const vt = normalizeValueType(meta.valueType);
      const rawText = rawTexts[k];
      const err = validateItemValue(meta, rawText, rawVal);
      if (err) {
        return { payload: {}, removeKeys: [], resetList: [], error: `${meta.label}（${k}）：${err}` };
      }

      let finalVal: unknown = rawVal;
      if (vt === 'number') {
        finalVal = Number(rawText !== undefined ? rawText.trim() : rawVal);
      } else if (vt === 'json') {
        finalVal = JSON.parse(rawText !== undefined ? rawText : valueToRawText(meta, rawVal));
      } else if (vt === 'array' || vt === 'cidr') {
        finalVal =
          rawText !== undefined
            ? parseArrayText(rawText)
            : Array.isArray(rawVal)
              ? rawVal
              : [];
      }

      if (!valuesEqual(finalVal, meta.value)) {
        payload[k] = finalVal;
      } else if (Object.prototype.hasOwnProperty.call(draftChanges, k)) {
        removeKeySet.add(k);
      }
    }

    for (const k of Object.keys(draftChanges)) {
      const meta = itemByKey.get(k);
      if (!meta || meta.isSecret || isSafetyLocked(meta)) continue;
      if (!Object.prototype.hasOwnProperty.call(payload, k)) {
        removeKeySet.add(k);
      }
    }

    for (const [k, rawSecret] of Object.entries(secretInputs)) {
      if (resetKeys.has(k)) continue;
      const trimmed = rawSecret.trim();
      if (!trimmed) continue;
      const meta = itemByKey.get(k);
      if (!meta || !meta.isSecret || isSafetyLocked(meta)) continue;
      if (!canPublishSecret) {
        return {
          payload: {},
          removeKeys: [],
          resetList: [],
          error: `修改密钥项 ${meta.label} 需要超级管理员权限（config:publish_secret）`
        };
      }
      const sErr = validateSecretInput(meta, trimmed);
      if (sErr) {
        return { payload: {}, removeKeys: [], resetList: [], error: `${meta.label}（${k}）：${sErr}` };
      }
      payload[k] = trimmed;
    }

    return {
      payload,
      removeKeys: Array.from(removeKeySet),
      resetList: Array.from(resetKeys)
    };
  }

  // ==================== One-Click Quick Apply ====================

  async function handleQuickApply(): Promise<boolean> {
    if (isBusy) return false;
    if (!canPublish) {
      onToast('当前管理员角色无权直接生效配置（缺少 config:publish 权限）', 'error');
      return false;
    }
    if (activeDraft) {
      onToast('当前存在未发布草稿，请先通过「预览 Diff 并发布」或「废弃草稿」处理', 'info');
      return false;
    }
    const { payload, resetList, error } = buildChangesPayload();
    if (error) {
      onToast(error, 'error');
      return false;
    }
    if (Object.keys(payload).length === 0 && resetList.length === 0) {
      onToast('当前没有待保存的修改', 'info');
      return false;
    }

    // Secondary guard before submission: enforce cloud API key origin binding
    const isCloudUrlReset = resetList.includes('ai.llm_base_url');
    const targetCloudUrl = isCloudUrlReset
      ? String(serverCloudBaseUrlItem?.defaultValue ?? '')
      : Object.prototype.hasOwnProperty.call(payload, 'ai.llm_base_url')
        ? String(payload['ai.llm_base_url'] ?? '')
        : serverCloudBaseUrl;
    const cloudOriginErr = checkCloudKeyOriginGuard({
      targetCloudUrl,
      isUrlReset: isCloudUrlReset,
      newPlainApiKey: typeof payload['ai.llm_api_key'] === 'string' ? payload['ai.llm_api_key'] : '',
      allowDraftApiKeyCarryover: false,
      resettingApiKey: resetList.includes('ai.llm_api_key')
    });
    if (cloudOriginErr) {
      onToast(cloudOriginErr, 'error');
      return false;
    }

    // Double check secret permission before sending
    const touchesSecret =
      Object.keys(payload).some((k) => itemByKey.get(k)?.isSecret) ||
      resetList.some((k) => itemByKey.get(k)?.isSecret);
    if (touchesSecret && !canPublishSecret) {
      onToast('本次变更包含敏感密钥项，需超管权限（config:publish_secret）', 'error');
      return false;
    }

    setQuickApplying(true);
    try {
      const res = await adminApi.quickApplyConfig({
        ...(Object.keys(payload).length > 0 ? { changes: payload } : {}),
        ...(resetList.length > 0 ? { resetKeys: resetList } : {}),
        reason: changeReason.trim() || '配置中心快速保存'
      });

      // Immediately clear local edits & plaintext secrets on success (published or pending_approval)
      clearLocalPendingEdits();

      if (res.status === 'pending_approval' || res.approvalId) {
        onToast(`已提交双人复核审批，审批单号：${res.approvalId || '-'}`, 'info');
      } else if (!res.changed) {
        onToast('配置与当前生效值一致，无需更新', 'info');
      } else if (res.pendingApplyKeys && res.pendingApplyKeys.length > 0) {
        onToast(
          `配置 v${res.version} 已生效，其中 ${res.pendingApplyKeys.length} 项需重启或同步 Nginx`,
          'success'
        );
      } else {
        onToast(`配置已保存并即时生效（v${res.version}）`, 'success');
      }

      try {
        await loadConfigs(false, { throwOnError: true });
      } catch {
        onToast('配置已提交生效，但列表刷新失败，请点击刷新重试', 'error');
      }
      return true;
    } catch (err) {
      if (err instanceof AdminApiError && err.status === 409) {
        onToast(
          `${getErrMsg(err, '检测到未发布的配置草稿或版本冲突')}，已保留您的本地修改，请先处理草稿冲突`,
          'error'
        );
        try {
          const draftRes = await adminApi.getDraft();
          setActiveDraft(draftRes?.draft ?? null);
        } catch {
          // ignore draft refresh error
        }
      } else {
        onToast(getErrMsg(err, '保存配置失败'), 'error');
      }
      return false;
    } finally {
      setQuickApplying(false);
    }
  }

  // ==================== Draft & Visual Diff Publish Flow ====================

  async function saveDraftWithStatus(): Promise<{ ok: boolean; draft: ConfigDraft | null }> {
    if (!canEditDraft) {
      onToast('当前管理员角色无权编辑配置草稿', 'error');
      return { ok: false, draft: null };
    }
    if (isOtherAdminDraft) {
      onToast('当前草稿由其他管理员创建，无法追加编辑', 'error');
      return { ok: false, draft: null };
    }
    const { payload, removeKeys, resetList, error } = buildChangesPayload();
    if (error) {
      onToast(error, 'error');
      return { ok: false, draft: null };
    }
    if (resetList.length > 0) {
      onToast('包含「恢复默认」项时请直接点击「保存并生效」应用', 'info');
      return { ok: false, draft: null };
    }

    // Secondary guard before saving draft: enforce cloud API key origin binding
    const draftChanges = activeDraft?.changes || {};
    const targetCloudUrl = Object.prototype.hasOwnProperty.call(payload, 'ai.llm_base_url')
      ? String(payload['ai.llm_base_url'] ?? '')
      : Object.prototype.hasOwnProperty.call(draftChanges, 'ai.llm_base_url') &&
          !removeKeys.includes('ai.llm_base_url')
        ? String(draftChanges['ai.llm_base_url'] ?? '')
        : serverCloudBaseUrl;
    const cloudOriginErr = checkCloudKeyOriginGuard({
      targetCloudUrl,
      isUrlReset: false,
      newPlainApiKey: typeof payload['ai.llm_api_key'] === 'string' ? payload['ai.llm_api_key'] : '',
      allowDraftApiKeyCarryover: Boolean(activeDraft),
      removingApiKeyFromDraft: removeKeys.includes('ai.llm_api_key')
    });
    if (cloudOriginErr) {
      onToast(cloudOriginErr, 'error');
      return { ok: false, draft: null };
    }

    if (Object.keys(payload).length === 0 && removeKeys.length === 0) {
      if (activeDraft) return { ok: true, draft: activeDraft };
      onToast('当前没有需要保存的配置变更', 'info');
      return { ok: true, draft: null };
    }

    setSavingDraft(true);
    try {
      const reasonText = changeReason.trim() || '后台配置中心草稿变更';
      const res = await adminApi.saveDraft(
        payload,
        reasonText,
        removeKeys,
        activeDraft?.fingerprint ?? ''
      );
      const saved = res?.draft ?? null;
      setActiveDraft(saved);
      syncLocalStateFromDraft(items, saved);
      if (!saved) {
        onToast('草稿变更已全部撤回，当前无待发草稿', 'info');
      } else {
        const totalChanges = Object.keys(saved.changes || {}).length;
        onToast(`草稿已保存（共 ${totalChanges} 项变更）`, 'success');
      }
      return { ok: true, draft: saved };
    } catch (err) {
      if (err instanceof AdminApiError && err.status === 409) {
        onToast(
          `${getErrMsg(err, '配置草稿已被其他操作更新')}，已刷新最新草稿状态，请重新核对后再保存`,
          'error'
        );
        try {
          const latest = await adminApi.getDraft();
          setActiveDraft(latest?.draft ?? null);
        } catch {
          // ignore secondary draft refresh error
        }
      } else {
        onToast(getErrMsg(err, '保存配置草稿失败'), 'error');
      }
      return { ok: false, draft: null };
    } finally {
      setSavingDraft(false);
    }
  }

  async function handleSaveDraft(): Promise<ConfigDraft | null> {
    const res = await saveDraftWithStatus();
    return res.ok ? res.draft : null;
  }

  function handleNavigateToAiModels() {
    if (unsavedLocalEditCount > 0) {
      setLeaveToAiModalOpen(true);
      return;
    }
    onNavigate('ai_models');
  }

  async function handleSaveAndNavigateToAiModels() {
    if (isBusy) return;
    if (!activeDraft && canPublish) {
      const ok = await handleQuickApply();
      if (ok) {
        setLeaveToAiModalOpen(false);
        onNavigate('ai_models');
      }
      return;
    }
    const res = await saveDraftWithStatus();
    if (res.ok) {
      setLeaveToAiModalOpen(false);
      onNavigate('ai_models');
    }
  }

  async function handleDiscardDraft() {
    if (!activeDraft || isBusy) return;
    if (!canDiscardDraft) {
      onToast('仅草稿创建者或超级管理员可废弃当前草稿', 'error');
      return;
    }
    setDiscardingDraft(true);
    try {
      await adminApi.discardDraft();
      setActiveDraft(null);
      clearLocalPendingEdits();
      onToast('已废弃当前配置草稿', 'info');
      try {
        await loadConfigs(false, { throwOnError: true });
      } catch {
        onToast('配置草稿已废弃，但列表刷新失败，请点击刷新重试', 'error');
      }
    } catch (err) {
      onToast(getErrMsg(err, '废弃配置草稿失败'), 'error');
    } finally {
      setDiscardingDraft(false);
    }
  }

  async function handlePreviewDiffAndPublish() {
    if (isOtherAdminDraft) {
      if (!activeDraft) return;
      if (!canPublish) {
        onToast('当前管理员角色无权发布他人草稿（缺少 config:publish 权限）', 'error');
        return;
      }
      setOpeningDiff(true);
      try {
        setDiffModal({
          open: true,
          readOnly: false,
          data: null,
          fingerprint: undefined,
          loading: true,
          error: ''
        });
        const diffData = await adminApi.getRevisionDiff(activeDraft.id);
        setDiffModal({
          open: true,
          readOnly: false,
          data: diffData,
          fingerprint: diffData.fingerprint ?? activeDraft.fingerprint,
          loading: false,
          error: ''
        });
      } catch (err) {
        const msg = getErrMsg(err, '获取变更 Diff 失败');
        setDiffModal({
          open: true,
          readOnly: false,
          data: null,
          fingerprint: undefined,
          loading: false,
          error: msg
        });
        onToast(msg, 'error');
      } finally {
        setOpeningDiff(false);
      }
      return;
    }

    if (validationErrorCount > 0) {
      onToast(`存在 ${validationErrorCount} 项配置校验未通过，请先修正`, 'error');
      return;
    }
    if (resetKeys.size > 0) {
      onToast('包含「恢复默认」项时请直接点击「保存并生效」应用', 'info');
      return;
    }
    setOpeningDiff(true);
    try {
      let targetDraft = activeDraft;
      if (hasUnsavedLocalEdits || !targetDraft) {
        targetDraft = await handleSaveDraft();
        if (!targetDraft) return;
      }
      setDiffModal({
        open: true,
        readOnly: false,
        data: null,
        fingerprint: undefined,
        loading: true,
        error: ''
      });
      const diffData = await adminApi.getRevisionDiff(targetDraft.id);
      setDiffModal({
        open: true,
        readOnly: false,
        data: diffData,
        fingerprint: diffData.fingerprint ?? targetDraft.fingerprint,
        loading: false,
        error: ''
      });
    } catch (err) {
      const msg = getErrMsg(err, '获取变更 Diff 失败');
      setDiffModal({
        open: true,
        readOnly: false,
        data: null,
        fingerprint: undefined,
        loading: false,
        error: msg
      });
      onToast(msg, 'error');
    } finally {
      setOpeningDiff(false);
    }
  }

  async function handleInspectRevisionDiff(rev: ConfigRevision) {
    setDiffModal({
      open: true,
      readOnly: rev.status !== 'draft',
      data: null,
      fingerprint: undefined,
      loading: true,
      error: ''
    });
    try {
      const diffData = await adminApi.getRevisionDiff(rev.id);
      setDiffModal({
        open: true,
        readOnly: rev.status !== 'draft',
        data: diffData,
        fingerprint: diffData.fingerprint,
        loading: false,
        error: ''
      });
    } catch (err) {
      setDiffModal({
        open: true,
        readOnly: rev.status !== 'draft',
        data: null,
        fingerprint: undefined,
        loading: false,
        error: getErrMsg(err, '加载修订 Diff 失败')
      });
    }
  }

  async function handleConfirmPublish() {
    const diff = diffModal.data;
    if (!diff || publishing) return;
    if (!canPublish) {
      onToast('当前管理员角色无权发布配置变更', 'error');
      return;
    }
    if (diff.entries.some((entry) => entry.isSecret === true) && !canPublishSecret) {
      onToast('本次变更包含敏感密钥项，当前角色缺少 config:publish_secret 权限，无法发布', 'error');
      return;
    }
    if (diff.guardErrors && diff.guardErrors.length > 0) {
      onToast('存在安全校验阻断项，无法发布', 'error');
      return;
    }

    const step = await requestStepUp({
      title: '发布配置变更',
      action: 'config:publish',
      resourceId: diff.revision.id,
      dualApproval: Boolean(diff.requiresDualApproval),
      impact: `即将发布修订 ${diff.revision.id}，包含 ${diff.entries.length} 项配置变更。`,
      warnings: diff.warnings,
      initialReason: changeReason.trim() || diff.revision.reason || '',
      confirmLabel: diff.requiresDualApproval ? '验证并提交双人复核' : '验证并发布'
    });
    if (!step) return;

    setPublishing(true);
    try {
      const expectedFp = diffModal.fingerprint ?? diff.fingerprint ?? '';
      const res = await adminApi.publishRevision(
        diff.revision.id,
        step.token,
        step.reason,
        expectedFp
      );

      // Immediately clear local edits & plaintext secrets upon successful publish or dual-approval submission
      clearLocalPendingEdits();
      if (!(res.status === 'pending_approval' || res.approvalId)) {
        setActiveDraft(null);
      }
      setDiffModal({
        open: false,
        readOnly: false,
        data: null,
        fingerprint: undefined,
        loading: false,
        error: ''
      });

      if (res.status === 'pending_approval' || res.approvalId) {
        onToast('配置变更已提交双人复核队列，需另一位管理员批准后生效', 'info');
      } else {
        const verStr = res.version !== undefined ? ` v${res.version}` : '';
        const pendingCount = res.pendingApplyKeys?.length || 0;
        onToast(
          pendingCount > 0
            ? `配置${verStr}已发布，其中 ${pendingCount} 项需重启或同步 Nginx 后生效`
            : `配置${verStr}已发布并即时生效`,
          'success'
        );
      }

      try {
        await loadConfigs(false, { throwOnError: true });
      } catch {
        onToast('配置已提交生效，但列表刷新失败，请点击刷新重试', 'error');
      }
    } catch (err) {
      if (err instanceof AdminApiError && err.status === 409) {
        onToast(
          `${getErrMsg(err, '草稿内容已变化')}，已刷新最新草稿与 Diff，请重新核对后再发布`,
          'error'
        );
        setDiffModal((prev) => ({ ...prev, loading: true, error: '' }));
        try {
          const latestDraftRes = await adminApi.getDraft();
          const latestDraft = latestDraftRes?.draft ?? null;
          setActiveDraft(latestDraft);
          if (latestDraft) {
            const refreshedDiff = await adminApi.getRevisionDiff(latestDraft.id);
            setDiffModal({
              open: true,
              readOnly: false,
              data: refreshedDiff,
              fingerprint: refreshedDiff.fingerprint ?? latestDraft.fingerprint,
              loading: false,
              error: ''
            });
          } else {
            setDiffModal({
              open: true,
              readOnly: true,
              data: null,
              fingerprint: undefined,
              loading: false,
              error: '该草稿已被其他管理员发布或废弃，当前无待发草稿，请关闭弹窗并刷新页面查看最新配置。'
            });
          }
        } catch (refreshErr) {
          setDiffModal((prev) => ({
            ...prev,
            loading: false,
            error: getErrMsg(refreshErr, '刷新最新草稿 Diff 失败，请关闭弹窗后重试')
          }));
        }
      } else {
        onToast(getErrMsg(err, '发布配置失败'), 'error');
      }
    } finally {
      setPublishing(false);
    }
  }

  async function handleImportEnv() {
    if (!canEditDraft || isBusy) return;
    if (isOtherAdminDraft) {
      onToast('当前草稿由其他管理员创建，无法追加编辑', 'error');
      return;
    }
    setImportingEnv(true);
    try {
      const res = await adminApi.importEnvToDraft();
      const count = Array.isArray(res.importedKeys) ? res.importedKeys.length : 0;
      onToast(
        count > 0
          ? `已从环境变量导入 ${count} 项配置到草稿，请核对 Diff 后发布`
          : '当前环境变量与生效配置一致，无需导入新项',
        count > 0 ? 'success' : 'info'
      );
      await loadConfigs(false);
    } catch (err) {
      onToast(getErrMsg(err, '从环境变量导入失败'), 'error');
    } finally {
      setImportingEnv(false);
    }
  }

  // History drawer
  async function openHistoryDrawer() {
    setHistoryOpen(true);
    setHistoryLoading(true);
    setHistoryError('');
    try {
      const res = await adminApi.listRevisions();
      setRevisions(toList<ConfigRevision>(res));
    } catch (err) {
      setHistoryError(getErrMsg(err, '加载配置版本历史失败'));
    } finally {
      setHistoryLoading(false);
    }
  }

  async function handleRollback(rev: ConfigRevision) {
    if (!canRollback || rollingBackVer !== null) return;
    const step = await requestStepUp({
      title: `回滚配置至版本 v${rev.version}`,
      action: 'config:rollback',
      resourceId: String(rev.version),
      impact: `将系统生效配置回滚至历史版本 v${rev.version}（原发布人：${rev.actorUsername || rev.actorAdminId || '未知'}），并生成新的生效版本。`,
      warnings: [
        '回滚操作将立即影响热生效配置项',
        '涉及需重启或同步 Nginx 的配置将在回滚后标记为待外部生效'
      ],
      confirmLabel: '验证并执行回滚'
    });
    if (!step) return;

    setRollingBackVer(rev.version);
    try {
      const res = await adminApi.rollbackConfig(rev.version, step.reason, step.token);
      if (res.status === 'pending_approval' || res.approvalId) {
        onToast(`配置回滚申请已提交双人复核（审批单号：${res.approvalId || '-'}）`, 'info');
      } else {
        const newVer = res.version !== undefined ? `（新版本 v${res.version}）` : '';
        onToast(`已成功回滚至 v${rev.version}${newVer}`, 'success');
      }
      await loadConfigs(false);
      await openHistoryDrawer();
    } catch (err) {
      onToast(getErrMsg(err, '回滚配置失败'), 'error');
    } finally {
      setRollingBackVer(null);
    }
  }

  // Consistency check drawer
  async function openConsistencyDrawer() {
    setConsistencyOpen(true);
    setConsistencyLoading(true);
    setConsistencyError('');
    try {
      const res = await adminApi.getConsistencyCheck();
      setConsistencyData(res);
    } catch (err) {
      setConsistencyError(getErrMsg(err, '执行一致性体检失败'));
    } finally {
      setConsistencyLoading(false);
    }
  }

  // ==================== Shared Row Renderer ====================

  function renderConfigRow(item: SystemConfigItem, showDomainTag = false) {
    const locked = isSafetyLocked(item);
    const source = normalizeSource(item.source);
    const effect = normalizeEffect(item.effect);
    const vt = normalizeValueType(item.valueType);
    const isReset = resetKeys.has(item.configKey);
    const isDirty = modifiedKeySet.has(item.configKey);
    const isPendingApply = pendingApplySet.has(item.configKey);
    const isServerDraftSecret = item.isSecret && serverDraftKeys.has(item.configKey);
    const rowEditable = (canPublish || canEditDraft) && !isOtherAdminDraft && !locked && !isBusy;

    const effectiveVal = Object.prototype.hasOwnProperty.call(localChanges, item.configKey)
      ? localChanges[item.configKey]
      : item.value;

    const rawText = rawTexts[item.configKey];
    const rowErr = validationErrors[item.configKey];

    const secretInput = secretInputs[item.configKey] || '';
    const secretShown = Boolean(secretVisible[item.configKey]);
    const maskedDisplay =
      item.maskedValue ||
      (typeof item.value === 'string' && item.value ? item.value : '');
    const hasSavedSecret = maskedDisplay.length > 0;

    const rangeHints: string[] = [];
    if (item.validation?.min !== undefined || item.validation?.max !== undefined) {
      rangeHints.push(`范围: ${item.validation.min ?? '-∞'} ~ ${item.validation.max ?? '+∞'}`);
    }
    if (item.validation?.maxItems !== undefined) {
      rangeHints.push(`上限: ${item.validation.maxItems} 项`);
    }

    const canRestoreDefault =
      !activeDraft &&
      !isOtherAdminDraft &&
      source === 'db' &&
      !isReset &&
      !locked &&
      canPublish &&
      (!item.isSecret || canPublishSecret);

    const resetSummaryText = item.envName
      ? '保存后将移除数据库覆盖，按环境变量或默认值生效'
      : `保存后将移除数据库覆盖，按环境变量或默认值生效（默认值：${formatDisplayValue(item.defaultValue, item.isSecret)}）`;

    return (
      <div
        key={item.configKey}
        className={`adm-cfg-row${isDirty ? ' is-dirty' : ''}${locked ? ' is-locked' : ''}`}
      >
        {/* Left Meta */}
        <div className="adm-cfg-meta">
          <div className="adm-cfg-key-line">
            <span style={{ fontSize: 13.5, fontWeight: 650, color: '#0F172A' }}>
              {item.label}
            </span>
            {showDomainTag && (
              <span className="adm-source-tag">
                {domainLabelMap.get(item.domain) || item.domain}
              </span>
            )}
            {isReset ? (
              <span className="adm-badge is-amber" style={{ height: 19, fontSize: 10.5 }}>
                将恢复默认
              </span>
            ) : isDirty ? (
              <span className="adm-badge is-emerald" style={{ height: 19, fontSize: 10.5 }}>
                已修改
              </span>
            ) : null}
            {isPendingApply && (
              <span className="adm-badge is-amber" style={{ height: 19, fontSize: 10.5 }}>
                待外部生效
              </span>
            )}
            {item.isSecret && (
              <span className="adm-badge is-slate" style={{ height: 19, fontSize: 10.5 }}>
                <SvgIcon name="key" size={10} />
                <span>密钥</span>
              </span>
            )}
            {isServerDraftSecret && (
              <span className="adm-badge is-indigo" style={{ height: 19, fontSize: 10.5 }}>
                草稿待发
              </span>
            )}
          </div>

          <div className="adm-cfg-key-line">
            <span className="adm-cfg-key">{item.configKey}</span>
            <span className={`adm-source-tag is-${source}`}>{SOURCE_LABELS[source] || source}</span>
            {effect !== 'hot' && (
              <span className={`adm-effect-tag is-${effect}`}>
                {EFFECT_LABELS[effect] || effect}
              </span>
            )}
            {item.envName && (
              <span className="adm-source-tag adm-mono" title="关联环境变量名">
                {item.envName}
              </span>
            )}
          </div>

          {(item.description || rangeHints.length > 0) && (
            <div className="adm-cfg-desc">
              {item.description}
              {rangeHints.length > 0 && (
                <span
                  className="adm-mono"
                  style={{ marginLeft: item.description ? 6 : 0, color: '#64748B', fontSize: 11.5 }}
                >
                  [{rangeHints.join(' · ')}]
                </span>
              )}
            </div>
          )}

          {locked && (
            <div
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                fontSize: 11.5,
                color: '#334155',
                fontWeight: 600
              }}
            >
              <SvgIcon name="lock" size={12} />
              <span>{item.lockedReason || '安全底线锁定：生产环境禁止弱化此项策略'}</span>
            </div>
          )}
        </div>

        {/* Right Editor Control */}
        <div className="adm-cfg-control">
          {isReset ? (
            <div
              style={{
                padding: '9px 12px',
                borderRadius: 10,
                background: 'rgba(255, 251, 235, 0.9)',
                border: '1px solid rgba(217, 119, 6, 0.28)',
                color: '#92400E',
                fontSize: 12.5,
                lineHeight: 1.5,
                display: 'flex',
                flexDirection: 'column',
                gap: 4
              }}
            >
              <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontWeight: 600 }}>
                <SvgIcon name="alert" size={14} />
                <span>{resetSummaryText}</span>
              </div>
              {item.envName && (
                <div className="adm-hint" style={{ color: '#92400E' }}>
                  关联环境变量：<span className="adm-mono">{item.envName}</span>
                </div>
              )}
            </div>
          ) : item.isSecret ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="adm-input-action-wrap">
                <input
                  type={secretShown ? 'text' : 'password'}
                  className="adm-input adm-mono"
                  autoComplete="new-password"
                  spellCheck={false}
                  disabled={locked || !canPublishSecret || isBusy || isOtherAdminDraft}
                  value={secretInput}
                  placeholder={
                    !canPublishSecret
                      ? '需超管权限修改密钥'
                      : isOtherAdminDraft
                        ? '当前草稿由其他管理员创建，无法编辑'
                        : hasSavedSecret
                          ? `已保存（${maskedDisplay}），留空不修改`
                          : '未配置，输入新密钥后保存'
                  }
                  onChange={(e) => updateSecretValue(item, e.target.value)}
                />
                {secretInput.length > 0 && canPublishSecret && !isOtherAdminDraft && (
                  <button
                    type="button"
                    className="adm-input-clear-btn"
                    aria-label="清空输入"
                    onClick={() => updateSecretValue(item, '')}
                  >
                    <SvgIcon name="close" size={13} />
                  </button>
                )}
                <button
                  type="button"
                  className="adm-input-eye-btn"
                  disabled={locked || !canPublishSecret || isOtherAdminDraft}
                  title={secretShown ? '隐藏明文' : '显示明文'}
                  aria-label={secretShown ? '隐藏明文' : '显示明文'}
                  onClick={() =>
                    setSecretVisible((prev) => ({
                      ...prev,
                      [item.configKey]: !prev[item.configKey]
                    }))
                  }
                >
                  <SvgIcon name={secretShown ? 'eyeOff' : 'eye'} size={15} />
                </button>
              </div>
              {!canPublishSecret && (
                <span className="adm-hint">需超管权限（config:publish_secret）修改密钥</span>
              )}
            </div>
          ) : vt === 'boolean' ? (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', minHeight: 36 }}>
              <label
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 10,
                  cursor: rowEditable ? 'pointer' : 'not-allowed'
                }}
              >
                <button
                  type="button"
                  role="switch"
                  aria-checked={Boolean(effectiveVal)}
                  className={`adm-switch${Boolean(effectiveVal) ? ' is-on' : ''}`}
                  disabled={!rowEditable}
                  onClick={() => updateNonSecretValue(item, !Boolean(effectiveVal))}
                >
                  <span />
                </button>
                <span
                  style={{
                    fontSize: 12.5,
                    fontWeight: 600,
                    color: Boolean(effectiveVal) ? '#059669' : '#64748B'
                  }}
                >
                  {Boolean(effectiveVal) ? '已开启' : '已关闭'}
                </span>
              </label>
            </div>
          ) : vt === 'enum' && item.options && item.options.length > 0 ? (
            <select
              className="adm-select adm-mono"
              value={String(effectiveVal ?? '')}
              disabled={!rowEditable}
              onChange={(e) => updateNonSecretValue(item, e.target.value)}
            >
              {!item.options.includes(String(effectiveVal ?? '')) && effectiveVal != null && (
                <option value={String(effectiveVal)}>{String(effectiveVal)}</option>
              )}
              {item.options.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          ) : vt === 'number' ? (
            <input
              type="number"
              className="adm-input adm-mono"
              min={item.validation?.min}
              max={item.validation?.max}
              step="any"
              disabled={!rowEditable}
              value={rawText !== undefined ? rawText : String(effectiveVal ?? '')}
              onChange={(e) => {
                const nextStr = e.target.value;
                const numVal = nextStr.trim() === '' ? NaN : Number(nextStr);
                updateNonSecretValue(item, numVal, nextStr);
              }}
            />
          ) : vt === 'array' || vt === 'cidr' ? (
            <>
              <textarea
                className="adm-textarea adm-mono"
                rows={2}
                disabled={!rowEditable}
                placeholder={
                  vt === 'cidr' ? '每行或逗号分隔 IP/CIDR，如 10.0.0.0/8' : '每行或逗号分隔一项'
                }
                value={rawText !== undefined ? rawText : valueToRawText(item, effectiveVal)}
                onChange={(e) => {
                  const nextStr = e.target.value;
                  updateNonSecretValue(item, parseArrayText(nextStr), nextStr);
                }}
              />
              <span className="adm-hint">
                共{' '}
                {
                  (rawText !== undefined
                    ? parseArrayText(rawText)
                    : Array.isArray(effectiveVal)
                      ? effectiveVal
                      : []
                  ).length
                }{' '}
                项（换行或逗号分隔）
              </span>
            </>
          ) : vt === 'json' ? (
            (() => {
              const textVal =
                rawText !== undefined ? rawText : valueToRawText(item, effectiveVal);
              let jsonOk = true;
              let jsonErr = '';
              try {
                JSON.parse(textVal);
              } catch (e) {
                jsonOk = false;
                jsonErr = e instanceof Error ? e.message : '语法错误';
              }
              return (
                <>
                  <textarea
                    className="adm-textarea adm-mono"
                    rows={3}
                    disabled={!rowEditable}
                    value={textVal}
                    onChange={(e) => {
                      const nextStr = e.target.value;
                      let parsed: unknown = nextStr;
                      try {
                        parsed = JSON.parse(nextStr);
                      } catch {
                        // keep string while invalid
                      }
                      updateNonSecretValue(item, parsed, nextStr);
                    }}
                  />
                  <span
                    style={{
                      fontSize: 11.5,
                      fontWeight: 600,
                      color: jsonOk ? '#059669' : '#DC2626'
                    }}
                  >
                    {jsonOk ? 'JSON 校验通过' : `JSON 错误：${jsonErr}`}
                  </span>
                </>
              );
            })()
          ) : (
            <input
              type="text"
              className={`adm-input${vt === 'url' ? ' adm-mono' : ''}`}
              disabled={!rowEditable}
              placeholder={vt === 'url' ? 'https://...' : '输入配置值'}
              value={String(effectiveVal ?? '')}
              onChange={(e) => updateNonSecretValue(item, e.target.value)}
            />
          )}

          {rowErr && <div className="adm-err-text">{rowErr}</div>}

          {/* Row Action Footer: Restore Default / Undo */}
          {(isDirty || canRestoreDefault) && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap'
              }}
            >
              <span
                className="adm-hint adm-truncate"
                title={
                  isReset
                    ? resetSummaryText
                    : `当前生效值：${formatDisplayValue(item.value, item.isSecret)}`
                }
              >
                {isReset
                  ? item.isSecret
                    ? '当前存在数据库密钥覆盖'
                    : `当前数据库覆盖：${formatDisplayValue(item.value)}`
                  : isDirty && !item.isSecret
                    ? `当前生效：${formatDisplayValue(item.value)}`
                    : ''}
              </span>

              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                {canRestoreDefault && (
                  <button
                    type="button"
                    className="adm-btn adm-btn-xs adm-btn-ghost"
                    onClick={() => markResetToDefault(item)}
                  >
                    恢复默认
                  </button>
                )}
                {isDirty &&
                  !isOtherAdminDraft &&
                  (!isServerDraftSecret || secretInput.length > 0 || isReset) && (
                    <button
                      type="button"
                      className="adm-btn adm-btn-xs adm-btn-ghost"
                      onClick={() => undoRowChange(item)}
                    >
                      <SvgIcon name="undo" size={11} />
                      <span>撤销修改</span>
                    </button>
                  )}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ==================== Permission Guard ====================

  if (!canRead) {
    return (
      <div className="adm-page">
        <div className="adm-empty-state">
          <SvgIcon name="lock" size={22} />
          <div>当前管理员角色无权访问系统配置中心（缺少 config:read 权限）。</div>
        </div>
      </div>
    );
  }

  const activeDomainMeta =
    activeDomain === 'all'
      ? { id: 'all', label: '全部 12 域配置', count: items.length }
      : domainList.find((d) => d.id === activeDomain) || {
          id: activeDomain,
          label: activeDomain,
          count: allModeFilteredItems.length
        };

  const showStickyBar = modifiedKeySet.size > 0 || Boolean(activeDraft);
  const canUseDirectQuickApply = !activeDraft && canPublish;
  const diffHasSecret = Boolean(
    diffModal.data?.entries?.some((entry) => entry.isSecret === true)
  );
  const missingSecretPublishPerm = diffHasSecret && !canPublishSecret;

  return (
    <div className="adm-page">
      {/* ==================== Page Header ==================== */}
      <div className="adm-page-head">
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h1 className="adm-page-title">系统配置中心</h1>
            <span className="adm-badge is-emerald adm-mono" title="当前线上生效配置版本">
              v{currentVersion}
            </span>
            {pendingApplySet.size > 0 && (
              <button
                type="button"
                className="adm-badge is-amber"
                style={{ cursor: 'pointer' }}
                onClick={() => {
                  setViewMode('all');
                  setSearchQuery('');
                  setQuickFilter(quickFilter === 'pending' ? 'all' : 'pending');
                }}
                title="查看待重启或待同步 Nginx 的配置项"
              >
                待外部生效 {pendingApplySet.size}
              </button>
            )}
          </div>
          <p className="adm-page-sub">
            常用核心参数一键生效，同时保留 12 域全量治理、版本回滚与一致性体检
          </p>
        </div>

        <div className="adm-page-actions">
          <button
            type="button"
            className="adm-btn adm-btn-sm"
            onClick={openHistoryDrawer}
          >
            <SvgIcon name="history" size={13} />
            <span>版本历史与回滚</span>
          </button>
          <button
            type="button"
            className="adm-btn adm-btn-sm"
            onClick={openConsistencyDrawer}
          >
            <SvgIcon name="shieldCheck" size={13} />
            <span>一致性体检</span>
          </button>
          {canEditDraft && (
            <button
              type="button"
              className="adm-btn adm-btn-sm"
              disabled={importingEnv || loading || isBusy || isOtherAdminDraft}
              title={
                isOtherAdminDraft ? '当前草稿由其他管理员创建，无法追加编辑' : undefined
              }
              onClick={handleImportEnv}
            >
              <SvgIcon name="download" size={13} />
              <span>{importingEnv ? '导入中...' : '导入环境变量'}</span>
            </button>
          )}
          <button
            type="button"
            className="adm-btn adm-btn-sm"
            disabled={loading || isBusy}
            onClick={handleRefreshClick}
          >
            <SvgIcon name="refresh" size={13} className={loading ? 'adm-spin' : undefined} />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* ==================== Dual-Mode Switch + Global Cross-12-Domain Instant Search ==================== */}
      <div className="adm-filter-bar">
        <div className="adm-filter-group">
          <div className="adm-tabs" role="tablist" aria-label="配置视图模式">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'common'}
              className={`adm-tab${viewMode === 'common' ? ' is-active' : ''}`}
              onClick={() => setViewMode('common')}
            >
              <span>常用配置（推荐）</span>
              <span className="adm-tab-count">{commonTotalCount || 32}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'all'}
              className={`adm-tab${viewMode === 'all' ? ' is-active' : ''}`}
              onClick={() => setViewMode('all')}
            >
              <span>全部配置（{items.length} 项）</span>
            </button>
          </div>

          <div
            className="adm-input-with-icon"
            style={{ minWidth: 240, flex: '1 1 280px', maxWidth: 440 }}
          >
            <span className="adm-input-prefix-icon">
              <SvgIcon name="search" size={14} />
            </span>
            <input
              type="text"
              className="adm-input"
              style={{ height: 34, paddingRight: searchQuery ? 30 : 11 }}
              placeholder="全局跨 12 域秒搜 key / 中文名 / 描述 / 环境变量..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {searchQuery && (
              <button
                type="button"
                className="adm-input-eye-btn"
                aria-label="清除搜索"
                onClick={() => setSearchQuery('')}
              >
                <SvgIcon name="close" size={13} />
              </button>
            )}
          </div>
        </div>

        {viewMode === 'all' && !isGlobalSearching && (
          <div className="adm-tabs" role="tablist" aria-label="配置状态筛选">
            {(
              [
                ['all', `全部 (${filterCounts.all})`],
                ['dirty', `已修改 (${filterCounts.dirty})`],
                ['secret', `密钥 (${filterCounts.secret})`],
                ['locked', `安全底线 (${filterCounts.locked})`],
                ['pending', `待生效 (${filterCounts.pending})`]
              ] as Array<[QuickFilter, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={quickFilter === key}
                className={`adm-tab${quickFilter === key ? ' is-active' : ''}`}
                onClick={() => setQuickFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* ==================== Sticky Save / Publish Bar ==================== */}
      {showStickyBar && (
        <div className="adm-cfg-sticky-bar" role="region" aria-label="配置保存与发布栏">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', flex: '1 1 300px' }}>
            <span className="adm-badge is-emerald">已修改 {modifiedKeySet.size} 项</span>
            {activeDraft && (
              <span className="adm-badge is-indigo adm-mono">
                草稿 #{activeDraft.id.slice(0, 8)}
              </span>
            )}
            {isOtherAdminDraft && (
              <span className="adm-badge is-amber">
                当前草稿由其他管理员创建，无法追加编辑
              </span>
            )}
            {!isOtherAdminDraft && validationErrorCount > 0 && (
              <span className="adm-badge is-red">校验错误 {validationErrorCount}</span>
            )}
            <input
              type="text"
              className="adm-input"
              style={{ height: 32, flex: '1 1 200px', maxWidth: 340 }}
              placeholder={
                isOtherAdminDraft
                  ? '当前草稿由其他管理员创建，无法追加编辑'
                  : canUseDirectQuickApply
                    ? '变更说明（选填，用于审计留痕）'
                    : '草稿变更说明（用于审计与版本记录）'
              }
              value={changeReason}
              disabled={isBusy || (!canPublish && !canEditDraft) || isOtherAdminDraft}
              onChange={(e) => setChangeReason(e.target.value)}
            />
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {hasUnsavedLocalEdits && (
              <button
                type="button"
                className="adm-btn adm-btn-sm adm-btn-ghost"
                disabled={isBusy}
                onClick={discardAllUnsaved}
              >
                <SvgIcon name="undo" size={13} />
                <span>放弃修改</span>
              </button>
            )}

            {canUseDirectQuickApply ? (
              <>
                {canEditDraft && (
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    disabled={isBusy || validationErrorCount > 0 || modifiedKeySet.size === 0}
                    title={
                      resetKeys.size > 0
                        ? '恢复默认项请通过「保存并生效」直接应用'
                        : '保存为草稿并查看可视化 Diff 后分步发布'
                    }
                    onClick={() => void handlePreviewDiffAndPublish()}
                  >
                    <SvgIcon name="diff" size={13} />
                    <span>{openingDiff ? '准备 Diff...' : '存为草稿 / 审阅发布'}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="adm-btn adm-btn-sm adm-btn-emerald"
                  disabled={isBusy || validationErrorCount > 0 || modifiedKeySet.size === 0}
                  onClick={() => void handleQuickApply()}
                >
                  <SvgIcon name="check" size={13} />
                  <span>
                    {quickApplying ? '生效中...' : `保存并生效（${modifiedKeySet.size} 项）`}
                  </span>
                </button>
              </>
            ) : (
              <>
                {activeDraft && canEditDraft && (
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm adm-btn-danger"
                    disabled={isBusy || !canDiscardDraft}
                    title={
                      !canDiscardDraft
                        ? '仅草稿创建者或超级管理员可废弃他人草稿'
                        : undefined
                    }
                    onClick={() => void handleDiscardDraft()}
                  >
                    <SvgIcon name="close" size={13} />
                    <span>{discardingDraft ? '废弃中...' : '废弃草稿'}</span>
                  </button>
                )}
                {canEditDraft && (
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    disabled={
                      isBusy ||
                      isOtherAdminDraft ||
                      validationErrorCount > 0 ||
                      (modifiedKeySet.size === 0 && !hasUnsavedLocalEdits)
                    }
                    title={
                      isOtherAdminDraft
                        ? '当前草稿由其他管理员创建，无法追加编辑'
                        : undefined
                    }
                    onClick={() => void handleSaveDraft()}
                  >
                    <SvgIcon name="save" size={13} />
                    <span>{savingDraft ? '保存中...' : '保存草稿'}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="adm-btn adm-btn-sm adm-btn-primary"
                  disabled={
                    isBusy ||
                    (isOtherAdminDraft
                      ? !canPublish
                      : validationErrorCount > 0 || (!activeDraft && modifiedKeySet.size === 0))
                  }
                  title={
                    isOtherAdminDraft && !canPublish
                      ? '当前管理员角色缺少 config:publish 权限，无法发布他人草稿'
                      : undefined
                  }
                  onClick={() => void handlePreviewDiffAndPublish()}
                >
                  <SvgIcon name="diff" size={13} />
                  <span>{openingDiff ? '生成 Diff...' : '预览 Diff 并发布'}</span>
                </button>
              </>
            )}
          </div>
        </div>
      )}

      {/* ==================== Main Content ==================== */}
      {loading ? (
        <div className="adm-loading-state">
          <div className="adm-spinner" />
          <div>正在加载系统配置...</div>
        </div>
      ) : loadError ? (
        <div className="adm-empty-state" role="alert">
          <SvgIcon name="alert" size={22} />
          <div style={{ fontWeight: 650, color: '#0F172A' }}>配置加载失败</div>
          <div className="adm-hint">{loadError}</div>
          <button
            type="button"
            className="adm-btn adm-btn-sm"
            onClick={() => void loadConfigs(false)}
          >
            <SvgIcon name="refresh" size={13} />
            <span>重试加载</span>
          </button>
        </div>
      ) : isGlobalSearching ? (
        /* Global Instant Search Results across ALL 12 domains */
        <div className="adm-card">
          <div className="adm-card-head">
            <div>
              <h2 className="adm-card-title">
                <SvgIcon name="search" size={14} />
                <span>全站跨 12 域搜索结果</span>
              </h2>
              <div className="adm-card-sub" style={{ marginTop: 2 }}>
                关键词「{searchQuery.trim()}」· 共命中 {globalSearchItems.length} 项（覆盖全站 {items.length} 项配置）
              </div>
            </div>
            <button
              type="button"
              className="adm-btn adm-btn-xs adm-btn-ghost"
              onClick={() => setSearchQuery('')}
            >
              清除搜索
            </button>
          </div>

          {globalSearchItems.length === 0 ? (
            <div className="adm-table-empty">
              未在全部 {items.length} 项配置中找到匹配「{searchQuery.trim()}」的参数。
            </div>
          ) : (
            <div className="adm-cfg-list">
              {globalSearchItems.map((item) => renderConfigRow(item, true))}
            </div>
          )}
        </div>
      ) : viewMode === 'common' ? (
        /* Curated Common Config View (5 Clean Groups, ~32 High-Frequency Items) */
        <div className="adm-cfg-common-stack">
          {resolvedCommonGroups.map((group) => {
            const groupDirty = group.items.filter((it) => modifiedKeySet.has(it.configKey)).length;
            return (
              <section key={group.id} className="adm-card adm-cfg-group-card">
                <div className="adm-card-head">
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <h2 className="adm-card-title">{group.title}</h2>
                      <span className="adm-badge is-slate">{group.items.length} 项</span>
                      {groupDirty > 0 && (
                        <span className="adm-badge is-emerald">{groupDirty} 项已修改</span>
                      )}
                    </div>
                    <div className="adm-card-sub" style={{ marginTop: 2 }}>
                      {group.subtitle}
                    </div>
                  </div>
                  {group.showAiShortcut && (
                    <button
                      type="button"
                      className="adm-btn adm-btn-sm adm-btn-emerald"
                      onClick={handleNavigateToAiModels}
                    >
                      <SvgIcon name="sparkles" size={13} />
                      <span>前往 AI 模型配置</span>
                      <SvgIcon name="chevronRight" size={13} />
                    </button>
                  )}
                </div>

                <div className="adm-cfg-list">
                  {group.items.map((item) => renderConfigRow(item, false))}
                </div>
              </section>
            );
          })}

          <div className="adm-cfg-switch-expert-foot">
            <span className="adm-hint">
              未找到需要的参数？上方搜索框支持全站秒搜，或切换到专家视图查看全部 12 域 {items.length} 项配置。
            </span>
            <button
              type="button"
              className="adm-btn adm-btn-sm"
              onClick={() => setViewMode('all')}
            >
              <SvgIcon name="sliders" size={13} />
              <span>切换到全部配置（{items.length} 项）</span>
            </button>
          </div>
        </div>
      ) : (
        /* Full 12-Domain Expert View */
        <div className="adm-cfg-layout">
          {/* Left 12-Domain Nav */}
          <nav className="adm-cfg-nav" aria-label="配置域导航">
            <button
              type="button"
              className={`adm-cfg-nav-item${activeDomain === 'all' ? ' is-active' : ''}`}
              onClick={() => setActiveDomain('all')}
            >
              <span className="adm-truncate">全部 12 域</span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                {modifiedKeySet.size > 0 && (
                  <span className="adm-badge is-emerald" style={{ height: 18, padding: '0 6px', fontSize: 10 }}>
                    {modifiedKeySet.size}
                  </span>
                )}
                <span className="adm-cfg-nav-count">{items.length}</span>
              </span>
            </button>

            {domainList.map((dom) => (
              <button
                key={dom.id}
                type="button"
                className={`adm-cfg-nav-item${activeDomain === dom.id ? ' is-active' : ''}`}
                onClick={() => setActiveDomain(dom.id)}
                title={`${dom.label} (${dom.id})`}
              >
                <span className="adm-truncate">{dom.label}</span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flexShrink: 0 }}>
                  {dom.dirtyCount > 0 && (
                    <span className="adm-badge is-emerald" style={{ height: 18, padding: '0 6px', fontSize: 10 }}>
                      {dom.dirtyCount}
                    </span>
                  )}
                  <span className="adm-cfg-nav-count">{dom.count}</span>
                </span>
              </button>
            ))}
          </nav>

          {/* Right Config Rows */}
          <div className="adm-card">
            <div className="adm-card-head">
              <div>
                <h2 className="adm-card-title">
                  <SvgIcon name="sliders" size={14} />
                  <span>{activeDomainMeta.label}</span>
                </h2>
                <div className="adm-card-sub" style={{ marginTop: 2 }}>
                  当前展示 {allModeFilteredItems.length} 项（全站共 {items.length} 项配置）
                </div>
              </div>
              {(quickFilter !== 'all' || activeDomain !== 'all') && (
                <button
                  type="button"
                  className="adm-btn adm-btn-xs adm-btn-ghost"
                  onClick={() => {
                    setQuickFilter('all');
                    setActiveDomain('all');
                  }}
                >
                  清除筛选
                </button>
              )}
            </div>

            {activeDomain === 'ai' && (
              <div className="adm-ai-redirect-bar" role="region" aria-label="AI 模型专属配置台入口">
                <div className="adm-ai-redirect-main">
                  <span className="adm-ai-redirect-icon">
                    <SvgIcon name="sparkles" size={14} />
                  </span>
                  <span>
                    AI 服务商切换、密钥直填、连通性测试与任务路由已提供专属极简配置台
                  </span>
                </div>
                <button
                  type="button"
                  className="adm-btn adm-btn-sm adm-btn-emerald"
                  onClick={handleNavigateToAiModels}
                >
                  <span>前往 AI 模型配置</span>
                  <SvgIcon name="chevronRight" size={13} />
                </button>
              </div>
            )}

            {allModeFilteredItems.length === 0 ? (
              <div className="adm-table-empty">当前筛选条件下无匹配的配置项。</div>
            ) : (
              <div className="adm-cfg-list">
                {allModeFilteredItems.map((item) => renderConfigRow(item, activeDomain === 'all'))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* ==================== Visual Diff & Publish Modal ==================== */}
      {diffModal.open && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-cfg-diff-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !publishing) {
              setDiffModal({
                open: false,
                readOnly: false,
                data: null,
                fingerprint: undefined,
                loading: false,
                error: ''
              });
            }
          }}
        >
          <div className="adm-modal is-lg" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <div>
                  <h3 id="adm-cfg-diff-title" className="adm-modal-title">
                    {diffModal.readOnly ? '修订变更 Diff 明细' : '审阅变更 Diff 并发布'}
                  </h3>
                  {diffModal.data && (
                    <div className="adm-stepup-meta">
                      <span className="adm-badge is-slate adm-mono">
                        修订 {diffModal.data.revision.id.slice(0, 12)}
                      </span>
                      <span className="adm-badge is-indigo">
                        共 {diffModal.data.entries.length} 项变更
                      </span>
                      {diffModal.data.requiresDualApproval && (
                        <span className="adm-badge is-amber">[2P] 需双人复核</span>
                      )}
                    </div>
                  )}
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭弹窗"
                disabled={publishing}
                onClick={() =>
                  setDiffModal({
                    open: false,
                    readOnly: false,
                    data: null,
                    fingerprint: undefined,
                    loading: false,
                    error: ''
                  })
                }
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>

            <div className="adm-modal-body">
              {diffModal.loading ? (
                <div className="adm-loading-state" style={{ minHeight: 160 }}>
                  <div className="adm-spinner" />
                  <div>正在计算配置变更 Diff 与安全护栏校验...</div>
                </div>
              ) : diffModal.error ? (
                <div className="adm-empty-state" style={{ minHeight: 160 }}>
                  <SvgIcon name="alert" size={20} />
                  <div>{diffModal.error}</div>
                </div>
              ) : diffModal.data ? (
                <>
                  {!diffModal.readOnly && missingSecretPublishPerm && (
                    <div className="adm-stepup-impact" role="alert">
                      <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                        <SvgIcon name="lock" size={14} />
                        <span>缺少敏感密钥发布权限（已禁止发布）</span>
                      </div>
                      <div>
                        本次变更包含敏感密钥项，需要具备{' '}
                        <span className="adm-mono">config:publish_secret</span> 权限的管理员方可发布。
                      </div>
                    </div>
                  )}

                  {diffModal.data.guardErrors && diffModal.data.guardErrors.length > 0 && (
                    <div className="adm-stepup-impact" role="alert">
                      <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                        <SvgIcon name="alert" size={14} />
                        <span>安全校验未通过（已阻断发布）</span>
                      </div>
                      <ul>
                        {diffModal.data.guardErrors.map((gErr, idx) => (
                          <li key={idx}>{gErr}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {diffModal.data.warnings && diffModal.data.warnings.length > 0 && (
                    <div
                      style={{
                        padding: '11px 14px',
                        borderRadius: 12,
                        background: 'rgba(255, 251, 235, 0.85)',
                        border: '1px solid rgba(217, 119, 6, 0.28)',
                        color: '#92400E',
                        fontSize: 12.5,
                        lineHeight: 1.5
                      }}
                    >
                      <div style={{ fontWeight: 700, marginBottom: 4 }}>发布影响提醒</div>
                      <ul style={{ margin: 0, paddingLeft: 18 }}>
                        {diffModal.data.warnings.map((w, idx) => (
                          <li key={idx}>{w}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {((diffModal.data.nginxChecklist && diffModal.data.nginxChecklist.length > 0) ||
                    diffModal.data.entries.some((e) => normalizeEffect(e.effect) === 'linked')) && (
                    <div
                      style={{
                        padding: '11px 14px',
                        borderRadius: 12,
                        background: 'rgba(79, 70, 229, 0.06)',
                        border: '1px solid rgba(79, 70, 229, 0.20)',
                        color: '#312E81',
                        fontSize: 12.5,
                        lineHeight: 1.55
                      }}
                    >
                      <div style={{ fontWeight: 700, marginBottom: 4 }}>
                        Nginx / 基础设施同步核对清单
                      </div>
                      {diffModal.data.nginxChecklist && diffModal.data.nginxChecklist.length > 0 ? (
                        <ul style={{ margin: 0, paddingLeft: 18 }}>
                          {diffModal.data.nginxChecklist.map((item, idx) => (
                            <li key={idx}>{item}</li>
                          ))}
                        </ul>
                      ) : (
                        <div>
                          本次变更包含需同步 Nginx 的联动配置项，发布后请核对网关配置与代理规则并重载 Nginx。
                        </div>
                      )}
                    </div>
                  )}

                  {diffModal.data.entries.length === 0 ? (
                    <div className="adm-table-empty">该修订与当前生效配置无实质差异。</div>
                  ) : (
                    <div className="adm-diff-list">
                      {diffModal.data.entries.map((entry) => {
                        const eff = normalizeEffect(entry.effect);
                        return (
                          <div key={entry.configKey} className="adm-diff-item">
                            <div className="adm-diff-head">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <span style={{ fontWeight: 650, fontSize: 12.5 }}>
                                  {entry.label || entry.configKey}
                                </span>
                                <span className="adm-cfg-key">{entry.configKey}</span>
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <span className={`adm-effect-tag is-${eff}`}>
                                  {EFFECT_LABELS[eff] || eff}
                                </span>
                                {entry.requiresDualApproval && (
                                  <span className="adm-badge is-amber" style={{ height: 20, fontSize: 10 }}>
                                    双人复核
                                  </span>
                                )}
                                {!entry.guardPassed && (
                                  <span className="adm-badge is-red" style={{ height: 20, fontSize: 10 }}>
                                    校验失败
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="adm-diff-old">
                              <span className="adm-diff-sign">-</span>
                              <span>{formatDisplayValue(entry.oldValue, entry.isSecret)}</span>
                            </div>
                            <div className="adm-diff-new">
                              <span className="adm-diff-sign">+</span>
                              <span>{formatDisplayValue(entry.newValue, entry.isSecret)}</span>
                            </div>
                            {(entry.impactWarning || entry.guardError) && (
                              <div
                                style={{
                                  padding: '7px 12px',
                                  borderTop: '1px solid rgba(15, 23, 42, 0.06)',
                                  fontSize: 11.5,
                                  color: entry.guardError ? '#DC2626' : '#B45309',
                                  background: 'rgba(248, 250, 252, 0.7)'
                                }}
                              >
                                {entry.guardError || entry.impactWarning}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : null}
            </div>

            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                disabled={publishing}
                onClick={() =>
                  setDiffModal({
                    open: false,
                    readOnly: false,
                    data: null,
                    fingerprint: undefined,
                    loading: false,
                    error: ''
                  })
                }
              >
                {diffModal.readOnly ? '关闭' : '取消'}
              </button>
              {!diffModal.readOnly && diffModal.data && (
                <button
                  type="button"
                  className="adm-btn adm-btn-danger"
                  disabled={
                    publishing ||
                    !canPublish ||
                    missingSecretPublishPerm ||
                    diffModal.data.entries.length === 0 ||
                    (diffModal.data.guardErrors && diffModal.data.guardErrors.length > 0)
                  }
                  onClick={() => void handleConfirmPublish()}
                >
                  <SvgIcon name="shieldCheck" size={14} />
                  <span>
                    {publishing
                      ? '发布中...'
                      : !canPublish
                        ? '无发布权限'
                        : missingSecretPublishPerm
                          ? '缺少密钥发布权限'
                          : diffModal.data.requiresDualApproval
                            ? '确认提交双人复核'
                            : '确认发布'}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== Version History & Rollback Drawer ==================== */}
      {historyOpen && (
        <div
          className="adm-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-cfg-history-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setHistoryOpen(false);
          }}
        >
          <div className="adm-drawer is-wide" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-drawer-head">
              <div>
                <h3 id="adm-cfg-history-title" className="adm-drawer-title">
                  配置版本历史与一键回滚
                </h3>
                <div className="adm-hint">当前生效版本：v{currentVersion}</div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className="adm-btn adm-btn-xs"
                  disabled={historyLoading}
                  onClick={() => void openHistoryDrawer()}
                >
                  <SvgIcon name="refresh" size={12} className={historyLoading ? 'adm-spin' : undefined} />
                  <span>刷新</span>
                </button>
                <button
                  type="button"
                  className="adm-icon-btn"
                  aria-label="关闭抽屉"
                  onClick={() => setHistoryOpen(false)}
                >
                  <SvgIcon name="close" size={16} />
                </button>
              </div>
            </div>

            <div className="adm-drawer-body">
              {historyLoading ? (
                <div className="adm-loading-state">
                  <div className="adm-spinner" />
                  <div>正在加载配置发布历史...</div>
                </div>
              ) : historyError ? (
                <div className="adm-empty-state">
                  <SvgIcon name="alert" size={20} />
                  <div>{historyError}</div>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    onClick={() => void openHistoryDrawer()}
                  >
                    重试
                  </button>
                </div>
              ) : revisions.length === 0 ? (
                <div className="adm-empty-state">
                  <SvgIcon name="history" size={20} />
                  <div>暂无配置修订与发布历史记录。</div>
                </div>
              ) : (
                <div className="adm-timeline">
                  {revisions.map((rev) => {
                    const st = REVISION_STATUS_LABELS[rev.status] || {
                      label: rev.status,
                      tone: 'is-slate'
                    };
                    const isCurrent = rev.version === currentVersion && rev.status === 'published';
                    const canRollbackThis =
                      canRollback &&
                      rev.version > 0 &&
                      !isCurrent &&
                      (rev.status === 'published' || rev.status === 'superseded');
                    const keyCount = rev.diffCount ?? rev.changedKeys?.length ?? 0;

                    return (
                      <div
                        key={rev.id}
                        className="adm-timeline-item"
                        style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                            <span className="adm-mono" style={{ fontWeight: 700, fontSize: 13.5 }}>
                              {rev.version > 0 ? `v${rev.version}` : '草稿修订'}
                            </span>
                            <span className={`adm-badge ${st.tone}`}>{st.label}</span>
                            {isCurrent && <span className="adm-badge is-emerald">当前生效</span>}
                            {keyCount > 0 && (
                              <span className="adm-badge is-slate">{keyCount} 项变更</span>
                            )}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            <button
                              type="button"
                              className="adm-btn adm-btn-xs"
                              onClick={() => void handleInspectRevisionDiff(rev)}
                            >
                              <SvgIcon name="diff" size={12} />
                              <span>查看 Diff</span>
                            </button>
                            {canRollbackThis && (
                              <button
                                type="button"
                                className="adm-btn adm-btn-xs adm-btn-danger"
                                disabled={rollingBackVer !== null}
                                onClick={() => void handleRollback(rev)}
                              >
                                <SvgIcon name="rollback" size={12} />
                                <span>
                                  {rollingBackVer === rev.version ? '回滚中...' : '一键回滚'}
                                </span>
                              </button>
                            )}
                          </div>
                        </div>

                        <div style={{ fontSize: 12.5, color: '#334155', lineHeight: 1.5 }}>
                          变更说明：{rev.reason || '未填写变更说明'}
                        </div>

                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap', fontSize: 11.5, color: '#64748B' }}>
                          <span>操作人：{rev.actorUsername || rev.actorAdminId || '系统'}</span>
                          <span className="adm-mono">
                            {rev.publishedAt
                              ? `发布于 ${formatDateTime(rev.publishedAt)}`
                              : `创建于 ${formatDateTime(rev.createdAt)}`}
                          </span>
                        </div>

                        {rev.changedKeys && rev.changedKeys.length > 0 && (
                          <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                            {rev.changedKeys.slice(0, 8).map((ck) => (
                              <span key={ck} className="adm-source-tag adm-mono">
                                {ck}
                              </span>
                            ))}
                            {rev.changedKeys.length > 8 && (
                              <span className="adm-source-tag">
                                +{rev.changedKeys.length - 8} 项
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== Consistency Check Drawer ==================== */}
      {consistencyOpen && (
        <div
          className="adm-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-cfg-consistency-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setConsistencyOpen(false);
          }}
        >
          <div className="adm-drawer is-wide" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-drawer-head">
              <div>
                <h3 id="adm-cfg-consistency-title" className="adm-drawer-title">
                  配置一致性与安全底线体检
                </h3>
                <div className="adm-hint">
                  比对代码默认值、环境变量与数据库配置，排查多域隔离、密钥与阈值冲突
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className="adm-btn adm-btn-xs"
                  disabled={consistencyLoading}
                  onClick={() => void openConsistencyDrawer()}
                >
                  <SvgIcon
                    name="refresh"
                    size={12}
                    className={consistencyLoading ? 'adm-spin' : undefined}
                  />
                  <span>重新体检</span>
                </button>
                <button
                  type="button"
                  className="adm-icon-btn"
                  aria-label="关闭抽屉"
                  onClick={() => setConsistencyOpen(false)}
                >
                  <SvgIcon name="close" size={16} />
                </button>
              </div>
            </div>

            <div className="adm-drawer-body">
              {consistencyLoading ? (
                <div className="adm-loading-state">
                  <div className="adm-spinner" />
                  <div>正在执行全站配置一致性体检...</div>
                </div>
              ) : consistencyError ? (
                <div className="adm-empty-state">
                  <SvgIcon name="alert" size={20} />
                  <div>{consistencyError}</div>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    onClick={() => void openConsistencyDrawer()}
                  >
                    重试体检
                  </button>
                </div>
              ) : consistencyData ? (
                <>
                  <div className="adm-health-strip">
                    <div className="adm-health-item">
                      <div className="adm-health-meta">
                        <span className="adm-health-name">体检结论</span>
                        <span className="adm-health-val">
                          {consistencyData.passed ? '全部通过' : '存在异常项'}
                        </span>
                      </div>
                      <span
                        className={`adm-dot ${consistencyData.passed ? 'is-ok' : 'is-error'}`}
                      />
                    </div>
                    <div className="adm-health-item">
                      <div className="adm-health-meta">
                        <span className="adm-health-name">严重错误</span>
                        <span className="adm-health-val">{consistencyData.errorCount}</span>
                      </div>
                      <span
                        className={`adm-dot ${consistencyData.errorCount > 0 ? 'is-error' : 'is-ok'}`}
                      />
                    </div>
                    <div className="adm-health-item">
                      <div className="adm-health-meta">
                        <span className="adm-health-name">警告漂移</span>
                        <span className="adm-health-val">{consistencyData.warnCount}</span>
                      </div>
                      <span
                        className={`adm-dot ${consistencyData.warnCount > 0 ? 'is-warn' : 'is-ok'}`}
                      />
                    </div>
                    <div className="adm-health-item">
                      <div className="adm-health-meta">
                        <span className="adm-health-name">检查时间</span>
                        <span className="adm-health-val" style={{ fontSize: 12 }}>
                          {formatDateTime(consistencyData.checkedAt)}
                        </span>
                      </div>
                    </div>
                  </div>

                  {toList<ConsistencyCheckItem>(consistencyData).length === 0 ? (
                    <div className="adm-empty-state" style={{ minHeight: 160 }}>
                      <SvgIcon name="check" size={22} />
                      <div>未检出配置漂移或安全底线冲突。</div>
                    </div>
                  ) : (
                    <div className="adm-diff-list">
                      {toList<ConsistencyCheckItem>(consistencyData).map((ci) => {
                        const sevTone =
                          ci.severity === 'error'
                            ? 'is-red'
                            : ci.severity === 'warn'
                              ? 'is-amber'
                              : 'is-emerald';
                        const sevLabel =
                          ci.severity === 'error'
                            ? '阻断错误'
                            : ci.severity === 'warn'
                              ? '警告'
                              : '正常';
                        const hasLayerValues =
                          ci.codeValue !== undefined ||
                          ci.envValue !== undefined ||
                          ci.dbValue !== undefined;

                        return (
                          <div key={ci.id} className="adm-diff-item">
                            <div className="adm-diff-head">
                              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                                <span className={`adm-badge ${sevTone}`}>{sevLabel}</span>
                                <span style={{ fontWeight: 650, fontSize: 13 }}>{ci.title}</span>
                                <span className="adm-cfg-key">{ci.key}</span>
                              </div>
                              <span className="adm-source-tag">
                                {CONSISTENCY_CATEGORY_LABELS[ci.category] || ci.category}
                              </span>
                            </div>

                            <div style={{ padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: 8 }}>
                              <div style={{ fontSize: 12.5, color: '#334155', lineHeight: 1.5 }}>
                                {ci.detail}
                              </div>

                              {hasLayerValues && (
                                <div className="adm-grid-3" style={{ gap: 8 }}>
                                  <div
                                    style={{
                                      padding: '7px 10px',
                                      borderRadius: 9,
                                      background: 'rgba(248, 250, 252, 0.9)',
                                      border: '1px solid rgba(15, 23, 42, 0.07)'
                                    }}
                                  >
                                    <div className="adm-hint">代码默认值</div>
                                    <div className="adm-mono" style={{ fontSize: 11.5, wordBreak: 'break-all', marginTop: 2 }}>
                                      {ci.codeValue ?? '-'}
                                    </div>
                                  </div>
                                  <div
                                    style={{
                                      padding: '7px 10px',
                                      borderRadius: 9,
                                      background: 'rgba(79, 70, 229, 0.05)',
                                      border: '1px solid rgba(79, 70, 229, 0.14)'
                                    }}
                                  >
                                    <div className="adm-hint">环境变量值</div>
                                    <div className="adm-mono" style={{ fontSize: 11.5, wordBreak: 'break-all', marginTop: 2 }}>
                                      {ci.envValue ?? '-'}
                                    </div>
                                  </div>
                                  <div
                                    style={{
                                      padding: '7px 10px',
                                      borderRadius: 9,
                                      background: 'rgba(16, 185, 129, 0.06)',
                                      border: '1px solid rgba(16, 185, 129, 0.18)'
                                    }}
                                  >
                                    <div className="adm-hint">数据库配置值</div>
                                    <div className="adm-mono" style={{ fontSize: 11.5, wordBreak: 'break-all', marginTop: 2 }}>
                                      {ci.dbValue ?? '-'}
                                    </div>
                                  </div>
                                </div>
                              )}

                              {ci.recommendation && (
                                <div
                                  style={{
                                    padding: '7px 10px',
                                    borderRadius: 9,
                                    background: 'rgba(248, 250, 252, 0.9)',
                                    border: '1px solid rgba(15, 23, 42, 0.07)',
                                    fontSize: 12,
                                    color: '#0F172A'
                                  }}
                                >
                                  <strong>修复建议：</strong>
                                  {ci.recommendation}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {/* ==================== Unsaved Edits Guard Before Navigating to AI Models ==================== */}
      {leaveToAiModalOpen && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-cfg-leave-ai-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !isBusy) {
              setLeaveToAiModalOpen(false);
            }
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <h3 id="adm-cfg-leave-ai-title" className="adm-modal-title">
                  存在未保存的配置修改
                </h3>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭弹窗"
                disabled={isBusy}
                onClick={() => setLeaveToAiModalOpen(false)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>

            <div className="adm-modal-body">
              <div className="adm-ai-warn-banner" role="alert">
                <SvgIcon name="alert" size={15} />
                <div>
                  当前配置中心还有 <strong>{unsavedLocalEditCount}</strong> 项未保存修改。直接前往「AI 模型配置」将丢弃这些未保存内容。
                </div>
              </div>
              {validationErrorCount > 0 && (
                <div className="adm-err-text">
                  当前有 {validationErrorCount} 项配置校验未通过，无法直接保存；请返回修正或放弃修改后前往。
                </div>
              )}
            </div>

            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                disabled={isBusy}
                onClick={() => setLeaveToAiModalOpen(false)}
              >
                留在本页
              </button>
              <button
                type="button"
                className="adm-btn adm-btn-danger"
                disabled={isBusy}
                onClick={() => {
                  setLeaveToAiModalOpen(false);
                  onNavigate('ai_models');
                }}
              >
                放弃并前往
              </button>
              {(canPublish || canEditDraft) && !isOtherAdminDraft && (
                <button
                  type="button"
                  className="adm-btn adm-btn-emerald"
                  disabled={isBusy || validationErrorCount > 0}
                  onClick={() => void handleSaveAndNavigateToAiModels()}
                >
                  <SvgIcon name="check" size={13} />
                  <span>
                    {quickApplying || savingDraft
                      ? '保存中...'
                      : canUseDirectQuickApply
                        ? '保存生效并前往'
                        : '保存草稿并前往'}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== Unsaved Refresh Confirmation Modal ==================== */}
      {confirmRefreshOpen && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-cfg-refresh-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !isBusy) {
              setConfirmRefreshOpen(false);
            }
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <h3 id="adm-cfg-refresh-title" className="adm-modal-title">
                  确认放弃未保存的配置修改？
                </h3>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭弹窗"
                disabled={isBusy}
                onClick={() => setConfirmRefreshOpen(false)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>
            <div className="adm-modal-body">
              <div className="adm-ai-warn-banner" role="alert">
                <SvgIcon name="alert" size={15} />
                <div>
                  当前配置中心还有 <strong>{unsavedLocalEditCount}</strong> 项未保存修改，刷新将重新拉取线上配置与草稿并丢弃这些本地修改。
                </div>
              </div>
            </div>
            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                disabled={isBusy}
                onClick={() => setConfirmRefreshOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="adm-btn adm-btn-danger"
                disabled={isBusy}
                onClick={() => {
                  setConfirmRefreshOpen(false);
                  void loadConfigs(false);
                }}
              >
                放弃修改并刷新
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default ConfigCenterPage;
