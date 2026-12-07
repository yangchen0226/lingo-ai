import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../Icons';
import {
  adminApi,
  AdminApiError,
  AdminProjectDetail,
  AdminProjectItem,
  AdminProjectStatus,
  AdminProjectVersion,
  hasAdminPermission,
  PaginatedResult,
  SafePreviewTicket
} from '../adminApi';
import type { AdminPageProps } from '../AdminApp';

const PROJECT_STATUS_META: Record<
  AdminProjectStatus | string,
  { label: string; badgeClass: string }
> = {
  active: { label: '正常', badgeClass: 'is-emerald' },
  suspended: { label: '已暂停', badgeClass: 'is-amber' },
  frozen: { label: '已冻结', badgeClass: 'is-amber' },
  under_review: { label: '审核中', badgeClass: 'is-indigo' },
  takedown_451: { label: '451 下架', badgeClass: 'is-red' },
  deleted: { label: '已软删', badgeClass: 'is-slate' }
};

function extractErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof AdminApiError) return err.message;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

function normalizePaginated<T>(
  raw: PaginatedResult<T> | T[] | null | undefined,
  fallbackPage: number,
  fallbackPageSize: number
): { items: T[]; total: number; page: number; pageSize: number; totalPages: number } {
  if (Array.isArray(raw)) {
    return {
      items: raw,
      total: raw.length,
      page: fallbackPage,
      pageSize: fallbackPageSize,
      totalPages: Math.max(1, Math.ceil(raw.length / fallbackPageSize))
    };
  }
  const items = Array.isArray(raw?.items) ? raw.items : [];
  const total = typeof raw?.total === 'number' ? raw.total : items.length;
  const page = typeof raw?.page === 'number' ? raw.page : fallbackPage;
  const pageSize =
    typeof raw?.pageSize === 'number' && raw.pageSize > 0 ? raw.pageSize : fallbackPageSize;
  const totalPages =
    typeof raw?.totalPages === 'number' && raw.totalPages > 0
      ? raw.totalPages
      : Math.max(1, Math.ceil(total / pageSize));
  return { items, total, page, pageSize, totalPages };
}

function extractArray<T>(raw: { items?: T[] } | T[] | null | undefined): T[] {
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.items)) return raw.items;
  return [];
}

function formatBytes(bytes?: number | null): string {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

function formatTime(val?: string | number | null): string {
  if (!val) return '--';
  const d = typeof val === 'number' ? new Date(val < 1e12 ? val * 1000 : val) : new Date(val);
  if (Number.isNaN(d.getTime())) return String(val);
  return d.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function parseTimestampMs(val?: string | number | null): number {
  if (!val) return 0;
  if (typeof val === 'number') return val < 1e12 ? val * 1000 : val;
  const t = Date.parse(val);
  return Number.isNaN(t) ? 0 : t;
}

function formatCountdown(remainingSec: number): string {
  if (remainingSec <= 0) return '已过期';
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function getRiskMeta(score?: number | null): { label: string; cls: string; score: number } {
  const s = typeof score === 'number' && Number.isFinite(score) ? Math.round(score) : 0;
  if (s >= 80) return { label: '极高', cls: 'is-critical', score: s };
  if (s >= 60) return { label: '高危', cls: 'is-high', score: s };
  if (s >= 30) return { label: '中危', cls: 'is-med', score: s };
  return { label: '低危', cls: 'is-low', score: s };
}

function getScanStatusMeta(status?: string | null): { label: string; cls: string } {
  const s = (status || '').toLowerCase();
  if (s === 'clean' || s === 'passed' || s === 'ok') {
    return { label: '扫描通过 (clean)', cls: 'is-emerald' };
  }
  if (s === 'flagged' || s === 'blocked' || s === 'malicious') {
    return { label: '命中风险 (flagged)', cls: 'is-red' };
  }
  if (s === 'pending' || s === 'scanning') {
    return { label: '扫描中', cls: 'is-amber' };
  }
  return { label: status || '未扫描', cls: 'is-slate' };
}

// ==================== Minimal 1.75px Inline SVG Icons ====================

function SvgIcon({ children, size = 14 }: { children: React.ReactNode; size?: number }) {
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
      style={{ flexShrink: 0 }}
    >
      {children}
    </svg>
  );
}

function SearchIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </SvgIcon>
  );
}

function EyeIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.8" />
    </SvgIcon>
  );
}

function PauseCircleIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M10 9v6" />
      <path d="M14 9v6" />
    </SvgIcon>
  );
}

function TransferIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M7 8h13l-3-3" />
      <path d="M17 16H4l3 3" />
    </SvgIcon>
  );
}

// ==================== Safe Preview Sandbox Panel ====================

function SafePreviewPanel({
  ticket,
  loading,
  error,
  onReload,
  onClose
}: {
  ticket: SafePreviewTicket | null;
  loading: boolean;
  error: string | null;
  onReload: () => void;
  onClose: () => void;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!ticket) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [ticket]);

  const expiresMs = parseTimestampMs(ticket?.expiresAt);
  const remainingSec = expiresMs > 0 ? Math.max(0, Math.ceil((expiresMs - nowMs) / 1000)) : 0;
  const expired = Boolean(ticket && expiresMs > 0 && remainingSec <= 0);

  return (
    <div className="adm-preview-frame-wrap">
      <div className="adm-preview-notice">
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="adm-badge is-emerald">
            <Icon name="shield" size={11} />
            <span>
              {ticket?.isolatedOrigin ? '独立沙箱域只读隔离' : '只读沙箱隔离预览'}
            </span>
          </span>
          <span className="adm-mono" style={{ fontSize: 11 }}>
            sandbox="allow-same-origin"
          </span>
          {ticket?.sandboxPolicy && (
            <span className="adm-hint">策略：{ticket.sandboxPolicy}</span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {ticket && expiresMs > 0 && (
            <span
              className={`adm-badge ${
                expired ? 'is-red' : remainingSec <= 30 ? 'is-amber' : 'is-slate'
              }`}
            >
              <Icon name="clock" size={11} />
              <span className="adm-mono">
                {expired ? '票据已过期' : `剩余 ${formatCountdown(remainingSec)}`}
              </span>
            </span>
          )}
          <button
            type="button"
            className="adm-btn adm-btn-xs"
            disabled={loading}
            onClick={onReload}
          >
            <Icon name="refresh" size={11} className={loading ? 'adm-spin' : undefined} />
            <span>刷新票据</span>
          </button>
          <button
            type="button"
            className="adm-icon-btn"
            aria-label="收起预览"
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>

      {loading ? (
        <div className="adm-loading-state" style={{ minHeight: 280, border: 'none', borderRadius: 0 }}>
          <div className="adm-spinner" />
          <span>正在签发一次性安全预览票据...</span>
        </div>
      ) : error ? (
        <div className="adm-empty-state" style={{ minHeight: 220, border: 'none', borderRadius: 0 }}>
          <div className="adm-err-text">{error}</div>
          <button type="button" className="adm-btn adm-btn-xs" onClick={onReload}>
            重新生成票据
          </button>
        </div>
      ) : expired ? (
        <div className="adm-empty-state" style={{ minHeight: 240, border: 'none', borderRadius: 0 }}>
          <Icon name="clock" size={20} />
          <div style={{ fontWeight: 600, color: 'var(--adm-ink)' }}>安全预览票据已过期</div>
          <div className="adm-hint">为确保审核隔离安全，一次性票据仅短期有效，请重新签发。</div>
          <button type="button" className="adm-btn adm-btn-xs adm-btn-primary" onClick={onReload}>
            重新签发安全预览
          </button>
        </div>
      ) : ticket ? (
        <iframe
          key={ticket.ticket}
          className="adm-preview-iframe"
          src={ticket.previewUrl}
          sandbox="allow-same-origin"
          referrerPolicy="no-referrer"
          title="项目安全只读沙箱预览"
        />
      ) : null}
    </div>
  );
}

// ==================== Main ProjectsPage Component ====================

export function ProjectsPage({ admin, onToast, requestStepUp }: AdminPageProps) {
  const canRead = hasAdminPermission(admin, ['project:read', 'version:read']);
  const canSuspend = hasAdminPermission(admin, 'project:suspend');
  const canRestore = hasAdminPermission(admin, 'project:restore');
  const canDelete = hasAdminPermission(admin, 'project:delete');
  const canPurge = hasAdminPermission(admin, 'project:purge');
  const canTakedown451 = hasAdminPermission(admin, 'content:takedown_451');
  const canEditPolicy = hasAdminPermission(admin, ['project:suspend', 'project:force_public']);
  const canTransfer = hasAdminPermission(admin, 'project:restore');
  const canPurgeVersion = hasAdminPermission(admin, 'version:purge');

  // ---- List Filters & Pagination ----
  const [searchInput, setSearchInput] = useState('');
  const [queryText, setQueryText] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [minRiskFilter, setMinRiskFilter] = useState('');
  const [sortBy, setSortBy] = useState('updated_desc');
  const [page, setPage] = useState(1);
  const pageSize = 20;

  const [projects, setProjects] = useState<AdminProjectItem[]>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // ---- Detail Drawer ----
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AdminProjectDetail | null>(null);
  const [versions, setVersions] = useState<AdminProjectVersion[]>([]);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [mutating, setMutating] = useState(false);

  // Safe Preview State
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewTicket, setPreviewTicket] = useState<SafePreviewTicket | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const detailReqSeqRef = useRef(0);
  const previewReqSeqRef = useRef(0);
  const selectedProjectIdRef = useRef<string | null>(null);
  selectedProjectIdRef.current = selectedProjectId;

  // Policy Edit Form
  const [editName, setEditName] = useState('');
  const [editSlug, setEditSlug] = useState('');
  const [editCustomDomain, setEditCustomDomain] = useState('');
  const [editRiskLevel, setEditRiskLevel] = useState('0');
  const [editWatermark, setEditWatermark] = useState(false);
  const [editHideBadge, setEditHideBadge] = useState(false);
  const [editPasscode, setEditPasscode] = useState(false);
  const [editReason, setEditReason] = useState('');

  // ---- Modals inside ProjectsPage ----
  // 1. Suspend / Restore Modal
  const [reasonModal, setReasonModal] = useState<{
    kind: 'suspend' | 'restore';
    project: AdminProjectItem;
  } | null>(null);
  const [modalReasonText, setModalReasonText] = useState('');

  // 2. Transfer Ownership Modal
  const [transferModalOpen, setTransferModalOpen] = useState(false);
  const [transferNewOwnerId, setTransferNewOwnerId] = useState('');
  const [transferReason, setTransferReason] = useState('');

  // 3. 451 Legal Takedown Modal
  const [takedownModalOpen, setTakedownModalOpen] = useState(false);
  const [takedownClauseCode, setTakedownClauseCode] = useState('');
  const [takedownPublicMsg, setTakedownPublicMsg] = useState('');
  const [takedownAddHash, setTakedownAddHash] = useState(true);

  // 4. 3-Step Physical Purge Modal [2P]
  const [purgeModalOpen, setPurgeModalOpen] = useState(false);
  const [purgeStep, setPurgeStep] = useState<1 | 2 | 3>(1);
  const [purgeAckChecked, setPurgeAckChecked] = useState(false);
  const [purgeSlugInput, setPurgeSlugInput] = useState('');

  // ---- Loaders ----
  const loadProjects = useCallback(async () => {
    if (!canRead) return;
    setLoading(true);
    setError(null);
    try {
      const minRiskNum = minRiskFilter ? Number(minRiskFilter) : undefined;
      const res = await adminApi.listProjects({
        page,
        pageSize,
        q: queryText || undefined,
        status: statusFilter || undefined,
        minRisk: minRiskNum && Number.isFinite(minRiskNum) ? minRiskNum : undefined,
        sort: sortBy || undefined
      });
      const norm = normalizePaginated(res, page, pageSize);
      setProjects(norm.items);
      setTotal(norm.total);
      setTotalPages(norm.totalPages);
    } catch (err) {
      setError(extractErrorMessage(err, '加载项目列表失败'));
    } finally {
      setLoading(false);
    }
  }, [canRead, page, pageSize, queryText, statusFilter, minRiskFilter, sortBy]);

  const hydratePolicyForm = useCallback((proj: AdminProjectItem) => {
    setEditName(proj.name || '');
    setEditSlug(proj.slug || '');
    setEditCustomDomain(proj.customDomain || '');
    setEditRiskLevel(String(proj.riskLevel ?? 0));
    setEditWatermark(Boolean(proj.watermarkEnabled));
    setEditHideBadge(Boolean(proj.hideBrandBadge));
    setEditPasscode(Boolean(proj.passcodeEnabled));
    setEditReason('');
  }, []);

  const loadProjectDetail = useCallback(
    async (id: string) => {
      const reqSeq = ++detailReqSeqRef.current;
      setDetailLoading(true);
      setDetailError(null);
      try {
        const res = await adminApi.getProject(id);
        if (reqSeq !== detailReqSeqRef.current) return;
        setDetail(res);
        hydratePolicyForm(res);
        if (Array.isArray(res.versions) && res.versions.length > 0) {
          setVersions(
            [...res.versions].sort((a, b) => (b.versionNum ?? 0) - (a.versionNum ?? 0))
          );
        } else {
          try {
            const vRes = await adminApi.listProjectVersions(id);
            if (reqSeq !== detailReqSeqRef.current) return;
            const list = extractArray(vRes).sort(
              (a, b) => (b.versionNum ?? 0) - (a.versionNum ?? 0)
            );
            setVersions(list);
          } catch {
            if (reqSeq !== detailReqSeqRef.current) return;
            setVersions(Array.isArray(res.versions) ? res.versions : []);
          }
        }
      } catch (err) {
        if (reqSeq !== detailReqSeqRef.current) return;
        setDetailError(extractErrorMessage(err, '加载项目详情失败'));
      } finally {
        if (reqSeq === detailReqSeqRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [hydratePolicyForm]
  );

  const loadSafePreview = useCallback(async (projectId: string) => {
    const reqSeq = ++previewReqSeqRef.current;
    setPreviewOpen(true);
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const ticket = await adminApi.createSafePreviewTicket(projectId);
      if (reqSeq !== previewReqSeqRef.current) return;
      setPreviewTicket(ticket);
    } catch (err) {
      if (reqSeq !== previewReqSeqRef.current) return;
      setPreviewError(extractErrorMessage(err, '创建安全预览票据失败'));
      setPreviewTicket(null);
    } finally {
      if (reqSeq === previewReqSeqRef.current) {
        setPreviewLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects]);

  const closeDrawer = useCallback(() => {
    if (mutating) return;
    detailReqSeqRef.current += 1;
    previewReqSeqRef.current += 1;
    setSelectedProjectId(null);
    setDetail(null);
    setDetailLoading(false);
    setDetailError(null);
    setPreviewOpen(false);
    setPreviewTicket(null);
    setPreviewLoading(false);
    setPreviewError(null);
  }, [mutating]);

  useEffect(() => {
    if (!selectedProjectId) return;
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape' &&
        !e.defaultPrevented &&
        !mutating &&
        !reasonModal &&
        !transferModalOpen &&
        !takedownModalOpen &&
        !purgeModalOpen &&
        !document.querySelector('.adm-modal-backdrop')
      ) {
        closeDrawer();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    selectedProjectId,
    mutating,
    reasonModal,
    transferModalOpen,
    takedownModalOpen,
    purgeModalOpen,
    closeDrawer
  ]);

  const openDrawer = (proj: AdminProjectItem, autoPreview = false) => {
    previewReqSeqRef.current += 1;
    setSelectedProjectId(proj.id);
    setDetail({ ...proj, versions: [] });
    setVersions([]);
    setDetailError(null);
    hydratePolicyForm(proj);
    setPreviewOpen(false);
    setPreviewTicket(null);
    setPreviewLoading(false);
    setPreviewError(null);
    void loadProjectDetail(proj.id);
    if (autoPreview) {
      void loadSafePreview(proj.id);
    }
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setPage(1);
    setQueryText(searchInput.trim());
  };

  const handleResetFilters = () => {
    setSearchInput('');
    setQueryText('');
    setStatusFilter('');
    setMinRiskFilter('');
    setSortBy('updated_desc');
    setPage(1);
  };

  // ---- Project Mutations ----

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || detail.id !== selectedProjectId || !canEditPolicy || mutating) return;
    const riskNum = Number(editRiskLevel);
    if (!Number.isFinite(riskNum) || riskNum < 0 || riskNum > 100) {
      onToast('风险分必须为 0 至 100 之间的数字', 'error');
      return;
    }
    const targetProjectId = detail.id;
    setMutating(true);
    try {
      await adminApi.updateProject(targetProjectId, {
        name: editName.trim() || undefined,
        slug: editSlug.trim() || undefined,
        customDomain: editCustomDomain.trim() || null,
        riskLevel: Math.round(riskNum),
        watermarkEnabled: editWatermark,
        hideBrandBadge: editHideBadge,
        passcodeEnabled: editPasscode,
        reason: editReason.trim() || '管理员微调项目访问策略与风控属性'
      });
      onToast('项目策略与基础信息已更新', 'success');
      await Promise.all([
        selectedProjectIdRef.current === targetProjectId
          ? loadProjectDetail(targetProjectId)
          : Promise.resolve(),
        loadProjects()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '更新项目策略失败'), 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleConfirmReasonModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reasonModal || mutating) return;
    if (reasonModal.project.id !== selectedProjectId) return;
    if (reasonModal.kind === 'suspend' && !canSuspend) return;
    if (
      reasonModal.kind === 'restore' &&
      (!canRestore || (reasonModal.project.status === 'takedown_451' && !canTakedown451))
    ) {
      return;
    }
    if (modalReasonText.trim().length < 4) {
      onToast('请填写不少于 4 个字的操作原因', 'error');
      return;
    }
    const pid = reasonModal.project.id;
    setMutating(true);
    try {
      if (reasonModal.kind === 'suspend') {
        await adminApi.suspendProject(pid, modalReasonText.trim());
        onToast('项目已暂停访问', 'success');
      } else {
        await adminApi.restoreProject(pid, modalReasonText.trim());
        onToast('项目已恢复正常状态', 'success');
      }
      setReasonModal(null);
      setModalReasonText('');
      await Promise.all([
        selectedProjectIdRef.current === pid ? loadProjectDetail(pid) : Promise.resolve(),
        loadProjects()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '执行状态变更失败'), 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleConfirmTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || detail.id !== selectedProjectId || !canTransfer || mutating) return;
    if (!transferNewOwnerId.trim()) {
      onToast('请输入目标新所有者用户 ID', 'error');
      return;
    }
    if (transferReason.trim().length < 4) {
      onToast('请填写转移所有权的操作依据', 'error');
      return;
    }
    const targetProjectId = detail.id;
    setMutating(true);
    try {
      await adminApi.transferProject(
        targetProjectId,
        transferNewOwnerId.trim(),
        transferReason.trim()
      );
      setTransferModalOpen(false);
      setTransferNewOwnerId('');
      setTransferReason('');
      onToast('项目所有权已转移', 'success');
      await Promise.all([
        selectedProjectIdRef.current === targetProjectId
          ? loadProjectDetail(targetProjectId)
          : Promise.resolve(),
        loadProjects()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '转移项目所有权失败'), 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleConfirmTakedown451 = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!detail || detail.id !== selectedProjectId || !canTakedown451 || mutating) return;
    if (!takedownClauseCode.trim()) {
      onToast('请填写法律/合规条款编号', 'error');
      return;
    }
    if (!takedownPublicMsg.trim()) {
      onToast('请填写对公众展示的 HTTP 451 提示文案', 'error');
      return;
    }

    const targetProjectId = detail.id;
    const stepUp = await requestStepUp({
      title: '执行 HTTP 451 法律合规下架',
      action: 'content:takedown_451',
      resourceId: targetProjectId,
      impact: `将立即下架项目「${detail.name}」(/${detail.slug})，公开访问返回 HTTP 451 状态与法律告知文案。`,
      warnings: [
        `引用条款：${takedownClauseCode.trim()}`,
        takedownAddHash
          ? '已勾选：当前项目归档 SHA-256 将同步写入内容风控黑名单，阻止重复上传。'
          : '未勾选同步写入归档 SHA-256 黑名单。'
      ],
      confirmLabel: '验证并执行 451 下架'
    });
    if (!stepUp || selectedProjectIdRef.current !== targetProjectId) return;

    setMutating(true);
    try {
      await adminApi.takedownProject451(
        targetProjectId,
        {
          clauseCode: takedownClauseCode.trim(),
          publicMessage: takedownPublicMsg.trim(),
          reason: stepUp.reason,
          addHashBlacklist: takedownAddHash
        },
        stepUp.token
      );
      setTakedownModalOpen(false);
      setTakedownClauseCode('');
      setTakedownPublicMsg('');
      onToast('已执行 HTTP 451 法律合规下架', 'success');
      await Promise.all([
        selectedProjectIdRef.current === targetProjectId
          ? loadProjectDetail(targetProjectId)
          : Promise.resolve(),
        loadProjects()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '执行 451 下架失败'), 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleSoftDeleteProject = async () => {
    if (!detail || detail.id !== selectedProjectId || !canDelete || mutating) return;
    const targetProjectId = detail.id;
    const stepUp = await requestStepUp({
      title: '软删除项目',
      action: 'project:delete',
      resourceId: targetProjectId,
      impact: `将项目「${detail.name}」(/${detail.slug}) 标记为已软删（deleted），立即停止对外分享访问。`,
      warnings: [
        '软删除后仍保留对象存储归档与审计轨迹，必要时可通过「恢复项目」还原。',
        '如需物理不可逆擦除，请使用「物理彻底清除 [2P]」。'
      ],
      confirmLabel: '验证并软删除项目'
    });
    if (!stepUp || selectedProjectIdRef.current !== targetProjectId) return;

    setMutating(true);
    try {
      await adminApi.deleteProject(targetProjectId, stepUp.reason, stepUp.token);
      onToast('项目已软删除', 'success');
      await Promise.all([
        selectedProjectIdRef.current === targetProjectId
          ? loadProjectDetail(targetProjectId)
          : Promise.resolve(),
        loadProjects()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '软删除项目失败'), 'error');
    } finally {
      setMutating(false);
    }
  };

  const openPurgeModal = () => {
    setPurgeStep(1);
    setPurgeAckChecked(false);
    setPurgeSlugInput('');
    setPurgeModalOpen(true);
  };

  const handleExecutePhysicalPurge = async () => {
    if (!detail || detail.id !== selectedProjectId || !canPurge || mutating) return;
    if (purgeSlugInput !== detail.slug) {
      onToast('输入的项目 Slug 与目标不匹配', 'error');
      return;
    }

    const targetProjectId = detail.id;
    const targetSlug = detail.slug;
    const stepUp = await requestStepUp({
      title: `物理彻底清除项目 [2P] · ${targetSlug}`,
      action: 'project:purge',
      resourceId: targetProjectId,
      dualApproval: true,
      impact: `将永久物理删除项目「${detail.name}」(/${targetSlug}) 下的全部 ${detail.versionCount} 个版本、${formatBytes(detail.totalStorageBytes)} 归档文件及关联批注。`,
      warnings: [
        '物理清除为不可逆破坏性操作，无法从回收站还原！',
        '此操作受 [2P] 双人复核强制管控，提交后需第二位管理员审批方可执行最终擦除。'
      ],
      confirmLabel: '验证并提交物理清除 [2P]'
    });
    if (!stepUp || selectedProjectIdRef.current !== targetProjectId) return;

    setMutating(true);
    try {
      const res = await adminApi.purgeProject(
        targetProjectId,
        targetSlug,
        stepUp.reason,
        stepUp.token
      );
      setPurgeModalOpen(false);
      if (res.approvalId || res.status === 'pending_approval') {
        onToast(
          `物理清除申请已进入双人复核队列${res.approvalId ? `（审批单 ${res.approvalId}）` : ''}`,
          'info'
        );
      } else {
        onToast('项目物理清除指令已执行完成', 'success');
      }
      await Promise.all([
        selectedProjectIdRef.current === targetProjectId
          ? loadProjectDetail(targetProjectId)
          : Promise.resolve(),
        loadProjects()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '提交物理彻底清除失败'), 'error');
    } finally {
      setMutating(false);
    }
  };

  const handlePurgeVersion = async (ver: AdminProjectVersion) => {
    if (!detail || detail.id !== selectedProjectId || !canPurgeVersion || mutating || ver.isPurged) return;
    const targetProjectId = detail.id;
    const stepUp = await requestStepUp({
      title: `物理清理项目版本 · v${ver.versionNum}`,
      action: 'version:purge',
      resourceId: ver.id,
      impact: `将物理擦除项目「${detail.name}」的 v${ver.versionNum} 归档（${ver.originalFilename}，${formatBytes(ver.sizeBytes)}）。`,
      warnings: [
        '版本静态文件与压缩包将被永久移除，仅保留版本元数据与 SHA-256 哈希用于合规审计。',
        '若该版本含违规内容，建议结合黑名单阻断二次上传。'
      ],
      confirmLabel: '验证并清理该版本'
    });
    if (!stepUp || selectedProjectIdRef.current !== targetProjectId) return;

    setMutating(true);
    try {
      await adminApi.purgeVersion(ver.id, stepUp.reason, stepUp.token);
      onToast(`版本 v${ver.versionNum} 已物理清理`, 'success');
      await Promise.all([
        selectedProjectIdRef.current === targetProjectId
          ? loadProjectDetail(targetProjectId)
          : Promise.resolve(),
        loadProjects()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '物理清理版本失败'), 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleCopyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onToast(`已复制${label}`, 'success');
    } catch {
      onToast(`无法访问剪贴板，请手动复制${label}`, 'error');
    }
  };

  const canShowSuspend = useMemo(
    () =>
      Boolean(
        detail &&
          canSuspend &&
          (detail.status === 'active' || detail.status === 'under_review')
      ),
    [detail, canSuspend]
  );

  const canShowRestore = useMemo(
    () =>
      Boolean(
        detail &&
          canRestore &&
          detail.status !== 'active' &&
          (detail.status !== 'takedown_451' || canTakedown451)
      ),
    [detail, canRestore, canTakedown451]
  );

  if (!canRead) {
    return (
      <div className="adm-page">
        <div className="adm-page-head">
          <div>
            <h1 className="adm-page-title">项目与版本治理</h1>
            <p className="adm-page-sub">托管项目巡检、只读沙箱安全预览、451 法律下架与版本物理清理</p>
          </div>
        </div>
        <div className="adm-empty-state">
          <Icon name="lock" size={22} />
          <div>当前管理员角色无项目与版本查看权限（需要 project:read 或 version:read）。</div>
        </div>
      </div>
    );
  }

  return (
    <div className="adm-page">
      {/* Page Header */}
      <div className="adm-page-head">
        <div>
          <h1 className="adm-page-title">项目与版本治理</h1>
          <p className="adm-page-sub">
            托管项目风控巡检、只读沙箱安全预览、策略微调、451 法律下架与版本归档物理清理
          </p>
        </div>
        <div className="adm-page-actions">
          <button
            type="button"
            className="adm-btn adm-btn-sm"
            disabled={loading}
            onClick={() => void loadProjects()}
          >
            <Icon name="refresh" size={13} className={loading ? 'adm-spin' : undefined} />
            <span>刷新列表</span>
          </button>
        </div>
      </div>

      {/* Filter Bar */}
      <form className="adm-filter-bar" onSubmit={handleSearchSubmit}>
        <div className="adm-filter-group">
          <div className="adm-input-with-icon" style={{ width: 250, maxWidth: '100%' }}>
            <span className="adm-input-prefix-icon">
              <SearchIcon size={14} />
            </span>
            <input
              type="text"
              className="adm-input"
              style={{ height: 36 }}
              placeholder="搜索项目名 / Slug / 项目 ID"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
            />
          </div>

          <select
            className="adm-select"
            style={{ width: 142 }}
            aria-label="项目状态筛选"
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value);
              setPage(1);
            }}
          >
            <option value="">全部状态</option>
            <option value="active">正常 (active)</option>
            <option value="suspended">已暂停 (suspended)</option>
            <option value="frozen">已冻结 (frozen)</option>
            <option value="under_review">审核中 (under_review)</option>
            <option value="takedown_451">451 下架 (takedown_451)</option>
            <option value="deleted">已软删 (deleted)</option>
          </select>

          <select
            className="adm-select"
            style={{ width: 146 }}
            aria-label="最低风险分筛选"
            value={minRiskFilter}
            onChange={(e) => {
              setMinRiskFilter(e.target.value);
              setPage(1);
            }}
          >
            <option value="">风险分不限</option>
            <option value="30">风险分 &gt;= 30 (中危+)</option>
            <option value="60">风险分 &gt;= 60 (高危+)</option>
            <option value="80">风险分 &gt;= 80 (极高)</option>
          </select>

          <select
            className="adm-select"
            style={{ width: 150 }}
            aria-label="排序方式"
            value={sortBy}
            onChange={(e) => {
              setSortBy(e.target.value);
              setPage(1);
            }}
          >
            <option value="updated_desc">最近更新降序</option>
            <option value="risk_desc">风险分降序</option>
            <option value="views_desc">总访问量降序</option>
            <option value="storage_desc">存储体积降序</option>
            <option value="created_desc">创建时间降序</option>
          </select>
        </div>

        <div className="adm-page-actions">
          <button type="submit" className="adm-btn adm-btn-sm adm-btn-primary">
            查询
          </button>
          <button
            type="button"
            className="adm-btn adm-btn-sm adm-btn-ghost"
            onClick={handleResetFilters}
          >
            重置
          </button>
        </div>
      </form>

      {/* Projects Table Card */}
      <div className="adm-card">
        {error ? (
          <div className="adm-empty-state" style={{ border: 'none', background: 'transparent' }}>
            <Icon name="shield" size={22} />
            <div style={{ fontWeight: 600, color: 'var(--adm-ink)' }}>加载项目列表失败</div>
            <div className="adm-hint">{error}</div>
            <button
              type="button"
              className="adm-btn adm-btn-sm"
              onClick={() => void loadProjects()}
            >
              重试
            </button>
          </div>
        ) : loading && projects.length === 0 ? (
          <div className="adm-loading-state" style={{ border: 'none', background: 'transparent' }}>
            <div className="adm-spinner" />
            <span>正在加载项目数据...</span>
          </div>
        ) : (
          <>
            <div className="adm-table-wrap">
              <table className="adm-table">
                <thead>
                  <tr>
                    <th>项目名与 Slug</th>
                    <th>所属用户</th>
                    <th>状态</th>
                    <th>风险分</th>
                    <th>版本</th>
                    <th>总存储</th>
                    <th>总访问量</th>
                    <th>分享策略</th>
                    <th style={{ textAlign: 'right' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {projects.length === 0 ? (
                    <tr>
                      <td colSpan={9} className="adm-table-empty">
                        暂无符合条件的项目记录
                      </td>
                    </tr>
                  ) : (
                    projects.map((proj) => {
                      const statusInfo = PROJECT_STATUS_META[proj.status] || {
                        label: proj.status,
                        badgeClass: 'is-slate'
                      };
                      const risk = getRiskMeta(proj.riskLevel);
                      return (
                        <tr
                          key={proj.id}
                          className={`is-clickable${selectedProjectId === proj.id ? ' is-selected' : ''}`}
                          onClick={() => openDrawer(proj, false)}
                        >
                          <td>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <span style={{ fontWeight: 650 }}>{proj.name}</span>
                                {(proj.openReportCount ?? 0) > 0 && (
                                  <span className="adm-badge is-red">
                                    举报 {proj.openReportCount}
                                  </span>
                                )}
                              </div>
                              <span className="adm-mono adm-hint" style={{ fontSize: 11.5 }}>
                                /{proj.slug}
                              </span>
                            </div>
                          </td>
                          <td>
                            <div style={{ fontSize: 12.5, fontWeight: 550 }}>
                              {proj.ownerName || proj.ownerId}
                            </div>
                            {proj.ownerPhoneMasked && (
                              <div className="adm-mono adm-hint" style={{ fontSize: 11 }}>
                                {proj.ownerPhoneMasked}
                              </div>
                            )}
                          </td>
                          <td>
                            <span className={`adm-badge ${statusInfo.badgeClass}`}>
                              {statusInfo.label}
                            </span>
                          </td>
                          <td>
                            <span className={`adm-risk-pill ${risk.cls}`}>
                              <span>{risk.score}</span>
                              <span>{risk.label}</span>
                            </span>
                          </td>
                          <td className="adm-mono" style={{ fontSize: 12.5 }}>
                            v{proj.currentVersion ?? 0}
                            <span className="adm-hint"> / {proj.versionCount ?? 0}版</span>
                          </td>
                          <td className="adm-mono" style={{ fontSize: 12.5 }}>
                            {formatBytes(proj.totalStorageBytes)}
                          </td>
                          <td className="adm-num">
                            <div>{(proj.totalViews ?? 0).toLocaleString('zh-CN')}</div>
                            {typeof proj.pinCount === 'number' && (
                              <div className="adm-hint" style={{ fontSize: 11 }}>
                                {proj.pinCount} 批注
                              </div>
                            )}
                          </td>
                          <td>
                            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                              {proj.passcodeEnabled && (
                                <span className="adm-badge is-indigo">口令</span>
                              )}
                              {proj.watermarkEnabled && (
                                <span className="adm-badge is-amber">水印</span>
                              )}
                              {proj.customDomain && (
                                <span className="adm-badge is-emerald" title={proj.customDomain}>
                                  自定义域
                                </span>
                              )}
                              {proj.hideBrandBadge && (
                                <span className="adm-badge is-slate">去徽标</span>
                              )}
                              {!proj.passcodeEnabled &&
                                !proj.watermarkEnabled &&
                                !proj.customDomain &&
                                !proj.hideBrandBadge && (
                                  <span className="adm-hint">默认公开</span>
                                )}
                            </div>
                          </td>
                          <td
                            style={{ textAlign: 'right' }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <div className="adm-table-actions">
                              <button
                                type="button"
                                className="adm-btn adm-btn-xs"
                                onClick={() => openDrawer(proj, true)}
                              >
                                <EyeIcon size={12} />
                                <span>安全预览</span>
                              </button>
                              <button
                                type="button"
                                className="adm-btn adm-btn-xs adm-btn-ghost"
                                onClick={() => openDrawer(proj, false)}
                              >
                                治理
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

            <div className="adm-pagination">
              <span>
                共 <strong className="adm-num">{total}</strong> 个项目 · 第{' '}
                <span className="adm-num">{page}</span> /{' '}
                <span className="adm-num">{totalPages}</span> 页
              </span>
              <div className="adm-pagination-btns">
                <button
                  type="button"
                  className="adm-btn adm-btn-xs"
                  disabled={page <= 1 || loading}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                >
                  上一页
                </button>
                <button
                  type="button"
                  className="adm-btn adm-btn-xs"
                  disabled={page >= totalPages || loading}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                >
                  下一页
                </button>
              </div>
            </div>
          </>
        )}
      </div>

      {/* ==================== Wide Project Governance Drawer ==================== */}
      {selectedProjectId && (
        <div
          className="adm-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="项目与版本治理详情"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeDrawer();
          }}
        >
          <div className="adm-drawer is-wide" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-drawer-head">
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <h2 className="adm-drawer-title">{detail?.name || '项目详情'}</h2>
                  {detail && (
                    <>
                      <span
                        className={`adm-badge ${
                          (PROJECT_STATUS_META[detail.status] || { badgeClass: 'is-slate' })
                            .badgeClass
                        }`}
                      >
                        {(PROJECT_STATUS_META[detail.status] || { label: detail.status }).label}
                      </span>
                      <span className={`adm-risk-pill ${getRiskMeta(detail.riskLevel).cls}`}>
                        风险分 {getRiskMeta(detail.riskLevel).score}
                      </span>
                    </>
                  )}
                </div>
                <div className="adm-mono adm-hint" style={{ marginTop: 2 }}>
                  ID: {selectedProjectId}
                  {detail?.slug ? ` · /${detail.slug}` : ''}
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭抽屉"
                onClick={closeDrawer}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div className="adm-drawer-body">
              {detailLoading && !detail ? (
                <div className="adm-loading-state">
                  <div className="adm-spinner" />
                  <span>正在加载项目与版本数据...</span>
                </div>
              ) : detailError && !detail ? (
                <div className="adm-empty-state">
                  <div className="adm-err-text">{detailError}</div>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    onClick={() => void loadProjectDetail(selectedProjectId)}
                  >
                    重试
                  </button>
                </div>
              ) : detail ? (
                <>
                  {detailError && (
                    <div className="adm-err-text" role="alert">
                      详情同步警告：{detailError}
                    </div>
                  )}

                  {/* Top Quick Action Bar */}
                  <div
                    className="adm-card"
                    style={{
                      padding: '12px 14px',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap'
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="adm-btn adm-btn-sm adm-btn-primary"
                        disabled={previewLoading}
                        onClick={() => void loadSafePreview(detail.id)}
                      >
                        <EyeIcon size={13} />
                        <span>{previewOpen ? '刷新安全预览' : '安全预览'}</span>
                      </button>

                      {canShowSuspend && (
                        <button
                          type="button"
                          className="adm-btn adm-btn-sm"
                          disabled={mutating}
                          onClick={() => {
                            setModalReasonText('');
                            setReasonModal({ kind: 'suspend', project: detail });
                          }}
                        >
                          <PauseCircleIcon size={13} />
                          <span>暂停挂起</span>
                        </button>
                      )}

                      {canShowRestore && (
                        <button
                          type="button"
                          className="adm-btn adm-btn-sm adm-btn-emerald"
                          disabled={mutating}
                          onClick={() => {
                            setModalReasonText('');
                            setReasonModal({ kind: 'restore', project: detail });
                          }}
                        >
                          <Icon name="check" size={13} />
                          <span>恢复项目</span>
                        </button>
                      )}

                      {canTransfer && (
                        <button
                          type="button"
                          className="adm-btn adm-btn-sm"
                          disabled={mutating}
                          onClick={() => {
                            setTransferNewOwnerId('');
                            setTransferReason('');
                            setTransferModalOpen(true);
                          }}
                        >
                          <TransferIcon size={13} />
                          <span>转移所有权</span>
                        </button>
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      {canTakedown451 && detail.status !== 'takedown_451' && (
                        <button
                          type="button"
                          className="adm-btn adm-btn-sm adm-btn-danger"
                          disabled={mutating}
                          onClick={() => {
                            setTakedownClauseCode('');
                            setTakedownPublicMsg(
                              '因法律法规及平台安全合规要求，该内容已被依法停止访问（HTTP 451）。'
                            );
                            setTakedownAddHash(true);
                            setTakedownModalOpen(true);
                          }}
                        >
                          <Icon name="shield" size={13} />
                          <span>451 法律下架</span>
                        </button>
                      )}

                      {canDelete && detail.status !== 'deleted' && (
                        <button
                          type="button"
                          className="adm-btn adm-btn-sm adm-btn-danger"
                          disabled={mutating}
                          onClick={() => void handleSoftDeleteProject()}
                        >
                          <Icon name="trash" size={13} />
                          <span>软删除</span>
                        </button>
                      )}

                      {canPurge && (
                        <button
                          type="button"
                          className="adm-btn adm-btn-sm adm-btn-danger"
                          disabled={mutating}
                          onClick={openPurgeModal}
                        >
                          <Icon name="lock" size={13} />
                          <span>物理彻底清除 [2P]</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Safe Preview Sandbox Frame */}
                  {previewOpen && (
                    <SafePreviewPanel
                      ticket={previewTicket}
                      loading={previewLoading}
                      error={previewError}
                      onReload={() => void loadSafePreview(detail.id)}
                      onClose={() => {
                        previewReqSeqRef.current += 1;
                        setPreviewOpen(false);
                        setPreviewLoading(false);
                      }}
                    />
                  )}

                  {/* Suspend / Takedown Reason Callout */}
                  {detail.suspendReason && (
                    <div className="adm-stepup-impact">
                      <div style={{ fontWeight: 650 }}>当前管控说明</div>
                      <div>{detail.suspendReason}</div>
                    </div>
                  )}

                  {/* Overview Metadata */}
                  <div className="adm-grid-2">
                    <div className="adm-kv-list">
                      <div className="adm-kv-row">
                        <span className="adm-kv-key">所属用户</span>
                        <span className="adm-kv-val">
                          {detail.ownerName || detail.ownerId}
                          {detail.ownerPhoneMasked ? ` (${detail.ownerPhoneMasked})` : ''}
                        </span>
                      </div>
                      <div className="adm-kv-row">
                        <span className="adm-kv-key">所有者 ID</span>
                        <span className="adm-kv-val adm-mono">{detail.ownerId}</span>
                      </div>
                      <div className="adm-kv-row">
                        <span className="adm-kv-key">版本 / 存储占用</span>
                        <span className="adm-kv-val adm-mono">
                          v{detail.currentVersion} ({detail.versionCount} 版) ·{' '}
                          {formatBytes(detail.totalStorageBytes)}
                        </span>
                      </div>
                      <div className="adm-kv-row">
                        <span className="adm-kv-key">创建 / 最近更新</span>
                        <span className="adm-kv-val">
                          {formatTime(detail.createdAt)} / {formatTime(detail.updatedAt)}
                        </span>
                      </div>
                    </div>

                    <div className="adm-kv-list">
                      <div className="adm-kv-row">
                        <span className="adm-kv-key">累计访问量</span>
                        <span className="adm-kv-val adm-num">
                          {(detail.totalViews ?? 0).toLocaleString('zh-CN')} 次
                        </span>
                      </div>
                      <div className="adm-kv-row">
                        <span className="adm-kv-key">最近访问时间</span>
                        <span className="adm-kv-val">{formatTime(detail.lastVisitAt)}</span>
                      </div>
                      <div className="adm-kv-row">
                        <span className="adm-kv-key">批注统计</span>
                        <span className="adm-kv-val adm-num">
                          {detail.pinsSummary
                            ? `总 ${detail.pinsSummary.total} · 待办 ${detail.pinsSummary.open} · 已解决 ${detail.pinsSummary.resolved} · 已隐藏 ${detail.pinsSummary.hidden}`
                            : `${detail.pinCount ?? 0} 条`}
                        </span>
                      </div>
                      <div className="adm-kv-row">
                        <span className="adm-kv-key">关联未处理举报</span>
                        <span className="adm-kv-val adm-num">
                          {detail.openReportCount ?? (detail.reports || []).length} 条
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Policy Adjustment Section */}
                  <form className="adm-card" onSubmit={(e) => void handleSavePolicy(e)}>
                    <div className="adm-card-head">
                      <h3 className="adm-card-title">
                        <Icon name="sliders" size={14} />
                        <span>项目属性与分享策略微调</span>
                      </h3>
                      {!canEditPolicy && <span className="adm-hint">只读模式（无修改权限）</span>}
                    </div>
                    <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <div className="adm-grid-2">
                        <div className="adm-field">
                          <label className="adm-label">项目名称</label>
                          <input
                            type="text"
                            className="adm-input"
                            disabled={!canEditPolicy || mutating}
                            value={editName}
                            onChange={(e) => setEditName(e.target.value)}
                          />
                        </div>
                        <div className="adm-field">
                          <label className="adm-label">访问路径 Slug</label>
                          <input
                            type="text"
                            className="adm-input adm-mono"
                            disabled={!canEditPolicy || mutating}
                            value={editSlug}
                            onChange={(e) => setEditSlug(e.target.value)}
                          />
                        </div>
                      </div>

                      <div className="adm-grid-2">
                        <div className="adm-field">
                          <label className="adm-label">自定义域名（留空解除）</label>
                          <input
                            type="text"
                            className="adm-input adm-mono"
                            placeholder="例如 demo.example.com"
                            disabled={!canEditPolicy || mutating}
                            value={editCustomDomain}
                            onChange={(e) => setEditCustomDomain(e.target.value)}
                          />
                        </div>
                        <div className="adm-field">
                          <label className="adm-label">风控风险分（0 - 100）</label>
                          <input
                            type="number"
                            min={0}
                            max={100}
                            className="adm-input adm-mono"
                            disabled={!canEditPolicy || mutating}
                            value={editRiskLevel}
                            onChange={(e) => setEditRiskLevel(e.target.value)}
                          />
                        </div>
                      </div>

                      <div
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                          gap: 10
                        }}
                      >
                        <div
                          style={{
                            padding: '9px 12px',
                            borderRadius: 10,
                            border: '1px solid var(--adm-line)',
                            background: 'rgba(248, 250, 252, 0.72)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8
                          }}
                        >
                          <span style={{ fontSize: 12.5, fontWeight: 550 }}>访问口令保护</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={editPasscode}
                            className={`adm-switch${editPasscode ? ' is-on' : ''}`}
                            disabled={!canEditPolicy || mutating}
                            onClick={() => setEditPasscode((v) => !v)}
                          >
                            <span />
                          </button>
                        </div>

                        <div
                          style={{
                            padding: '9px 12px',
                            borderRadius: 10,
                            border: '1px solid var(--adm-line)',
                            background: 'rgba(248, 250, 252, 0.72)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8
                          }}
                        >
                          <span style={{ fontSize: 12.5, fontWeight: 550 }}>防伪水印叠加</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={editWatermark}
                            className={`adm-switch${editWatermark ? ' is-on' : ''}`}
                            disabled={!canEditPolicy || mutating}
                            onClick={() => setEditWatermark((v) => !v)}
                          >
                            <span />
                          </button>
                        </div>

                        <div
                          style={{
                            padding: '9px 12px',
                            borderRadius: 10,
                            border: '1px solid var(--adm-line)',
                            background: 'rgba(248, 250, 252, 0.72)',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8
                          }}
                        >
                          <span style={{ fontSize: 12.5, fontWeight: 550 }}>隐藏品牌徽标</span>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={editHideBadge}
                            className={`adm-switch${editHideBadge ? ' is-on' : ''}`}
                            disabled={!canEditPolicy || mutating}
                            onClick={() => setEditHideBadge((v) => !v)}
                          >
                            <span />
                          </button>
                        </div>
                      </div>

                      <div className="adm-field">
                        <label className="adm-label">调整理由（写入审计日志）</label>
                        <input
                          type="text"
                          className="adm-input"
                          placeholder="选填，描述策略变更依据"
                          disabled={!canEditPolicy || mutating}
                          value={editReason}
                          onChange={(e) => setEditReason(e.target.value)}
                        />
                      </div>

                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <button
                          type="submit"
                          className="adm-btn adm-btn-sm adm-btn-primary"
                          disabled={!canEditPolicy || mutating}
                        >
                          {mutating ? '保存中...' : '保存策略微调'}
                        </button>
                      </div>
                    </div>
                  </form>

                  {/* Versions Timeline */}
                  <div className="adm-card">
                    <div className="adm-card-head">
                      <h3 className="adm-card-title">
                        <Icon name="history" size={14} />
                        <span>版本归档时间线</span>
                      </h3>
                      <span className="adm-hint adm-num">共 {versions.length} 个版本</span>
                    </div>

                    <div className="adm-card-body">
                      {versions.length === 0 ? (
                        <div className="adm-hint">暂无历史版本记录。</div>
                      ) : (
                        <div className="adm-timeline">
                          {versions.map((ver) => {
                            const scan = getScanStatusMeta(ver.scanStatus);
                            const isCurrent = ver.versionNum === detail.currentVersion;
                            return (
                              <div
                                key={ver.id}
                                className="adm-timeline-item"
                                style={{ alignItems: 'flex-start', flexWrap: 'wrap' }}
                              >
                                <div
                                  style={{
                                    flex: '1 1 360px',
                                    minWidth: 0,
                                    display: 'flex',
                                    flexDirection: 'column',
                                    gap: 5
                                  }}
                                >
                                  <div
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      gap: 7,
                                      flexWrap: 'wrap'
                                    }}
                                  >
                                    <span className="adm-badge is-slate adm-mono">
                                      v{ver.versionNum}
                                    </span>
                                    {isCurrent && (
                                      <span className="adm-badge is-emerald">当前版本</span>
                                    )}
                                    <span className={`adm-badge ${scan.cls}`}>{scan.label}</span>
                                    {ver.isPurged && (
                                      <span className="adm-badge is-red">已物理清理</span>
                                    )}
                                    <span
                                      style={{
                                        fontWeight: 600,
                                        fontSize: 13,
                                        color: 'var(--adm-ink)'
                                      }}
                                    >
                                      {ver.originalFilename}
                                    </span>
                                  </div>

                                  <div
                                    className="adm-hint"
                                    style={{
                                      display: 'flex',
                                      gap: 12,
                                      flexWrap: 'wrap',
                                      alignItems: 'center'
                                    }}
                                  >
                                    <span>入口：{ver.entryFile || 'index.html'}</span>
                                    <span className="adm-num">{ver.fileCount} 个文件</span>
                                    <span className="adm-mono">{formatBytes(ver.sizeBytes)}</span>
                                    <span>{formatTime(ver.createdAt)}</span>
                                  </div>

                                  {ver.archiveSha256 && (
                                    <div
                                      style={{
                                        display: 'flex',
                                        alignItems: 'center',
                                        gap: 6,
                                        fontSize: 11.5,
                                        color: 'var(--adm-muted)'
                                      }}
                                    >
                                      <span>SHA-256:</span>
                                      <span className="adm-mono">
                                        {ver.archiveSha256.slice(0, 16)}...
                                      </span>
                                      <button
                                        type="button"
                                        className="adm-link"
                                        style={{ fontSize: 11.5 }}
                                        onClick={() =>
                                          void handleCopyText(ver.archiveSha256!, '完整 SHA-256')
                                        }
                                      >
                                        复制完整哈希
                                      </button>
                                    </div>
                                  )}

                                  {ver.scanDetail && (
                                    <div className="adm-err-text" style={{ fontSize: 11.5 }}>
                                      扫描备注：{ver.scanDetail}
                                    </div>
                                  )}

                                  {ver.changelog && (
                                    <div className="adm-hint">变更说明：{ver.changelog}</div>
                                  )}
                                </div>

                                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                                  {canPurgeVersion && !ver.isPurged && (
                                    <button
                                      type="button"
                                      className="adm-btn adm-btn-xs adm-btn-danger"
                                      disabled={mutating}
                                      onClick={() => void handlePurgeVersion(ver)}
                                    >
                                      <Icon name="trash" size={12} />
                                      <span>物理清理</span>
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  </div>
                </>
              ) : null}
            </div>

            <div className="adm-drawer-foot">
              <button type="button" className="adm-btn adm-btn-sm" onClick={closeDrawer}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== Suspend / Restore Modal ==================== */}
      {reasonModal && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !mutating) setReasonModal(null);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <h3 className="adm-modal-title">
                {reasonModal.kind === 'suspend'
                  ? `暂停挂起项目 · ${reasonModal.project.name}`
                  : `恢复项目正常访问 · ${reasonModal.project.name}`}
              </h3>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={mutating}
                onClick={() => setReasonModal(null)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <form onSubmit={(e) => void handleConfirmReasonModal(e)}>
              <div className="adm-modal-body">
                <div className="adm-hint">
                  {reasonModal.kind === 'suspend'
                    ? '暂停后，该项目公开分享链接将立即停止访问，直到管理员重新恢复。'
                    : '恢复后，该项目将重新恢复为 active 正常访问状态。'}
                </div>
                <div className="adm-field">
                  <label className="adm-label">操作原因（写入审计日志）</label>
                  <textarea
                    className="adm-textarea"
                    placeholder="请填写明确的操作依据或关联工单编号"
                    disabled={mutating}
                    value={modalReasonText}
                    onChange={(e) => setModalReasonText(e.target.value)}
                  />
                </div>
              </div>
              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={mutating}
                  onClick={() => setReasonModal(null)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className={`adm-btn ${
                    reasonModal.kind === 'suspend' ? 'adm-btn-danger' : 'adm-btn-emerald'
                  }`}
                  disabled={mutating}
                >
                  {mutating
                    ? '提交中...'
                    : reasonModal.kind === 'suspend'
                      ? '确认暂停项目'
                      : '确认恢复项目'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==================== Transfer Ownership Modal ==================== */}
      {transferModalOpen && detail && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !mutating) setTransferModalOpen(false);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <h3 className="adm-modal-title">转移项目所有权 · {detail.name}</h3>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={mutating}
                onClick={() => setTransferModalOpen(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <form onSubmit={(e) => void handleConfirmTransfer(e)}>
              <div className="adm-modal-body">
                <div className="adm-kv-list">
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">当前所有者 ID</span>
                    <span className="adm-kv-val adm-mono">{detail.ownerId}</span>
                  </div>
                </div>
                <div className="adm-field">
                  <label className="adm-label">目标新所有者用户 ID</label>
                  <input
                    type="text"
                    className="adm-input adm-mono"
                    placeholder="输入目标用户的完整 userId"
                    disabled={mutating}
                    value={transferNewOwnerId}
                    onChange={(e) => setTransferNewOwnerId(e.target.value)}
                  />
                </div>
                <div className="adm-field">
                  <label className="adm-label">转移依据与原因</label>
                  <textarea
                    className="adm-textarea"
                    placeholder="例如：企业离职交接工单 #1024"
                    disabled={mutating}
                    value={transferReason}
                    onChange={(e) => setTransferReason(e.target.value)}
                  />
                </div>
              </div>
              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={mutating}
                  onClick={() => setTransferModalOpen(false)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="adm-btn adm-btn-primary"
                  disabled={mutating}
                >
                  {mutating ? '转移中...' : '确认转移所有权'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==================== 451 Legal Takedown Modal ==================== */}
      {takedownModalOpen && detail && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !mutating) setTakedownModalOpen(false);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <span className="adm-modal-icon">
                  <Icon name="shield" size={15} />
                </span>
                <div>
                  <h3 className="adm-modal-title">451 法律合规下架</h3>
                  <div className="adm-stepup-meta">
                    <span className="adm-badge is-red">HTTP 451 Unavailable For Legal Reasons</span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={mutating}
                onClick={() => setTakedownModalOpen(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <form onSubmit={(e) => void handleConfirmTakedown451(e)}>
              <div className="adm-modal-body">
                <div className="adm-field">
                  <label className="adm-label">法律/合规条款编号（clauseCode）</label>
                  <input
                    type="text"
                    className="adm-input"
                    placeholder="例如：网络安全法第47条 / 民法典第1195条 / 平台安全规范 3.2"
                    disabled={mutating}
                    value={takedownClauseCode}
                    onChange={(e) => setTakedownClauseCode(e.target.value)}
                  />
                </div>
                <div className="adm-field">
                  <label className="adm-label">对外公开展示的 451 提示文案</label>
                  <textarea
                    className="adm-textarea"
                    disabled={mutating}
                    value={takedownPublicMsg}
                    onChange={(e) => setTakedownPublicMsg(e.target.value)}
                  />
                </div>
                <label className="adm-checkbox-row">
                  <input
                    type="checkbox"
                    checked={takedownAddHash}
                    onChange={(e) => setTakedownAddHash(e.target.checked)}
                  />
                  <span>同步将当前项目归档 SHA-256 加入内容风控黑名单，防止重复上传</span>
                </label>
                <div className="adm-hint">
                  点击下一步将唤起二次身份验证（Step-Up），并记录完整内部执法依据。
                </div>
              </div>
              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={mutating}
                  onClick={() => setTakedownModalOpen(false)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="adm-btn adm-btn-danger"
                  disabled={mutating}
                >
                  <Icon name="lock" size={13} />
                  <span>下一步：二次验证并下架</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==================== 3-Step Physical Purge Modal [2P] ==================== */}
      {purgeModalOpen && detail && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !mutating) setPurgeModalOpen(false);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <span className="adm-modal-icon">
                  <Icon name="trash" size={15} />
                </span>
                <div>
                  <h3 className="adm-modal-title">物理彻底清除项目</h3>
                  <div className="adm-stepup-meta">
                    <span className="adm-badge is-red">不可逆擦除</span>
                    <span className="adm-badge is-amber">[2P] 双人复核</span>
                    <span className="adm-badge is-slate">步骤 {purgeStep} / 3</span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={mutating}
                onClick={() => setPurgeModalOpen(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div className="adm-modal-body">
              {/* Step Indicator */}
              <div className="adm-step-indicator">
                <span className={`adm-step-pill${purgeStep === 1 ? ' is-active' : ' is-done'}`}>
                  1. 影响确认
                </span>
                <span className={`adm-step-pill${purgeStep === 2 ? ' is-active' : purgeStep > 2 ? ' is-done' : ''}`}>
                  2. 精确输入 Slug
                </span>
                <span className={`adm-step-pill${purgeStep === 3 ? ' is-active' : ''}`}>
                  3. Step-Up [2P]
                </span>
              </div>

              {purgeStep === 1 && (
                <>
                  <div className="adm-stepup-impact">
                    <div style={{ fontWeight: 650 }}>即将永久物理擦除以下项目资产：</div>
                    <ul>
                      <li>
                        项目名称与 Slug：{detail.name}（<span className="adm-mono">/{detail.slug}</span>）
                      </li>
                      <li>
                        历史版本数：{detail.versionCount} 个版本，合计存储{' '}
                        {formatBytes(detail.totalStorageBytes)}
                      </li>
                      <li>关联全部批注、访问记录与静态托管文件将被彻底清除且无法找回。</li>
                      <li>本操作受 [2P] 双人复核约束，提交后需第二位管理员批准生效。</li>
                    </ul>
                  </div>

                  <label className="adm-checkbox-row">
                    <input
                      type="checkbox"
                      checked={purgeAckChecked}
                      onChange={(e) => setPurgeAckChecked(e.target.checked)}
                    />
                    <span>我已确认上述资产范围，知晓物理清除不可撤销且需双人复核。</span>
                  </label>
                </>
              )}

              {purgeStep === 2 && (
                <>
                  <div className="adm-hint">
                    为防止误操作，请手动精确输入目标项目 Slug：
                    <strong className="adm-mono" style={{ color: 'var(--adm-red)', marginLeft: 4 }}>
                      {detail.slug}
                    </strong>
                  </div>
                  <div className="adm-field">
                    <label className="adm-label">
                      <span>确认项目 Slug</span>
                      <span
                        className={`adm-char-meter ${
                          purgeSlugInput === detail.slug ? 'is-valid' : ''
                        }`}
                      >
                        {purgeSlugInput === detail.slug ? '已匹配' : '未匹配'}
                      </span>
                    </label>
                    <input
                      type="text"
                      className="adm-input adm-mono"
                      placeholder={`请输入 ${detail.slug}`}
                      autoFocus
                      value={purgeSlugInput}
                      onChange={(e) => setPurgeSlugInput(e.target.value)}
                    />
                  </div>
                </>
              )}

              {purgeStep === 3 && (
                <>
                  <div className="adm-kv-list">
                    <div className="adm-kv-row">
                      <span className="adm-kv-key">目标项目 ID</span>
                      <span className="adm-kv-val adm-mono">{detail.id}</span>
                    </div>
                    <div className="adm-kv-row">
                      <span className="adm-kv-key">已核验 Slug</span>
                      <span className="adm-kv-val adm-mono">{purgeSlugInput}</span>
                    </div>
                    <div className="adm-kv-row">
                      <span className="adm-kv-key">审批等级</span>
                      <span className="adm-kv-val">Step-Up 二次验证 + [2P] 双人复核</span>
                    </div>
                  </div>
                  <div className="adm-hint">
                    点击下方按钮将打开二次身份验证弹窗（密码 + TOTP 动态码 + 操作原因），验证通过后提交物理清除申请。
                  </div>
                </>
              )}
            </div>

            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                disabled={mutating}
                onClick={() => {
                  if (purgeStep > 1) {
                    setPurgeStep((s) => (s === 3 ? 2 : 1));
                  } else {
                    setPurgeModalOpen(false);
                  }
                }}
              >
                {purgeStep > 1 ? '上一步' : '取消'}
              </button>

              {purgeStep === 1 && (
                <button
                  type="button"
                  className="adm-btn adm-btn-danger"
                  disabled={!purgeAckChecked}
                  onClick={() => setPurgeStep(2)}
                >
                  下一步：核验 Slug
                </button>
              )}

              {purgeStep === 2 && (
                <button
                  type="button"
                  className="adm-btn adm-btn-danger"
                  disabled={purgeSlugInput !== detail.slug}
                  onClick={() => setPurgeStep(3)}
                >
                  下一步：进入二次验证
                </button>
              )}

              {purgeStep === 3 && (
                <button
                  type="button"
                  className="adm-btn adm-btn-danger"
                  disabled={mutating}
                  onClick={() => void handleExecutePhysicalPurge()}
                >
                  <Icon name="lock" size={14} />
                  <span>{mutating ? '提交中...' : '唤起 Step-Up 并提交 [2P]'}</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default ProjectsPage;
