import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AdminPageProps } from '../AdminApp';
import {
  adminApi,
  AdminApiError,
  AdminPermission,
  AuditChainVerifyResult,
  AuditExportResult,
  AuditLogItem,
  AuditLogListParams,
  BackupItem,
  DualApprovalItem,
  hasAdminPermission,
  NoticePayload,
  OpsJobItem,
  PaginatedResult,
  StorageStats,
  SystemNotice
} from '../adminApi';

// ==================== Labels & Types ====================

type AuditOpsTab = 'audit' | 'ops' | 'notices' | 'approvals';

const AUDIT_RESULT_META: Record<string, { label: string; badge: string }> = {
  ok: { label: '成功', badge: 'is-emerald' },
  success: { label: '成功', badge: 'is-emerald' },
  denied: { label: '已拒绝', badge: 'is-amber' },
  error: { label: '异常', badge: 'is-red' }
};

const BACKUP_STATUS_META: Record<string, { label: string; badge: string }> = {
  ok: { label: '已完成', badge: 'is-emerald' },
  running: { label: '执行中', badge: 'is-indigo' },
  failed: { label: '失败', badge: 'is-red' }
};

const JOB_STATUS_META: Record<string, { label: string; badge: string }> = {
  idle: { label: '空闲待命', badge: 'is-slate' },
  running: { label: '运行中', badge: 'is-indigo' },
  ok: { label: '上次成功', badge: 'is-emerald' },
  failed: { label: '上次失败', badge: 'is-red' }
};

const NOTICE_LEVEL_META: Record<'info' | 'warn' | 'critical', { label: string; badge: string }> = {
  info: { label: '通知', badge: 'is-indigo' },
  warn: { label: '预警', badge: 'is-amber' },
  critical: { label: '紧急公告', badge: 'is-red' }
};

const APPROVAL_STATUS_META: Record<string, { label: string; badge: string }> = {
  pending: { label: '待复核', badge: 'is-amber' },
  approved: { label: '已批准执行', badge: 'is-emerald' },
  rejected: { label: '已驳回', badge: 'is-red' },
  expired: { label: '已过期', badge: 'is-slate' }
};

// ==================== Inline 1.75px Stroke SVG Icons ====================

function SvgIcon({
  name,
  size = 14,
  className
}: {
  name:
    | 'refresh'
    | 'shieldCheck'
    | 'download'
    | 'database'
    | 'megaphone'
    | 'users'
    | 'history'
    | 'close'
    | 'alert'
    | 'check'
    | 'copy'
    | 'play'
    | 'rotateCcw'
    | 'plus'
    | 'edit'
    | 'trash'
    | 'lock'
    | 'zap';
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
    shieldCheck: (
      <>
        <path d="M12 3l7 3v5.5c0 4.4-2.9 7.4-7 9.5-4.1-2.1-7-5.1-7-9.5V6l7-3z" />
        <path d="m9 12 2 2 4-4" />
      </>
    ),
    download: (
      <>
        <path d="M12 4v12" />
        <path d="M7 11l5 5 5-5" />
        <path d="M4 20h16" />
      </>
    ),
    database: (
      <>
        <ellipse cx="12" cy="5.5" rx="7.5" ry="2.5" />
        <path d="M4.5 5.5v13c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5v-13" />
        <path d="M4.5 12c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5" />
      </>
    ),
    megaphone: (
      <>
        <path d="M3 11v2a1 1 0 0 0 1 1h2.5l6.5 4V6L6.5 10H4a1 1 0 0 0-1 1z" />
        <path d="M16 9a4 4 0 0 1 0 6" />
        <path d="M18.8 6.8a7.5 7.5 0 0 1 0 10.4" />
      </>
    ),
    users: (
      <>
        <circle cx="9" cy="8" r="3" />
        <path d="M3.5 19a5.5 5.5 0 0 1 11 0" />
        <circle cx="16.5" cy="9" r="2.3" />
        <path d="M16.5 13.8a4.2 4.2 0 0 1 4 4.2" />
      </>
    ),
    history: (
      <>
        <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
        <path d="M3 3v5h5" />
        <path d="M12 7v5l3 2" />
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
    copy: (
      <>
        <rect x="9" y="9" width="11" height="11" rx="2" />
        <path d="M5 15V5a2 2 0 0 1 2-2h10" />
      </>
    ),
    play: <polygon points="7 5 19 12 7 19 7 5" />,
    rotateCcw: (
      <>
        <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
        <path d="M3 3v5h5" />
      </>
    ),
    plus: (
      <>
        <path d="M12 5v14" />
        <path d="M5 12h14" />
      </>
    ),
    edit: (
      <>
        <path d="M4 20h4.5L19.2 9.3a2 2 0 0 0 0-2.8l-1.7-1.7a2 2 0 0 0-2.8 0L4 15.5V20z" />
        <path d="m13.5 6.5 4 4" />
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
    lock: (
      <>
        <rect x="5" y="11" width="14" height="9" rx="2" />
        <path d="M8 11V8a4 4 0 0 1 8 0v3" />
      </>
    ),
    zap: <polygon points="13 2 4 14 11 14 10 22 20 10 13 10 13 2" />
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
    return {
      items: input,
      total: input.length,
      page: 1,
      pageSize: Math.max(pageSize, input.length || 1)
    };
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

function formatBytes(bytes: number | undefined | null): string {
  const b = typeof bytes === 'number' && Number.isFinite(bytes) && bytes >= 0 ? bytes : 0;
  if (b === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  const val = b / Math.pow(1024, idx);
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

function safePrettyJson(v: unknown): string {
  if (v === undefined || v === null || v === '') return '(无数据)';
  if (typeof v === 'string') {
    try {
      return JSON.stringify(JSON.parse(v), null, 2);
    } catch {
      return v;
    }
  }
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

function parseMaybeObject(v: unknown): Record<string, unknown> | null {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    return v as Record<string, unknown>;
  }
  if (typeof v === 'string' && v.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(v);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function computeChangedFields(
  beforeVal: unknown,
  afterVal: unknown
): Array<{ key: string; before: string; after: string }> {
  const b = parseMaybeObject(beforeVal);
  const a = parseMaybeObject(afterVal);
  if (!b && !a) return [];
  const keys = new Set<string>([...Object.keys(b || {}), ...Object.keys(a || {})]);
  const diffs: Array<{ key: string; before: string; after: string }> = [];
  for (const k of keys) {
    const bv = b ? b[k] : undefined;
    const av = a ? a[k] : undefined;
    const bs = bv === undefined ? '(无)' : JSON.stringify(bv);
    const as = av === undefined ? '(无)' : JSON.stringify(av);
    if (bs !== as) {
      diffs.push({ key: k, before: bs, after: as });
    }
  }
  return diffs;
}

function triggerFileDownload(filename: string, content: string, format: 'csv' | 'json') {
  const mime =
    format === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8';
  const blob = new Blob([format === 'csv' ? `\uFEFF${content}` : content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ==================== Main Component ====================

export function AuditOpsPage({ admin, onToast, requestStepUp }: AdminPageProps) {
  const canReadAudit = hasAdminPermission(admin, 'audit:read');
  const canExportAudit = hasAdminPermission(admin, 'audit:export');
  const canRunBackup = hasAdminPermission(admin, 'op:backup_run');
  const canRestoreBackup = hasAdminPermission(admin, 'op:restore');
  const canFlushCache = hasAdminPermission(admin, 'op:cache_flush');
  const canRerunJob = hasAdminPermission(admin, 'op:job_rerun');
  const canAccessOps = canRunBackup || canRestoreBackup || canFlushCache || canRerunJob;
  const canManageNotices = hasAdminPermission(admin, [
    'op:backup_run',
    'op:cache_flush',
    'config:edit_draft',
    'user:update'
  ]);
  const canAccessPage = canReadAudit || canAccessOps;

  const [activeTab, setActiveTab] = useState<AuditOpsTab>(() =>
    canReadAudit ? 'audit' : 'ops'
  );

  // ---- Tab 1: Audit Logs ----
  const [auditFilters, setAuditFilters] = useState({
    actor: '',
    action: '',
    resourceType: '',
    result: '',
    since: '',
    until: ''
  });
  const [appliedFilters, setAppliedFilters] = useState<AuditLogListParams>({});
  const [auditPage, setAuditPage] = useState(1);
  const [auditPageSize] = useState(20);
  const [auditItems, setAuditItems] = useState<AuditLogItem[]>([]);
  const [auditTotal, setAuditTotal] = useState(0);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditError, setAuditError] = useState('');

  const [chainResult, setChainResult] = useState<AuditChainVerifyResult | null>(null);
  const [verifyingChain, setVerifyingChain] = useState(false);
  const [exportingFormat, setExportingFormat] = useState<'csv' | 'json' | null>(null);
  const [exportReceipt, setExportReceipt] = useState<AuditExportResult | null>(null);

  const [selectedAudit, setSelectedAudit] = useState<AuditLogItem | null>(null);
  const [auditDetailLoading, setAuditDetailLoading] = useState(false);

  // ---- Tab 2: Ops Backup & Storage ----
  const [storage, setStorage] = useState<StorageStats | null>(null);
  const [backups, setBackups] = useState<BackupItem[]>([]);
  const [jobs, setJobs] = useState<OpsJobItem[]>([]);
  const [opsLoading, setOpsLoading] = useState(false);
  const [opsError, setOpsError] = useState('');
  const [runningBackup, setRunningBackup] = useState(false);
  const [flushingCache, setFlushingCache] = useState(false);
  const [jobDryRunMap, setJobDryRunMap] = useState<Record<string, boolean>>({});
  const [rerunningJobId, setRerunningJobId] = useState<string | null>(null);

  const [restoreTarget, setRestoreTarget] = useState<BackupItem | null>(null);
  const [restorePhrase, setRestorePhrase] = useState('');
  const [restoring, setRestoring] = useState(false);

  // ---- Tab 3: System Notices ----
  const [notices, setNotices] = useState<SystemNotice[]>([]);
  const [noticesLoading, setNoticesLoading] = useState(false);
  const [noticesError, setNoticesError] = useState('');
  const [noticeModalOpen, setNoticeModalOpen] = useState(false);
  const [editingNotice, setEditingNotice] = useState<SystemNotice | null>(null);
  const [noticeForm, setNoticeForm] = useState<{
    level: 'info' | 'warn' | 'critical';
    audience: 'all' | 'plan' | 'user';
    targetPlan: string;
    targetUserId: string;
    startsAt: string;
    endsAt: string;
    title: string;
    body: string;
  }>({
    level: 'info',
    audience: 'all',
    targetPlan: 'pro',
    targetUserId: '',
    startsAt: '',
    endsAt: '',
    title: '',
    body: ''
  });
  const [noticeSaving, setNoticeSaving] = useState(false);
  const [noticeFormError, setNoticeFormError] = useState('');
  const [deleteNoticeTarget, setDeleteNoticeTarget] = useState<SystemNotice | null>(null);
  const [deletingNotice, setDeletingNotice] = useState(false);

  // ---- Tab 4: Dual Approvals ----
  const [approvals, setApprovals] = useState<DualApprovalItem[]>([]);
  const [approvalsLoading, setApprovalsLoading] = useState(false);
  const [approvalsError, setApprovalsError] = useState('');
  const [approvalStatusFilter, setApprovalStatusFilter] = useState<string>('all');
  const [decisionModal, setDecisionModal] = useState<{
    item: DualApprovalItem;
    decision: 'approve' | 'reject';
  } | null>(null);
  const [decisionNote, setDecisionNote] = useState('');
  const [deciding, setDeciding] = useState(false);

  // ==================== Loaders ====================

  const loadAudits = useCallback(
    async (page = auditPage, filters = appliedFilters) => {
      if (!canReadAudit) return;
      setAuditLoading(true);
      setAuditError('');
      try {
        const res = await adminApi.listAuditLogs({
          page,
          pageSize: auditPageSize,
          ...filters
        });
        const norm = normalizePaginated<AuditLogItem>(res, page, auditPageSize);
        setAuditItems(norm.items);
        setAuditTotal(norm.total);
      } catch (err) {
        setAuditError(getErrMsg(err, '加载审计日志失败'));
      } finally {
        setAuditLoading(false);
      }
    },
    [canReadAudit, auditPage, auditPageSize, appliedFilters]
  );

  const loadOps = useCallback(async () => {
    setOpsLoading(true);
    setOpsError('');
    try {
      const [storageRes, backupsRes, jobsRes] = await Promise.allSettled([
        adminApi.getStorageStats(),
        adminApi.listBackups(),
        adminApi.listJobs()
      ]);

      const allFailed =
        storageRes.status === 'rejected' &&
        backupsRes.status === 'rejected' &&
        jobsRes.status === 'rejected';

      if (allFailed) {
        setStorage(null);
        setBackups([]);
        setJobs([]);
        setOpsError(getErrMsg(storageRes.reason, '加载运维存储与备份状态失败'));
        return;
      }

      setStorage(storageRes.status === 'fulfilled' ? storageRes.value : null);
      setBackups(backupsRes.status === 'fulfilled' ? toList<BackupItem>(backupsRes.value) : []);
      setJobs(jobsRes.status === 'fulfilled' ? toList<OpsJobItem>(jobsRes.value) : []);
    } catch (err) {
      setOpsError(getErrMsg(err, '加载运维存储与备份状态失败'));
    } finally {
      setOpsLoading(false);
    }
  }, []);

  const loadNotices = useCallback(async () => {
    setNoticesLoading(true);
    setNoticesError('');
    try {
      const res = await adminApi.listNotices();
      setNotices(toList<SystemNotice>(res));
    } catch (err) {
      setNoticesError(getErrMsg(err, '加载全站公告列表失败'));
    } finally {
      setNoticesLoading(false);
    }
  }, []);

  const loadApprovals = useCallback(async () => {
    setApprovalsLoading(true);
    setApprovalsError('');
    try {
      const res = await adminApi.listApprovals();
      setApprovals(toList<DualApprovalItem>(res));
    } catch (err) {
      setApprovalsError(getErrMsg(err, '加载双人复核队列失败'));
    } finally {
      setApprovalsLoading(false);
    }
  }, []);

  // Load pending approvals count on mount so tab badge stays informative
  useEffect(() => {
    if (!canAccessPage) return;
    void loadApprovals();
  }, [canAccessPage, loadApprovals]);

  useEffect(() => {
    if (!canAccessPage) return;
    if (activeTab === 'audit') {
      void loadAudits(auditPage, appliedFilters);
    } else if (activeTab === 'ops') {
      void loadOps();
    } else if (activeTab === 'notices') {
      void loadNotices();
    } else if (activeTab === 'approvals') {
      void loadApprovals();
    }
  }, [
    canAccessPage,
    activeTab,
    auditPage,
    appliedFilters,
    loadAudits,
    loadOps,
    loadNotices,
    loadApprovals
  ]);

  // ==================== Audit Handlers ====================

  function handleApplyAuditFilters(e: React.FormEvent) {
    e.preventDefault();
    const next: AuditLogListParams = {};
    if (auditFilters.actor.trim()) next.actor = auditFilters.actor.trim();
    if (auditFilters.action.trim()) next.action = auditFilters.action.trim();
    if (auditFilters.resourceType.trim()) next.resourceType = auditFilters.resourceType.trim();
    if (auditFilters.result) next.result = auditFilters.result;
    if (auditFilters.since) next.since = new Date(auditFilters.since).toISOString();
    if (auditFilters.until) next.until = new Date(auditFilters.until).toISOString();
    setAuditPage(1);
    setAppliedFilters(next);
  }

  function handleResetAuditFilters() {
    setAuditFilters({
      actor: '',
      action: '',
      resourceType: '',
      result: '',
      since: '',
      until: ''
    });
    setAuditPage(1);
    setAppliedFilters({});
  }

  async function handleVerifyChain() {
    if (verifyingChain) return;
    setVerifyingChain(true);
    try {
      const res = await adminApi.verifyAuditChain();
      setChainResult(res);
      onToast(
        res.valid
          ? `哈希链完整有效（共校验 ${res.checkedCount} 条审计记录）`
          : `检测到审计哈希链断裂（断点 ID：${res.brokenAtId || '未知'}）`,
        res.valid ? 'success' : 'error'
      );
    } catch (err) {
      onToast(getErrMsg(err, '校验审计哈希链失败'), 'error');
    } finally {
      setVerifyingChain(false);
    }
  }

  async function handleExportAudit(format: 'csv' | 'json') {
    if (!canExportAudit || exportingFormat) return;
    const step = await requestStepUp({
      title: `签名导出审计日志 (${format.toUpperCase()})`,
      action: 'audit:export',
      resourceId: undefined,
      impact: `导出当前筛选范围内的不可变审计日志（${format.toUpperCase()} 格式）并附带服务端数字签名摘要。`,
      warnings: ['导出行为本身将写入不可变审计日志并记录操作理由'],
      confirmLabel: '验证并签名导出'
    });
    if (!step) return;

    setExportingFormat(format);
    try {
      const res = await adminApi.exportAuditLogs(appliedFilters, format, step.token, step.reason);
      setExportReceipt(res);
      if (res.content !== undefined) {
        triggerFileDownload(
          res.filename || `lingo-audit-${new Date().toISOString().slice(0, 10)}.${format}`,
          res.content,
          format
        );
      } else if (res.downloadUrl) {
        const a = document.createElement('a');
        a.href = res.downloadUrl;
        a.download = res.filename || `lingo-audit.${format}`;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
      onToast(
        `审计日志已导出（${res.filename}${res.rowCount !== undefined ? `，共 ${res.rowCount} 条` : ''}）`,
        'success'
      );
    } catch (err) {
      onToast(getErrMsg(err, '导出审计日志失败'), 'error');
    } finally {
      setExportingFormat(null);
    }
  }

  async function openAuditDetail(row: AuditLogItem) {
    setSelectedAudit(row);
    setAuditDetailLoading(true);
    try {
      const detail = await adminApi.getAuditLog(row.id);
      if (detail && detail.id) {
        setSelectedAudit(detail);
      }
    } catch {
      // Keep row data as fallback
    } finally {
      setAuditDetailLoading(false);
    }
  }

  // ==================== Ops Handlers ====================

  async function handleRunBackup() {
    if (!canRunBackup || runningBackup) return;
    setRunningBackup(true);
    try {
      const res = await adminApi.runBackup();
      onToast(
        res.backup?.filename
          ? `全量备份已完成：${res.backup.filename}`
          : '全量备份任务已执行完成',
        'success'
      );
      await loadOps();
    } catch (err) {
      onToast(getErrMsg(err, '执行全量备份失败'), 'error');
    } finally {
      setRunningBackup(false);
    }
  }

  async function handleFlushCache() {
    if (!canFlushCache || flushingCache) return;
    setFlushingCache(true);
    try {
      const res = await adminApi.flushCache();
      onToast(
        res.clearedAt
          ? `配置与配额缓存已刷新（${formatDateTime(res.clearedAt)}）`
          : '配置与配额缓存已刷新',
        'success'
      );
    } catch (err) {
      onToast(getErrMsg(err, '刷新缓存失败'), 'error');
    } finally {
      setFlushingCache(false);
    }
  }

  async function handleConfirmRestore(e: React.FormEvent) {
    e.preventDefault();
    if (!restoreTarget || !canRestoreBackup || restoring) return;
    if (restorePhrase.trim() !== 'RESTORE') {
      onToast('请准确输入确认短语 RESTORE', 'error');
      return;
    }

    const step = await requestStepUp({
      title: '恢复系统备份 [2P 双人复核]',
      action: 'op:restore',
      resourceId: restoreTarget.id,
      dualApproval: true,
      impact: `申请将持久化数据恢复至备份文件 ${restoreTarget.filename}（大小 ${formatBytes(restoreTarget.sizeBytes)}）。`,
      warnings: [
        '恢复备份将覆盖当前数据库/业务状态，属于极高危操作',
        '必须经过双人复核（[2P]）——由另一位有权限的管理员批准后方可执行',
        '操作记录将永久写入不可变审计链'
      ],
      confirmLabel: '验证并提交双人复核'
    });
    if (!step) return;

    setRestoring(true);
    try {
      const res = await adminApi.restoreBackup(restoreTarget.id, 'RESTORE', step.token, step.reason);
      if (res.status === 'pending_approval' || res.approvalId) {
        onToast('备份恢复申请已提交双人复核审批队列，请由另一位管理员复核批准', 'info');
        void loadApprovals();
      } else {
        onToast('备份恢复指令已执行', 'success');
      }
      setRestoreTarget(null);
      setRestorePhrase('');
      await loadOps();
    } catch (err) {
      onToast(getErrMsg(err, '提交备份恢复请求失败'), 'error');
    } finally {
      setRestoring(false);
    }
  }

  async function handleRerunJob(job: OpsJobItem) {
    if (!canRerunJob || rerunningJobId) return;
    const dryRun = Boolean(jobDryRunMap[job.id]);
    setRerunningJobId(job.id);
    try {
      const res = await adminApi.rerunJob(job.id, { dryRun });
      const msg =
        res.message ||
        `任务 ${job.name}（${dryRun ? '演练 Dry-Run' : '正式执行'}）已完成${
          res.affectedCount !== undefined ? `，影响 ${res.affectedCount} 条` : ''
        }`;
      onToast(msg, 'success');
      await loadOps();
    } catch (err) {
      onToast(getErrMsg(err, `重跑任务 ${job.name} 失败`), 'error');
    } finally {
      setRerunningJobId(null);
    }
  }

  // ==================== Notices Handlers ====================

  function openCreateNotice() {
    setEditingNotice(null);
    setNoticeForm({
      level: 'info',
      audience: 'all',
      targetPlan: 'pro',
      targetUserId: '',
      startsAt: '',
      endsAt: '',
      title: '',
      body: ''
    });
    setNoticeFormError('');
    setNoticeModalOpen(true);
  }

  function openEditNotice(n: SystemNotice) {
    setEditingNotice(n);
    setNoticeForm({
      level: n.level || 'info',
      audience: n.audience || 'all',
      targetPlan: n.targetPlan || 'pro',
      targetUserId: n.targetUserId || '',
      startsAt: toDatetimeLocalValue(n.startsAt),
      endsAt: toDatetimeLocalValue(n.endsAt),
      title: n.title || '',
      body: n.body || ''
    });
    setNoticeFormError('');
    setNoticeModalOpen(true);
  }

  async function handleSaveNotice(e: React.FormEvent) {
    e.preventDefault();
    if (noticeSaving) return;
    setNoticeFormError('');

    const title = noticeForm.title.trim();
    const body = noticeForm.body.trim();
    if (!title) {
      setNoticeFormError('请填写公告标题');
      return;
    }
    if (!body) {
      setNoticeFormError('请填写公告正文内容');
      return;
    }
    if (noticeForm.audience === 'plan' && !noticeForm.targetPlan.trim()) {
      setNoticeFormError('请选择或填写目标套餐代码');
      return;
    }
    if (noticeForm.audience === 'user' && !noticeForm.targetUserId.trim()) {
      setNoticeFormError('请填写目标用户 ID');
      return;
    }

    const payload: NoticePayload = {
      level: noticeForm.level,
      title,
      body,
      audience: noticeForm.audience,
      targetPlan: noticeForm.audience === 'plan' ? noticeForm.targetPlan.trim() : null,
      targetUserId: noticeForm.audience === 'user' ? noticeForm.targetUserId.trim() : null,
      startsAt: noticeForm.startsAt ? new Date(noticeForm.startsAt).toISOString() : null,
      endsAt: noticeForm.endsAt ? new Date(noticeForm.endsAt).toISOString() : null
    };

    setNoticeSaving(true);
    try {
      if (editingNotice) {
        await adminApi.updateNotice(editingNotice.id, payload);
        onToast('公告已更新', 'success');
      } else {
        await adminApi.createNotice(payload);
        onToast('新公告已发布', 'success');
      }
      setNoticeModalOpen(false);
      await loadNotices();
    } catch (err) {
      setNoticeFormError(getErrMsg(err, '保存公告失败'));
    } finally {
      setNoticeSaving(false);
    }
  }

  async function handleConfirmDeleteNotice() {
    if (!deleteNoticeTarget || deletingNotice) return;
    setDeletingNotice(true);
    try {
      await adminApi.deleteNotice(deleteNoticeTarget.id);
      onToast(`已删除公告：${deleteNoticeTarget.title}`, 'success');
      setDeleteNoticeTarget(null);
      await loadNotices();
    } catch (err) {
      onToast(getErrMsg(err, '删除公告失败'), 'error');
    } finally {
      setDeletingNotice(false);
    }
  }

  // ==================== Dual Approval Handlers ====================

  const pendingApprovalsCount = useMemo(
    () => approvals.filter((a) => a.status === 'pending').length,
    [approvals]
  );

  const filteredApprovals = useMemo(() => {
    if (approvalStatusFilter === 'all') return approvals;
    return approvals.filter((a) => a.status === approvalStatusFilter);
  }, [approvals, approvalStatusFilter]);

  async function handleConfirmDecision(e: React.FormEvent) {
    e.preventDefault();
    if (!decisionModal || deciding) return;

    const targetItem = decisionModal.item;
    const decision = decisionModal.decision;
    const isSelfRequester =
      targetItem.requesterAdminId === admin.id ||
      (!targetItem.requesterAdminId && targetItem.requesterUsername === admin.username);
    if (isSelfRequester) {
      onToast('双人复核禁止自审，请由其他管理员审批', 'error');
      return;
    }
    if (!hasAdminPermission(admin, targetItem.action as AdminPermission)) {
      onToast('当前角色无此操作审批权限', 'error');
      return;
    }

    const trimmedNote = decisionNote.trim();
    let stepUpToken: string | undefined;
    let stepUpReason: string | undefined;

    if (decision === 'approve') {
      const step = await requestStepUp({
        title: '双人复核确认执行',
        action: 'approval:decide',
        resourceId: targetItem.id,
        dualApproval: true,
        impact: `批准并执行高危申请「${targetItem.summary}」（动作：${targetItem.action}，申请人：${targetItem.requesterUsername || targetItem.requesterAdminId}）。`,
        warnings: [
          '批准后将立即执行目标高危操作，请确认已完整核验 Payload 与申请理由',
          '本次双人复核决策与身份验证将永久写入不可变审计链'
        ],
        initialReason: trimmedNote || undefined,
        confirmLabel: '验证并批准执行'
      });
      if (!step) return;
      stepUpToken = step.token;
      stepUpReason = step.reason;
    }

    setDeciding(true);
    try {
      await adminApi.decideApproval(
        targetItem.id,
        decision,
        trimmedNote || undefined,
        stepUpToken,
        stepUpReason
      );
      onToast(
        decision === 'approve'
          ? '双人复核已批准并触发目标高危操作执行'
          : '已驳回该高危操作申请',
        'success'
      );
      setDecisionModal(null);
      setDecisionNote('');
      await loadApprovals();
    } catch (err) {
      onToast(getErrMsg(err, '提交双人复核审批决定失败'), 'error');
    } finally {
      setDeciding(false);
    }
  }

  if (!canAccessPage) {
    return (
      <div className="adm-page">
        <div className="adm-empty-state">
          <SvgIcon name="lock" size={22} />
          <div>当前管理员角色无权访问审计日志与运维工具模块。</div>
        </div>
      </div>
    );
  }

  const auditTotalPages = Math.max(1, Math.ceil(auditTotal / auditPageSize));
  const auditDiffRows = selectedAudit
    ? computeChangedFields(selectedAudit.beforeJson, selectedAudit.afterJson)
    : [];

  return (
    <div className="adm-page">
      {/* Header */}
      <div className="adm-page-head">
        <div>
          <h1 className="adm-page-title">审计日志与运维工具</h1>
          <p className="adm-page-sub">
            哈希链不可变审计追踪、存储水位与备份恢复、全站公告推送与高危双人复核队列
          </p>
        </div>

        <div className="adm-page-actions">
          <button
            type="button"
            className="adm-btn adm-btn-sm"
            disabled={auditLoading || opsLoading || noticesLoading || approvalsLoading}
            onClick={() => {
              if (activeTab === 'audit') void loadAudits(auditPage, appliedFilters);
              else if (activeTab === 'ops') void loadOps();
              else if (activeTab === 'notices') void loadNotices();
              else void loadApprovals();
            }}
          >
            <SvgIcon
              name="refresh"
              size={13}
              className={
                auditLoading || opsLoading || noticesLoading || approvalsLoading
                  ? 'adm-spin'
                  : undefined
              }
            />
            <span>刷新</span>
          </button>
        </div>
      </div>

      {/* 4 Sub-Tabs */}
      <div className="adm-toolbar" style={{ padding: '10px 14px' }}>
        <div className="adm-tabs" role="tablist" aria-label="审计与运维模块切换">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'audit'}
            className={`adm-tab${activeTab === 'audit' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('audit')}
          >
            <SvgIcon name="history" size={13} />
            <span>不可变审计日志</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'ops'}
            className={`adm-tab${activeTab === 'ops' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('ops')}
          >
            <SvgIcon name="database" size={13} />
            <span>运维备份与存储</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'notices'}
            className={`adm-tab${activeTab === 'notices' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('notices')}
          >
            <SvgIcon name="megaphone" size={13} />
            <span>全站公告管理</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'approvals'}
            className={`adm-tab${activeTab === 'approvals' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('approvals')}
          >
            <SvgIcon name="users" size={13} />
            <span>双人复核审批队列</span>
            {pendingApprovalsCount > 0 && (
              <span className="adm-badge is-amber" style={{ height: 18, padding: '0 6px', fontSize: 10 }}>
                {pendingApprovalsCount}
              </span>
            )}
          </button>
        </div>
      </div>

      {/* ==================== TAB 1: IMMUTABLE AUDIT LOGS ==================== */}
      {activeTab === 'audit' && (
        <>
          {!canReadAudit ? (
            <div className="adm-empty-state">
              <SvgIcon name="lock" size={22} />
              <div>当前角色缺少 audit:read 权限，无法查阅审计日志。</div>
            </div>
          ) : (
            <>
              {/* Filter + Actions */}
              <form className="adm-filter-bar" onSubmit={handleApplyAuditFilters}>
                <div className="adm-filter-group">
                  <input
                    type="text"
                    className="adm-input"
                    style={{ width: 140, height: 34 }}
                    placeholder="操作人"
                    value={auditFilters.actor}
                    onChange={(e) => setAuditFilters((p) => ({ ...p, actor: e.target.value }))}
                  />
                  <input
                    type="text"
                    className="adm-input adm-mono"
                    style={{ width: 170, height: 34 }}
                    placeholder="动作关键词 (如 config:)"
                    value={auditFilters.action}
                    onChange={(e) => setAuditFilters((p) => ({ ...p, action: e.target.value }))}
                  />
                  <input
                    type="text"
                    className="adm-input"
                    style={{ width: 140, height: 34 }}
                    placeholder="资源类型"
                    value={auditFilters.resourceType}
                    onChange={(e) =>
                      setAuditFilters((p) => ({ ...p, resourceType: e.target.value }))
                    }
                  />
                  <select
                    className="adm-select"
                    style={{ width: 112, height: 34 }}
                    value={auditFilters.result}
                    onChange={(e) => setAuditFilters((p) => ({ ...p, result: e.target.value }))}
                  >
                    <option value="">全部结果</option>
                    <option value="success">成功 (success)</option>
                    <option value="denied">已拒绝 (denied)</option>
                    <option value="error">异常 (error)</option>
                  </select>
                  <input
                    type="datetime-local"
                    className="adm-input adm-mono"
                    style={{ width: 185, height: 34 }}
                    title="起始时间"
                    value={auditFilters.since}
                    onChange={(e) => setAuditFilters((p) => ({ ...p, since: e.target.value }))}
                  />
                  <input
                    type="datetime-local"
                    className="adm-input adm-mono"
                    style={{ width: 185, height: 34 }}
                    title="截止时间"
                    value={auditFilters.until}
                    onChange={(e) => setAuditFilters((p) => ({ ...p, until: e.target.value }))}
                  />
                  <button type="submit" className="adm-btn adm-btn-sm adm-btn-primary">
                    筛选
                  </button>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm adm-btn-ghost"
                    onClick={handleResetAuditFilters}
                  >
                    重置
                  </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    disabled={verifyingChain}
                    onClick={() => void handleVerifyChain()}
                  >
                    <SvgIcon name="shieldCheck" size={13} />
                    <span>{verifyingChain ? '校验中...' : '校验哈希链完整性'}</span>
                  </button>
                  {canExportAudit && (
                    <>
                      <button
                        type="button"
                        className="adm-btn adm-btn-sm"
                        disabled={exportingFormat !== null}
                        onClick={() => void handleExportAudit('csv')}
                      >
                        <SvgIcon name="download" size={13} />
                        <span>{exportingFormat === 'csv' ? '导出中...' : '签名导出 CSV'}</span>
                      </button>
                      <button
                        type="button"
                        className="adm-btn adm-btn-sm"
                        disabled={exportingFormat !== null}
                        onClick={() => void handleExportAudit('json')}
                      >
                        <SvgIcon name="download" size={13} />
                        <span>{exportingFormat === 'json' ? '导出中...' : '签名导出 JSON'}</span>
                      </button>
                    </>
                  )}
                </div>
              </form>

              {/* Hash Chain Verify Result Banner */}
              {chainResult && (
                <div
                  className="adm-card"
                  style={{
                    borderColor: chainResult.valid
                      ? 'rgba(16, 185, 129, 0.35)'
                      : 'rgba(220, 38, 38, 0.38)',
                    background: chainResult.valid
                      ? 'rgba(236, 253, 245, 0.72)'
                      : 'rgba(254, 242, 242, 0.78)'
                  }}
                >
                  <div className="adm-card-body" style={{ padding: '12px 16px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span className={`adm-badge ${chainResult.valid ? 'is-emerald' : 'is-red'}`}>
                          {chainResult.valid ? '哈希链完整性校验通过' : '哈希链校验异常'}
                        </span>
                        <span style={{ fontSize: 12.5, fontWeight: 600 }}>
                          已校验 {chainResult.checkedCount} 条日志
                        </span>
                        {chainResult.valid && chainResult.latestEntryHash && (
                          <span className="adm-hint adm-mono" title={chainResult.latestEntryHash}>
                            最新哈希：{chainResult.latestEntryHash.slice(0, 20)}...
                          </span>
                        )}
                        {!chainResult.valid && (
                          <span className="adm-err-text adm-mono">
                            断点 ID：{chainResult.brokenAtId || '未知'}
                            {chainResult.brokenReason ? `（${chainResult.brokenReason}）` : ''}
                          </span>
                        )}
                      </div>
                      <span className="adm-hint adm-mono">
                        校验时间：{formatDateTime(chainResult.verifiedAt)}
                      </span>
                    </div>
                  </div>
                </div>
              )}

              {/* Export Signature Receipt */}
              {exportReceipt && (
                <div className="adm-card">
                  <div className="adm-card-body" style={{ padding: '11px 16px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12.5 }}>
                        <span className="adm-badge is-indigo">导出签名凭证</span>
                        <span className="adm-mono" style={{ fontWeight: 600 }}>
                          {exportReceipt.filename}
                        </span>
                        {exportReceipt.rowCount !== undefined && (
                          <span className="adm-hint">共 {exportReceipt.rowCount} 条</span>
                        )}
                        {exportReceipt.signature && (
                          <span className="adm-mono adm-hint" title={exportReceipt.signature}>
                            签名摘要：{exportReceipt.signature.slice(0, 28)}...
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        {exportReceipt.signature && (
                          <button
                            type="button"
                            className="adm-btn adm-btn-xs"
                            onClick={() => {
                              void navigator.clipboard?.writeText(exportReceipt.signature || '');
                              onToast('已复制导出数字签名', 'success');
                            }}
                          >
                            <SvgIcon name="copy" size={11} />
                            <span>复制签名</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="adm-icon-btn"
                          aria-label="关闭凭证提示"
                          onClick={() => setExportReceipt(null)}
                        >
                          <SvgIcon name="close" size={14} />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Audit Table */}
              {auditLoading ? (
                <div className="adm-loading-state">
                  <div className="adm-spinner" />
                  <div>正在查询不可变审计日志...</div>
                </div>
              ) : auditError ? (
                <div className="adm-empty-state" role="alert">
                  <SvgIcon name="alert" size={22} />
                  <div>{auditError}</div>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    onClick={() => void loadAudits(auditPage, appliedFilters)}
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
                          <th>时间</th>
                          <th>操作人</th>
                          <th>动作</th>
                          <th>目标资源</th>
                          <th>结果</th>
                          <th>二次验证</th>
                          <th>操作理由</th>
                          <th>脱敏 IP</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditItems.length === 0 ? (
                          <tr>
                            <td colSpan={8} className="adm-table-empty">
                              当前筛选条件下无审计记录
                            </td>
                          </tr>
                        ) : (
                          auditItems.map((row) => {
                            const rm = AUDIT_RESULT_META[row.result] || {
                              label: row.result,
                              badge: 'is-slate'
                            };
                            return (
                              <tr
                                key={row.id}
                                className={`is-clickable${selectedAudit?.id === row.id ? ' is-selected' : ''}`}
                                onClick={() => void openAuditDetail(row)}
                              >
                                <td className="adm-mono" style={{ fontSize: 12, whiteSpace: 'nowrap' }}>
                                  {formatDateTime(row.createdAt)}
                                </td>
                                <td>
                                  <div style={{ fontWeight: 600 }}>
                                    {row.actorUsername || row.actorAdminId}
                                  </div>
                                  <div className="adm-hint">{row.actorRole}</div>
                                </td>
                                <td className="adm-mono" style={{ fontWeight: 600, fontSize: 12 }}>
                                  {row.action}
                                </td>
                                <td>
                                  <div className="adm-mono" style={{ fontSize: 12 }}>
                                    {row.resourceType}
                                  </div>
                                  {row.resourceId && (
                                    <div className="adm-hint adm-mono adm-truncate" style={{ maxWidth: 160 }}>
                                      {row.resourceId}
                                    </div>
                                  )}
                                </td>
                                <td>
                                  <span className={`adm-badge ${rm.badge}`}>{rm.label}</span>
                                </td>
                                <td>
                                  <span
                                    className={`adm-badge ${
                                      row.stepupVerified ? 'is-indigo' : 'is-slate'
                                    }`}
                                  >
                                    {row.stepupVerified ? '已通过 [S]' : '常规会话'}
                                  </span>
                                </td>
                                <td style={{ maxWidth: 220 }}>
                                  <div className="adm-truncate" title={row.operationReason || ''}>
                                    {row.operationReason || '-'}
                                  </div>
                                </td>
                                <td className="adm-mono" style={{ fontSize: 12, color: '#64748B' }}>
                                  {row.ipMasked || '-'}
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  </div>

                  <div className="adm-pagination">
                    <span>
                      共 {auditTotal} 条记录 · 第 {auditPage} / {auditTotalPages} 页（点击任意行查看 Before / After Diff）
                    </span>
                    <div className="adm-pagination-btns">
                      <button
                        type="button"
                        className="adm-btn adm-btn-xs"
                        disabled={auditPage <= 1 || auditLoading}
                        onClick={() => setAuditPage((p) => Math.max(1, p - 1))}
                      >
                        上一页
                      </button>
                      <button
                        type="button"
                        className="adm-btn adm-btn-xs"
                        disabled={auditPage >= auditTotalPages || auditLoading}
                        onClick={() => setAuditPage((p) => Math.min(auditTotalPages, p + 1))}
                      >
                        下一页
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* ==================== TAB 2: OPS BACKUPS & STORAGE ==================== */}
      {activeTab === 'ops' && (
        <>
          {opsLoading ? (
            <div className="adm-loading-state">
              <div className="adm-spinner" />
              <div>正在采集存储水位、备份快照与后台任务状态...</div>
            </div>
          ) : opsError ? (
            <div className="adm-empty-state" role="alert">
              <SvgIcon name="alert" size={22} />
              <div>{opsError}</div>
              <button type="button" className="adm-btn adm-btn-sm" onClick={() => void loadOps()}>
                重试
              </button>
            </div>
          ) : (
            <>
              {/* Quick Ops Toolbar */}
              <div className="adm-toolbar">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                  <span style={{ fontSize: 13, fontWeight: 650 }}>快捷运维动作</span>
                  <span className="adm-hint">
                    所有操作将写入审计链；恢复备份需要手动输入 RESTORE 并经双人复核
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    disabled={!canFlushCache || flushingCache}
                    title={canFlushCache ? '刷新服务端配置与配额缓存' : '无 op:cache_flush 权限'}
                    onClick={() => void handleFlushCache()}
                  >
                    <SvgIcon name="zap" size={13} />
                    <span>{flushingCache ? '刷新中...' : '刷新配置与配额缓存'}</span>
                  </button>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm adm-btn-primary"
                    disabled={!canRunBackup || runningBackup}
                    title={canRunBackup ? '立即执行一次全量备份' : '无 op:backup_run 权限'}
                    onClick={() => void handleRunBackup()}
                  >
                    <SvgIcon name="database" size={13} />
                    <span>{runningBackup ? '正在备份...' : '立即执行全量备份'}</span>
                  </button>
                </div>
              </div>

              {/* Storage Watermark Card */}
              {storage && (
                <div className="adm-card">
                  <div className="adm-card-head">
                    <div>
                      <h2 className="adm-card-title">
                        <SvgIcon name="database" size={14} />
                        <span>磁盘与对象存储水位监控</span>
                      </h2>
                      <div className="adm-card-sub">
                        存储驱动：<span className="adm-mono">{storage.driver}</span>
                        {storage.dbDriver ? ` · 数据库：${storage.dbDriver}` : ''}
                        {storage.localDir ? ` · 目录：${storage.localDir}` : ''}
                      </div>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      {storage.uploadsFrozen ? (
                        <span className="adm-badge is-red">上传已触发水位冻结</span>
                      ) : storage.usagePercent >= storage.warnPercent ? (
                        <span className="adm-badge is-amber">已达预警水位</span>
                      ) : (
                        <span className="adm-badge is-emerald">水位健康</span>
                      )}
                      <span className="adm-mono" style={{ fontWeight: 700, fontSize: 15 }}>
                        {storage.usagePercent.toFixed(1)}%
                      </span>
                    </div>
                  </div>

                  <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                    {/* Watermark bar with warn & freeze markers */}
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 6, flexWrap: 'wrap', gap: 8 }}>
                        <span>
                          已用 <strong className="adm-mono">{formatBytes(storage.usedBytes)}</strong> / 总空间{' '}
                          <strong className="adm-mono">{formatBytes(storage.totalBytes)}</strong>（可用{' '}
                          <span className="adm-mono">{formatBytes(storage.freeBytes)}</span>）
                        </span>
                        <span className="adm-hint adm-mono">
                          预警线 {storage.warnPercent}% · 冻结线 {storage.freezePercent}%
                        </span>
                      </div>

                      <div style={{ position: 'relative', paddingTop: 4, paddingBottom: 4 }}>
                        <div className="adm-progress-track" style={{ height: 10 }}>
                          <div
                            className={`adm-progress-fill ${
                              storage.usagePercent >= storage.freezePercent
                                ? 'is-danger'
                                : storage.usagePercent >= storage.warnPercent
                                  ? 'is-warn'
                                  : ''
                            }`}
                            style={{ width: `${Math.min(100, Math.max(0, storage.usagePercent))}%` }}
                          />
                        </div>
                        <div
                          title={`预警线 ${storage.warnPercent}%`}
                          style={{
                            position: 'absolute',
                            top: 0,
                            bottom: 0,
                            left: `${Math.min(100, Math.max(0, storage.warnPercent))}%`,
                            width: 2,
                            background: '#D97706'
                          }}
                        />
                        <div
                          title={`冻结线 ${storage.freezePercent}%`}
                          style={{
                            position: 'absolute',
                            top: 0,
                            bottom: 0,
                            left: `${Math.min(100, Math.max(0, storage.freezePercent))}%`,
                            width: 2,
                            background: '#DC2626'
                          }}
                        />
                      </div>
                    </div>

                    {/* Storage breakdown strip */}
                    <div className="adm-health-strip">
                      <div className="adm-health-item">
                        <div className="adm-health-meta">
                          <span className="adm-health-name">项目持久化存储</span>
                          <span className="adm-health-val">{formatBytes(storage.projectStorageBytes)}</span>
                        </div>
                      </div>
                      <div className="adm-health-item">
                        <div className="adm-health-meta">
                          <span className="adm-health-name">上传暂存区</span>
                          <span className="adm-health-val">{formatBytes(storage.stagingBytes)}</span>
                        </div>
                      </div>
                      <div className="adm-health-item">
                        <div className="adm-health-meta">
                          <span className="adm-health-name">备份占用</span>
                          <span className="adm-health-val">{formatBytes(storage.backupBytes)}</span>
                        </div>
                      </div>
                      <div className="adm-health-item">
                        <div className="adm-health-meta">
                          <span className="adm-health-name">数据库体积</span>
                          <span className="adm-health-val">
                            {storage.dbSizeBytes !== undefined ? formatBytes(storage.dbSizeBytes) : '-'}
                          </span>
                        </div>
                      </div>
                      <div className="adm-health-item">
                        <div className="adm-health-meta">
                          <span className="adm-health-name">孤儿文件统计</span>
                          <span className="adm-health-val">
                            {storage.orphanFileCount ?? 0} 个
                            {storage.orphanBytes !== undefined
                              ? ` (${formatBytes(storage.orphanBytes)})`
                              : ''}
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Backups Table */}
              <div className="adm-card">
                <div className="adm-card-head">
                  <div>
                    <h2 className="adm-card-title">系统备份快照列表</h2>
                    <div className="adm-card-sub">
                      保留全量数据库与元数据归档，支持校验 SHA-256 与双人复核恢复
                    </div>
                  </div>
                  <span className="adm-badge is-slate">{backups.length} 份快照</span>
                </div>
                <div className="adm-table-wrap">
                  <table className="adm-table">
                    <thead>
                      <tr>
                        <th>备份文件名</th>
                        <th>目标</th>
                        <th>大小</th>
                        <th>SHA-256 摘要</th>
                        <th>状态</th>
                        <th>创建时间</th>
                        <th style={{ textAlign: 'right' }}>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {backups.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="adm-table-empty">
                            暂无历史备份快照，可点击上方按钮立即执行全量备份
                          </td>
                        </tr>
                      ) : (
                        backups.map((bk) => {
                          const st = BACKUP_STATUS_META[bk.status] || {
                            label: bk.status,
                            badge: 'is-slate'
                          };
                          return (
                            <tr key={bk.id}>
                              <td className="adm-mono" style={{ fontWeight: 600, fontSize: 12.5 }}>
                                {bk.filename}
                              </td>
                              <td>
                                <span className="adm-badge is-slate adm-mono">{bk.target}</span>
                              </td>
                              <td className="adm-mono">{formatBytes(bk.sizeBytes)}</td>
                              <td className="adm-mono" style={{ fontSize: 12, color: '#64748B' }} title={bk.sha256 || ''}>
                                {bk.sha256 ? `${bk.sha256.slice(0, 14)}...` : '-'}
                              </td>
                              <td>
                                <span className={`adm-badge ${st.badge}`}>{st.label}</span>
                              </td>
                              <td>
                                <div className="adm-mono" style={{ fontSize: 12 }}>
                                  {formatDateTime(bk.createdAt)}
                                </div>
                                {bk.createdBy && <div className="adm-hint">{bk.createdBy}</div>}
                              </td>
                              <td style={{ textAlign: 'right' }}>
                                <div className="adm-table-actions">
                                  <button
                                    type="button"
                                    className="adm-btn adm-btn-xs adm-btn-danger"
                                    disabled={!canRestoreBackup || bk.status !== 'ok'}
                                    title={
                                      canRestoreBackup
                                        ? '恢复此备份（需输入 RESTORE + 双人复核）'
                                        : '无 op:restore 权限'
                                    }
                                    onClick={() => {
                                      setRestoreTarget(bk);
                                      setRestorePhrase('');
                                    }}
                                  >
                                    <SvgIcon name="rotateCcw" size={12} />
                                    <span>恢复此备份</span>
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

              {/* Background Jobs Table */}
              <div className="adm-card">
                <div className="adm-card-head">
                  <div>
                    <h2 className="adm-card-title">后台定时与运维任务</h2>
                    <div className="adm-card-sub">
                      支持勾选 Dry-Run 演练模式预览影响行数后再正式触发重跑
                    </div>
                  </div>
                  <span className="adm-badge is-slate">{jobs.length} 项任务</span>
                </div>
                <div className="adm-table-wrap">
                  <table className="adm-table">
                    <thead>
                      <tr>
                        <th>任务名称</th>
                        <th>调度 Cron</th>
                        <th>状态</th>
                        <th>上次运行 / 耗时</th>
                        <th>上次影响 / 下次运行</th>
                        <th style={{ textAlign: 'right' }}>手动触发</th>
                      </tr>
                    </thead>
                    <tbody>
                      {jobs.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="adm-table-empty">
                            暂无注册的后台运维任务
                          </td>
                        </tr>
                      ) : (
                        jobs.map((job) => {
                          const st = JOB_STATUS_META[job.status] || JOB_STATUS_META.idle;
                          const isDry = Boolean(jobDryRunMap[job.id]);
                          const busy = rerunningJobId === job.id;
                          return (
                            <tr key={job.id}>
                              <td>
                                <div style={{ fontWeight: 650 }}>{job.name}</div>
                                {job.description && (
                                  <div className="adm-hint">{job.description}</div>
                                )}
                                {job.lastError && (
                                  <div className="adm-err-text" style={{ fontSize: 11.5, marginTop: 2 }}>
                                    最近报错：{job.lastError}
                                  </div>
                                )}
                              </td>
                              <td className="adm-mono" style={{ fontSize: 12 }}>
                                {job.cron || '-'}
                              </td>
                              <td>
                                <span className={`adm-badge ${st.badge}`}>{st.label}</span>
                              </td>
                              <td>
                                <div className="adm-mono" style={{ fontSize: 12 }}>
                                  {formatDateTime(job.lastRunAt)}
                                </div>
                                {job.lastDurationMs !== undefined && job.lastDurationMs !== null && (
                                  <div className="adm-hint adm-mono">
                                    耗时 {job.lastDurationMs} ms
                                  </div>
                                )}
                              </td>
                              <td>
                                <div className="adm-mono" style={{ fontSize: 12 }}>
                                  影响 {job.lastAffectedCount ?? '-'} 条
                                </div>
                                {job.nextRunAt && (
                                  <div className="adm-hint adm-mono">
                                    下次 {formatDateTime(job.nextRunAt)}
                                  </div>
                                )}
                              </td>
                              <td style={{ textAlign: 'right' }}>
                                <div className="adm-table-actions" style={{ gap: 10 }}>
                                  <label className="adm-checkbox-row" style={{ fontSize: 11.5 }}>
                                    <input
                                      type="checkbox"
                                      checked={isDry}
                                      disabled={!canRerunJob || busy}
                                      onChange={(e) =>
                                        setJobDryRunMap((p) => ({
                                          ...p,
                                          [job.id]: e.target.checked
                                        }))
                                      }
                                    />
                                    <span>Dry-Run</span>
                                  </label>
                                  <button
                                    type="button"
                                    className="adm-btn adm-btn-xs"
                                    disabled={!canRerunJob || rerunningJobId !== null}
                                    onClick={() => void handleRerunJob(job)}
                                  >
                                    <SvgIcon name="play" size={11} />
                                    <span>{busy ? '执行中...' : '立即重跑'}</span>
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
            </>
          )}
        </>
      )}

      {/* ==================== TAB 3: SYSTEM NOTICES ==================== */}
      {activeTab === 'notices' && (
        <>
          <div className="adm-toolbar">
            <div>
              <div style={{ fontSize: 13.5, fontWeight: 650 }}>全站系统公告与定向通知</div>
              <div className="adm-hint">支持按全站、指定套餐或单个用户投放分级横幅公告</div>
            </div>
            {canManageNotices && (
              <button
                type="button"
                className="adm-btn adm-btn-sm adm-btn-primary"
                onClick={openCreateNotice}
              >
                <SvgIcon name="plus" size={13} />
                <span>发布新公告</span>
              </button>
            )}
          </div>

          {noticesLoading ? (
            <div className="adm-loading-state">
              <div className="adm-spinner" />
              <div>正在加载全站公告列表...</div>
            </div>
          ) : noticesError ? (
            <div className="adm-empty-state" role="alert">
              <SvgIcon name="alert" size={22} />
              <div>{noticesError}</div>
              <button type="button" className="adm-btn adm-btn-sm" onClick={() => void loadNotices()}>
                重试
              </button>
            </div>
          ) : (
            <div className="adm-card">
              <div className="adm-table-wrap">
                <table className="adm-table">
                  <thead>
                    <tr>
                      <th>级别</th>
                      <th>标题与正文</th>
                      <th>受众范围</th>
                      <th>生效窗口</th>
                      <th>发布人 / 时间</th>
                      <th style={{ textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {notices.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="adm-table-empty">
                          当前暂无系统公告
                        </td>
                      </tr>
                    ) : (
                      notices.map((n) => {
                        const lv = NOTICE_LEVEL_META[n.level] || NOTICE_LEVEL_META.info;
                        return (
                          <tr key={n.id}>
                            <td>
                              <span className={`adm-badge ${lv.badge}`}>{lv.label}</span>
                            </td>
                            <td style={{ maxWidth: 360 }}>
                              <div style={{ fontWeight: 650 }}>{n.title}</div>
                              <div
                                className="adm-hint"
                                style={{
                                  marginTop: 2,
                                  display: '-webkit-box',
                                  WebkitLineClamp: 2,
                                  WebkitBoxOrient: 'vertical',
                                  overflow: 'hidden'
                                }}
                              >
                                {n.body}
                              </div>
                            </td>
                            <td>
                              {n.audience === 'all' ? (
                                <span className="adm-badge is-slate">全站用户</span>
                              ) : n.audience === 'plan' ? (
                                <span className="adm-badge is-indigo adm-mono">
                                  套餐：{n.targetPlan || '-'}
                                </span>
                              ) : (
                                <span className="adm-badge is-amber adm-mono">
                                  用户：{n.targetUserId || '-'}
                                </span>
                              )}
                            </td>
                            <td className="adm-mono" style={{ fontSize: 11.5 }}>
                              <div>起：{n.startsAt ? formatDateTime(n.startsAt) : '立即'}</div>
                              <div className="adm-hint">
                                止：{n.endsAt ? formatDateTime(n.endsAt) : '长期有效'}
                              </div>
                            </td>
                            <td>
                              <div style={{ fontSize: 12 }}>{n.publishedBy || '管理员'}</div>
                              <div className="adm-hint adm-mono">{formatDateTime(n.createdAt)}</div>
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              <div className="adm-table-actions">
                                <button
                                  type="button"
                                  className="adm-btn adm-btn-xs"
                                  disabled={!canManageNotices}
                                  onClick={() => openEditNotice(n)}
                                >
                                  <SvgIcon name="edit" size={12} />
                                  <span>编辑</span>
                                </button>
                                <button
                                  type="button"
                                  className="adm-btn adm-btn-xs adm-btn-danger"
                                  disabled={!canManageNotices}
                                  onClick={() => setDeleteNoticeTarget(n)}
                                >
                                  <SvgIcon name="trash" size={12} />
                                  <span>删除</span>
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

      {/* ==================== TAB 4: DUAL APPROVAL QUEUE ==================== */}
      {activeTab === 'approvals' && (
        <>
          <div className="adm-filter-bar">
            <div className="adm-filter-group">
              <div className="adm-tabs" role="group" aria-label="工单状态筛选">
                {(
                  [
                    ['all', `全部 (${approvals.length})`],
                    ['pending', `待复核 (${pendingApprovalsCount})`],
                    ['approved', '已批准'],
                    ['rejected', '已驳回'],
                    ['expired', '已过期']
                  ] as Array<[string, string]>
                ).map(([st, label]) => (
                  <button
                    key={st}
                    type="button"
                    className={`adm-tab${approvalStatusFilter === st ? ' is-active' : ''}`}
                    onClick={() => setApprovalStatusFilter(st)}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <span className="adm-hint">
              双人复核原则：申请人本人严禁自审，须由另一位具备权限的管理员核验后执行
            </span>
          </div>

          {approvalsLoading ? (
            <div className="adm-loading-state">
              <div className="adm-spinner" />
              <div>正在加载双人复核审批队列...</div>
            </div>
          ) : approvalsError ? (
            <div className="adm-empty-state" role="alert">
              <SvgIcon name="alert" size={22} />
              <div>{approvalsError}</div>
              <button type="button" className="adm-btn adm-btn-sm" onClick={() => void loadApprovals()}>
                重试
              </button>
            </div>
          ) : filteredApprovals.length === 0 ? (
            <div className="adm-empty-state">
              <SvgIcon name="check" size={22} />
              <div>当前筛选条件下暂无双人复核工单。</div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {filteredApprovals.map((item) => {
                const st = APPROVAL_STATUS_META[item.status] || {
                  label: item.status,
                  badge: 'is-slate'
                };
                const isSelfRequester =
                  item.requesterAdminId === admin.id ||
                  (!item.requesterAdminId && item.requesterUsername === admin.username);
                const hasActionPerm = hasAdminPermission(admin, item.action as AdminPermission);
                const canDecideItem = !isSelfRequester && hasActionPerm;
                const isPending = item.status === 'pending';

                return (
                  <div key={item.id} className="adm-card">
                    <div className="adm-card-head">
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                        <span className={`adm-badge ${st.badge}`}>{st.label}</span>
                        <span style={{ fontWeight: 700, fontSize: 14 }}>{item.summary}</span>
                        <span className="adm-source-tag adm-mono">{item.action}</span>
                        <span className="adm-source-tag adm-mono">
                          {item.resourceType}
                          {item.resourceId ? `:${item.resourceId}` : ''}
                        </span>
                      </div>
                      <span className="adm-hint adm-mono">
                        截止：{formatDateTime(item.expiresAt)}
                      </span>
                    </div>

                    <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <div className="adm-kv-list">
                        <div className="adm-kv-row">
                          <span className="adm-kv-key">申请人</span>
                          <span className="adm-kv-val">
                            {item.requesterUsername || item.requesterAdminId}
                            {isSelfRequester ? '（本人）' : ''}
                          </span>
                        </div>
                        <div className="adm-kv-row">
                          <span className="adm-kv-key">发起时间</span>
                          <span className="adm-kv-val adm-mono">{formatDateTime(item.createdAt)}</span>
                        </div>
                        <div className="adm-kv-row">
                          <span className="adm-kv-key">申请理由</span>
                          <span className="adm-kv-val">{item.reason || '未填写'}</span>
                        </div>
                        {item.decidedAt && (
                          <div className="adm-kv-row">
                            <span className="adm-kv-key">复核结果</span>
                            <span className="adm-kv-val">
                              {item.approverUsername || item.approverAdminId || '复核人'} 于{' '}
                              {formatDateTime(item.decidedAt)}
                              {item.decisionNote ? ` · ${item.decisionNote}` : ''}
                            </span>
                          </div>
                        )}
                      </div>

                      {item.payloadJson !== undefined && item.payloadJson !== null && (
                        <div>
                          <div className="adm-label" style={{ marginBottom: 6 }}>
                            <span>待执行 Payload 预览</span>
                          </div>
                          <pre className="adm-pre" style={{ maxHeight: 180 }}>
                            {safePrettyJson(item.payloadJson)}
                          </pre>
                        </div>
                      )}

                      {isPending && (
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 10,
                            flexWrap: 'wrap',
                            paddingTop: 4
                          }}
                        >
                          {isSelfRequester ? (
                            <span className="adm-badge is-amber">
                              <SvgIcon name="lock" size={11} />
                              <span>双人复核禁止自审（本人发起的工单须由其他管理员审批）</span>
                            </span>
                          ) : !hasActionPerm ? (
                            <span className="adm-badge is-slate">
                              <SvgIcon name="lock" size={11} />
                              <span>当前角色无此操作审批权限</span>
                            </span>
                          ) : (
                            <span className="adm-hint">
                              请仔细核对上方 Payload 与申请理由后再做出审批决定
                            </span>
                          )}

                          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                            <button
                              type="button"
                              className="adm-btn adm-btn-sm adm-btn-danger"
                              disabled={!canDecideItem}
                              title={
                                isSelfRequester
                                  ? '双人复核禁止自审'
                                  : !hasActionPerm
                                    ? '当前角色无此操作审批权限'
                                    : undefined
                              }
                              onClick={() => {
                                setDecisionModal({ item, decision: 'reject' });
                                setDecisionNote('');
                              }}
                            >
                              <span>驳回</span>
                            </button>
                            <button
                              type="button"
                              className="adm-btn adm-btn-sm adm-btn-emerald"
                              disabled={!canDecideItem}
                              title={
                                isSelfRequester
                                  ? '双人复核禁止自审'
                                  : !hasActionPerm
                                    ? '当前角色无此操作审批权限'
                                    : undefined
                              }
                              onClick={() => {
                                setDecisionModal({ item, decision: 'approve' });
                                setDecisionNote('');
                              }}
                            >
                              <SvgIcon name="check" size={13} />
                              <span>批准并执行</span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {/* ==================== Audit Detail Drawer ==================== */}
      {selectedAudit && (
        <div
          className="adm-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="adm-audit-detail-title"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setSelectedAudit(null);
          }}
        >
          <div className="adm-drawer is-wide" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-drawer-head">
              <div>
                <h3 id="adm-audit-detail-title" className="adm-drawer-title">
                  审计日志详情 · {selectedAudit.action}
                </h3>
                <div className="adm-hint adm-mono" style={{ marginTop: 2 }}>
                  ID: {selectedAudit.id}
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭抽屉"
                onClick={() => setSelectedAudit(null)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>

            <div className="adm-drawer-body">
              {auditDetailLoading && (
                <div className="adm-hint">正在加载完整审计详情...</div>
              )}

              <div className="adm-kv-list">
                <div className="adm-kv-row">
                  <span className="adm-kv-key">操作人</span>
                  <span className="adm-kv-val">
                    {selectedAudit.actorUsername || selectedAudit.actorAdminId} ({selectedAudit.actorRole})
                  </span>
                </div>
                <div className="adm-kv-row">
                  <span className="adm-kv-key">动作与结果</span>
                  <span className="adm-kv-val">
                    <span className="adm-mono">{selectedAudit.action}</span> ·{' '}
                    {AUDIT_RESULT_META[selectedAudit.result]?.label || selectedAudit.result}
                  </span>
                </div>
                <div className="adm-kv-row">
                  <span className="adm-kv-key">目标资源</span>
                  <span className="adm-kv-val adm-mono">
                    {selectedAudit.resourceType}
                    {selectedAudit.resourceId ? ` / ${selectedAudit.resourceId}` : ''}
                  </span>
                </div>
                <div className="adm-kv-row">
                  <span className="adm-kv-key">操作理由</span>
                  <span className="adm-kv-val">{selectedAudit.operationReason || '未填写'}</span>
                </div>
                <div className="adm-kv-row">
                  <span className="adm-kv-key">二次验证 (Step-Up)</span>
                  <span className="adm-kv-val">
                    {selectedAudit.stepupVerified ? '已通过一次性高危验证' : '常规会话'}
                  </span>
                </div>
                <div className="adm-kv-row">
                  <span className="adm-kv-key">来源信息</span>
                  <span className="adm-kv-val adm-mono">
                    IP: {selectedAudit.ipMasked || '-'}
                    {selectedAudit.requestId ? ` · Req: ${selectedAudit.requestId}` : ''}
                  </span>
                </div>
                <div className="adm-kv-row">
                  <span className="adm-kv-key">记录时间</span>
                  <span className="adm-kv-val adm-mono">{formatDateTime(selectedAudit.createdAt)}</span>
                </div>
              </div>

              {/* Hash Chain Block */}
              <div className="adm-kv-list">
                <div className="adm-kv-row">
                  <span className="adm-kv-key">前序哈希 (prevHash)</span>
                  <span className="adm-kv-val adm-mono" style={{ fontSize: 11.5 }}>
                    {selectedAudit.prevHash || 'GENESIS'}
                  </span>
                </div>
                <div className="adm-kv-row">
                  <span className="adm-kv-key">本条哈希 (entryHash)</span>
                  <span className="adm-kv-val adm-mono" style={{ fontSize: 11.5 }}>
                    {selectedAudit.entryHash || '-'}
                  </span>
                </div>
              </div>

              {/* Field-level Diff summary if both are objects */}
              {auditDiffRows.length > 0 && (
                <div>
                  <div className="adm-label" style={{ marginBottom: 8 }}>
                    <span>字段级变更对比（共 {auditDiffRows.length} 项差异）</span>
                  </div>
                  <div className="adm-diff-list">
                    {auditDiffRows.map((d) => (
                      <div key={d.key} className="adm-diff-item">
                        <div className="adm-diff-head">
                          <span className="adm-cfg-key">{d.key}</span>
                        </div>
                        <div className="adm-diff-old">
                          <span className="adm-diff-sign">-</span>
                          <span>{d.before}</span>
                        </div>
                        <div className="adm-diff-new">
                          <span className="adm-diff-sign">+</span>
                          <span>{d.after}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Side-by-side Before & After JSON */}
              <div className="adm-grid-2">
                <div>
                  <div className="adm-label" style={{ marginBottom: 6 }}>
                    <span>变更前快照 (beforeJson)</span>
                  </div>
                  <pre className="adm-pre">{safePrettyJson(selectedAudit.beforeJson)}</pre>
                </div>
                <div>
                  <div className="adm-label" style={{ marginBottom: 6 }}>
                    <span>变更后快照 (afterJson)</span>
                  </div>
                  <pre className="adm-pre">{safePrettyJson(selectedAudit.afterJson)}</pre>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ==================== Restore Backup Confirmation Modal ==================== */}
      {restoreTarget && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !restoring) setRestoreTarget(null);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <h3 className="adm-modal-title">恢复系统备份</h3>
                <span className="adm-badge is-amber">[2P] 双人复核</span>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={restoring}
                onClick={() => setRestoreTarget(null)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>

            <form onSubmit={handleConfirmRestore}>
              <div className="adm-modal-body">
                <div className="adm-stepup-impact">
                  <div style={{ fontWeight: 700 }}>极高危操作警告</div>
                  <div>
                    恢复备份将用历史归档覆盖当前业务数据。提交前请确认已完成当前状态快照，该请求提交后将进入双人复核队列，需由另一位管理员批准生效。
                  </div>
                </div>

                <div className="adm-kv-list">
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">备份文件</span>
                    <span className="adm-kv-val adm-mono">{restoreTarget.filename}</span>
                  </div>
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">文件大小</span>
                    <span className="adm-kv-val adm-mono">{formatBytes(restoreTarget.sizeBytes)}</span>
                  </div>
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">SHA-256</span>
                    <span className="adm-kv-val adm-mono" style={{ fontSize: 11.5 }}>
                      {restoreTarget.sha256 || '-'}
                    </span>
                  </div>
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">创建时间</span>
                    <span className="adm-kv-val adm-mono">
                      {formatDateTime(restoreTarget.createdAt)}
                    </span>
                  </div>
                </div>

                <div className="adm-field">
                  <label className="adm-label" htmlFor="restore-phrase-input">
                    <span>
                      请手动输入确认短语 <strong className="adm-mono">RESTORE</strong> 以继续
                    </span>
                  </label>
                  <input
                    id="restore-phrase-input"
                    type="text"
                    className="adm-input adm-mono"
                    placeholder="RESTORE"
                    value={restorePhrase}
                    disabled={restoring}
                    onChange={(e) => setRestorePhrase(e.target.value)}
                  />
                </div>
              </div>

              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={restoring}
                  onClick={() => setRestoreTarget(null)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="adm-btn adm-btn-danger"
                  disabled={restoring || restorePhrase.trim() !== 'RESTORE'}
                >
                  <SvgIcon name="rotateCcw" size={13} />
                  <span>{restoring ? '提交中...' : '下一步：二次验证 [2P]'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==================== Create / Edit Notice Modal ==================== */}
      {noticeModalOpen && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !noticeSaving) setNoticeModalOpen(false);
          }}
        >
          <div className="adm-modal is-lg" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <h3 className="adm-modal-title">
                {editingNotice ? '编辑系统公告' : '发布全站系统公告'}
              </h3>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={noticeSaving}
                onClick={() => setNoticeModalOpen(false)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>

            <form onSubmit={handleSaveNotice}>
              <div className="adm-modal-body">
                <div className="adm-grid-2">
                  <div className="adm-field">
                    <label className="adm-label" htmlFor="notice-level">
                      <span>公告级别</span>
                    </label>
                    <select
                      id="notice-level"
                      className="adm-select"
                      value={noticeForm.level}
                      disabled={noticeSaving}
                      onChange={(e) =>
                        setNoticeForm((p) => ({
                          ...p,
                          level: e.target.value as 'info' | 'warn' | 'critical'
                        }))
                      }
                    >
                      <option value="info">普通通知 (info)</option>
                      <option value="warn">重要预警 (warn)</option>
                      <option value="critical">紧急公告 (critical)</option>
                    </select>
                  </div>

                  <div className="adm-field">
                    <label className="adm-label" htmlFor="notice-audience">
                      <span>投放受众</span>
                    </label>
                    <select
                      id="notice-audience"
                      className="adm-select"
                      value={noticeForm.audience}
                      disabled={noticeSaving}
                      onChange={(e) =>
                        setNoticeForm((p) => ({
                          ...p,
                          audience: e.target.value as 'all' | 'plan' | 'user'
                        }))
                      }
                    >
                      <option value="all">全站用户 (all)</option>
                      <option value="plan">指定套餐用户 (plan)</option>
                      <option value="user">指定单个用户 (user)</option>
                    </select>
                  </div>
                </div>

                {noticeForm.audience === 'plan' && (
                  <div className="adm-field">
                    <label className="adm-label" htmlFor="notice-target-plan">
                      <span>目标套餐代码</span>
                    </label>
                    <select
                      id="notice-target-plan"
                      className="adm-select adm-mono"
                      value={noticeForm.targetPlan}
                      disabled={noticeSaving}
                      onChange={(e) =>
                        setNoticeForm((p) => ({ ...p, targetPlan: e.target.value }))
                      }
                    >
                      <option value="free">free</option>
                      <option value="pro">pro</option>
                      <option value="team">team</option>
                      <option value="enterprise">enterprise</option>
                    </select>
                  </div>
                )}

                {noticeForm.audience === 'user' && (
                  <div className="adm-field">
                    <label className="adm-label" htmlFor="notice-target-user">
                      <span>目标用户 ID</span>
                    </label>
                    <input
                      id="notice-target-user"
                      type="text"
                      className="adm-input adm-mono"
                      placeholder="输入目标用户 ID"
                      value={noticeForm.targetUserId}
                      disabled={noticeSaving}
                      onChange={(e) =>
                        setNoticeForm((p) => ({ ...p, targetUserId: e.target.value }))
                      }
                    />
                  </div>
                )}

                <div className="adm-grid-2">
                  <div className="adm-field">
                    <label className="adm-label" htmlFor="notice-starts">
                      <span>生效开始时间（可选，留空立即生效）</span>
                    </label>
                    <input
                      id="notice-starts"
                      type="datetime-local"
                      className="adm-input adm-mono"
                      value={noticeForm.startsAt}
                      disabled={noticeSaving}
                      onChange={(e) => setNoticeForm((p) => ({ ...p, startsAt: e.target.value }))}
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label" htmlFor="notice-ends">
                      <span>失效结束时间（可选，留空长期有效）</span>
                    </label>
                    <input
                      id="notice-ends"
                      type="datetime-local"
                      className="adm-input adm-mono"
                      value={noticeForm.endsAt}
                      disabled={noticeSaving}
                      onChange={(e) => setNoticeForm((p) => ({ ...p, endsAt: e.target.value }))}
                    />
                  </div>
                </div>

                <div className="adm-field">
                  <label className="adm-label" htmlFor="notice-title">
                    <span>公告标题</span>
                  </label>
                  <input
                    id="notice-title"
                    type="text"
                    className="adm-input"
                    placeholder="简明扼要概括公告主题"
                    value={noticeForm.title}
                    disabled={noticeSaving}
                    onChange={(e) => setNoticeForm((p) => ({ ...p, title: e.target.value }))}
                  />
                </div>

                <div className="adm-field">
                  <label className="adm-label" htmlFor="notice-body">
                    <span>公告正文</span>
                  </label>
                  <textarea
                    id="notice-body"
                    className="adm-textarea"
                    rows={4}
                    placeholder="输入面向用户展示的完整公告说明..."
                    value={noticeForm.body}
                    disabled={noticeSaving}
                    onChange={(e) => setNoticeForm((p) => ({ ...p, body: e.target.value }))}
                  />
                </div>

                {noticeFormError && (
                  <div className="adm-err-text" role="alert">
                    {noticeFormError}
                  </div>
                )}
              </div>

              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={noticeSaving}
                  onClick={() => setNoticeModalOpen(false)}
                >
                  取消
                </button>
                <button type="submit" className="adm-btn adm-btn-primary" disabled={noticeSaving}>
                  <span>{noticeSaving ? '保存中...' : editingNotice ? '保存更新' : '发布公告'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==================== Delete Notice Confirm Modal ==================== */}
      {deleteNoticeTarget && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !deletingNotice) setDeleteNoticeTarget(null);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <h3 className="adm-modal-title">确认删除系统公告</h3>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={deletingNotice}
                onClick={() => setDeleteNoticeTarget(null)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>
            <div className="adm-modal-body">
              <div style={{ fontSize: 13, color: '#334155' }}>
                确定要删除公告 <strong>{deleteNoticeTarget.title}</strong> 吗？删除后将立即停止前端展示。
              </div>
            </div>
            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                disabled={deletingNotice}
                onClick={() => setDeleteNoticeTarget(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="adm-btn adm-btn-danger"
                disabled={deletingNotice}
                onClick={() => void handleConfirmDeleteNotice()}
              >
                <SvgIcon name="trash" size={13} />
                <span>{deletingNotice ? '删除中...' : '确认删除'}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== Dual Approval Decision Modal ==================== */}
      {decisionModal && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !deciding) setDecisionModal(null);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <h3 className="adm-modal-title">
                {decisionModal.decision === 'approve' ? '批准并执行高危操作' : '驳回双人复核申请'}
              </h3>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={deciding}
                onClick={() => setDecisionModal(null)}
              >
                <SvgIcon name="close" size={16} />
              </button>
            </div>

            <form onSubmit={handleConfirmDecision}>
              <div className="adm-modal-body">
                <div className="adm-kv-list">
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">操作摘要</span>
                    <span className="adm-kv-val">{decisionModal.item.summary}</span>
                  </div>
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">动作</span>
                    <span className="adm-kv-val adm-mono">{decisionModal.item.action}</span>
                  </div>
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">申请人</span>
                    <span className="adm-kv-val">
                      {decisionModal.item.requesterUsername || decisionModal.item.requesterAdminId}
                    </span>
                  </div>
                </div>

                <div className="adm-field">
                  <label className="adm-label" htmlFor="approval-decision-note">
                    <span>复核意见（记入不可变审计日志）</span>
                  </label>
                  <textarea
                    id="approval-decision-note"
                    className="adm-textarea"
                    rows={3}
                    placeholder={
                      decisionModal.decision === 'approve'
                        ? '可填写核验结论或确认备注...'
                        : '请填写驳回原因，便于申请人修正...'
                    }
                    value={decisionNote}
                    disabled={deciding}
                    onChange={(e) => setDecisionNote(e.target.value)}
                  />
                </div>
                {decisionModal.decision === 'approve' && (
                  <div className="adm-hint">
                    批准执行前将唤起高危操作二次验证（Step-Up），核验密码、TOTP 动态码与审批理由后执行。
                  </div>
                )}
              </div>

              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={deciding}
                  onClick={() => setDecisionModal(null)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className={`adm-btn ${
                    decisionModal.decision === 'approve' ? 'adm-btn-emerald' : 'adm-btn-danger'
                  }`}
                  disabled={deciding}
                >
                  <span>
                    {deciding
                      ? '提交中...'
                      : decisionModal.decision === 'approve'
                        ? '下一步：二次验证并执行'
                        : '确认驳回'}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default AuditOpsPage;
