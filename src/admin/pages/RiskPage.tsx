import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AdminPageProps } from '../AdminApp';
import {
  AddBlacklistPayload,
  adminApi,
  AdminApiError,
  BlacklistItem,
  BlacklistKind,
  hasAdminPermission,
  PaginatedResult,
  RateLimitRule,
  RiskBanRecord
} from '../adminApi';

// ==================== Labels & Types ====================

type RiskTab = 'ratelimits' | 'blacklists' | 'bans';

const BLACKLIST_KINDS: Array<{ value: BlacklistKind; label: string; placeholder: string }> = [
  { value: 'domain', label: '恶意域名', placeholder: '例如 phishing.example.com' },
  { value: 'keyword', label: '违禁关键词', placeholder: '例如 博彩推广词' },
  { value: 'hash', label: '文件 SHA-256 哈希', placeholder: '64 位十六进制 SHA-256 摘要' },
  { value: 'ip', label: 'IP / CIDR', placeholder: '例如 203.0.113.10 或 203.0.113.0/24' },
  { value: 'email', label: '风险邮箱', placeholder: '例如 abuse@example.com' },
  { value: 'phone', label: '风险手机号', placeholder: '例如 13800138000' }
];

const BLACKLIST_KIND_MAP: Record<BlacklistKind, string> = {
  domain: '域名',
  keyword: '关键词',
  hash: '文件哈希',
  ip: 'IP / 网段',
  email: '邮箱',
  phone: '手机号'
};

const SEVERITY_META: Record<
  'low' | 'medium' | 'high' | 'critical',
  { label: string; pill: string }
> = {
  low: { label: '低危', pill: 'is-low' },
  medium: { label: '中危', pill: 'is-med' },
  high: { label: '高危', pill: 'is-high' },
  critical: { label: '极危', pill: 'is-critical' }
};

const BAN_SUBJECT_LABELS: Record<string, string> = {
  ip: 'IP 地址',
  user: '用户账号',
  email: '邮箱',
  device: '设备指纹',
  phone: '手机号'
};

const BAN_SOURCE_META: Record<string, { label: string; badge: string }> = {
  manual: { label: '人工封禁', badge: 'is-indigo' },
  auto_ratelimit: { label: '限流自动锁', badge: 'is-amber' },
  auto_risk: { label: '风控自动拦截', badge: 'is-red' }
};

const VALID_KINDS = new Set<string>(['domain', 'keyword', 'hash', 'ip', 'email', 'phone']);
const VALID_SEVERITIES = new Set<string>(['low', 'medium', 'high', 'critical']);

// ==================== Inline 1.75px Stroke SVG Icons ====================

function SvgIcon({
  name,
  size = 14,
  className
}: {
  name:
    | 'refresh'
    | 'search'
    | 'edit'
    | 'plus'
    | 'upload'
    | 'trash'
    | 'close'
    | 'alert'
    | 'shield'
    | 'lock'
    | 'unlock'
    | 'sliders'
    | 'ban'
    | 'check';
  size?: number;
  className?: string;
}) {
  const paths: Record<string, React.ReactNode> = {
    refresh: (
      <>
        <path d="M20 12a8 8 0 1 1-2.6-5.9" />
        <path d="M20 4v5h-5" />
      </>
    ),
    search: (
      <>
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </>
    ),
    edit: (
      <>
        <path d="M4 20h4.5L19.2 9.3a2 2 0 0 0 0-2.8l-1.7-1.7a2 2 0 0 0-2.8 0L4 15.5V20z" />
        <path d="m13.5 6.5 4 4" />
      </>
    ),
    plus: (
      <>
        <path d="M12 5v14" />
        <path d="M5 12h14" />
      </>
    ),
    upload: (
      <>
        <path d="M12 16V4" />
        <path d="M7 9l5-5 5 5" />
        <path d="M4 20h16" />
      </>
    ),
    trash: (
      <>
        <path d="M4 7h16" />
        <path d="M9 7V4h6v3" />
        <path d="M6.5 7l1 13h9l1-13" />
        <path d="M10 11v5" />
        <path d="M14 11v5" />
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
    shield: <path d="M12 3l7 3v5.5c0 4.4-2.9 7.4-7 9.5-4.1-2.1-7-5.1-7-9.5V6l7-3z" />,
    lock: (
      <>
        <rect x="5" y="11" width="14" height="9" rx="2" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      </>
    ),
    unlock: (
      <>
        <rect x="5" y="11" width="14" height="9" rx="2" />
        <path d="M8 11V8a4 4 0 0 1 7.6-1.6" />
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
    ban: (
      <>
        <circle cx="12" cy="12" r="8.5" />
        <path d="m6 6 12 12" />
      </>
    ),
    check: <path d="M5 12.5 9.8 17.2 19 8" />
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

function normalizePaginated<T>(
  input: PaginatedResult<T> | T[] | null | undefined,
  page: number,
  pageSize: number
): { items: T[]; total: number; page: number; pageSize: number } {
  if (!input) return { items: [], total: 0, page, pageSize };
  if (Array.isArray(input)) {
    return { items: input, total: input.length, page: 1, pageSize: Math.max(pageSize, input.length || 1) };
  }
  const items = Array.isArray(input.items) ? input.items : [];
  return {
    items,
    total: typeof input.total === 'number' ? input.total : items.length,
    page: typeof input.page === 'number' ? input.page : page,
    pageSize: typeof input.pageSize === 'number' ? input.pageSize : pageSize
  };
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

function toDatetimeLocalValue(v: string | number | null | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  const d = typeof v === 'number' ? new Date(v < 1e12 ? v * 1000 : v) : new Date(v);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

interface ParsedCsvLine {
  lineNo: number;
  valid: boolean;
  error?: string;
  item?: AddBlacklistPayload;
  raw: string;
}

function parseBlacklistCsv(rawText: string): ParsedCsvLine[] {
  const lines = rawText.split(/\r?\n/);
  const result: ParsedCsvLine[] = [];

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Skip standard CSV header row
    if (
      lineNo === 1 &&
      /^kind\s*,\s*value/i.test(trimmed)
    ) {
      continue;
    }

    const parts = trimmed.split(',').map((s) => s.trim().replace(/^"(.*)"$/, '$1'));
    const [kindRaw, valueRaw, sevRaw, ...noteParts] = parts;
    const kind = (kindRaw || '').toLowerCase();
    const value = (valueRaw || '').trim();
    const sev = (sevRaw || 'medium').toLowerCase();
    const note = noteParts.join(',').trim();

    if (!VALID_KINDS.has(kind)) {
      result.push({
        lineNo,
        valid: false,
        error: `无效类型 "${kindRaw || ''}"（需为 domain / keyword / hash / ip / email / phone）`,
        raw: trimmed
      });
      continue;
    }
    if (!value) {
      result.push({
        lineNo,
        valid: false,
        error: '规则值不能为空',
        raw: trimmed
      });
      continue;
    }
    if (!VALID_SEVERITIES.has(sev)) {
      result.push({
        lineNo,
        valid: false,
        error: `无效严重度 "${sevRaw}"（需为 low / medium / high / critical）`,
        raw: trimmed
      });
      continue;
    }

    result.push({
      lineNo,
      valid: true,
      raw: trimmed,
      item: {
        kind: kind as BlacklistKind,
        value,
        severity: sev as 'low' | 'medium' | 'high' | 'critical',
        ...(note ? { note } : {})
      }
    });
  }

  return result;
}

// ==================== Main Component ====================

export function RiskPage({ admin, onToast }: AdminPageProps) {
  const canOverrideRateLimit = hasAdminPermission(admin, 'ratelimit:override');
  const canEditBlacklist = hasAdminPermission(admin, 'risk:blacklist_edit');
  const canAccessPage = canOverrideRateLimit || canEditBlacklist;

  const [activeTab, setActiveTab] = useState<RiskTab>(() =>
    canOverrideRateLimit ? 'ratelimits' : 'blacklists'
  );

  // ---- Tab 1: Rate Limits ----
  const [rules, setRules] = useState<RateLimitRule[]>([]);
  const [rulesLoading, setRulesLoading] = useState(false);
  const [rulesError, setRulesError] = useState('');
  const [ruleSearch, setRuleSearch] = useState('');

  const [editingRule, setEditingRule] = useState<RateLimitRule | null>(null);
  const [ruleForm, setRuleForm] = useState({
    windowSec: '',
    limit: '',
    lockSec: '',
    enabled: true,
    overrideUntil: '',
    reason: ''
  });
  const [ruleSaving, setRuleSaving] = useState(false);
  const [ruleFormError, setRuleFormError] = useState('');

  // ---- Tab 2: Blacklists ----
  const [blItems, setBlItems] = useState<BlacklistItem[]>([]);
  const [blTotal, setBlTotal] = useState(0);
  const [blPage, setBlPage] = useState(1);
  const [blPageSize] = useState(20);
  const [blKind, setBlKind] = useState<BlacklistKind | ''>('');
  const [blSearchInput, setBlSearchInput] = useState('');
  const [blQuery, setBlQuery] = useState('');
  const [blLoading, setBlLoading] = useState(false);
  const [blError, setBlError] = useState('');

  const [addBlOpen, setAddBlOpen] = useState(false);
  const [addBlForm, setAddBlForm] = useState<{
    kind: BlacklistKind;
    value: string;
    severity: 'low' | 'medium' | 'high' | 'critical';
    scope: string;
    note: string;
    expiresAt: string;
  }>({
    kind: 'domain',
    value: '',
    severity: 'high',
    scope: '',
    note: '',
    expiresAt: ''
  });
  const [addBlSaving, setAddBlSaving] = useState(false);
  const [addBlError, setAddBlError] = useState('');

  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importSaving, setImportSaving] = useState(false);
  const [importResult, setImportResult] = useState<{
    inserted: number;
    skipped: number;
    conflicts?: string[];
  } | null>(null);

  const [deleteTarget, setDeleteTarget] = useState<BlacklistItem | null>(null);
  const [deletingBl, setDeletingBl] = useState(false);

  // ---- Tab 3: Active Bans ----
  const [bans, setBans] = useState<RiskBanRecord[]>([]);
  const [bansLoading, setBansLoading] = useState(false);
  const [bansError, setBansError] = useState('');
  const [banSearch, setBanSearch] = useState('');
  const [banSubjectFilter, setBanSubjectFilter] = useState<string>('all');
  const [banSourceFilter, setBanSourceFilter] = useState<string>('all');
  const [banActiveOnly, setBanActiveOnly] = useState(true);

  const [revokeTarget, setRevokeTarget] = useState<RiskBanRecord | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [revoking, setRevoking] = useState(false);

  // ==================== Loaders ====================

  const loadRateLimits = useCallback(async () => {
    setRulesLoading(true);
    setRulesError('');
    try {
      const res = await adminApi.listRateLimits();
      setRules(toList<RateLimitRule>(res));
    } catch (err) {
      setRulesError(getErrMsg(err, '加载限流规则矩阵失败'));
    } finally {
      setRulesLoading(false);
    }
  }, []);

  const loadBlacklists = useCallback(
    async (page = blPage, kind = blKind, q = blQuery) => {
      setBlLoading(true);
      setBlError('');
      try {
        const res = await adminApi.listBlacklists({
          page,
          pageSize: blPageSize,
          ...(kind ? { kind } : {}),
          ...(q ? { q } : {})
        });
        const norm = normalizePaginated<BlacklistItem>(res, page, blPageSize);
        setBlItems(norm.items);
        setBlTotal(norm.total);
      } catch (err) {
        setBlError(getErrMsg(err, '加载多维黑名单失败'));
      } finally {
        setBlLoading(false);
      }
    },
    [blPage, blPageSize, blKind, blQuery]
  );

  const loadBans = useCallback(async () => {
    setBansLoading(true);
    setBansError('');
    try {
      const res = await adminApi.listBans();
      setBans(toList<RiskBanRecord>(res));
    } catch (err) {
      setBansError(getErrMsg(err, '加载活跃封禁与风控锁列表失败'));
    } finally {
      setBansLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!canAccessPage) return;
    if (activeTab === 'ratelimits') {
      void loadRateLimits();
    } else if (activeTab === 'blacklists') {
      void loadBlacklists(blPage, blKind, blQuery);
    } else if (activeTab === 'bans') {
      void loadBans();
    }
  }, [canAccessPage, activeTab, blPage, blKind, blQuery, loadRateLimits, loadBlacklists, loadBans]);

  // ==================== Rate Limit Handlers ====================

  const filteredRules = useMemo(() => {
    const q = ruleSearch.trim().toLowerCase();
    if (!q) return rules;
    return rules.filter((r) =>
      [r.id, r.endpoint, r.dimension, r.description || ''].join(' ').toLowerCase().includes(q)
    );
  }, [rules, ruleSearch]);

  function openRuleModal(rule: RateLimitRule) {
    setEditingRule(rule);
    setRuleForm({
      windowSec: String(rule.windowSec),
      limit: String(rule.limit),
      lockSec: rule.lockSec !== undefined && rule.lockSec !== null ? String(rule.lockSec) : '',
      enabled: rule.enabled,
      overrideUntil: toDatetimeLocalValue(rule.overrideUntil),
      reason: ''
    });
    setRuleFormError('');
  }

  const ruleAmplificationWarning = useMemo(() => {
    if (!editingRule) return null;
    const nextLimit = Number(ruleForm.limit);
    const nextWindow = Number(ruleForm.windowSec);
    const warnings: string[] = [];

    if (!ruleForm.enabled) {
      warnings.push('已关闭此接口限流开关，将完全暴露于高频刷量与暴力尝试攻击面。');
    }
    if (
      editingRule.defaultLimit &&
      Number.isFinite(nextLimit) &&
      nextLimit > editingRule.defaultLimit * 2
    ) {
      const ratio = (nextLimit / editingRule.defaultLimit).toFixed(1);
      warnings.push(
        `新阈值（${nextLimit}）已超过默认值（${editingRule.defaultLimit}）的 2 倍（当前 ${ratio}x），将显著放大接口爆破、成本消耗与刷量攻击面！`
      );
    }
    if (
      editingRule.defaultWindowSec &&
      Number.isFinite(nextWindow) &&
      nextWindow > 0 &&
      nextWindow < editingRule.defaultWindowSec / 2
    ) {
      warnings.push(
        `统计窗口（${nextWindow} 秒）低于默认窗口（${editingRule.defaultWindowSec} 秒）的一半，单位时间放行速率显著提高。`
      );
    }

    return warnings.length > 0 ? warnings : null;
  }, [editingRule, ruleForm]);

  async function handleSaveRule(e: React.FormEvent) {
    e.preventDefault();
    if (!editingRule || !canOverrideRateLimit || ruleSaving) return;
    setRuleFormError('');

    const windowSec = Number(ruleForm.windowSec);
    const limit = Number(ruleForm.limit);
    const lockSecStr = ruleForm.lockSec.trim();
    const lockSec = lockSecStr === '' ? undefined : Number(lockSecStr);
    const reason = ruleForm.reason.trim();

    if (!Number.isFinite(windowSec) || windowSec < 1) {
      setRuleFormError('时间窗口必须是不少于 1 秒的整数');
      return;
    }
    if (!Number.isFinite(limit) || limit < 1) {
      setRuleFormError('窗口阈值必须是不少于 1 的整数');
      return;
    }
    if (lockSec !== undefined && (!Number.isFinite(lockSec) || lockSec < 0)) {
      setRuleFormError('锁定时长必须是非负整数');
      return;
    }
    if (reason.length < 4) {
      setRuleFormError('请填写清晰的调整原因（至少 4 个字）');
      return;
    }

    setRuleSaving(true);
    try {
      await adminApi.updateRateLimit(editingRule.id, {
        windowSec: Math.round(windowSec),
        limit: Math.round(limit),
        ...(lockSec !== undefined ? { lockSec: Math.round(lockSec) } : {}),
        enabled: ruleForm.enabled,
        overrideUntil: ruleForm.overrideUntil
          ? new Date(ruleForm.overrideUntil).toISOString()
          : null,
        reason
      });
      onToast(`限流规则 ${editingRule.id} 已更新`, 'success');
      setEditingRule(null);
      await loadRateLimits();
    } catch (err) {
      setRuleFormError(getErrMsg(err, '更新限流规则失败'));
    } finally {
      setRuleSaving(false);
    }
  }

  // ==================== Blacklist Handlers ====================

  const parsedImport = useMemo(() => parseBlacklistCsv(importText), [importText]);
  const validImportItems = useMemo(
    () => parsedImport.filter((r) => r.valid && r.item).map((r) => r.item as AddBlacklistPayload),
    [parsedImport]
  );
  const invalidImportRows = useMemo(
    () => parsedImport.filter((r) => !r.valid),
    [parsedImport]
  );

  async function handleAddBlacklist(e: React.FormEvent) {
    e.preventDefault();
    if (!canEditBlacklist || addBlSaving) return;
    setAddBlError('');
    const val = addBlForm.value.trim();
    if (!val) {
      setAddBlError('请输入黑名单匹配值');
      return;
    }

    setAddBlSaving(true);
    try {
      await adminApi.addBlacklist({
        kind: addBlForm.kind,
        value: val,
        severity: addBlForm.severity,
        ...(addBlForm.scope.trim() ? { scope: addBlForm.scope.trim() } : {}),
        ...(addBlForm.note.trim() ? { note: addBlForm.note.trim() } : {}),
        expiresAt: addBlForm.expiresAt ? new Date(addBlForm.expiresAt).toISOString() : null
      });
      onToast('已新增黑名单规则', 'success');
      setAddBlOpen(false);
      setAddBlForm({
        kind: addBlForm.kind,
        value: '',
        severity: 'high',
        scope: '',
        note: '',
        expiresAt: ''
      });
      setBlPage(1);
      await loadBlacklists(1, blKind, blQuery);
    } catch (err) {
      setAddBlError(getErrMsg(err, '新增黑名单失败'));
    } finally {
      setAddBlSaving(false);
    }
  }

  async function handleConfirmDeleteBlacklist() {
    if (!deleteTarget || !canEditBlacklist || deletingBl) return;
    setDeletingBl(true);
    try {
      await adminApi.deleteBlacklist(deleteTarget.id);
      onToast(`已移除黑名单项：${deleteTarget.value}`, 'success');
      setDeleteTarget(null);
      await loadBlacklists(blPage, blKind, blQuery);
    } catch (err) {
      onToast(getErrMsg(err, '移除黑名单项失败'), 'error');
    } finally {
      setDeletingBl(false);
    }
  }

  async function handleBatchImport() {
    if (!canEditBlacklist || importSaving || validImportItems.length === 0) return;
    setImportSaving(true);
    setImportResult(null);
    try {
      const res = await adminApi.importBlacklists(validImportItems);
      setImportResult({
        inserted: res.inserted ?? 0,
        skipped: res.skipped ?? 0,
        conflicts: res.conflicts
      });
      onToast(
        `批量导入完成：成功新增 ${res.inserted ?? 0} 条，跳过 ${res.skipped ?? 0} 条`,
        'success'
      );
      setBlPage(1);
      await loadBlacklists(1, blKind, blQuery);
    } catch (err) {
      onToast(getErrMsg(err, '批量导入黑名单失败'), 'error');
    } finally {
      setImportSaving(false);
    }
  }

  // ==================== Ban Handlers ====================

  const filteredBans = useMemo(() => {
    const q = banSearch.trim().toLowerCase();
    return bans.filter((b) => {
      if (banActiveOnly && !b.active) return false;
      if (banSubjectFilter !== 'all' && b.subjectType !== banSubjectFilter) return false;
      if (banSourceFilter !== 'all' && (b.source || 'manual') !== banSourceFilter) return false;
      if (q) {
        const hay = [b.subjectValue, b.reason, b.bannedBy || '', b.id].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [bans, banActiveOnly, banSubjectFilter, banSourceFilter, banSearch]);

  async function handleConfirmRevokeBan(e: React.FormEvent) {
    e.preventDefault();
    if (!revokeTarget || revoking) return;
    const reason = revokeReason.trim();
    if (reason.length < 4) {
      onToast('请填写解封原因（不少于 4 个字）', 'error');
      return;
    }
    setRevoking(true);
    try {
      await adminApi.revokeBan(revokeTarget.id, reason);
      onToast(`已撤销封禁：${revokeTarget.subjectValue}`, 'success');
      setRevokeTarget(null);
      setRevokeReason('');
      await loadBans();
    } catch (err) {
      onToast(getErrMsg(err, '撤销封禁失败'), 'error');
    } finally {
      setRevoking(false);
    }
  }

  if (!canAccessPage) {
    return (
      <div className="adm-page">
        <div className="adm-empty-state">
          <SvgIcon name="lock" size={22} />
          <div>当前管理员角色无权访问风控限流与黑名单模块。</div>
        </div>
      </div>
    );
  }

  const blTotalPages = Math.max(1, Math.ceil(blTotal / blPageSize));
  const activeBansCount = bans.filter((b) => b.active).length;

  return (
    <div className="adm-page">
      {/* Header */}
      <div className="adm-page-head">
        <div>
          <h1 className="adm-page-title">风控限流与黑名单</h1>
          <p className="adm-page-sub">
            动态调控接口限流阈值、维护多维黑名单库，并管理自动/人工风控封禁锁
          </p>
        </div>

        <div className="adm-page-actions">
          <button
            type="button"
            className="adm-btn adm-btn-sm"
            disabled={rulesLoading || blLoading || bansLoading}
            onClick={() => {
              if (activeTab === 'ratelimits') void loadRateLimits();
              else if (activeTab === 'blacklists') void loadBlacklists(blPage, blKind, blQuery);
              else void loadBans();
            }}
          >
            <SvgIcon
              name="refresh"
              size={13}
              className={rulesLoading || blLoading || bansLoading ? 'adm-spin' : undefined}
            />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* 3 Sub-Tabs */}
      <div className="adm-toolbar" style={{ padding: '10px 14px' }}>
        <div className="adm-tabs" role="tablist" aria-label="风控模块切换">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ratelimits'}
            className={`adm-tab${activeTab === 'ratelimits' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('ratelimits')}
          >
            <SvgIcon name="sliders" size={13} />
            <span>动态限流矩阵</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'blacklists'}
            className={`adm-tab${activeTab === 'blacklists' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('blacklists')}
          >
            <SvgIcon name="shield" size={13} />
            <span>多维黑名单</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'bans'}
            className={`adm-tab${activeTab === 'bans' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('bans')}
          >
            <SvgIcon name="ban" size={13} />
            <span>活跃封禁与风控锁</span>
            {activeBansCount > 0 && (
              <span className="adm-badge is-amber" style={{ height: 18, padding: '0 6px', fontSize: 10 }}>
                {activeBansCount}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* ==================== TAB 1: DYNAMIC RATE LIMIT MATRIX ==================== */}
      {activeTab === 'ratelimits' && (
        <>
          <div className="adm-filter-bar">
            <div className="adm-filter-group">
              <div className="adm-input-with-icon" style={{ minWidth: 240, maxWidth: 380, flex: '1 1 260px' }}>
                <span className="adm-input-prefix-icon">
                  <SvgIcon name="search" size={14} />
                </span>
                <input
                  type="text"
                  className="adm-input"
                  style={{ height: 34 }}
                  placeholder="检索端点路径、规则 ID 或限流维度..."
                  value={ruleSearch}
                  onChange={(e) => setRuleSearch(e.target.value)}
                />
              </div>
              <span className="adm-hint">共 {filteredRules.length} 条限流规则</span>
            </div>
          </div>

          {rulesLoading ? (
            <div className="adm-loading-state">
              <div className="adm-spinner" />
              <div>正在加载动态限流规则矩阵...</div>
            </div>
          ) : rulesError ? (
            <div className="adm-empty-state" role="alert">
              <SvgIcon name="alert" size={22} />
              <div>{rulesError}</div>
              <button type="button" className="adm-btn adm-btn-sm" onClick={() => void loadRateLimits()}>
                重试
              </button>
            </div>
          ) : (
            <div className="adm-card">
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>规则 / 端点</th>
                      <th>维度</th>
                      <th>窗口与阈值</th>
                      <th>锁定时长</th>
                      <th>24h 命中 / 拦截</th>
                      <th>状态</th>
                      <th style={{ textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredRules.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="adm-table-empty">
                          暂无匹配的限流规则
                        </td>
                      </tr>
                    ) : (
                      filteredRules.map((rule) => {
                        const amplified =
                          Boolean(rule.defaultLimit && rule.limit > rule.defaultLimit * 2) ||
                          !rule.enabled;
                        return (
                          <tr key={rule.id}>
                            <td>
                              <div className="adm-mono" style={{ fontWeight: 650, fontSize: 12.5 }}>
                                {rule.endpoint}
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2, flexWrap: 'wrap' }}>
                                <span className="adm-hint adm-mono">{rule.id}</span>
                                {rule.description && (
                                  <span className="adm-hint">· {rule.description}</span>
                                )}
                              </div>
                            </td>
                            <td>
                              <span className="adm-badge is-slate adm-mono">{rule.dimension}</span>
                            </td>
                            <td>
                              <div className="adm-mono" style={{ fontWeight: 650 }}>
                                {rule.limit} 次 / {rule.windowSec}s
                              </div>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2, flexWrap: 'wrap' }}>
                                {rule.defaultLimit !== undefined && (
                                  <span className="adm-hint adm-mono">
                                    默认 {rule.defaultLimit} 次 / {rule.defaultWindowSec ?? rule.windowSec}s
                                  </span>
                                )}
                                {amplified && (
                                  <span className="adm-badge is-red" style={{ height: 18, fontSize: 10 }}>
                                    攻击面放大
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="adm-mono">
                              {rule.lockSec ? `${rule.lockSec}s` : '-'}
                            </td>
                            <td className="adm-mono">
                              <span>{(rule.hitCount24h ?? 0).toLocaleString('zh-CN')}</span>
                              <span style={{ color: '#94A3B8', margin: '0 4px' }}>/</span>
                              <span style={{ color: (rule.blockedCount24h ?? 0) > 0 ? '#DC2626' : '#64748B', fontWeight: 600 }}>
                                {(rule.blockedCount24h ?? 0).toLocaleString('zh-CN')}
                              </span>
                            </td>
                            <td>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 3, alignItems: 'flex-start' }}>
                                <span className={`adm-badge ${rule.enabled ? 'is-emerald' : 'is-red'}`}>
                                  {rule.enabled ? '已启用' : '已停用'}
                                </span>
                                {rule.overrideUntil && (
                                  <span className="adm-hint adm-mono" title="临时覆盖截止时间">
                                    至 {formatDateTime(rule.overrideUntil)}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              <div className="adm-table-actions">
                                <button
                                  type="button"
                                  className="adm-btn adm-btn-xs"
                                  disabled={!canOverrideRateLimit}
                                  title={canOverrideRateLimit ? '编辑限流阈值' : '无 ratelimit:override 权限'}
                                  onClick={() => openRuleModal(rule)}
                                >
                                  <SvgIcon name="edit" size={12} />
                                  <span>调整</span>
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* ==================== TAB 2: MULTI-DIMENSIONAL BLACKLISTS ==================== */}
      {activeTab === 'blacklists' && (
        <>
          <div className="adm-filter-bar">
            <div className="adm-filter-group">
              <div className="adm-tabs" role="group" aria-label="黑名单类型筛选">
                <button
                  type="button"
                  className={`adm-tab${blKind === '' ? ' is-active' : ''}`}
                  onClick={() => {
                    setBlKind('');
                    setBlPage(1);
                  }}
                >
                  全部
                </button>
                {BLACKLIST_KINDS.map((k) => (
                  <button
                    key={k.value}
                    type="button"
                    className={`adm-tab${blKind === k.value ? ' is-active' : ''}`}
                    onClick={() => {
                      setBlKind(k.value);
                      setBlPage(1);
                    }}
                  >
                    {BLACKLIST_KIND_MAP[k.value]}
                  </button>
                ))}
              </div>

              <form
                style={{ display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 220px', maxWidth: 340 }}
                onSubmit={(e) => {
                  e.preventDefault();
                  setBlPage(1);
                  setBlQuery(blSearchInput.trim());
                }}
              >
                <input
                  type="text"
                  className="adm-input"
                  style={{ height: 34 }}
                  placeholder="检索黑名单值或备注..."
                  value={blSearchInput}
                  onChange={(e) => setBlSearchInput(e.target.value)}
                />
                <button type="submit" className="adm-btn adm-btn-sm">
                  查询
                </button>
              </form>
            </div>

            {canEditBlacklist && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button
                  type="button"
                  className="adm-btn adm-btn-sm"
                  onClick={() => {
                    setImportText('');
                    setImportResult(null);
                    setImportOpen(true);
                  }}
                >
                  <SvgIcon name="upload" size={13} />
                  <span>批量导入 CSV</span>
                </button>
                <button
                  type="button"
                  className="adm-btn adm-btn-sm adm-btn-primary"
                  onClick={() => {
                    setAddBlError('');
                    setAddBlOpen(true);
                  }}
                >
                  <SvgIcon name="plus" size={13} />
                  <span>新增黑名单</span>
                </button>
              </div>
            )}
          </div>

          {blLoading ? (
            <div className="adm-loading-state">
              <div className="adm-spinner" />
              <div>正在加载多维黑名单库...</div>
            </div>
          ) : blError ? (
            <div className="adm-empty-state" role="alert">
              <SvgIcon name="alert" size={22} />
              <div>{blError}</div>
              <button
                type="button"
                className="adm-btn adm-btn-sm"
                onClick={() => void loadBlacklists(blPage, blKind, blQuery)}
              >
                重试
              </button>
            </div>
          ) : (
            <div className="adm-card">
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>类型</th>
                      <th>规则值</th>
                      <th>严重度</th>
                      <th>备注与作用域</th>
                      <th>过期时间</th>
                      <th>创建人 / 时间</th>
                      <th style={{ textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {blItems.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="adm-table-empty">
                          暂无黑名单条目
                        </td>
                      </tr>
                    ) : (
                      blItems.map((item) => {
                        const sev = SEVERITY_META[item.severity] || SEVERITY_META.medium;
                        return (
                          <tr key={item.id}>
                            <td>
                              <span className="adm-badge is-slate">
                                {BLACKLIST_KIND_MAP[item.kind] || item.kind}
                              </span>
                            </td>
                            <td>
                              <span
                                className="adm-mono"
                                style={{ fontWeight: 650, wordBreak: 'break-all', fontSize: 12.5 }}
                              >
                                {item.value}
                              </span>
                            </td>
                            <td>
                              <span className={`adm-risk-pill ${sev.pill}`}>{sev.label}</span>
                            </td>
                            <td>
                              <div style={{ fontSize: 12.5, color: '#334155' }}>
                                {item.note || '-'}
                              </div>
                              {item.scope && (
                                <div className="adm-hint adm-mono">作用域：{item.scope}</div>
                              )}
                            </td>
                            <td className="adm-mono" style={{ fontSize: 12 }}>
                              {item.expiresAt ? formatDateTime(item.expiresAt) : '永久生效'}
                            </td>
                            <td>
                              <div style={{ fontSize: 12 }}>{item.createdBy || '系统'}</div>
                              <div className="adm-hint adm-mono">{formatDateTime(item.createdAt)}</div>
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              <div className="adm-table-actions">
                                <button
                                  type="button"
                                  className="adm-btn adm-btn-xs adm-btn-danger"
                                  disabled={!canEditBlacklist}
                                  onClick={() => setDeleteTarget(item)}
                                >
                                  <SvgIcon name="trash" size={12} />
                                  <span>移除</span>
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {/* Pagination */}
              <div className="adm-pagination">
                <span>
                  共 {blTotal} 条 · 第 {blPage} / {blTotalPages} 页
                </span>
                <div className="adm-pagination-btns">
                  <button
                    type="button"
                    className="adm-btn adm-btn-xs"
                    disabled={blPage <= 1 || blLoading}
                    onClick={() => setBlPage((p) => Math.max(1, p - 1))}
                  >
                    上一页
                  </button>
                  <button
                    type="button"
                    className="adm-btn adm-btn-xs"
                    disabled={blPage >= blTotalPages || blLoading}
                    onClick={() => setBlPage((p) => Math.min(blTotalPages, p + 1))}
                  >
                    下一页
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* ==================== TAB 3: ACTIVE BANS & RISK LOCKS ==================== */}
      {activeTab === 'bans' && (
        <>
          <div className="adm-filter-bar">
            <div className="adm-filter-group">
              <div className="adm-input-with-icon" style={{ minWidth: 220, maxWidth: 320, flex: '1 1 220px' }}>
                <span className="adm-input-prefix-icon">
                  <SvgIcon name="search" size={14} />
                </span>
                <input
                  type="text"
                  className="adm-input"
                  style={{ height: 34 }}
                  placeholder="检索封禁主体值、原因或操作人..."
                  value={banSearch}
                  onChange={(e) => setBanSearch(e.target.value)}
                />
              </div>

              <select
                className="adm-select"
                style={{ width: 136, height: 34 }}
                value={banSubjectFilter}
                onChange={(e) => setBanSubjectFilter(e.target.value)}
              >
                <option value="all">全部主体类型</option>
                <option value="ip">IP 地址</option>
                <option value="user">用户账号</option>
                <option value="email">邮箱</option>
                <option value="phone">手机号</option>
                <option value="device">设备指纹</option>
              </select>

              <select
                className="adm-select"
                style={{ width: 146, height: 34 }}
                value={banSourceFilter}
                onChange={(e) => setBanSourceFilter(e.target.value)}
              >
                <option value="all">全部封禁来源</option>
                <option value="manual">人工封禁</option>
                <option value="auto_ratelimit">限流自动锁</option>
                <option value="auto_risk">风控自动拦截</option>
              </select>

              <label className="adm-checkbox-row" style={{ marginLeft: 4 }}>
                <input
                  type="checkbox"
                  checked={banActiveOnly}
                  onChange={(e) => setBanActiveOnly(e.target.checked)}
                />
                <span>仅看生效中</span>
              </label>
            </div>
          </div>

          {bansLoading ? (
            <div className="adm-loading-state">
              <div className="adm-spinner" />
              <div>正在加载活跃封禁与风控锁...</div>
            </div>
          ) : bansError ? (
            <div className="adm-empty-state" role="alert">
              <SvgIcon name="alert" size={22} />
              <div>{bansError}</div>
              <button type="button" className="adm-btn adm-btn-sm" onClick={() => void loadBans()}>
                重试
              </button>
            </div>
          ) : (
            <div className="adm-card">
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>主体类型</th>
                      <th>主体标识</th>
                      <th>触发来源</th>
                      <th>封禁原因</th>
                      <th>过期时间</th>
                      <th>状态</th>
                      <th style={{ textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredBans.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="adm-table-empty">
                          当前筛选条件下暂无封禁或风控锁记录
                        </td>
                      </tr>
                    ) : (
                      filteredBans.map((ban) => {
                        const src = BAN_SOURCE_META[ban.source || 'manual'] || BAN_SOURCE_META.manual;
                        return (
                          <tr key={ban.id}>
                            <td>
                              <span className="adm-badge is-slate">
                                {BAN_SUBJECT_LABELS[ban.subjectType] || ban.subjectType}
                              </span>
                            </td>
                            <td>
                              <div className="adm-mono" style={{ fontWeight: 650, fontSize: 12.5 }}>
                                {ban.subjectValue}
                              </div>
                              <div className="adm-hint adm-mono">
                                {formatDateTime(ban.createdAt)}
                                {ban.bannedBy ? ` · ${ban.bannedBy}` : ''}
                              </div>
                            </td>
                            <td>
                              <span className={`adm-badge ${src.badge}`}>{src.label}</span>
                            </td>
                            <td style={{ maxWidth: 280 }}>
                              <div style={{ fontSize: 12.5, color: '#334155', lineHeight: 1.45 }}>
                                {ban.reason || '-'}
                              </div>
                            </td>
                            <td className="adm-mono" style={{ fontSize: 12 }}>
                              {ban.expiresAt ? formatDateTime(ban.expiresAt) : '永久封禁'}
                            </td>
                            <td>
                              <span className={`adm-badge ${ban.active ? 'is-red' : 'is-slate'}`}>
                                {ban.active ? '拦截生效中' : '已解除/过期'}
                              </span>
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              <div className="adm-table-actions">
                                {ban.active && (
                                  <button
                                    type="button"
                                    className="adm-btn adm-btn-xs"
                                    disabled={!canEditBlacklist && !canOverrideRateLimit}
                                    onClick={() => {
                                      setRevokeTarget(ban);
                                      setRevokeReason('');
                                    }}
                                  >
                                    <SvgIcon name="unlock" size={12} />
                                    <span>解封 / 撤销</span>
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* ==================== Edit Rate Limit Modal ==================== */}
      {editingRule && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-rl-modal-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !ruleSaving) setEditingRule(null);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div>
                <h3 id="adm-rl-modal-title" className="adm-modal-title">
                  调整限流规则 · {editingRule.id}
                </h3>
                <div className="adm-hint adm-mono" style={{ marginTop: 2 }}>
                  {editingRule.endpoint}（维度：{editingRule.dimension}）
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={ruleSaving}
                onClick={() => setEditingRule(null)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>

            <form onSubmit={handleSaveRule}>
              <div className="adm-modal-body">
                {ruleAmplificationWarning && (
                  <div className="adm-stepup-impact" role="alert">
                    <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                      <SvgIcon name="alert" size={14} />
                      <span>攻击面放大警告</span>
                    </div>
                    <ul>
                      {ruleAmplificationWarning.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="adm-grid-2">
                  <div className="adm-field">
                    <label className="adm-label" htmlFor="rl-window">
                      <span>窗口时长（秒）</span>
                      {editingRule.defaultWindowSec !== undefined && (
                        <span className="adm-hint adm-mono">默认 {editingRule.defaultWindowSec}s</span>
                      )}
                    </label>
                    <input
                      id="rl-window"
                      type="number"
                      min={1}
                      className="adm-input adm-mono"
                      value={ruleForm.windowSec}
                      disabled={ruleSaving}
                      onChange={(e) => setRuleForm((p) => ({ ...p, windowSec: e.target.value }))}
                    />
                  </div>

                  <div className="adm-field">
                    <label className="adm-label" htmlFor="rl-limit">
                      <span>允许最大请求次数</span>
                      {editingRule.defaultLimit !== undefined && (
                        <span className="adm-hint adm-mono">默认 {editingRule.defaultLimit} 次</span>
                      )}
                    </label>
                    <input
                      id="rl-limit"
                      type="number"
                      min={1}
                      className="adm-input adm-mono"
                      value={ruleForm.limit}
                      disabled={ruleSaving}
                      onChange={(e) => setRuleForm((p) => ({ ...p, limit: e.target.value }))}
                    />
                  </div>
                </div>

                <div className="adm-grid-2">
                  <div className="adm-field">
                    <label className="adm-label" htmlFor="rl-lock">
                      <span>超限锁定时长（秒，可选）</span>
                    </label>
                    <input
                      id="rl-lock"
                      type="number"
                      min={0}
                      className="adm-input adm-mono"
                      placeholder="留空表示不额外锁定"
                      value={ruleForm.lockSec}
                      disabled={ruleSaving}
                      onChange={(e) => setRuleForm((p) => ({ ...p, lockSec: e.target.value }))}
                    />
                  </div>

                  <div className="adm-field">
                    <label className="adm-label" htmlFor="rl-until">
                      <span>临时覆盖截止时间（可选）</span>
                    </label>
                    <input
                      id="rl-until"
                      type="datetime-local"
                      className="adm-input adm-mono"
                      value={ruleForm.overrideUntil}
                      disabled={ruleSaving}
                      onChange={(e) => setRuleForm((p) => ({ ...p, overrideUntil: e.target.value }))}
                    />
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    padding: '10px 12px',
                    borderRadius: 11,
                    background: 'rgba(248, 250, 252, 0.85)',
                    border: '1px solid rgba(15, 23, 42, 0.07)'
                  }}
                >
                  <div>
                    <div style={{ fontSize: 12.5, fontWeight: 650 }}>启用限流保护</div>
                    <div className="adm-hint">关闭后该端点将不再触发此规则拦截</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={ruleForm.enabled}
                    className={`adm-switch${ruleForm.enabled ? ' is-on' : ''}`}
                    disabled={ruleSaving}
                    onClick={() => setRuleForm((p) => ({ ...p, enabled: !p.enabled }))}
                  >
                    <span />
                  </button>
                </div>

                <div className="adm-field">
                  <label className="adm-label" htmlFor="rl-reason">
                    <span>调整原因（必填，写入审计日志）</span>
                  </label>
                  <textarea
                    id="rl-reason"
                    className="adm-textarea"
                    rows={3}
                    placeholder="说明放宽或收紧该接口限流的业务背景与工单编号..."
                    value={ruleForm.reason}
                    disabled={ruleSaving}
                    onChange={(e) => setRuleForm((p) => ({ ...p, reason: e.target.value }))}
                  />
                </div>

                {ruleFormError && (
                  <div className="adm-err-text" role="alert">
                    {ruleFormError}
                  </div>
                )}
              </div>

              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={ruleSaving}
                  onClick={() => setEditingRule(null)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className={`adm-btn ${ruleAmplificationWarning ? 'adm-btn-danger' : 'adm-btn-primary'}`}
                  disabled={ruleSaving}
                >
                  <span>{ruleSaving ? '保存中...' : '确认更新限流规则'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==================== Add Single Blacklist Modal ==================== */}
      {addBlOpen && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-bl-add-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !addBlSaving) setAddBlOpen(false);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <h3 id="adm-bl-add-title" className="adm-modal-title">
                新增黑名单条目
              </h3>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={addBlSaving}
                onClick={() => setAddBlOpen(false)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>

            <form onSubmit={handleAddBlacklist}>
              <div className="adm-modal-body">
                <div className="adm-grid-2">
                  <div className="adm-field">
                    <label className="adm-label" htmlFor="bl-kind">
                      <span>规则类型</span>
                    </label>
                    <select
                      id="bl-kind"
                      className="adm-select"
                      value={addBlForm.kind}
                      disabled={addBlSaving}
                      onChange={(e) =>
                        setAddBlForm((p) => ({ ...p, kind: e.target.value as BlacklistKind }))
                      }
                    >
                      {BLACKLIST_KINDS.map((k) => (
                        <option key={k.value} value={k.value}>
                          {k.label} ({k.value})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="adm-field">
                    <label className="adm-label" htmlFor="bl-sev">
                      <span>风险等级</span>
                    </label>
                    <select
                      id="bl-sev"
                      className="adm-select"
                      value={addBlForm.severity}
                      disabled={addBlSaving}
                      onChange={(e) =>
                        setAddBlForm((p) => ({
                          ...p,
                          severity: e.target.value as 'low' | 'medium' | 'high' | 'critical'
                        }))
                      }
                    >
                      <option value="low">低危 (low)</option>
                      <option value="medium">中危 (medium)</option>
                      <option value="high">高危 (high)</option>
                      <option value="critical">极危 (critical)</option>
                    </select>
                  </div>
                </div>

                <div className="adm-field">
                  <label className="adm-label" htmlFor="bl-val">
                    <span>匹配值</span>
                  </label>
                  <input
                    id="bl-val"
                    type="text"
                    className="adm-input adm-mono"
                    placeholder={
                      BLACKLIST_KINDS.find((k) => k.value === addBlForm.kind)?.placeholder ||
                      '输入规则值'
                    }
                    value={addBlForm.value}
                    disabled={addBlSaving}
                    onChange={(e) => setAddBlForm((p) => ({ ...p, value: e.target.value }))}
                  />
                </div>

                <div className="adm-grid-2">
                  <div className="adm-field">
                    <label className="adm-label" htmlFor="bl-scope">
                      <span>作用域（可选）</span>
                    </label>
                    <input
                      id="bl-scope"
                      type="text"
                      className="adm-input"
                      placeholder="例如 global / upload / pin"
                      value={addBlForm.scope}
                      disabled={addBlSaving}
                      onChange={(e) => setAddBlForm((p) => ({ ...p, scope: e.target.value }))}
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label" htmlFor="bl-exp">
                      <span>自动过期时间（可选）</span>
                    </label>
                    <input
                      id="bl-exp"
                      type="datetime-local"
                      className="adm-input adm-mono"
                      value={addBlForm.expiresAt}
                      disabled={addBlSaving}
                      onChange={(e) => setAddBlForm((p) => ({ ...p, expiresAt: e.target.value }))}
                    />
                  </div>
                </div>

                <div className="adm-field">
                  <label className="adm-label" htmlFor="bl-note">
                    <span>备注说明</span>
                  </label>
                  <textarea
                    id="bl-note"
                    className="adm-textarea"
                    rows={2}
                    placeholder="来源案件、拦截场景或处置依据..."
                    value={addBlForm.note}
                    disabled={addBlSaving}
                    onChange={(e) => setAddBlForm((p) => ({ ...p, note: e.target.value }))}
                  />
                </div>

                {addBlError && (
                  <div className="adm-err-text" role="alert">
                    {addBlError}
                  </div>
                )}
              </div>

              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={addBlSaving}
                  onClick={() => setAddBlOpen(false)}
                >
                  取消
                </button>
                <button type="submit" className="adm-btn adm-btn-primary" disabled={addBlSaving}>
                  <span>{addBlSaving ? '提交中...' : '确认加入黑名单'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==================== CSV Batch Import Modal ==================== */}
      {importOpen && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-bl-import-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !importSaving) setImportOpen(false);
          }}
        >
          <div className="adm-modal is-lg" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div>
                <h3 id="adm-bl-import-title" className="adm-modal-title">
                  批量导入黑名单（CSV / 多行文本）
                </h3>
                <div className="adm-hint">
                  每行格式：<span className="adm-mono">kind,value,severity,note</span>（# 开头为注释，表头自动跳过）
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={importSaving}
                onClick={() => setImportOpen(false)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>

            <div className="adm-modal-body">
              <div className="adm-field">
                <label className="adm-label" htmlFor="bl-csv-input">
                  <span>粘贴 CSV 内容</span>
                  <span className="adm-hint adm-mono">
                    支持类型：domain / keyword / hash / ip / email / phone
                  </span>
                </label>
                <textarea
                  id="bl-csv-input"
                  className="adm-textarea adm-mono"
                  rows={6}
                  disabled={importSaving}
                  placeholder={
                    'kind,value,severity,note\ndomain,evil-phish.example,critical,仿冒钓鱼站点\nip,203.0.113.42,high,高频扫描来源\nkeyword,违禁外挂词,medium,批注防垃圾词库'
                  }
                  value={importText}
                  onChange={(e) => {
                    setImportText(e.target.value);
                    if (importResult) setImportResult(null);
                  }}
                />
              </div>

              {/* Parse Summary */}
              {parsedImport.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span className="adm-badge is-emerald">
                      合法待导入 {validImportItems.length} 条
                    </span>
                    {invalidImportRows.length > 0 && (
                      <span className="adm-badge is-red">
                        格式错误跳过 {invalidImportRows.length} 行
                      </span>
                    )}
                  </div>

                  {invalidImportRows.length > 0 && (
                    <div className="adm-stepup-impact" style={{ maxHeight: 120, overflowY: 'auto' }}>
                      <div style={{ fontWeight: 650 }}>以下行无法解析，导入时将忽略：</div>
                      <ul>
                        {invalidImportRows.slice(0, 10).map((errRow) => (
                          <li key={errRow.lineNo}>
                            第 {errRow.lineNo} 行：{errRow.error}
                          </li>
                        ))}
                        {invalidImportRows.length > 10 && (
                          <li>另有 {invalidImportRows.length - 10} 行格式错误</li>
                        )}
                      </ul>
                    </div>
                  )}

                  {validImportItems.length > 0 && (
                    <div className="adm-table-wrap" style={{ maxHeight: 210, overflowY: 'auto' }}>
                      <table className="adm-table">
                        <thead>
                          <tr>
                            <th>类型</th>
                            <th>规则值</th>
                            <th>严重度</th>
                            <th>备注</th>
                          </tr>
                        </thead>
                        <tbody>
                          {validImportItems.slice(0, 30).map((it, idx) => (
                            <tr key={`${it.kind}-${it.value}-${idx}`} style={{ height: 38 }}>
                              <td>
                                <span className="adm-badge is-slate">{it.kind}</span>
                              </td>
                              <td className="adm-mono" style={{ fontSize: 12 }}>
                                {it.value}
                              </td>
                              <td>
                                <span
                                  className={`adm-risk-pill ${
                                    SEVERITY_META[it.severity || 'medium'].pill
                                  }`}
                                >
                                  {SEVERITY_META[it.severity || 'medium'].label}
                                </span>
                              </td>
                              <td style={{ fontSize: 12, color: '#64748B' }}>{it.note || '-'}</td>
                            </tr>
                          ))}
                          {validImportItems.length > 30 && (
                            <tr>
                              <td colSpan={4} className="adm-hint" style={{ textAlign: 'center' }}>
                                仅预览前 30 条，共将提交 {validImportItems.length} 条
                              </td>
                            </tr>
                          )}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {/* Import Result */}
              {importResult && (
                <div
                  style={{
                    padding: '11px 14px',
                    borderRadius: 12,
                    background: 'rgba(16, 185, 129, 0.08)',
                    border: '1px solid rgba(16, 185, 129, 0.28)',
                    color: '#065F46',
                    fontSize: 12.5,
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 4
                  }}
                >
                  <div style={{ fontWeight: 700, display: 'flex', alignItems: 'center', gap: 6 }}>
                    <SvgIcon name="check" size={14} />
                    <span>
                      导入执行结果：新增 {importResult.inserted} 条，跳过/重复 {importResult.skipped} 条
                    </span>
                  </div>
                  {importResult.conflicts && importResult.conflicts.length > 0 && (
                    <div className="adm-mono" style={{ fontSize: 11.5 }}>
                      冲突项：{importResult.conflicts.slice(0, 8).join(', ')}
                      {importResult.conflicts.length > 8 ? ' ...' : ''}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                disabled={importSaving}
                onClick={() => setImportOpen(false)}
              >
                关闭
              </button>
              <button
                type="button"
                className="adm-btn adm-btn-primary"
                disabled={importSaving || validImportItems.length === 0}
                onClick={() => void handleBatchImport()}
              >
                <SvgIcon name="upload" size={13} />
                <span>
                  {importSaving ? '正在导入...' : `确认导入 ${validImportItems.length} 条`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== Delete Blacklist Confirmation Modal ==================== */}
      {deleteTarget && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !deletingBl) setDeleteTarget(null);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <h3 className="adm-modal-title">确认移除黑名单条目</h3>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={deletingBl}
                onClick={() => setDeleteTarget(null)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>
            <div className="adm-modal-body">
              <div className="adm-kv-list">
                <div className="adm-kv-row">
                  <span className="adm-kv-key">类型</span>
                  <span className="adm-kv-val">
                    {BLACKLIST_KIND_MAP[deleteTarget.kind] || deleteTarget.kind}
                  </span>
                </div>
                <div className="adm-kv-row">
                  <span className="adm-kv-key">规则值</span>
                  <span className="adm-kv-val adm-mono">{deleteTarget.value}</span>
                </div>
                {deleteTarget.note && (
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">备注</span>
                    <span className="adm-kv-val">{deleteTarget.note}</span>
                  </div>
                )}
              </div>
              <div className="adm-hint">
                移除后该匹配规则将立即失效，相关请求或上传不再被此条目拦截。
              </div>
            </div>
            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                disabled={deletingBl}
                onClick={() => setDeleteTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="adm-btn adm-btn-danger"
                disabled={deletingBl}
                onClick={() => void handleConfirmDeleteBlacklist()}
              >
                <SvgIcon name="trash" size={13} />
                <span>{deletingBl ? '移除中...' : '确认移除'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== Revoke Ban Modal ==================== */}
      {revokeTarget && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !revoking) setRevokeTarget(null);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <h3 className="adm-modal-title">解封 / 撤销风控锁</h3>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={revoking}
                onClick={() => setRevokeTarget(null)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>

            <form onSubmit={handleConfirmRevokeBan}>
              <div className="adm-modal-body">
                <div className="adm-kv-list">
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">主体类型</span>
                    <span className="adm-kv-val">
                      {BAN_SUBJECT_LABELS[revokeTarget.subjectType] || revokeTarget.subjectType}
                    </span>
                  </div>
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">主体标识</span>
                    <span className="adm-kv-val adm-mono">{revokeTarget.subjectValue}</span>
                  </div>
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">原封禁原因</span>
                    <span className="adm-kv-val">{revokeTarget.reason || '-'}</span>
                  </div>
                </div>

                <div className="adm-field">
                  <label className="adm-label" htmlFor="ban-revoke-reason">
                    <span>解封说明（必填，记入审计日志）</span>
                  </label>
                  <textarea
                    id="ban-revoke-reason"
                    className="adm-textarea"
                    rows={3}
                    placeholder="请填写核实结果或申诉通过理由（至少 4 个字）..."
                    value={revokeReason}
                    disabled={revoking}
                    onChange={(e) => setRevokeReason(e.target.value)}
                  />
                </div>
              </div>

              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={revoking}
                  onClick={() => setRevokeTarget(null)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="adm-btn adm-btn-primary"
                  disabled={revoking || revokeReason.trim().length < 4}
                >
                  <SvgIcon name="unlock" size={13} />
                  <span>{revoking ? '处理中...' : '确认解封'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default RiskPage;
