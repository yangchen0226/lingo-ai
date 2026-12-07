import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../../Icons';
import {
  adminApi,
  AdminApiError,
  AppealItem,
  ContentReportDetail,
  ContentReportItem,
  hasAdminPermission,
  PaginatedResult,
  ReportStatus,
  SafePreviewTicket
} from '../adminApi';
import type { AdminPageProps } from '../AdminApp';

type ReviewSubTab = 'reports' | 'appeals' | 'pins';

interface PinActionRecord {
  id: string;
  pinId: string;
  action: 'hide' | 'unhide' | 'delete';
  reason: string;
  at: string;
}

interface PinSnapshotContext {
  id: string;
  content: string;
  authorName: string;
  authorIpMasked?: string | null;
  isHidden: boolean;
  fromReportId?: string;
}

const REPORT_STATUS_META: Record<
  ReportStatus | string,
  { label: string; badgeClass: string }
> = {
  open: { label: '待处理', badgeClass: 'is-red' },
  processing: { label: '处理中', badgeClass: 'is-amber' },
  resolved: { label: '已处置', badgeClass: 'is-emerald' },
  rejected: { label: '已驳回', badgeClass: 'is-slate' }
};

const TARGET_TYPE_LABEL: Record<string, string> = {
  project: '项目',
  pin: '批注',
  version: '版本'
};

const APPEAL_STATUS_META: Record<string, { label: string; badgeClass: string }> = {
  open: { label: '待审理', badgeClass: 'is-amber' },
  approved: { label: '已通过', badgeClass: 'is-emerald' },
  rejected: { label: '已驳回', badgeClass: 'is-slate' }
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

function EyeOffIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M3 3l18 18" />
      <path d="M10.6 10.6a2.8 2.8 0 0 0 3.8 3.8" />
      <path d="M9.4 5.7A9.7 9.7 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16.8 16.8 0 0 1-3.3 4.1" />
      <path d="M6.4 6.4A16.5 16.5 0 0 0 2.5 12s3.5 6.5 9.5 6.5c1.5 0 2.9-.4 4.1-1" />
    </SvgIcon>
  );
}

function ScaleIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M12 4v16" />
      <path d="M6 20h12" />
      <path d="M5 8h14" />
      <path d="M6 8 3.5 13.5a3 3 0 0 0 5 0L6 8Z" />
      <path d="M18 8l-2.5 5.5a3 3 0 0 0 5 0L18 8Z" />
    </SvgIcon>
  );
}

function UserCheckIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <circle cx="9.5" cy="8" r="3.5" />
      <path d="M3 19.5c0-3 2.7-5.5 6.5-5.5 1.3 0 2.5.3 3.5.9" />
      <path d="m15.5 16.5 1.8 1.8 3.7-3.8" />
    </SvgIcon>
  );
}

// ==================== Safe Sandbox Preview Frame ====================

function ModerationSafePreview({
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
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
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
            <span>{ticket?.isolatedOrigin ? '独立沙箱域只读预览' : '只读安全沙箱预览'}</span>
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
            <span>重新签发</span>
          </button>
          <button
            type="button"
            className="adm-icon-btn"
            aria-label="关闭预览"
            onClick={onClose}
          >
            <Icon name="close" size={14} />
          </button>
        </div>
      </div>

      {loading ? (
        <div className="adm-loading-state" style={{ minHeight: 260, border: 'none', borderRadius: 0 }}>
          <div className="adm-spinner" />
          <span>正在生成隔离态只读预览票据...</span>
        </div>
      ) : error ? (
        <div className="adm-empty-state" style={{ minHeight: 200, border: 'none', borderRadius: 0 }}>
          <div className="adm-err-text">{error}</div>
          <button type="button" className="adm-btn adm-btn-xs" onClick={onReload}>
            重试
          </button>
        </div>
      ) : expired ? (
        <div className="adm-empty-state" style={{ minHeight: 220, border: 'none', borderRadius: 0 }}>
          <Icon name="clock" size={20} />
          <div style={{ fontWeight: 600, color: 'var(--adm-ink)' }}>预览票据已过期</div>
          <button type="button" className="adm-btn adm-btn-xs adm-btn-primary" onClick={onReload}>
            重新加载预览
          </button>
        </div>
      ) : ticket ? (
        <iframe
          key={ticket.ticket}
          className="adm-preview-iframe"
          src={ticket.previewUrl}
          sandbox="allow-same-origin"
          referrerPolicy="no-referrer"
          title="审核安全只读预览"
        />
      ) : null}
    </div>
  );
}

// ==================== Main ReviewModerationPage Component ====================

export function ReviewModerationPage({ admin, onToast, requestStepUp }: AdminPageProps) {
  const canReadReports = hasAdminPermission(admin, 'report:read');
  const canResolveReports = hasAdminPermission(admin, 'report:resolve');
  const canTakedown451 = hasAdminPermission(admin, 'content:takedown_451');
  const canSuspendProject = hasAdminPermission(admin, 'project:suspend');
  const canModeratePin = hasAdminPermission(admin, 'pin:moderate');
  const canDeletePin = hasAdminPermission(admin, 'pin:delete');
  const canDecideAppeal = hasAdminPermission(admin, 'appeal:decide');
  const canViewAppeals = canDecideAppeal || canReadReports;
  const canUsePinTab = canModeratePin || canDeletePin;

  const [subTab, setSubTab] = useState<ReviewSubTab>(() => {
    if (canReadReports) return 'reports';
    if (canViewAppeals) return 'appeals';
    return 'pins';
  });

  // ==================== 1. Reports Queue State ====================
  const [reportSearchInput, setReportSearchInput] = useState('');
  const [reportQuery, setReportQuery] = useState('');
  const [reportStatusFilter, setReportStatusFilter] = useState('');
  const [reportTargetFilter, setReportTargetFilter] = useState('');
  const [reportMinRisk, setReportMinRisk] = useState('');
  const [reportPage, setReportPage] = useState(1);
  const pageSize = 20;

  const [reports, setReports] = useState<ContentReportItem[]>([]);
  const [reportsTotal, setReportsTotal] = useState(0);
  const [reportsTotalPages, setReportsTotalPages] = useState(1);
  const [reportsLoading, setReportsLoading] = useState(false);
  const [reportsError, setReportsError] = useState<string | null>(null);

  // Selected Report Drawer
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [reportDetail, setReportDetail] = useState<ContentReportDetail | null>(null);
  const [reportDetailLoading, setReportDetailLoading] = useState(false);
  const [reportDetailError, setReportDetailError] = useState<string | null>(null);
  const [reportMutating, setReportMutating] = useState(false);

  const [resolutionText, setResolutionText] = useState('');
  const [addHashOnAction, setAddHashOnAction] = useState(true);

  // Safe Preview inside Report Drawer
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewTicket, setPreviewTicket] = useState<SafePreviewTicket | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const detailReqSeqRef = useRef(0);
  const previewReqSeqRef = useRef(0);
  const selectedReportIdRef = useRef<string | null>(null);
  selectedReportIdRef.current = selectedReportId;

  // 451 Takedown Modal inside Report Drawer
  const [takedownModalOpen, setTakedownModalOpen] = useState(false);
  const [takedownClauseCode, setTakedownClauseCode] = useState('');
  const [takedownPublicMsg, setTakedownPublicMsg] = useState('');
  const [takedownAddHash, setTakedownAddHash] = useState(true);

  // ==================== 2. Appeals Queue State ====================
  const [appealSearchInput, setAppealSearchInput] = useState('');
  const [appealQuery, setAppealQuery] = useState('');
  const [appealStatusFilter, setAppealStatusFilter] = useState('');
  const [appealPage, setAppealPage] = useState(1);

  const [appeals, setAppeals] = useState<AppealItem[]>([]);
  const [appealsTotal, setAppealsTotal] = useState(0);
  const [appealsTotalPages, setAppealsTotalPages] = useState(1);
  const [appealsLoading, setAppealsLoading] = useState(false);
  const [appealsError, setAppealsError] = useState<string | null>(null);

  const [activeAppeal, setActiveAppeal] = useState<AppealItem | null>(null);
  const [appealDecisionNote, setAppealDecisionNote] = useState('');
  const [appealMutating, setAppealMutating] = useState(false);

  // ==================== 3. Quick Pin Moderation State ====================
  const [pinIdInput, setPinIdInput] = useState('');
  const [pinReasonInput, setPinReasonInput] = useState('');
  const [pinSnapshot, setPinSnapshot] = useState<PinSnapshotContext | null>(null);
  const [pinMutating, setPinMutating] = useState(false);
  const [pinDeleteConfirmOpen, setPinDeleteConfirmOpen] = useState(false);
  const [pinHistory, setPinHistory] = useState<PinActionRecord[]>([]);

  // ---- Load Reports ----
  const loadReports = useCallback(async () => {
    if (!canReadReports) return;
    setReportsLoading(true);
    setReportsError(null);
    try {
      const minRiskNum = reportMinRisk ? Number(reportMinRisk) : undefined;
      const res = await adminApi.listReports({
        page: reportPage,
        pageSize,
        status: reportStatusFilter || undefined,
        targetType: reportTargetFilter || undefined,
        minRisk: minRiskNum && Number.isFinite(minRiskNum) ? minRiskNum : undefined,
        q: reportQuery || undefined
      });
      const norm = normalizePaginated(res, reportPage, pageSize);
      const sorted = [...norm.items].sort((a, b) => (b.riskScore ?? 0) - (a.riskScore ?? 0));
      setReports(sorted);
      setReportsTotal(norm.total);
      setReportsTotalPages(norm.totalPages);
    } catch (err) {
      setReportsError(extractErrorMessage(err, '加载举报工单队列失败'));
    } finally {
      setReportsLoading(false);
    }
  }, [
    canReadReports,
    reportPage,
    pageSize,
    reportStatusFilter,
    reportTargetFilter,
    reportMinRisk,
    reportQuery
  ]);

  const loadReportDetail = useCallback(async (id: string) => {
    const reqSeq = ++detailReqSeqRef.current;
    setReportDetailLoading(true);
    setReportDetailError(null);
    try {
      const res = await adminApi.getReport(id);
      if (reqSeq !== detailReqSeqRef.current) return;
      setReportDetail(res);
      setResolutionText(res.resolution || '');
    } catch (err) {
      if (reqSeq !== detailReqSeqRef.current) return;
      setReportDetailError(extractErrorMessage(err, '加载举报工单详情失败'));
    } finally {
      if (reqSeq === detailReqSeqRef.current) {
        setReportDetailLoading(false);
      }
    }
  }, []);

  // ---- Load Appeals ----
  const loadAppeals = useCallback(async () => {
    if (!canViewAppeals) return;
    setAppealsLoading(true);
    setAppealsError(null);
    try {
      const res = await adminApi.listAppeals({
        page: appealPage,
        pageSize,
        status: appealStatusFilter || undefined,
        q: appealQuery || undefined
      });
      const norm = normalizePaginated(res, appealPage, pageSize);
      setAppeals(norm.items);
      setAppealsTotal(norm.total);
      setAppealsTotalPages(norm.totalPages);
    } catch (err) {
      setAppealsError(extractErrorMessage(err, '加载申诉队列失败'));
    } finally {
      setAppealsLoading(false);
    }
  }, [canViewAppeals, appealPage, pageSize, appealStatusFilter, appealQuery]);

  useEffect(() => {
    if (subTab === 'reports' && canReadReports) {
      void loadReports();
    }
  }, [subTab, canReadReports, loadReports]);

  useEffect(() => {
    if (subTab === 'appeals' && canViewAppeals) {
      void loadAppeals();
    }
  }, [subTab, canViewAppeals, loadAppeals]);

  const closeReportDrawer = useCallback(() => {
    if (reportMutating) return;
    detailReqSeqRef.current += 1;
    previewReqSeqRef.current += 1;
    setSelectedReportId(null);
    setReportDetail(null);
    setReportDetailLoading(false);
    setReportDetailError(null);
    setPreviewOpen(false);
    setPreviewTicket(null);
    setPreviewLoading(false);
    setPreviewError(null);
  }, [reportMutating]);

  // Escape closes drawer/modal
  useEffect(() => {
    if (!selectedReportId && !activeAppeal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (takedownModalOpen) {
        if (!reportMutating) setTakedownModalOpen(false);
      } else if (activeAppeal) {
        if (!appealMutating) setActiveAppeal(null);
      } else if (
        selectedReportId &&
        !reportMutating &&
        !document.querySelector('.adm-modal-backdrop')
      ) {
        closeReportDrawer();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    selectedReportId,
    activeAppeal,
    takedownModalOpen,
    reportMutating,
    appealMutating,
    closeReportDrawer
  ]);

  // ---- Report Drawer Helpers ----
  const openReportDrawer = (item: ContentReportItem) => {
    previewReqSeqRef.current += 1;
    setSelectedReportId(item.id);
    setReportDetail(item);
    setReportDetailError(null);
    setResolutionText(item.resolution || '');
    setAddHashOnAction(true);
    setPreviewOpen(false);
    setPreviewTicket(null);
    setPreviewLoading(false);
    setPreviewError(null);
    void loadReportDetail(item.id);
  };

  const targetProjectId = useMemo(() => {
    if (!reportDetail) return null;
    if (reportDetail.project?.id) return reportDetail.project.id;
    if (reportDetail.projectId) return reportDetail.projectId;
    if (reportDetail.targetType === 'project') return reportDetail.targetId;
    return null;
  }, [reportDetail]);

  const targetPinId = useMemo(() => {
    if (!reportDetail) return null;
    if (reportDetail.pin?.id) return reportDetail.pin.id;
    if (reportDetail.targetType === 'pin') return reportDetail.targetId;
    return null;
  }, [reportDetail]);

  const handleLoadSafePreview = async () => {
    if (!reportDetail || reportDetail.id !== selectedReportId) return;
    if (!targetProjectId) {
      onToast('该举报工单未关联可预览的项目资源', 'error');
      return;
    }
    const reqSeq = ++previewReqSeqRef.current;
    setPreviewOpen(true);
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const ticket = await adminApi.createSafePreviewTicket(targetProjectId);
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
  };

  const handleAssignToSelf = async () => {
    if (
      !reportDetail ||
      reportDetail.id !== selectedReportId ||
      reportDetail.status === 'resolved' ||
      reportDetail.status === 'rejected' ||
      !canResolveReports ||
      reportMutating
    ) {
      return;
    }
    const targetReportId = reportDetail.id;
    setReportMutating(true);
    try {
      await adminApi.assignReport(targetReportId, admin.id);
      onToast(`已认领举报工单 ${targetReportId}`, 'success');
      await Promise.all([
        selectedReportIdRef.current === targetReportId
          ? loadReportDetail(targetReportId)
          : Promise.resolve(),
        loadReports()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '认领工单失败'), 'error');
    } finally {
      setReportMutating(false);
    }
  };

  const handleResolveAction = async (
    decision: 'reject' | 'dismiss' | 'hide_pin' | 'delete_pin' | 'suspend_project'
  ) => {
    if (!reportDetail || reportDetail.id !== selectedReportId || reportMutating) return;
    const text = resolutionText.trim();
    if (text.length < 4) {
      onToast('请先填写不少于 4 个字的审核裁决说明', 'error');
      return;
    }
    const targetReportId = reportDetail.id;
    setReportMutating(true);
    try {
      await adminApi.resolveReport(targetReportId, {
        decision,
        resolution: text,
        addHashToBlacklist: decision === 'suspend_project' ? addHashOnAction : undefined
      });
      const actionNames: Record<typeof decision, string> = {
        reject: '已驳回举报工单',
        dismiss: '已忽略并关闭工单',
        hide_pin: '已隐藏目标批注并结单',
        delete_pin: '已删除目标批注并结单',
        suspend_project: '已挂起关联项目并结单'
      };
      onToast(actionNames[decision], 'success');
      await Promise.all([
        selectedReportIdRef.current === targetReportId
          ? loadReportDetail(targetReportId)
          : Promise.resolve(),
        loadReports()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '提交工单裁决失败'), 'error');
    } finally {
      setReportMutating(false);
    }
  };

  const handleOpen451FromReport = () => {
    if (!reportDetail || reportDetail.id !== selectedReportId) return;
    if (!targetProjectId) {
      onToast('当前举报未关联具体项目，无法执行项目级 451 下架', 'error');
      return;
    }
    setTakedownClauseCode('');
    setTakedownPublicMsg(
      '因法律法规及平台安全合规要求，该内容已被依法停止访问（HTTP 451）。'
    );
    setTakedownAddHash(addHashOnAction);
    setTakedownModalOpen(true);
  };

  const handleSubmit451FromReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !reportDetail ||
      reportDetail.id !== selectedReportId ||
      !targetProjectId ||
      !canTakedown451 ||
      reportMutating
    ) {
      return;
    }
    const clauseCode = takedownClauseCode.trim();
    const publicMessage = takedownPublicMsg.trim();
    if (!clauseCode) {
      onToast('请填写法律/合规条款编号', 'error');
      return;
    }
    if (!publicMessage) {
      onToast('请填写对外展示的 HTTP 451 提示文案', 'error');
      return;
    }

    const targetReportId = reportDetail.id;
    const step = await requestStepUp({
      title: '执行 451 法律下架并结单',
      action: 'content:takedown_451',
      resourceId: targetReportId,
      impact: `基于举报工单 ${targetReportId}，对项目 ${reportDetail.projectName || targetProjectId} 执行 HTTP 451 法律下架并原子结单。`,
      warnings: [
        `引用条款：${clauseCode}`,
        takedownAddHash
          ? '已勾选：同步将项目归档 SHA-256 加入风控黑名单，阻止重复上传。'
          : '未勾选同步加入归档 SHA-256 黑名单。'
      ],
      initialReason: resolutionText.trim() || undefined,
      confirmLabel: '验证并执行 451 下架并结单'
    });
    if (!step || selectedReportIdRef.current !== targetReportId) return;

    const resolution = `[451:${clauseCode}] ${step.reason}`;

    setReportMutating(true);
    try {
      await adminApi.resolveReport(
        targetReportId,
        {
          decision: 'takedown_451',
          clauseCode,
          publicMessage,
          resolution,
          reason: step.reason,
          addHashToBlacklist: takedownAddHash
        },
        step.token
      );
      setTakedownModalOpen(false);
      onToast('已执行 451 法律下架并结单', 'success');
      await Promise.all([
        selectedReportIdRef.current === targetReportId
          ? loadReportDetail(targetReportId)
          : Promise.resolve(),
        loadReports()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '执行 451 法律下架并结单失败'), 'error');
    } finally {
      setReportMutating(false);
    }
  };

  const handleJumpToPinTool = () => {
    if (!targetPinId) return;
    setPinIdInput(targetPinId);
    setPinReasonInput(
      reportDetail ? `关联举报工单 ${reportDetail.id}（${reportDetail.reasonCode}）处置` : ''
    );
    if (reportDetail?.pin) {
      setPinSnapshot({
        id: reportDetail.pin.id,
        content: reportDetail.pin.content,
        authorName: reportDetail.pin.authorName,
        authorIpMasked: reportDetail.pin.authorIpMasked,
        isHidden: reportDetail.pin.isHidden,
        fromReportId: reportDetail.id
      });
    } else {
      setPinSnapshot(null);
    }
    detailReqSeqRef.current += 1;
    previewReqSeqRef.current += 1;
    setSelectedReportId(null);
    setReportDetail(null);
    setReportDetailLoading(false);
    setReportDetailError(null);
    setPreviewOpen(false);
    setPreviewTicket(null);
    setPreviewLoading(false);
    setPreviewError(null);
    setSubTab('pins');
  };

  // ---- Appeal Decision Handlers ----
  const openAppealModal = (appeal: AppealItem) => {
    setActiveAppeal(appeal);
    setAppealDecisionNote(appeal.decisionNote || '');
  };

  const handleDecideAppeal = async (decision: 'approve' | 'reject') => {
    if (!activeAppeal || !canDecideAppeal || appealMutating) return;
    const note = appealDecisionNote.trim();
    if (note.length < 4) {
      onToast('请填写给用户的裁决说明（至少 4 个字）', 'error');
      return;
    }

    const stepUp = await requestStepUp({
      title: decision === 'approve' ? '通过申诉并恢复资源' : '驳回用户申诉',
      action: 'appeal:decide',
      resourceId: activeAppeal.id,
      impact:
        decision === 'approve'
          ? `将批准申诉单 ${activeAppeal.id}，恢复关联资源（${activeAppeal.projectName || activeAppeal.targetId || '--'}）并通知申诉人。`
          : `将驳回申诉单 ${activeAppeal.id}，维持原管控状态并向申诉人反馈裁决结论。`,
      warnings: [
        '申诉裁决结果将立即生效并通知用户，且永久写入审计链。',
        `对外裁决说明：${note}`
      ],
      confirmLabel: decision === 'approve' ? '验证并通过申诉' : '验证并驳回申诉'
    });
    if (!stepUp) return;

    setAppealMutating(true);
    try {
      await adminApi.decideAppeal(
        activeAppeal.id,
        {
          decision,
          note,
          reason: stepUp.reason
        },
        stepUp.token
      );
      setActiveAppeal(null);
      setAppealDecisionNote('');
      onToast(
        decision === 'approve' ? '已通过申诉并触发资源恢复' : '已驳回该用户申诉',
        'success'
      );
      await loadAppeals();
    } catch (err) {
      onToast(extractErrorMessage(err, '提交申诉裁决失败'), 'error');
    } finally {
      setAppealMutating(false);
    }
  };

  // ---- Quick Pin Moderation Handlers ----
  const handleHidePin = async (hidden: boolean) => {
    if (!canModeratePin || pinMutating) return;
    const pid = pinIdInput.trim();
    const reason = pinReasonInput.trim();
    if (!pid) {
      onToast('请输入目标批注 ID', 'error');
      return;
    }
    if (reason.length < 4) {
      onToast('请填写操作理由（至少 4 个字）', 'error');
      return;
    }

    setPinMutating(true);
    try {
      await adminApi.hidePin(pid, hidden, reason);
      onToast(hidden ? `批注 ${pid} 已隐藏` : `批注 ${pid} 已取消隐藏`, 'success');
      setPinHistory((prev) => [
        {
          id: `${Date.now()}`,
          pinId: pid,
          action: hidden ? 'hide' : 'unhide',
          reason,
          at: new Date().toLocaleTimeString('zh-CN', { hour12: false })
        },
        ...prev.slice(0, 19)
      ]);
      if (pinSnapshot && pinSnapshot.id === pid) {
        setPinSnapshot({ ...pinSnapshot, isHidden: hidden });
      }
    } catch (err) {
      onToast(extractErrorMessage(err, '更新批注可见状态失败'), 'error');
    } finally {
      setPinMutating(false);
    }
  };

  const handleConfirmDeletePin = async () => {
    if (!canDeletePin || pinMutating) return;
    const pid = pinIdInput.trim();
    const reason = pinReasonInput.trim();
    if (!pid || reason.length < 4) {
      onToast('请填写完整的批注 ID 与操作理由', 'error');
      return;
    }

    setPinMutating(true);
    try {
      await adminApi.deletePin(pid, reason);
      setPinDeleteConfirmOpen(false);
      onToast(`批注 ${pid} 已删除`, 'success');
      setPinHistory((prev) => [
        {
          id: `${Date.now()}`,
          pinId: pid,
          action: 'delete',
          reason,
          at: new Date().toLocaleTimeString('zh-CN', { hour12: false })
        },
        ...prev.slice(0, 19)
      ]);
      if (pinSnapshot && pinSnapshot.id === pid) {
        setPinSnapshot(null);
      }
    } catch (err) {
      onToast(extractErrorMessage(err, '删除批注失败'), 'error');
    } finally {
      setPinMutating(false);
    }
  };

  return (
    <div className="adm-page">
      {/* Page Header */}
      <div className="adm-page-head">
        <div>
          <h1 className="adm-page-title">合规审核与举报工单</h1>
          <p className="adm-page-sub">
            按风险分优先处置内容举报、沙箱安全预览、HTTP 451 法律下架、用户申诉裁决与批注治理
          </p>
        </div>

        <div className="adm-page-actions">
          <div className="adm-tabs" role="tablist" aria-label="审核治理子视图">
            {canReadReports && (
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'reports'}
                className={`adm-tab${subTab === 'reports' ? ' is-active' : ''}`}
                onClick={() => setSubTab('reports')}
              >
                <span>举报工单队列</span>
                {reportsTotal > 0 && <span className="adm-hint adm-num">({reportsTotal})</span>}
              </button>
            )}
            {canViewAppeals && (
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'appeals'}
                className={`adm-tab${subTab === 'appeals' ? ' is-active' : ''}`}
                onClick={() => setSubTab('appeals')}
              >
                <span>用户申诉裁决</span>
                {appealsTotal > 0 && <span className="adm-hint adm-num">({appealsTotal})</span>}
              </button>
            )}
            {canUsePinTab && (
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'pins'}
                className={`adm-tab${subTab === 'pins' ? ' is-active' : ''}`}
                onClick={() => setSubTab('pins')}
              >
                <span>快速批注处置</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ==================== Sub-Tab 1: Reports Queue ==================== */}
      {subTab === 'reports' && (
        <>
          {!canReadReports ? (
            <div className="adm-empty-state">
              <Icon name="lock" size={22} />
              <div>当前角色无举报工单查看权限（需要 report:read）。</div>
            </div>
          ) : (
            <>
              <form
                className="adm-filter-bar"
                onSubmit={(e) => {
                  e.preventDefault();
                  setReportPage(1);
                  setReportQuery(reportSearchInput.trim());
                }}
              >
                <div className="adm-filter-group">
                  <div className="adm-input-with-icon" style={{ width: 240, maxWidth: '100%' }}>
                    <span className="adm-input-prefix-icon">
                      <SearchIcon size={14} />
                    </span>
                    <input
                      type="text"
                      className="adm-input"
                      style={{ height: 36 }}
                      placeholder="搜索工单 / 项目名 / 举报原因"
                      value={reportSearchInput}
                      onChange={(e) => setReportSearchInput(e.target.value)}
                    />
                  </div>

                  <select
                    className="adm-select"
                    style={{ width: 132 }}
                    aria-label="工单状态筛选"
                    value={reportStatusFilter}
                    onChange={(e) => {
                      setReportStatusFilter(e.target.value);
                      setReportPage(1);
                    }}
                  >
                    <option value="">全部状态</option>
                    <option value="open">待处理 (open)</option>
                    <option value="processing">处理中 (processing)</option>
                    <option value="resolved">已处置 (resolved)</option>
                    <option value="rejected">已驳回 (rejected)</option>
                  </select>

                  <select
                    className="adm-select"
                    style={{ width: 126 }}
                    aria-label="目标类型筛选"
                    value={reportTargetFilter}
                    onChange={(e) => {
                      setReportTargetFilter(e.target.value);
                      setReportPage(1);
                    }}
                  >
                    <option value="">全部类型</option>
                    <option value="project">项目 (project)</option>
                    <option value="pin">批注 (pin)</option>
                    <option value="version">版本 (version)</option>
                  </select>

                  <select
                    className="adm-select"
                    style={{ width: 146 }}
                    aria-label="最低风险分筛选"
                    value={reportMinRisk}
                    onChange={(e) => {
                      setReportMinRisk(e.target.value);
                      setReportPage(1);
                    }}
                  >
                    <option value="">风险分不限</option>
                    <option value="30">风险分 &gt;= 30</option>
                    <option value="60">风险分 &gt;= 60 (高危)</option>
                    <option value="80">风险分 &gt;= 80 (极高)</option>
                  </select>
                </div>

                <div className="adm-page-actions">
                  <button type="submit" className="adm-btn adm-btn-sm adm-btn-primary">
                    查询
                  </button>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm adm-btn-ghost"
                    onClick={() => {
                      setReportSearchInput('');
                      setReportQuery('');
                      setReportStatusFilter('');
                      setReportTargetFilter('');
                      setReportMinRisk('');
                      setReportPage(1);
                    }}
                  >
                    重置
                  </button>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    disabled={reportsLoading}
                    onClick={() => void loadReports()}
                  >
                    <Icon
                      name="refresh"
                      size={13}
                      className={reportsLoading ? 'adm-spin' : undefined}
                    />
                    <span>刷新</span>
                  </button>
                </div>
              </form>

              <div className="adm-card">
                {reportsError ? (
                  <div className="adm-empty-state" style={{ border: 'none', background: 'transparent' }}>
                    <Icon name="shield" size={22} />
                    <div style={{ fontWeight: 600, color: 'var(--adm-ink)' }}>加载举报队列失败</div>
                    <div className="adm-hint">{reportsError}</div>
                    <button
                      type="button"
                      className="adm-btn adm-btn-sm"
                      onClick={() => void loadReports()}
                    >
                      重试
                    </button>
                  </div>
                ) : reportsLoading && reports.length === 0 ? (
                  <div className="adm-loading-state" style={{ border: 'none', background: 'transparent' }}>
                    <div className="adm-spinner" />
                    <span>正在加载举报工单队列...</span>
                  </div>
                ) : (
                  <>
                    <div className="adm-table-wrap">
                      <table className="adm-table">
                        <thead>
                          <tr>
                            <th>风险分</th>
                            <th>目标对象</th>
                            <th>举报原因与摘要</th>
                            <th>命中黑名单</th>
                            <th>状态</th>
                            <th>认领人</th>
                            <th>举报时间</th>
                            <th style={{ textAlign: 'right' }}>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {reports.length === 0 ? (
                            <tr>
                              <td colSpan={8} className="adm-table-empty">
                                当前筛选条件下暂无举报工单
                              </td>
                            </tr>
                          ) : (
                            reports.map((item) => {
                              const risk = getRiskMeta(item.riskScore);
                              const st = REPORT_STATUS_META[item.status] || {
                                label: item.status,
                                badgeClass: 'is-slate'
                              };
                              const hits = Array.isArray(item.matchedBlacklists)
                                ? item.matchedBlacklists
                                : [];
                              return (
                                <tr
                                  key={item.id}
                                  className={`is-clickable${selectedReportId === item.id ? ' is-selected' : ''}`}
                                  onClick={() => openReportDrawer(item)}
                                >
                                  <td>
                                    <span className={`adm-risk-pill ${risk.cls}`}>
                                      <span>{risk.score}</span>
                                      <span>{risk.label}</span>
                                    </span>
                                  </td>
                                  <td>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                        <span className="adm-badge is-slate">
                                          {TARGET_TYPE_LABEL[item.targetType] || item.targetType}
                                        </span>
                                        <span style={{ fontWeight: 600 }}>
                                          {item.projectName || item.targetId}
                                        </span>
                                      </div>
                                      <span className="adm-mono adm-hint" style={{ fontSize: 11 }}>
                                        {item.projectSlug ? `/${item.projectSlug}` : item.targetId}
                                      </span>
                                    </div>
                                  </td>
                                  <td>
                                    <div style={{ fontWeight: 600, fontSize: 12.5 }}>
                                      {item.reasonCode}
                                    </div>
                                    <div
                                      className="adm-hint adm-truncate"
                                      style={{ maxWidth: 240 }}
                                      title={item.detail}
                                    >
                                      {item.detail || '--'}
                                    </div>
                                  </td>
                                  <td>
                                    {hits.length === 0 ? (
                                      <span className="adm-hint">无</span>
                                    ) : (
                                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', maxWidth: 180 }}>
                                        {hits.slice(0, 2).map((h, i) => (
                                          <span key={i} className="adm-badge is-red">
                                            {h}
                                          </span>
                                        ))}
                                        {hits.length > 2 && (
                                          <span className="adm-badge is-amber">
                                            +{hits.length - 2}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </td>
                                  <td>
                                    <span className={`adm-badge ${st.badgeClass}`}>
                                      {st.label}
                                    </span>
                                  </td>
                                  <td>
                                    <span style={{ fontSize: 12.5 }}>
                                      {item.assigneeUsername ||
                                        item.assigneeAdminId || (
                                          <span className="adm-hint">未认领</span>
                                        )}
                                    </span>
                                  </td>
                                  <td style={{ fontSize: 12.5, whiteSpace: 'nowrap' }}>
                                    {formatTime(item.createdAt)}
                                  </td>
                                  <td
                                    style={{ textAlign: 'right' }}
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <button
                                      type="button"
                                      className="adm-btn adm-btn-xs adm-btn-primary"
                                      onClick={() => openReportDrawer(item)}
                                    >
                                      进入审核
                                    </button>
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
                        共 <strong className="adm-num">{reportsTotal}</strong> 条举报（按风险分优先排序）· 第{' '}
                        <span className="adm-num">{reportPage}</span> /{' '}
                        <span className="adm-num">{reportsTotalPages}</span> 页
                      </span>
                      <div className="adm-pagination-btns">
                        <button
                          type="button"
                          className="adm-btn adm-btn-xs"
                          disabled={reportPage <= 1 || reportsLoading}
                          onClick={() => setReportPage((p) => Math.max(1, p - 1))}
                        >
                          上一页
                        </button>
                        <button
                          type="button"
                          className="adm-btn adm-btn-xs"
                          disabled={reportPage >= reportsTotalPages || reportsLoading}
                          onClick={() => setReportPage((p) => Math.min(reportsTotalPages, p + 1))}
                        >
                          下一页
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </>
      )}

      {/* ==================== Sub-Tab 2: Appeals Queue ==================== */}
      {subTab === 'appeals' && (
        <>
          {!canViewAppeals ? (
            <div className="adm-empty-state">
              <Icon name="lock" size={22} />
              <div>当前角色无申诉记录查看权限。</div>
            </div>
          ) : (
            <>
              <form
                className="adm-filter-bar"
                onSubmit={(e) => {
                  e.preventDefault();
                  setAppealPage(1);
                  setAppealQuery(appealSearchInput.trim());
                }}
              >
                <div className="adm-filter-group">
                  <div className="adm-input-with-icon" style={{ width: 250, maxWidth: '100%' }}>
                    <span className="adm-input-prefix-icon">
                      <SearchIcon size={14} />
                    </span>
                    <input
                      type="text"
                      className="adm-input"
                      style={{ height: 36 }}
                      placeholder="搜索申诉 ID / 项目名 / 理由"
                      value={appealSearchInput}
                      onChange={(e) => setAppealSearchInput(e.target.value)}
                    />
                  </div>

                  <select
                    className="adm-select"
                    style={{ width: 140 }}
                    aria-label="申诉状态筛选"
                    value={appealStatusFilter}
                    onChange={(e) => {
                      setAppealStatusFilter(e.target.value);
                      setAppealPage(1);
                    }}
                  >
                    <option value="">全部状态</option>
                    <option value="open">待审理 (open)</option>
                    <option value="approved">已通过 (approved)</option>
                    <option value="rejected">已驳回 (rejected)</option>
                  </select>
                </div>

                <div className="adm-page-actions">
                  <button type="submit" className="adm-btn adm-btn-sm adm-btn-primary">
                    查询
                  </button>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    disabled={appealsLoading}
                    onClick={() => void loadAppeals()}
                  >
                    <Icon
                      name="refresh"
                      size={13}
                      className={appealsLoading ? 'adm-spin' : undefined}
                    />
                    <span>刷新</span>
                  </button>
                </div>
              </form>

              <div className="adm-card">
                {appealsError ? (
                  <div className="adm-empty-state" style={{ border: 'none', background: 'transparent' }}>
                    <Icon name="shield" size={22} />
                    <div style={{ fontWeight: 600, color: 'var(--adm-ink)' }}>加载申诉列表失败</div>
                    <div className="adm-hint">{appealsError}</div>
                    <button
                      type="button"
                      className="adm-btn adm-btn-sm"
                      onClick={() => void loadAppeals()}
                    >
                      重试
                    </button>
                  </div>
                ) : appealsLoading && appeals.length === 0 ? (
                  <div className="adm-loading-state" style={{ border: 'none', background: 'transparent' }}>
                    <div className="adm-spinner" />
                    <span>正在加载申诉队列...</span>
                  </div>
                ) : (
                  <>
                    <div className="adm-table-wrap">
                      <table className="adm-table">
                        <thead>
                          <tr>
                            <th>申诉单号</th>
                            <th>关联项目 / 目标</th>
                            <th>申诉人</th>
                            <th>申诉理由摘要</th>
                            <th>状态</th>
                            <th>提交时间</th>
                            <th style={{ textAlign: 'right' }}>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {appeals.length === 0 ? (
                            <tr>
                              <td colSpan={7} className="adm-table-empty">
                                当前暂无符合条件的用户申诉
                              </td>
                            </tr>
                          ) : (
                            appeals.map((appeal) => {
                              const st = APPEAL_STATUS_META[appeal.status] || {
                                label: appeal.status,
                                badgeClass: 'is-slate'
                              };
                              return (
                                <tr
                                  key={appeal.id}
                                  className="is-clickable"
                                  onClick={() => openAppealModal(appeal)}
                                >
                                  <td className="adm-mono" style={{ fontSize: 12 }}>
                                    {appeal.id}
                                  </td>
                                  <td>
                                    <div style={{ fontWeight: 600 }}>
                                      {appeal.projectName || appeal.targetId || '--'}
                                    </div>
                                    {appeal.projectSlug && (
                                      <div className="adm-mono adm-hint" style={{ fontSize: 11 }}>
                                        /{appeal.projectSlug}
                                      </div>
                                    )}
                                  </td>
                                  <td className="adm-mono" style={{ fontSize: 12.5 }}>
                                    {appeal.userPhoneMasked || appeal.userId || '--'}
                                  </td>
                                  <td>
                                    <div
                                      className="adm-truncate"
                                      style={{ maxWidth: 260 }}
                                      title={appeal.reason}
                                    >
                                      {appeal.reason}
                                    </div>
                                  </td>
                                  <td>
                                    <span className={`adm-badge ${st.badgeClass}`}>{st.label}</span>
                                  </td>
                                  <td style={{ fontSize: 12.5, whiteSpace: 'nowrap' }}>
                                    {formatTime(appeal.createdAt)}
                                  </td>
                                  <td
                                    style={{ textAlign: 'right' }}
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <button
                                      type="button"
                                      className={`adm-btn adm-btn-xs${
                                        appeal.status === 'open' && canDecideAppeal
                                          ? ' adm-btn-primary'
                                          : ''
                                      }`}
                                      onClick={() => openAppealModal(appeal)}
                                    >
                                      {appeal.status === 'open' && canDecideAppeal
                                        ? '审理裁决'
                                        : '查看详情'}
                                    </button>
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
                        共 <strong className="adm-num">{appealsTotal}</strong> 条申诉 · 第{' '}
                        <span className="adm-num">{appealPage}</span> /{' '}
                        <span className="adm-num">{appealsTotalPages}</span> 页
                      </span>
                      <div className="adm-pagination-btns">
                        <button
                          type="button"
                          className="adm-btn adm-btn-xs"
                          disabled={appealPage <= 1 || appealsLoading}
                          onClick={() => setAppealPage((p) => Math.max(1, p - 1))}
                        >
                          上一页
                        </button>
                        <button
                          type="button"
                          className="adm-btn adm-btn-xs"
                          disabled={appealPage >= appealsTotalPages || appealsLoading}
                          onClick={() => setAppealPage((p) => Math.min(appealsTotalPages, p + 1))}
                        >
                          下一页
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            </>
          )}
        </>
      )}

      {/* ==================== Sub-Tab 3: Quick Pin Moderation ==================== */}
      {subTab === 'pins' && (
        <>
          {!canUsePinTab ? (
            <div className="adm-empty-state">
              <Icon name="lock" size={22} />
              <div>当前角色无批注处置权限（需要 pin:moderate 或 pin:delete）。</div>
            </div>
          ) : (
            <div className="adm-grid-2">
              <div className="adm-card">
                <div className="adm-card-head">
                  <h2 className="adm-card-title">
                    <Icon name="pin" size={15} />
                    <span>快速批注处置台</span>
                  </h2>
                  <span className="adm-hint">支持隐藏 / 恢复显示 / 彻底删除</span>
                </div>

                <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  {pinSnapshot && (
                    <div
                      style={{
                        padding: '12px 14px',
                        borderRadius: 12,
                        border: '1px solid var(--adm-line)',
                        background: 'rgba(248, 250, 252, 0.85)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6
                      }}
                    >
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          flexWrap: 'wrap'
                        }}
                      >
                        <span style={{ fontSize: 12, fontWeight: 650 }}>
                          关联批注快照（来自举报 {pinSnapshot.fromReportId || '--'}）
                        </span>
                        <span
                          className={`adm-badge ${
                            pinSnapshot.isHidden ? 'is-amber' : 'is-emerald'
                          }`}
                        >
                          {pinSnapshot.isHidden ? '当前已隐藏' : '当前公开可见'}
                        </span>
                      </div>
                      <div className="adm-hint">
                        作者：{pinSnapshot.authorName}
                        {pinSnapshot.authorIpMasked ? ` · ${pinSnapshot.authorIpMasked}` : ''}
                      </div>
                      <pre className="adm-pre" style={{ maxHeight: 120 }}>
                        {pinSnapshot.content}
                      </pre>
                    </div>
                  )}

                  <div className="adm-field">
                    <label className="adm-label">目标批注 ID（pinId）</label>
                    <input
                      type="text"
                      className="adm-input adm-mono"
                      placeholder="输入完整批注 ID，或从举报详情一键带入"
                      disabled={pinMutating}
                      value={pinIdInput}
                      onChange={(e) => setPinIdInput(e.target.value)}
                    />
                  </div>

                  <div className="adm-field">
                    <label className="adm-label">操作理由（必填，写入审计日志）</label>
                    <textarea
                      className="adm-textarea"
                      placeholder="请填写明确的内容审核依据（至少 4 个字）"
                      disabled={pinMutating}
                      value={pinReasonInput}
                      onChange={(e) => setPinReasonInput(e.target.value)}
                    />
                  </div>

                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                    {canModeratePin && (
                      <>
                        <button
                          type="button"
                          className="adm-btn adm-btn-sm"
                          disabled={pinMutating}
                          onClick={() => void handleHidePin(true)}
                        >
                          <EyeOffIcon size={13} />
                          <span>隐藏批注</span>
                        </button>
                        <button
                          type="button"
                          className="adm-btn adm-btn-sm adm-btn-emerald"
                          disabled={pinMutating}
                          onClick={() => void handleHidePin(false)}
                        >
                          <EyeIcon size={13} />
                          <span>取消隐藏</span>
                        </button>
                      </>
                    )}
                    {canDeletePin && (
                      <button
                        type="button"
                        className="adm-btn adm-btn-sm adm-btn-danger"
                        disabled={pinMutating}
                        onClick={() => {
                          if (!pinIdInput.trim() || pinReasonInput.trim().length < 4) {
                            onToast('请先填写目标批注 ID 与不少于 4 字的操作理由', 'error');
                            return;
                          }
                          setPinDeleteConfirmOpen(true);
                        }}
                      >
                        <Icon name="trash" size={13} />
                        <span>删除批注</span>
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="adm-card">
                <div className="adm-card-head">
                  <h2 className="adm-card-title">
                    <Icon name="history" size={15} />
                    <span>本会话处置记录</span>
                  </h2>
                  <span className="adm-hint adm-num">{pinHistory.length} 条</span>
                </div>
                <div className="adm-card-body">
                  {pinHistory.length === 0 ? (
                    <div
                      style={{
                        padding: '28px 16px',
                        textAlign: 'center',
                        color: 'var(--adm-muted)',
                        fontSize: 12.5
                      }}
                    >
                      暂无本会话快捷批注处置记录。
                    </div>
                  ) : (
                    <div className="adm-timeline">
                      {pinHistory.map((rec) => (
                        <div key={rec.id} className="adm-timeline-item">
                          <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 3 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <span
                                className={`adm-badge ${
                                  rec.action === 'delete'
                                    ? 'is-red'
                                    : rec.action === 'hide'
                                      ? 'is-amber'
                                      : 'is-emerald'
                                }`}
                              >
                                {rec.action === 'delete'
                                  ? '已删除'
                                  : rec.action === 'hide'
                                    ? '已隐藏'
                                    : '已取消隐藏'}
                              </span>
                              <span className="adm-mono" style={{ fontSize: 12, fontWeight: 600 }}>
                                {rec.pinId}
                              </span>
                            </div>
                            <div className="adm-hint">{rec.reason}</div>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                            <span className="adm-hint adm-mono">{rec.at}</span>
                            {rec.action !== 'delete' && (
                              <button
                                type="button"
                                className="adm-btn adm-btn-xs adm-btn-ghost"
                                onClick={() => setPinIdInput(rec.pinId)}
                              >
                                复用 ID
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* ==================== Wide Report Moderation Drawer ==================== */}
      {selectedReportId && (
        <div
          className="adm-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="举报工单审核详情"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeReportDrawer();
          }}
        >
          <div className="adm-drawer is-wide" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-drawer-head">
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <h2 className="adm-drawer-title">举报审核 · {selectedReportId}</h2>
                  {reportDetail && (
                    <>
                      <span
                        className={`adm-badge ${
                          (REPORT_STATUS_META[reportDetail.status] || { badgeClass: 'is-slate' })
                            .badgeClass
                        }`}
                      >
                        {(REPORT_STATUS_META[reportDetail.status] || { label: reportDetail.status }).label}
                      </span>
                      <span className={`adm-risk-pill ${getRiskMeta(reportDetail.riskScore).cls}`}>
                        风险分 {getRiskMeta(reportDetail.riskScore).score}
                      </span>
                    </>
                  )}
                </div>
                <div className="adm-hint" style={{ marginTop: 2 }}>
                  原因码：{reportDetail?.reasonCode || '--'} · 举报时间：
                  {formatTime(reportDetail?.createdAt)}
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭抽屉"
                onClick={closeReportDrawer}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div className="adm-drawer-body">
              {reportDetailLoading && !reportDetail ? (
                <div className="adm-loading-state">
                  <div className="adm-spinner" />
                  <span>正在加载举报证据与目标快照...</span>
                </div>
              ) : reportDetailError && !reportDetail ? (
                <div className="adm-empty-state">
                  <div className="adm-err-text">{reportDetailError}</div>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    onClick={() => void loadReportDetail(selectedReportId)}
                  >
                    重试
                  </button>
                </div>
              ) : reportDetail ? (
                <>
                  {reportDetailError && (
                    <div className="adm-err-text" role="alert">
                      详情刷新受限：{reportDetailError}
                    </div>
                  )}

                  {/* Quick Claim & Preview Bar */}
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
                      {canResolveReports &&
                        reportDetail.status !== 'resolved' &&
                        reportDetail.status !== 'rejected' && (
                          <button
                            type="button"
                            className="adm-btn adm-btn-sm"
                            disabled={reportMutating || reportDetail.assigneeAdminId === admin.id}
                            onClick={() => void handleAssignToSelf()}
                          >
                            <UserCheckIcon size={13} />
                            <span>
                              {reportDetail.assigneeAdminId === admin.id
                                ? '已由我认领'
                                : '认领工单'}
                            </span>
                          </button>
                        )}

                      {targetProjectId && (
                        <button
                          type="button"
                          className="adm-btn adm-btn-sm adm-btn-primary"
                          disabled={previewLoading}
                          onClick={() => void handleLoadSafePreview()}
                        >
                          <EyeIcon size={13} />
                          <span>{previewOpen ? '重新加载安全预览' : '加载沙箱安全预览'}</span>
                        </button>
                      )}

                      {targetPinId && canUsePinTab && (
                        <button
                          type="button"
                          className="adm-btn adm-btn-sm"
                          onClick={handleJumpToPinTool}
                        >
                          <Icon name="pin" size={13} />
                          <span>转至快速批注处置</span>
                        </button>
                      )}
                    </div>

                    <div className="adm-hint">
                      认领人：{reportDetail.assigneeUsername || reportDetail.assigneeAdminId || '暂未认领'}
                    </div>
                  </div>

                  {/* Safe Sandbox Preview */}
                  {previewOpen && (
                    <ModerationSafePreview
                      ticket={previewTicket}
                      loading={previewLoading}
                      error={previewError}
                      onReload={() => void handleLoadSafePreview()}
                      onClose={() => {
                        previewReqSeqRef.current += 1;
                        setPreviewOpen(false);
                        setPreviewLoading(false);
                      }}
                    />
                  )}

                  {/* Report Details & Blacklist Hits */}
                  <div className="adm-card">
                    <div className="adm-card-head">
                      <h3 className="adm-card-title">举报工单详情与风控命中</h3>
                      {typeof reportDetail.historyCount === 'number' && (
                        <span className="adm-badge is-amber">
                          该对象历史被举报 {reportDetail.historyCount} 次
                        </span>
                      )}
                    </div>
                    <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <div className="adm-kv-list">
                        <div className="adm-kv-row">
                          <span className="adm-kv-key">目标类型 / ID</span>
                          <span className="adm-kv-val adm-mono">
                            {TARGET_TYPE_LABEL[reportDetail.targetType] || reportDetail.targetType} ·{' '}
                            {reportDetail.targetId}
                          </span>
                        </div>
                        <div className="adm-kv-row">
                          <span className="adm-kv-key">举报原因码</span>
                          <span className="adm-kv-val">{reportDetail.reasonCode}</span>
                        </div>
                        <div className="adm-kv-row">
                          <span className="adm-kv-key">举报来源</span>
                          <span className="adm-kv-val adm-mono">
                            {reportDetail.reporterUserId || '匿名访客'}
                            {reportDetail.reporterIpMasked ? ` · ${reportDetail.reporterIpMasked}` : ''}
                            {reportDetail.reporterContact ? ` · ${reportDetail.reporterContact}` : ''}
                          </span>
                        </div>
                      </div>

                      <div>
                        <div className="adm-label" style={{ marginBottom: 6 }}>
                          举报详细描述
                        </div>
                        <pre className="adm-pre">{reportDetail.detail || '举报人未提供额外文字描述'}</pre>
                      </div>

                      {Array.isArray(reportDetail.matchedBlacklists) &&
                        reportDetail.matchedBlacklists.length > 0 && (
                          <div>
                            <div className="adm-label" style={{ marginBottom: 6 }}>
                              自动命中黑名单标签
                            </div>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              {reportDetail.matchedBlacklists.map((tag, idx) => (
                                <span key={idx} className="adm-badge is-red">
                                  {tag}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}
                    </div>
                  </div>

                  {/* Target Project / Pin Snapshot */}
                  {(reportDetail.project || reportDetail.pin) && (
                    <div className="adm-grid-2">
                      {reportDetail.project && (
                        <div className="adm-card">
                          <div className="adm-card-head">
                            <h3 className="adm-card-title">目标项目快照</h3>
                            <span className="adm-badge is-slate">{reportDetail.project.status}</span>
                          </div>
                          <div className="adm-card-body">
                            <div className="adm-kv-list">
                              <div className="adm-kv-row">
                                <span className="adm-kv-key">项目名 / Slug</span>
                                <span className="adm-kv-val">
                                  {reportDetail.project.name} (/{reportDetail.project.slug})
                                </span>
                              </div>
                              <div className="adm-kv-row">
                                <span className="adm-kv-key">所有者</span>
                                <span className="adm-kv-val">
                                  {reportDetail.project.ownerName || reportDetail.project.ownerId}
                                  {reportDetail.project.ownerPhoneMasked
                                    ? ` · ${reportDetail.project.ownerPhoneMasked}`
                                    : ''}
                                </span>
                              </div>
                              <div className="adm-kv-row">
                                <span className="adm-kv-key">版本 / 访问量</span>
                                <span className="adm-kv-val adm-num">
                                  v{reportDetail.project.currentVersion} ·{' '}
                                  {reportDetail.project.totalViews} 次访问
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>
                      )}

                      {reportDetail.pin && (
                        <div className="adm-card">
                          <div className="adm-card-head">
                            <h3 className="adm-card-title">目标批注快照</h3>
                            <span
                              className={`adm-badge ${
                                reportDetail.pin.isHidden ? 'is-amber' : 'is-emerald'
                              }`}
                            >
                              {reportDetail.pin.isHidden ? '已隐藏' : '公开显示'}
                            </span>
                          </div>
                          <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                            <div className="adm-hint">
                              作者：{reportDetail.pin.authorName}
                              {reportDetail.pin.authorIpMasked
                                ? ` · ${reportDetail.pin.authorIpMasked}`
                                : ''}{' '}
                              · {formatTime(reportDetail.pin.createdAt)}
                            </div>
                            <pre className="adm-pre" style={{ maxHeight: 140 }}>
                              {reportDetail.pin.content}
                            </pre>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* Similar Historical Actions */}
                  {Array.isArray(reportDetail.similarActions) &&
                    reportDetail.similarActions.length > 0 && (
                      <div className="adm-card">
                        <div className="adm-card-head">
                          <h3 className="adm-card-title">相似历史处置参考</h3>
                        </div>
                        <div className="adm-card-body">
                          <div className="adm-timeline">
                            {reportDetail.similarActions.map((act) => (
                              <div key={act.id} className="adm-timeline-item">
                                <div>
                                  <span className="adm-mono" style={{ fontSize: 12, fontWeight: 600 }}>
                                    {act.action}
                                  </span>
                                  <div className="adm-hint">{act.resolution}</div>
                                </div>
                                <span className="adm-hint">{formatTime(act.createdAt)}</span>
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}

                  {/* Moderation Decision Bar */}
                  <div className="adm-card">
                    <div className="adm-card-head">
                      <h3 className="adm-card-title">
                        <ScaleIcon size={14} />
                        <span>审核裁决操作区</span>
                      </h3>
                      {reportDetail.resolvedAt && (
                        <span className="adm-hint">
                          已于 {formatTime(reportDetail.resolvedAt)} 结单
                        </span>
                      )}
                    </div>

                    <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                      <div className="adm-field">
                        <label className="adm-label">处理意见与依据（写入审计日志）</label>
                        <textarea
                          className="adm-textarea"
                          placeholder="请输入清晰的核实结果与处置说明（不少于 4 字）"
                          disabled={reportMutating}
                          value={resolutionText}
                          onChange={(e) => setResolutionText(e.target.value)}
                        />
                      </div>

                      {targetProjectId && (
                        <label className="adm-checkbox-row">
                          <input
                            type="checkbox"
                            checked={addHashOnAction}
                            onChange={(e) => setAddHashOnAction(e.target.checked)}
                          />
                          <span>挂起或 451 下架时，同步将该归档 SHA-256 加入风控黑名单</span>
                        </label>
                      )}

                      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'space-between' }}>
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          {canResolveReports && (
                            <>
                              <button
                                type="button"
                                className="adm-btn adm-btn-sm"
                                disabled={reportMutating}
                                onClick={() => void handleResolveAction('reject')}
                              >
                                驳回举报
                              </button>
                              <button
                                type="button"
                                className="adm-btn adm-btn-sm adm-btn-ghost"
                                disabled={reportMutating}
                                onClick={() => void handleResolveAction('dismiss')}
                              >
                                忽略关闭
                              </button>
                            </>
                          )}
                        </div>

                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          {targetPinId && canModeratePin && (
                            <button
                              type="button"
                              className="adm-btn adm-btn-sm"
                              disabled={reportMutating}
                              onClick={() => void handleResolveAction('hide_pin')}
                            >
                              <EyeOffIcon size={13} />
                              <span>隐藏批注</span>
                            </button>
                          )}

                          {targetPinId && canDeletePin && (
                            <button
                              type="button"
                              className="adm-btn adm-btn-sm adm-btn-danger"
                              disabled={reportMutating}
                              onClick={() => void handleResolveAction('delete_pin')}
                            >
                              <Icon name="trash" size={13} />
                              <span>删除批注</span>
                            </button>
                          )}

                          {targetProjectId && canSuspendProject && (
                            <button
                              type="button"
                              className="adm-btn adm-btn-sm"
                              disabled={reportMutating}
                              onClick={() => void handleResolveAction('suspend_project')}
                            >
                              <span>挂起项目</span>
                            </button>
                          )}

                          {targetProjectId && canTakedown451 && (
                            <button
                              type="button"
                              className="adm-btn adm-btn-sm adm-btn-danger"
                              disabled={reportMutating}
                              onClick={handleOpen451FromReport}
                            >
                              <Icon name="shield" size={13} />
                              <span>451 法律下架并结单</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </>
              ) : null}
            </div>

            <div className="adm-drawer-foot">
              <button type="button" className="adm-btn adm-btn-sm" onClick={closeReportDrawer}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== 451 Legal Takedown Modal (Report Drawer) ==================== */}
      {takedownModalOpen && reportDetail && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !reportMutating) setTakedownModalOpen(false);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <span className="adm-modal-icon">
                  <Icon name="shield" size={15} />
                </span>
                <div>
                  <h3 className="adm-modal-title">451 法律下架并结单</h3>
                  <div className="adm-stepup-meta">
                    <span className="adm-badge is-red">需 Step-Up 二次验证</span>
                    <span className="adm-badge is-slate adm-mono">
                      工单 {reportDetail.id}
                    </span>
                    <span className="adm-badge is-slate adm-mono">
                      项目 {targetProjectId}
                    </span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={reportMutating}
                onClick={() => setTakedownModalOpen(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <form onSubmit={(e) => void handleSubmit451FromReport(e)}>
              <div className="adm-modal-body">
                <div className="adm-field">
                  <label className="adm-label">法律/合规条款编号（clauseCode）</label>
                  <input
                    type="text"
                    className="adm-input"
                    placeholder="例如：网络安全法第47条 / 民法典第1195条"
                    disabled={reportMutating}
                    value={takedownClauseCode}
                    onChange={(e) => setTakedownClauseCode(e.target.value)}
                  />
                </div>

                <div className="adm-field">
                  <label className="adm-label">对外公开展示的 HTTP 451 提示文案</label>
                  <textarea
                    className="adm-textarea"
                    disabled={reportMutating}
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
                  <span>同步将当前项目归档 SHA-256 加入内容风控黑名单</span>
                </label>
              </div>

              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={reportMutating}
                  onClick={() => setTakedownModalOpen(false)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="adm-btn adm-btn-danger"
                  disabled={reportMutating}
                >
                  <Icon name="lock" size={13} />
                  <span>验证并执行 451 下架并结单</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==================== Appeal Decision Modal ==================== */}
      {activeAppeal && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="用户申诉审理弹窗"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !appealMutating) setActiveAppeal(null);
          }}
        >
          <div className="adm-modal is-lg" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <span
                  className="adm-modal-icon"
                  style={{
                    background: 'var(--adm-amber-soft)',
                    borderColor: 'var(--adm-amber-line)',
                    color: '#B45309'
                  }}
                >
                  <ScaleIcon size={16} />
                </span>
                <div>
                  <h3 className="adm-modal-title">申诉审理 · {activeAppeal.id}</h3>
                  <div className="adm-stepup-meta">
                    <span
                      className={`adm-badge ${
                        (APPEAL_STATUS_META[activeAppeal.status] || { badgeClass: 'is-slate' })
                          .badgeClass
                      }`}
                    >
                      {(APPEAL_STATUS_META[activeAppeal.status] || { label: activeAppeal.status }).label}
                    </span>
                    <span className="adm-badge is-slate">裁决需 Step-Up 验证</span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={appealMutating}
                onClick={() => setActiveAppeal(null)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <div className="adm-modal-body">
              <div className="adm-kv-list">
                <div className="adm-kv-row">
                  <span className="adm-kv-key">申诉用户</span>
                  <span className="adm-kv-val adm-mono">
                    {activeAppeal.userPhoneMasked || activeAppeal.userId || '--'}
                  </span>
                </div>
                <div className="adm-kv-row">
                  <span className="adm-kv-key">关联项目 / 目标</span>
                  <span className="adm-kv-val">
                    {activeAppeal.projectName || activeAppeal.targetId || '--'}
                    {activeAppeal.projectSlug ? ` (/${activeAppeal.projectSlug})` : ''}
                  </span>
                </div>
                <div className="adm-kv-row">
                  <span className="adm-kv-key">提交时间</span>
                  <span className="adm-kv-val">{formatTime(activeAppeal.createdAt)}</span>
                </div>
                {activeAppeal.decidedAt && (
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">裁决人 / 裁决时间</span>
                    <span className="adm-kv-val">
                      {activeAppeal.decidedBy || '--'} · {formatTime(activeAppeal.decidedAt)}
                    </span>
                  </div>
                )}
              </div>

              <div>
                <div className="adm-label" style={{ marginBottom: 6 }}>
                  用户申诉理由
                </div>
                <pre className="adm-pre">{activeAppeal.reason}</pre>
              </div>

              <div>
                <div className="adm-label" style={{ marginBottom: 6 }}>
                  补充证据材料
                </div>
                <pre className="adm-pre">
                  {activeAppeal.evidence || '申诉人未附带额外证明材料'}
                </pre>
              </div>

              {activeAppeal.status === 'open' && canDecideAppeal ? (
                <div className="adm-field">
                  <label className="adm-label">对外裁决说明（通知给申诉人，note）</label>
                  <textarea
                    className="adm-textarea"
                    placeholder="填写面向用户的审理结论与说明（不少于 4 字）；点击通过或驳回后将唤起二次身份验证"
                    disabled={appealMutating}
                    value={appealDecisionNote}
                    onChange={(e) => setAppealDecisionNote(e.target.value)}
                  />
                </div>
              ) : activeAppeal.decisionNote ? (
                <div>
                  <div className="adm-label" style={{ marginBottom: 6 }}>
                    既有裁决说明
                  </div>
                  <pre className="adm-pre">{activeAppeal.decisionNote}</pre>
                </div>
              ) : null}
            </div>

            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                disabled={appealMutating}
                onClick={() => setActiveAppeal(null)}
              >
                关闭
              </button>
              {activeAppeal.status === 'open' && canDecideAppeal && (
                <>
                  <button
                    type="button"
                    className="adm-btn adm-btn-danger"
                    disabled={appealMutating}
                    onClick={() => void handleDecideAppeal('reject')}
                  >
                    <Icon name="lock" size={13} />
                    <span>驳回申诉</span>
                  </button>
                  <button
                    type="button"
                    className="adm-btn adm-btn-emerald"
                    disabled={appealMutating}
                    onClick={() => void handleDecideAppeal('approve')}
                  >
                    <Icon name="check" size={13} />
                    <span>通过并恢复</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ==================== Delete Pin Confirm Modal ==================== */}
      {pinDeleteConfirmOpen && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !pinMutating) setPinDeleteConfirmOpen(false);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <span className="adm-modal-icon">
                  <Icon name="trash" size={15} />
                </span>
                <h3 className="adm-modal-title">确认删除批注</h3>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={pinMutating}
                onClick={() => setPinDeleteConfirmOpen(false)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>
            <div className="adm-modal-body">
              <div className="adm-stepup-impact">
                <div>
                  即将删除批注 <span className="adm-mono">{pinIdInput.trim()}</span>，删除后无法恢复显示。
                </div>
                <div>操作理由：{pinReasonInput.trim()}</div>
              </div>
            </div>
            <div className="adm-modal-foot">
              <button
                type="button"
                className="adm-btn adm-btn-ghost"
                disabled={pinMutating}
                onClick={() => setPinDeleteConfirmOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="adm-btn adm-btn-danger"
                disabled={pinMutating}
                onClick={() => void handleConfirmDeletePin()}
              >
                {pinMutating ? '删除中...' : '确认删除批注'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default ReviewModerationPage;
