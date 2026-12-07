import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isValidEmailAddress } from '../../api';
import { Icon } from '../../Icons';
import {
  adminApi,
  AdminApiError,
  AdminUserDetail,
  AdminUserItem,
  CreatePlanPayload,
  hasAdminPermission,
  PaginatedResult,
  PlanTier,
  UpdatePlanPayload,
  UpdateUserPayload,
  UserQuotaOverrides,
  UserStatus
} from '../adminApi';
import type { AdminPageProps } from '../AdminApp';

type UsersSubTab = 'users' | 'plans';
type DrawerTab = 'overview' | 'quota' | 'actions' | 'records';

const USER_STATUS_META: Record<
  UserStatus | string,
  { label: string; badgeClass: string }
> = {
  active: { label: '正常', badgeClass: 'is-emerald' },
  banned_temp: { label: '临时封禁', badgeClass: 'is-amber' },
  banned_permanent: { label: '永久封禁', badgeClass: 'is-red' },
  pending_verify: { label: '待核验', badgeClass: 'is-indigo' },
  deleted: { label: '已注销', badgeClass: 'is-slate' }
};

const KYC_STATUS_OPTIONS = [
  { value: 'unverified', label: '未认证' },
  { value: 'pending', label: '审核中' },
  { value: 'verified', label: '已认证' },
  { value: 'rejected', label: '已驳回' }
];

function normalizeKycStatus(raw?: string | null): string {
  if (!raw || raw === 'none') return 'unverified';
  return KYC_STATUS_OPTIONS.some((opt) => opt.value === raw) ? raw : 'unverified';
}

const TEMP_BAN_PRESETS = [
  { hours: 1, label: '1 小时' },
  { hours: 6, label: '6 小时' },
  { hours: 24, label: '24 小时' },
  { hours: 72, label: '3 天' },
  { hours: 168, label: '7 天' },
  { hours: 720, label: '30 天' }
];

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
  const pageSize = typeof raw?.pageSize === 'number' && raw.pageSize > 0 ? raw.pageSize : fallbackPageSize;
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

function toDateInputValue(val?: string | number | null): string {
  if (!val) return '';
  const d = typeof val === 'number' ? new Date(val < 1e12 ? val * 1000 : val) : new Date(val);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function formatPlanBadgeClass(code?: string): string {
  const c = (code || '').toLowerCase();
  if (c.includes('enterprise') || c.includes('ent')) return 'is-indigo';
  if (c.includes('team')) return 'is-emerald';
  if (c.includes('pro')) return 'is-amber';
  return 'is-slate';
}

function parseOptionalInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function parseTriBool(raw: string): boolean | null {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return null;
}

function triBoolToString(v?: boolean | null): string {
  if (v === true) return 'true';
  if (v === false) return 'false';
  return 'default';
}

function getUserEmailDisplay(
  user?: Pick<AdminUserItem, 'email' | 'emailMasked'> | null
): string {
  if (!user) return '';
  return user.email || user.emailMasked || '';
}

function getUserPrimaryAccount(
  user?: Pick<AdminUserItem, 'id' | 'email' | 'emailMasked' | 'phoneMasked'> | null
): string {
  if (!user) return '';
  return user.email || user.emailMasked || user.phoneMasked || user.id;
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

function BanIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M6.2 6.2 17.8 17.8" />
    </SvgIcon>
  );
}

function BellIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="M18 15V10a6 6 0 1 0-12 0v5l-2 2.5h16L18 15Z" />
      <path d="M10 20a2 2 0 0 0 4 0" />
    </SvgIcon>
  );
}

function LayersIcon({ size = 14 }: { size?: number }) {
  return (
    <SvgIcon size={size}>
      <path d="m12 3 8.5 4.5L12 12 3.5 7.5 12 3Z" />
      <path d="m3.5 12 8.5 4.5 8.5-4.5" />
      <path d="m3.5 16.5 8.5 4.5 8.5-4.5" />
    </SvgIcon>
  );
}

// ==================== Quota Override Form State ====================

interface QuotaFormState {
  maxProjects: string;
  maxUploadMb: string;
  maxStorageMb: string;
  maxVersionsPerProject: string;
  versionRetentionDays: string;
  pinsPerVersion: string;
  aiTokensPerDay: string;
  customSlugAllowed: string;
  customDomainAllowed: string;
  hideBrandBadge: string;
}

function createQuotaForm(overrides?: UserQuotaOverrides | null): QuotaFormState {
  const legacy = overrides as Record<string, unknown> | null | undefined;
  const effectiveMaxUploadMb =
    overrides?.maxUploadMb !== null && overrides?.maxUploadMb !== undefined
      ? overrides.maxUploadMb
      : typeof legacy?.maxUploadBytes === 'number' && Number.isFinite(legacy.maxUploadBytes)
        ? Math.max(1, Math.round(legacy.maxUploadBytes / (1024 * 1024)))
        : null;
  const effectiveHideBrandBadge =
    overrides?.hideBrandBadge !== null && overrides?.hideBrandBadge !== undefined
      ? overrides.hideBrandBadge
      : legacy?.brandBadgeForced === true
        ? false
        : typeof legacy?.hideBadgeAllowed === 'boolean'
          ? legacy.hideBadgeAllowed
          : null;
  return {
    maxProjects:
      overrides?.maxProjects !== null && overrides?.maxProjects !== undefined
        ? String(overrides.maxProjects)
        : '',
    maxUploadMb: effectiveMaxUploadMb !== null ? String(effectiveMaxUploadMb) : '',
    maxStorageMb:
      overrides?.maxStorageBytes !== null && overrides?.maxStorageBytes !== undefined
        ? String(Math.round(overrides.maxStorageBytes / (1024 * 1024)))
        : '',
    maxVersionsPerProject:
      overrides?.maxVersionsPerProject !== null && overrides?.maxVersionsPerProject !== undefined
        ? String(overrides.maxVersionsPerProject)
        : '',
    versionRetentionDays:
      overrides?.versionRetentionDays !== null && overrides?.versionRetentionDays !== undefined
        ? String(overrides.versionRetentionDays)
        : '',
    pinsPerVersion:
      overrides?.pinsPerVersion !== null && overrides?.pinsPerVersion !== undefined
        ? String(overrides.pinsPerVersion)
        : '',
    aiTokensPerDay:
      overrides?.aiTokensPerDay !== null && overrides?.aiTokensPerDay !== undefined
        ? String(overrides.aiTokensPerDay)
        : '',
    customSlugAllowed: triBoolToString(overrides?.customSlugAllowed),
    customDomainAllowed: triBoolToString(overrides?.customDomainAllowed),
    hideBrandBadge: triBoolToString(effectiveHideBrandBadge)
  };
}

// ==================== Plan Modal Form State ====================

interface PlanFormState {
  code: string;
  name: string;
  maxProjects: string;
  maxUploadMb: string;
  maxStorageMb: string;
  maxVersionsPerProject: string;
  versionRetentionDays: string;
  pinsPerVersion: string;
  aiTokensPerDay: string;
  customSlugAllowed: boolean;
  customDomainAllowed: boolean;
  brandBadgeForced: boolean;
  hideBadgeAllowed: boolean;
  priceCnyMonth: string;
  priceCnyYear: string;
  isActive: boolean;
  sortOrder: string;
  reason: string;
}

function createDefaultPlanForm(plan?: PlanTier | null): PlanFormState {
  if (!plan) {
    return {
      code: '',
      name: '',
      maxProjects: '10',
      maxUploadMb: '50',
      maxStorageMb: '1024',
      maxVersionsPerProject: '20',
      versionRetentionDays: '90',
      pinsPerVersion: '100',
      aiTokensPerDay: '50000',
      customSlugAllowed: true,
      customDomainAllowed: false,
      brandBadgeForced: false,
      hideBadgeAllowed: true,
      priceCnyMonth: '29',
      priceCnyYear: '299',
      isActive: true,
      sortOrder: '10',
      reason: ''
    };
  }
  return {
    code: plan.code,
    name: plan.name,
    maxProjects: String(plan.maxProjects),
    maxUploadMb: String(plan.maxUploadMb),
    maxStorageMb: String(Math.round(plan.maxStorageBytes / (1024 * 1024))),
    maxVersionsPerProject: String(plan.maxVersionsPerProject),
    versionRetentionDays: String(plan.versionRetentionDays),
    pinsPerVersion: String(plan.pinsPerVersion),
    aiTokensPerDay: String(plan.aiTokensPerDay),
    customSlugAllowed: Boolean(plan.customSlugAllowed),
    customDomainAllowed: Boolean(plan.customDomainAllowed),
    brandBadgeForced: Boolean(plan.brandBadgeForced),
    hideBadgeAllowed: Boolean(plan.hideBadgeAllowed),
    priceCnyMonth: String(plan.priceCnyMonth),
    priceCnyYear: String(plan.priceCnyYear),
    isActive: Boolean(plan.isActive),
    sortOrder: String(plan.sortOrder ?? 0),
    reason: ''
  };
}

// ==================== Main UsersPage Component ====================

export function UsersPage({ admin, onToast, requestStepUp }: AdminPageProps) {
  const canReadUsers = hasAdminPermission(admin, 'user:read');
  const canUpdateUser = hasAdminPermission(admin, 'user:update');
  const canBanTemp = hasAdminPermission(admin, 'user:ban_temp');
  const canBanPermanent = hasAdminPermission(admin, 'user:ban_permanent');
  const canOverrideQuota = hasAdminPermission(admin, 'user:quota_override');
  const canChangePlan = hasAdminPermission(admin, 'user:plan_change');
  const canReadPlans = hasAdminPermission(admin, 'plan:read');
  const canEditPlans = hasAdminPermission(admin, 'plan:edit');
  const canChangePlanPrice = hasAdminPermission(admin, 'plan:price_change');

  const [subTab, setSubTab] = useState<UsersSubTab>(() =>
    canReadUsers ? 'users' : 'plans'
  );

  // ---- Users List State ----
  const [searchInput, setSearchInput] = useState('');
  const [queryText, setQueryText] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [planFilter, setPlanFilter] = useState('');
  const [sortBy, setSortBy] = useState('created_desc');
  const [page, setPage] = useState(1);
  const pageSize = 20;

  const [users, setUsers] = useState<AdminUserItem[]>([]);
  const [usersTotal, setUsersTotal] = useState(0);
  const [usersTotalPages, setUsersTotalPages] = useState(1);
  const [usersLoading, setUsersLoading] = useState(false);
  const [usersError, setUsersError] = useState<string | null>(null);

  // ---- Plans State ----
  const [plans, setPlans] = useState<PlanTier[]>([]);
  const [plansLoading, setPlansLoading] = useState(false);
  const [plansError, setPlansError] = useState<string | null>(null);

  // ---- User Detail Drawer State ----
  const [selectedUserId, setSelectedUserId] = useState<string | null>(null);
  const [userDetail, setUserDetail] = useState<AdminUserDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('overview');
  const [mutating, setMutating] = useState(false);

  const detailReqSeqRef = useRef(0);
  const selectedUserIdRef = useRef<string | null>(null);
  selectedUserIdRef.current = selectedUserId;
  const drawerBodyRef = useRef<HTMLDivElement | null>(null);

  // Profile edit form inside drawer
  const [editNickname, setEditNickname] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [originalEmail, setOriginalEmail] = useState('');
  const [editEmailError, setEditEmailError] = useState<string | null>(null);
  const [editKyc, setEditKyc] = useState('unverified');
  const [editNote, setEditNote] = useState('');
  const [editReason, setEditReason] = useState('');

  // Change plan form inside drawer
  const [targetPlanCode, setTargetPlanCode] = useState('');
  const [targetPlanExpires, setTargetPlanExpires] = useState('');
  const [targetExtendDays, setTargetExtendDays] = useState('');
  const [planChangeReason, setPlanChangeReason] = useState('');
  const [planChangeError, setPlanChangeError] = useState<string | null>(null);

  // Quota overrides form inside drawer
  const [quotaForm, setQuotaForm] = useState<QuotaFormState>(() => createQuotaForm(null));
  const [quotaError, setQuotaError] = useState<string | null>(null);

  // Temp ban / unban / notify form inside drawer
  const [tempBanHours, setTempBanHours] = useState('24');
  const [tempBanReason, setTempBanReason] = useState('');
  const [tempBanError, setTempBanError] = useState<string | null>(null);
  const [unbanReason, setUnbanReason] = useState('');
  const [unbanError, setUnbanError] = useState<string | null>(null);

  const [notifyLevel, setNotifyLevel] = useState<'info' | 'warn' | 'critical'>('info');
  const [notifyTitle, setNotifyTitle] = useState('');
  const [notifyBody, setNotifyBody] = useState('');
  const [notifyError, setNotifyError] = useState<string | null>(null);

  // ---- Plan Modals State ----
  const [planModalMode, setPlanModalMode] = useState<'create' | 'edit' | null>(null);
  const [planForm, setPlanForm] = useState<PlanFormState>(() => createDefaultPlanForm(null));
  const [planSubmitting, setPlanSubmitting] = useState(false);

  const [priceModalPlan, setPriceModalPlan] = useState<PlanTier | null>(null);
  const [newPriceMonth, setNewPriceMonth] = useState('');
  const [newPriceYear, setNewPriceYear] = useState('');
  const [priceSubmitting, setPriceSubmitting] = useState(false);

  // ---- Loaders ----
  const loadPlans = useCallback(async () => {
    if (!canReadPlans) return;
    setPlansLoading(true);
    setPlansError(null);
    try {
      const res = await adminApi.listPlans();
      const list = extractArray(res).sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
      setPlans(list);
    } catch (err) {
      setPlansError(extractErrorMessage(err, '加载套餐列表失败'));
    } finally {
      setPlansLoading(false);
    }
  }, [canReadPlans]);

  const loadUsers = useCallback(async () => {
    if (!canReadUsers) return;
    setUsersLoading(true);
    setUsersError(null);
    try {
      const res = await adminApi.listUsers({
        page,
        pageSize,
        q: queryText || undefined,
        status: statusFilter || undefined,
        plan: planFilter || undefined,
        sort: sortBy || undefined
      });
      const norm = normalizePaginated(res, page, pageSize);
      setUsers(norm.items);
      setUsersTotal(norm.total);
      setUsersTotalPages(norm.totalPages);
    } catch (err) {
      setUsersError(extractErrorMessage(err, '加载用户列表失败'));
    } finally {
      setUsersLoading(false);
    }
  }, [canReadUsers, page, pageSize, queryText, statusFilter, planFilter, sortBy]);

  const hydrateUserForms = useCallback((detail: AdminUserItem) => {
    const rawEmail = detail.email ?? '';
    setEditNickname(detail.nickname || '');
    setEditEmail(rawEmail);
    setOriginalEmail(rawEmail);
    setEditEmailError(null);
    setEditKyc(normalizeKycStatus(detail.kycStatus));
    setEditNote(detail.adminNote || '');
    setEditReason('');
    setTargetPlanCode(detail.planCode || '');
    setTargetPlanExpires(toDateInputValue(detail.planExpiresAt));
    setTargetExtendDays('');
    setPlanChangeReason('');
    setPlanChangeError(null);
    setQuotaForm(createQuotaForm(detail.quotaOverrides));
    setQuotaError(null);
    setTempBanReason('');
    setTempBanError(null);
    setUnbanReason('');
    setUnbanError(null);
    setNotifyTitle('');
    setNotifyBody('');
    setNotifyLevel('info');
    setNotifyError(null);
  }, []);

  const loadUserDetail = useCallback(
    async (id: string) => {
      const reqSeq = ++detailReqSeqRef.current;
      setDetailLoading(true);
      setDetailError(null);
      try {
        const detail = await adminApi.getUser(id);
        if (reqSeq !== detailReqSeqRef.current) return;
        setUserDetail(detail);
        hydrateUserForms(detail);
      } catch (err) {
        if (reqSeq !== detailReqSeqRef.current) return;
        setDetailError(extractErrorMessage(err, '加载用户详情失败'));
      } finally {
        if (reqSeq === detailReqSeqRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [hydrateUserForms]
  );

  useEffect(() => {
    void loadPlans();
  }, [loadPlans]);

  useEffect(() => {
    if (subTab === 'users' && canReadUsers) {
      void loadUsers();
    }
  }, [subTab, canReadUsers, loadUsers]);

  const closeUserDrawer = useCallback(() => {
    if (mutating) return;
    detailReqSeqRef.current += 1;
    setSelectedUserId(null);
    setUserDetail(null);
    setDetailLoading(false);
    setDetailError(null);
    setOriginalEmail('');
    setEditEmailError(null);
    setPlanChangeError(null);
    setQuotaError(null);
    setTempBanError(null);
    setUnbanError(null);
    setNotifyError(null);
  }, [mutating]);

  // Reset drawer scroll position when switching tabs or users
  useEffect(() => {
    if (drawerBodyRef.current) {
      drawerBodyRef.current.scrollTop = 0;
    }
  }, [drawerTab, selectedUserId]);

  // Close drawer on Escape (ignore when any modal such as StepUpModal is open)
  useEffect(() => {
    if (!selectedUserId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || mutating) return;
      if (document.querySelector('.adm-modal-backdrop')) return;
      closeUserDrawer();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedUserId, mutating, closeUserDrawer]);

  const openUserDrawer = (user: AdminUserItem, initialTab: DrawerTab = 'overview') => {
    setSelectedUserId(user.id);
    setDrawerTab(initialTab);
    setUserDetail(user);
    setDetailError(null);
    hydrateUserForms(user);
    void loadUserDetail(user.id);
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
    setPlanFilter('');
    setSortBy('created_desc');
    setPage(1);
  };

  const planOptions = useMemo(() => {
    if (plans.length > 0) return plans.map((p) => ({ code: p.code, name: p.name }));
    return [
      { code: 'free', name: 'Free' },
      { code: 'pro', name: 'Pro' },
      { code: 'team', name: 'Team' },
      { code: 'enterprise', name: 'Enterprise' }
    ];
  }, [plans]);

  // ---- User Drawer Mutations ----

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !userDetail ||
      userDetail.id !== selectedUserId ||
      !canUpdateUser ||
      mutating ||
      detailLoading
    ) {
      return;
    }
    const targetUserId = userDetail.id;
    const nextEmail = editEmail.trim();
    const origEmail = originalEmail.trim();
    const emailChanged = nextEmail.toLowerCase() !== origEmail.toLowerCase();

    setEditEmailError(null);

    if (emailChanged) {
      if (!nextEmail) {
        if (!userDetail.phoneMasked) {
          const msg = '该用户未绑定手机号，不能清空登录邮箱';
          setEditEmailError(msg);
          onToast(msg, 'error');
          return;
        }
      } else if (!isValidEmailAddress(nextEmail)) {
        const msg = '请输入有效的邮箱地址';
        setEditEmailError(msg);
        onToast(msg, 'error');
        return;
      }
    }

    const kycChanged = editKyc !== normalizeKycStatus(userDetail.kycStatus);
    const payload: UpdateUserPayload = {
      nickname: editNickname.trim() || undefined,
      ...(kycChanged ? { kycStatus: normalizeKycStatus(editKyc) } : {}),
      adminNote: editNote.trim(),
      reason: editReason.trim() || '管理员更新用户基础资料与备注'
    };
    if (emailChanged) {
      payload.email = nextEmail ? nextEmail.toLowerCase() : null;
    }

    setMutating(true);
    try {
      await adminApi.updateUser(targetUserId, payload);
      onToast('用户资料与备注已更新', 'success');
      await Promise.all([
        selectedUserIdRef.current === targetUserId ? loadUserDetail(targetUserId) : Promise.resolve(),
        loadUsers()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '更新用户资料失败'), 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleChangePlan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userDetail || userDetail.id !== selectedUserId || !canChangePlan || mutating) return;
    setPlanChangeError(null);
    if (!targetPlanCode) {
      const msg = '请选择目标套餐';
      setPlanChangeError(msg);
      onToast(msg, 'error');
      return;
    }
    const extendDaysTrimmed = targetExtendDays.trim();
    let extendDaysNum: number | undefined;
    if (extendDaysTrimmed) {
      const parsed = Number(extendDaysTrimmed);
      if (!/^\d+$/.test(extendDaysTrimmed) || !Number.isInteger(parsed) || parsed < 1 || parsed > 36500) {
        const msg = '顺延天数必须为 1 至 36500 之间的正整数';
        setPlanChangeError(msg);
        onToast(msg, 'error');
        return;
      }
      extendDaysNum = parsed;
    }
    if (!planChangeReason.trim()) {
      const msg = '请填写调整套餐的操作原因';
      setPlanChangeError(msg);
      onToast(msg, 'error');
      return;
    }
    const targetUserId = userDetail.id;
    setMutating(true);
    try {
      await adminApi.changeUserPlan(targetUserId, {
        planCode: targetPlanCode,
        expiresAt: targetPlanExpires ? new Date(`${targetPlanExpires}T23:59:59`).toISOString() : null,
        extendDays: extendDaysNum,
        reason: planChangeReason.trim()
      });
      onToast('用户套餐与有效期已更新', 'success');
      await Promise.all([
        selectedUserIdRef.current === targetUserId ? loadUserDetail(targetUserId) : Promise.resolve(),
        loadUsers()
      ]);
    } catch (err) {
      const msg = extractErrorMessage(err, '调整用户套餐失败');
      setPlanChangeError(msg);
      onToast(msg, 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleSaveQuotaOverrides = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userDetail || userDetail.id !== selectedUserId || !canOverrideQuota || mutating) return;

    const numericFields: Array<{ raw: string; label: string; min: number }> = [
      { raw: quotaForm.maxProjects, label: '最大项目数', min: 0 },
      { raw: quotaForm.maxUploadMb, label: '单次上传上限', min: 1 },
      { raw: quotaForm.maxStorageMb, label: '总存储上限', min: 1 },
      { raw: quotaForm.maxVersionsPerProject, label: '单项目最大版本数', min: 1 },
      { raw: quotaForm.versionRetentionDays, label: '版本保留天数', min: 1 },
      { raw: quotaForm.pinsPerVersion, label: '单版本最大批注数', min: 0 },
      { raw: quotaForm.aiTokensPerDay, label: '每日 AI Token 配额', min: 0 }
    ];
    for (const field of numericFields) {
      const trimmed = field.raw.trim();
      if (!trimmed) continue;
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n < field.min) {
        const msg = `${field.label}必须为不少于 ${field.min} 的有效数字`;
        setQuotaError(msg);
        onToast(msg, 'error');
        return;
      }
    }
    setQuotaError(null);

    const targetUserId = userDetail.id;
    const initialStorageMbStr =
      userDetail.quotaOverrides?.maxStorageBytes !== null &&
      userDetail.quotaOverrides?.maxStorageBytes !== undefined
        ? String(Math.round(userDetail.quotaOverrides.maxStorageBytes / (1024 * 1024)))
        : '';
    const maxStorageMbTrimmed = quotaForm.maxStorageMb.trim();
    const maxStorageMbVal = parseOptionalInt(quotaForm.maxStorageMb);
    const preservedStorageBytes =
      maxStorageMbTrimmed !== '' && maxStorageMbTrimmed === initialStorageMbStr
        ? userDetail.quotaOverrides!.maxStorageBytes!
        : maxStorageMbVal !== null
          ? maxStorageMbVal * 1024 * 1024
          : null;
    // Construct strictly from the 10 whitelisted backend quota override keys so legacy DB keys never trigger 400
    const overrides: UserQuotaOverrides = {
      maxProjects: parseOptionalInt(quotaForm.maxProjects),
      maxUploadMb: parseOptionalInt(quotaForm.maxUploadMb),
      maxStorageBytes: preservedStorageBytes,
      maxVersionsPerProject: parseOptionalInt(quotaForm.maxVersionsPerProject),
      versionRetentionDays: parseOptionalInt(quotaForm.versionRetentionDays),
      pinsPerVersion: parseOptionalInt(quotaForm.pinsPerVersion),
      aiTokensPerDay: parseOptionalInt(quotaForm.aiTokensPerDay),
      customSlugAllowed: parseTriBool(quotaForm.customSlugAllowed),
      customDomainAllowed: parseTriBool(quotaForm.customDomainAllowed),
      hideBrandBadge: parseTriBool(quotaForm.hideBrandBadge)
    };

    const stepUp = await requestStepUp({
      title: '修改用户个人配额覆盖',
      action: 'user:quota_override',
      resourceId: targetUserId,
      impact: `将更新用户「${userDetail.nickname}」(${getUserPrimaryAccount(userDetail)}) 的个人专属配额覆盖，留空项恢复为当前套餐默认值。`,
      warnings: [
        '个人覆盖配额优先级高于套餐默认档位，立即对用户新建项目、上传及 AI 调用生效。',
        '所有配额调整均会写入不可篡改审计日志。'
      ],
      confirmLabel: '验证并保存配额覆盖'
    });
    if (!stepUp || selectedUserIdRef.current !== targetUserId) return;

    setMutating(true);
    try {
      await adminApi.setUserQuotaOverrides(
        targetUserId,
        overrides,
        stepUp.reason,
        stepUp.token
      );
      onToast('个人配额覆盖已生效', 'success');
      await Promise.all([
        selectedUserIdRef.current === targetUserId ? loadUserDetail(targetUserId) : Promise.resolve(),
        loadUsers()
      ]);
    } catch (err) {
      const msg = extractErrorMessage(err, '保存配额覆盖失败');
      setQuotaError(msg);
      onToast(msg, 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleTempBan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !userDetail ||
      userDetail.id !== selectedUserId ||
      userDetail.status === 'banned_permanent' ||
      !canBanTemp ||
      mutating
    ) {
      return;
    }
    setTempBanError(null);
    const hoursTrimmed = String(tempBanHours).trim();
    const hours = Number(hoursTrimmed);
    if (!/^\d+$/.test(hoursTrimmed) || !Number.isInteger(hours) || hours < 1 || hours > 8760) {
      const msg = '请输入 1 至 8760 之间的正整数小时数';
      setTempBanError(msg);
      onToast(msg, 'error');
      return;
    }
    if (tempBanReason.trim().length < 4) {
      const msg = '请填写清晰的临时封禁原因（至少 4 个字）';
      setTempBanError(msg);
      onToast(msg, 'error');
      return;
    }
    const targetUserId = userDetail.id;
    setMutating(true);
    try {
      await adminApi.banUser(targetUserId, {
        type: 'temp',
        durationHours: Math.round(hours),
        reason: tempBanReason.trim(),
        revokeSessions: true
      });
      onToast(`已对用户执行 ${Math.round(hours)} 小时临时封禁`, 'success');
      await Promise.all([
        selectedUserIdRef.current === targetUserId ? loadUserDetail(targetUserId) : Promise.resolve(),
        loadUsers()
      ]);
    } catch (err) {
      const msg = extractErrorMessage(err, '执行临时封禁失败');
      setTempBanError(msg);
      onToast(msg, 'error');
    } finally {
      setMutating(false);
    }
  };

  const handlePermanentBan = async () => {
    if (!userDetail || userDetail.id !== selectedUserId || !canBanPermanent || mutating) return;
    const targetUserId = userDetail.id;
    const stepUp = await requestStepUp({
      title: '永久封禁用户账号',
      action: 'user:ban_permanent',
      resourceId: targetUserId,
      impact: `将永久封禁用户「${userDetail.nickname}」(${getUserPrimaryAccount(userDetail)})，立即吊销全部登录会话。`,
      warnings: [
        '永久封禁后该用户将无法登录平台、上传或管理任何项目。',
        '此操作不可自动过期，仅能由具备权限的管理员手工解封。'
      ],
      confirmLabel: '验证并永久封禁'
    });
    if (!stepUp || selectedUserIdRef.current !== targetUserId) return;

    setMutating(true);
    try {
      await adminApi.banUser(
        targetUserId,
        {
          type: 'permanent',
          reason: stepUp.reason,
          revokeSessions: true
        },
        stepUp.token
      );
      onToast('已执行永久封禁并强制下线用户会话', 'success');
      await Promise.all([
        selectedUserIdRef.current === targetUserId ? loadUserDetail(targetUserId) : Promise.resolve(),
        loadUsers()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '永久封禁失败'), 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleUnban = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userDetail || userDetail.id !== selectedUserId || mutating) return;
    const allowedUnban =
      userDetail.status === 'banned_permanent'
        ? canBanPermanent
        : userDetail.status === 'banned_temp' && (canBanTemp || canBanPermanent);
    if (!allowedUnban) return;
    setUnbanError(null);
    if (unbanReason.trim().length < 4) {
      const msg = '请填写解封原因（至少 4 个字）';
      setUnbanError(msg);
      onToast(msg, 'error');
      return;
    }
    const targetUserId = userDetail.id;
    setMutating(true);
    try {
      await adminApi.unbanUser(targetUserId, unbanReason.trim());
      onToast('已解除用户封禁状态', 'success');
      await Promise.all([
        selectedUserIdRef.current === targetUserId ? loadUserDetail(targetUserId) : Promise.resolve(),
        loadUsers()
      ]);
    } catch (err) {
      const msg = extractErrorMessage(err, '解除封禁失败');
      setUnbanError(msg);
      onToast(msg, 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleSendNotify = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userDetail || userDetail.id !== selectedUserId || !canUpdateUser || mutating) return;
    setNotifyError(null);
    const titleTrimmed = notifyTitle.trim();
    const bodyTrimmed = notifyBody.trim();
    if (!titleTrimmed || !bodyTrimmed) {
      const msg = '请填写站内通知标题与正文';
      setNotifyError(msg);
      onToast(msg, 'error');
      return;
    }
    if ([...titleTrimmed].length > 255) {
      const msg = '通知标题长度不能超过 255 个字符';
      setNotifyError(msg);
      onToast(msg, 'error');
      return;
    }
    if ([...bodyTrimmed].length > 10000) {
      const msg = '通知正文长度不能超过 10000 个字符';
      setNotifyError(msg);
      onToast(msg, 'error');
      return;
    }
    const targetUserId = userDetail.id;
    setMutating(true);
    try {
      await adminApi.notifyUser(targetUserId, {
        level: notifyLevel,
        title: notifyTitle.trim(),
        body: notifyBody.trim()
      });
      setNotifyTitle('');
      setNotifyBody('');
      onToast('定向站内通知已发送', 'success');
      if (selectedUserIdRef.current === targetUserId) {
        await loadUserDetail(targetUserId);
      }
    } catch (err) {
      const msg = extractErrorMessage(err, '发送站内通知失败');
      setNotifyError(msg);
      onToast(msg, 'error');
    } finally {
      setMutating(false);
    }
  };

  const handleSoftDeleteUser = async () => {
    if (!userDetail || userDetail.id !== selectedUserId || !canBanPermanent || mutating) return;
    const targetUserId = userDetail.id;
    const stepUp = await requestStepUp({
      title: '注销并软删除用户',
      action: 'user:delete',
      resourceId: targetUserId,
      impact: `将对用户「${userDetail.nickname}」(${getUserPrimaryAccount(userDetail)}) 执行注销软删除，吊销会话并停用名下服务访问。`,
      warnings: [
        '账号将标记为 deleted 状态，无法继续登录或重复注册占用。',
        '保留期内的审计与数据记录仍可用于合规追溯。'
      ],
      confirmLabel: '验证并软删用户'
    });
    if (!stepUp || selectedUserIdRef.current !== targetUserId) return;

    setMutating(true);
    try {
      await adminApi.deleteUser(targetUserId, stepUp.reason, stepUp.token);
      onToast('用户已注销软删除', 'success');
      await Promise.all([
        selectedUserIdRef.current === targetUserId ? loadUserDetail(targetUserId) : Promise.resolve(),
        loadUsers()
      ]);
    } catch (err) {
      onToast(extractErrorMessage(err, '软删除用户失败'), 'error');
    } finally {
      setMutating(false);
    }
  };

  // ---- Plan Modals Handlers ----

  const openCreatePlanModal = () => {
    setPlanForm(createDefaultPlanForm(null));
    setPlanModalMode('create');
  };

  const openEditPlanModal = (plan: PlanTier) => {
    setPlanForm(createDefaultPlanForm(plan));
    setPlanModalMode('edit');
  };

  const handleSubmitPlanForm = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!planModalMode || !canEditPlans || planSubmitting) return;

    const code = planForm.code.trim();
    const name = planForm.name.trim();
    if (!code || !name) {
      onToast('请填写套餐编码与套餐名称', 'error');
      return;
    }

    const maxProjects = Number(planForm.maxProjects);
    const maxUploadMb = Number(planForm.maxUploadMb);
    const maxStorageMb = Number(planForm.maxStorageMb);
    const maxVersionsPerProject = Number(planForm.maxVersionsPerProject);
    const versionRetentionDays = Number(planForm.versionRetentionDays);
    const pinsPerVersion = Number(planForm.pinsPerVersion);
    const aiTokensPerDay = Number(planForm.aiTokensPerDay);
    const sortOrder = Number(planForm.sortOrder);

    if (
      [
        maxProjects,
        maxUploadMb,
        maxStorageMb,
        maxVersionsPerProject,
        versionRetentionDays,
        pinsPerVersion,
        aiTokensPerDay,
        sortOrder
      ].some((n) => !Number.isFinite(n) || n < 0)
    ) {
      onToast('请检查配额参数，所有数值必须为非负数字', 'error');
      return;
    }

    setPlanSubmitting(true);
    try {
      if (planModalMode === 'create') {
        const priceCnyMonth = Number(planForm.priceCnyMonth);
        const priceCnyYear = Number(planForm.priceCnyYear);
        if (!Number.isFinite(priceCnyMonth) || priceCnyMonth < 0 || !Number.isFinite(priceCnyYear) || priceCnyYear < 0) {
          onToast('请填写合法的月付/年付价格', 'error');
          setPlanSubmitting(false);
          return;
        }
        const payload: CreatePlanPayload = {
          code,
          name,
          maxProjects: Math.round(maxProjects),
          maxUploadMb: Math.round(maxUploadMb),
          maxStorageBytes: Math.round(maxStorageMb * 1024 * 1024),
          maxVersionsPerProject: Math.round(maxVersionsPerProject),
          versionRetentionDays: Math.round(versionRetentionDays),
          pinsPerVersion: Math.round(pinsPerVersion),
          aiTokensPerDay: Math.round(aiTokensPerDay),
          customSlugAllowed: planForm.customSlugAllowed,
          customDomainAllowed: planForm.customDomainAllowed,
          brandBadgeForced: planForm.brandBadgeForced,
          hideBadgeAllowed: planForm.hideBadgeAllowed,
          priceCnyMonth,
          priceCnyYear,
          isActive: planForm.isActive,
          sortOrder: Math.round(sortOrder)
        };
        await adminApi.createPlan(payload);
        onToast(`套餐「${name}」已创建`, 'success');
      } else {
        const payload: UpdatePlanPayload = {
          name,
          maxProjects: Math.round(maxProjects),
          maxUploadMb: Math.round(maxUploadMb),
          maxStorageBytes: Math.round(maxStorageMb * 1024 * 1024),
          maxVersionsPerProject: Math.round(maxVersionsPerProject),
          versionRetentionDays: Math.round(versionRetentionDays),
          pinsPerVersion: Math.round(pinsPerVersion),
          aiTokensPerDay: Math.round(aiTokensPerDay),
          customSlugAllowed: planForm.customSlugAllowed,
          customDomainAllowed: planForm.customDomainAllowed,
          brandBadgeForced: planForm.brandBadgeForced,
          hideBadgeAllowed: planForm.hideBadgeAllowed,
          isActive: planForm.isActive,
          sortOrder: Math.round(sortOrder),
          reason: planForm.reason.trim() || '管理员更新套餐配额参数'
        };
        await adminApi.updatePlan(code, payload);
        onToast(`套餐「${name}」配额参数已更新`, 'success');
      }
      setPlanModalMode(null);
      await loadPlans();
    } catch (err) {
      onToast(extractErrorMessage(err, '保存套餐失败'), 'error');
    } finally {
      setPlanSubmitting(false);
    }
  };

  const openPriceModal = (plan: PlanTier) => {
    setPriceModalPlan(plan);
    setNewPriceMonth(String(plan.priceCnyMonth));
    setNewPriceYear(String(plan.priceCnyYear));
  };

  const handleSubmitPriceChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!priceModalPlan || !canChangePlanPrice || priceSubmitting) return;
    const monthVal = Number(newPriceMonth);
    const yearVal = Number(newPriceYear);
    if (!Number.isFinite(monthVal) || monthVal < 0 || !Number.isFinite(yearVal) || yearVal < 0) {
      onToast('请输入合法的非负价格数值', 'error');
      return;
    }

    const target = priceModalPlan;
    const stepUp = await requestStepUp({
      title: `调整套餐定价 [2P] · ${target.name}`,
      action: 'plan:price_change',
      resourceId: target.code,
      dualApproval: true,
      impact: `将套餐「${target.name}」(${target.code}) 定价由 月付 ¥${target.priceCnyMonth} / 年付 ¥${target.priceCnyYear} 调整为 月付 ¥${monthVal} / 年付 ¥${yearVal}。`,
      warnings: [
        '套餐调价属于 [2P] 双人复核高危商业变更，提交后可能需要另一位具备权限的管理员复核批准生效。',
        '新定价将影响后续订阅及续费账单。'
      ],
      confirmLabel: '验证并提交调价 [2P]'
    });
    if (!stepUp) return;

    setPriceSubmitting(true);
    try {
      const res = await adminApi.updatePlanPrice(
        target.code,
        {
          priceCnyMonth: monthVal,
          priceCnyYear: yearVal,
          reason: stepUp.reason
        },
        stepUp.token
      );
      if (res.approvalId || res.status === 'pending_approval') {
        onToast(
          `套餐调价申请已进入双人复核队列${res.approvalId ? `（审批单 ${res.approvalId}）` : ''}`,
          'info'
        );
      } else {
        onToast(`套餐「${target.name}」价格已更新`, 'success');
      }
      setPriceModalPlan(null);
      await loadPlans();
    } catch (err) {
      onToast(extractErrorMessage(err, '提交套餐调价失败'), 'error');
    } finally {
      setPriceSubmitting(false);
    }
  };

  const isBanned =
    userDetail?.status === 'banned_temp' || userDetail?.status === 'banned_permanent';
  const canUnbanCurrentUser = Boolean(
    userDetail &&
      ((userDetail.status === 'banned_permanent' && canBanPermanent) ||
        (userDetail.status === 'banned_temp' && (canBanTemp || canBanPermanent)))
  );

  return (
    <div className="adm-page">
      {/* Page Header */}
      <div className="adm-page-head">
        <div>
          <h1 className="adm-page-title">用户与套餐治理</h1>
          <p className="adm-page-sub">
            管理平台注册用户档案、个人配额覆盖、封禁处置，以及全站套餐档位与定价策略
          </p>
        </div>

        <div className="adm-page-actions">
          <div className="adm-tabs" role="tablist" aria-label="用户与套餐子视图">
            {canReadUsers && (
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'users'}
                className={`adm-tab${subTab === 'users' ? ' is-active' : ''}`}
                onClick={() => setSubTab('users')}
              >
                <span>用户列表</span>
                {usersTotal > 0 && (
                  <span className="adm-hint adm-num">({usersTotal})</span>
                )}
              </button>
            )}
            {canReadPlans && (
              <button
                type="button"
                role="tab"
                aria-selected={subTab === 'plans'}
                className={`adm-tab${subTab === 'plans' ? ' is-active' : ''}`}
                onClick={() => setSubTab('plans')}
              >
                <span>套餐档位 (Plan Tiers)</span>
                {plans.length > 0 && (
                  <span className="adm-hint adm-num">({plans.length})</span>
                )}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* ==================== Sub-Tab 1: Users List ==================== */}
      {subTab === 'users' && (
        <>
          {!canReadUsers ? (
            <div className="adm-empty-state">
              <Icon name="lock" size={22} />
              <div>当前角色无用户列表查看权限（需要 user:read）。</div>
            </div>
          ) : (
            <>
              {/* Filter Bar */}
              <form className="adm-filter-bar" onSubmit={handleSearchSubmit}>
                <div className="adm-filter-group">
                  <div className="adm-input-with-icon" style={{ width: 270, maxWidth: '100%' }}>
                    <span className="adm-input-prefix-icon">
                      <SearchIcon size={14} />
                    </span>
                    <input
                      type="text"
                      className="adm-input"
                      style={{ height: 36 }}
                      placeholder="搜索邮箱 / 昵称 / 手机号 / 用户 ID"
                      value={searchInput}
                      onChange={(e) => setSearchInput(e.target.value)}
                    />
                  </div>

                  <select
                    className="adm-select"
                    style={{ width: 140 }}
                    aria-label="状态筛选"
                    value={statusFilter}
                    onChange={(e) => {
                      setStatusFilter(e.target.value);
                      setPage(1);
                    }}
                  >
                    <option value="">全部状态</option>
                    <option value="active">正常</option>
                    <option value="banned_temp">临时封禁</option>
                    <option value="banned_permanent">永久封禁</option>
                    <option value="pending_verify">待核验</option>
                    <option value="deleted">已注销</option>
                  </select>

                  <select
                    className="adm-select"
                    style={{ width: 145 }}
                    aria-label="套餐筛选"
                    value={planFilter}
                    onChange={(e) => {
                      setPlanFilter(e.target.value);
                      setPage(1);
                    }}
                  >
                    <option value="">全部套餐</option>
                    {planOptions.map((opt) => (
                      <option key={opt.code} value={opt.code}>
                        {opt.name} ({opt.code})
                      </option>
                    ))}
                  </select>

                  <select
                    className="adm-select"
                    style={{ width: 145 }}
                    aria-label="排序方式"
                    value={sortBy}
                    onChange={(e) => {
                      setSortBy(e.target.value);
                      setPage(1);
                    }}
                  >
                    <option value="created_desc">最新注册</option>
                    <option value="last_login_desc">最近登录</option>
                    <option value="storage_desc">存储占用降序</option>
                    <option value="projects_desc">项目数降序</option>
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
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    disabled={usersLoading}
                    onClick={() => void loadUsers()}
                  >
                    <Icon name="refresh" size={13} className={usersLoading ? 'adm-spin' : undefined} />
                    <span>刷新</span>
                  </button>
                </div>
              </form>

              {/* Users Data Table */}
              <div className="adm-card">
                {usersError ? (
                  <div className="adm-empty-state" style={{ border: 'none', background: 'transparent' }}>
                    <Icon name="shield" size={22} />
                    <div style={{ fontWeight: 600, color: 'var(--adm-ink)' }}>加载用户列表失败</div>
                    <div className="adm-hint">{usersError}</div>
                    <button
                      type="button"
                      className="adm-btn adm-btn-sm"
                      onClick={() => void loadUsers()}
                    >
                      <Icon name="refresh" size={13} />
                      <span>重试</span>
                    </button>
                  </div>
                ) : usersLoading && users.length === 0 ? (
                  <div className="adm-loading-state" style={{ border: 'none', background: 'transparent' }}>
                    <div className="adm-spinner" />
                    <span>正在加载用户数据...</span>
                  </div>
                ) : (
                  <>
                    <div className="adm-table-wrap">
                      <table className="adm-table">
                        <thead>
                          <tr>
                            <th>用户</th>
                            <th>登录账号</th>
                            <th>套餐</th>
                            <th>状态</th>
                            <th>项目数 / 配额</th>
                            <th>已用存储</th>
                            <th>最近登录</th>
                            <th style={{ textAlign: 'right' }}>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {users.length === 0 ? (
                            <tr>
                              <td colSpan={8} className="adm-table-empty">
                                未找到符合筛选条件的用户记录
                              </td>
                            </tr>
                          ) : (
                            users.map((user) => {
                              const statusInfo = USER_STATUS_META[user.status] || {
                                label: user.status,
                                badgeClass: 'is-slate'
                              };
                              const hasOverrides = Boolean(
                                user.quotaOverrides &&
                                  Object.values(user.quotaOverrides).some(
                                    (v) => v !== null && v !== undefined
                                  )
                              );
                              return (
                                <tr
                                  key={user.id}
                                  className={`is-clickable${selectedUserId === user.id ? ' is-selected' : ''}`}
                                  onClick={() => openUserDrawer(user)}
                                >
                                  <td>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                        <span style={{ fontWeight: 600 }}>
                                          {user.nickname || '未命名用户'}
                                        </span>
                                        {hasOverrides && (
                                          <span className="adm-badge is-indigo" title="存在个人配额覆盖">
                                            覆盖
                                          </span>
                                        )}
                                      </div>
                                      <span className="adm-mono adm-hint" style={{ fontSize: 11 }}>
                                        {user.id}
                                      </span>
                                    </div>
                                  </td>
                                  <td>
                                    <div
                                      className="adm-mono adm-truncate"
                                      style={{ fontSize: 12.5, maxWidth: 200 }}
                                      title={getUserPrimaryAccount(user)}
                                    >
                                      {getUserPrimaryAccount(user) || '--'}
                                    </div>
                                    {getUserEmailDisplay(user) && user.phoneMasked && (
                                      <div className="adm-mono adm-hint" style={{ fontSize: 11 }}>
                                        {user.phoneMasked}
                                      </div>
                                    )}
                                  </td>
                                  <td>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 3, alignItems: 'flex-start' }}>
                                      <span className={`adm-badge ${formatPlanBadgeClass(user.planCode)}`}>
                                        {user.planName || user.planCode}
                                      </span>
                                      {user.planExpiresAt && (
                                        <span className="adm-hint" style={{ fontSize: 11 }}>
                                          至 {toDateInputValue(user.planExpiresAt)}
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                  <td>
                                    <span className={`adm-badge ${statusInfo.badgeClass}`}>
                                      {statusInfo.label}
                                    </span>
                                  </td>
                                  <td className="adm-num">
                                    <span style={{ fontWeight: 600 }}>{user.projectCount ?? 0}</span>
                                    <span className="adm-hint"> / {user.projectQuota ?? 0}</span>
                                  </td>
                                  <td className="adm-mono" style={{ fontSize: 12.5 }}>
                                    <div>{formatBytes(user.storageBytes)}</div>
                                    {user.storageQuotaBytes ? (
                                      <div className="adm-hint" style={{ fontSize: 11 }}>
                                        限 {formatBytes(user.storageQuotaBytes)}
                                      </div>
                                    ) : null}
                                  </td>
                                  <td>
                                    <div style={{ fontSize: 12.5 }}>{formatTime(user.lastLoginAt)}</div>
                                    {user.lastLoginIpMasked && (
                                      <div className="adm-mono adm-hint" style={{ fontSize: 11 }}>
                                        {user.lastLoginIpMasked}
                                      </div>
                                    )}
                                  </td>
                                  <td
                                    style={{ textAlign: 'right' }}
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    <div className="adm-table-actions">
                                      <button
                                        type="button"
                                        className="adm-btn adm-btn-xs"
                                        onClick={() => openUserDrawer(user, 'overview')}
                                      >
                                        详情
                                      </button>
                                      {canOverrideQuota && (
                                        <button
                                          type="button"
                                          className="adm-btn adm-btn-xs adm-btn-ghost"
                                          onClick={() => openUserDrawer(user, 'quota')}
                                        >
                                          配额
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

                    <div className="adm-pagination">
                      <span>
                        共 <strong className="adm-num">{usersTotal}</strong> 位用户 · 第{' '}
                        <span className="adm-num">{page}</span> /{' '}
                        <span className="adm-num">{usersTotalPages}</span> 页
                      </span>
                      <div className="adm-pagination-btns">
                        <button
                          type="button"
                          className="adm-btn adm-btn-xs"
                          disabled={page <= 1 || usersLoading}
                          onClick={() => setPage((p) => Math.max(1, p - 1))}
                        >
                          上一页
                        </button>
                        <button
                          type="button"
                          className="adm-btn adm-btn-xs"
                          disabled={page >= usersTotalPages || usersLoading}
                          onClick={() => setPage((p) => Math.min(usersTotalPages, p + 1))}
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

      {/* ==================== Sub-Tab 2: Plan Tiers ==================== */}
      {subTab === 'plans' && (
        <>
          {!canReadPlans ? (
            <div className="adm-empty-state">
              <Icon name="lock" size={22} />
              <div>当前角色无套餐档位查看权限（需要 plan:read）。</div>
            </div>
          ) : (
            <>
              <div className="adm-toolbar">
                <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <LayersIcon size={15} />
                  <span style={{ fontSize: 13, fontWeight: 650 }}>
                    共配置 {plans.length} 个套餐档位
                  </span>
                  <span className="adm-hint">
                    修改价格操作涉及商业账单，受 [2P] 双人复核约束
                  </span>
                </div>
                <div className="adm-page-actions">
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    disabled={plansLoading}
                    onClick={() => void loadPlans()}
                  >
                    <Icon name="refresh" size={13} className={plansLoading ? 'adm-spin' : undefined} />
                    <span>刷新</span>
                  </button>
                  {canEditPlans && (
                    <button
                      type="button"
                      className="adm-btn adm-btn-sm adm-btn-primary"
                      onClick={openCreatePlanModal}
                    >
                      <Icon name="plus" size={13} />
                      <span>新建套餐</span>
                    </button>
                  )}
                </div>
              </div>

              {plansError ? (
                <div className="adm-empty-state">
                  <Icon name="shield" size={22} />
                  <div style={{ fontWeight: 600, color: 'var(--adm-ink)' }}>加载套餐失败</div>
                  <div className="adm-hint">{plansError}</div>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    onClick={() => void loadPlans()}
                  >
                    重试
                  </button>
                </div>
              ) : plansLoading && plans.length === 0 ? (
                <div className="adm-loading-state">
                  <div className="adm-spinner" />
                  <span>正在加载套餐档位...</span>
                </div>
              ) : plans.length === 0 ? (
                <div className="adm-empty-state">
                  <LayersIcon size={22} />
                  <div>当前暂无已配置的套餐档位。</div>
                  {canEditPlans && (
                    <button
                      type="button"
                      className="adm-btn adm-btn-sm adm-btn-primary"
                      onClick={openCreatePlanModal}
                    >
                      新建首个套餐
                    </button>
                  )}
                </div>
              ) : (
                <div className="adm-grid-2">
                  {plans.map((plan) => (
                    <div key={plan.code} className="adm-card">
                      <div className="adm-card-head">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          <span className={`adm-badge ${formatPlanBadgeClass(plan.code)}`}>
                            {plan.code}
                          </span>
                          <h3 className="adm-card-title">{plan.name}</h3>
                          <span className={`adm-badge ${plan.isActive ? 'is-emerald' : 'is-slate'}`}>
                            {plan.isActive ? '已启用' : '已停用'}
                          </span>
                        </div>
                        <span className="adm-hint adm-num">
                          {typeof plan.userCount === 'number'
                            ? `${plan.userCount} 位用户在用`
                            : `排序 #${plan.sortOrder}`}
                        </span>
                      </div>

                      <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                        {/* Price Row */}
                        <div
                          style={{
                            display: 'flex',
                            alignItems: 'baseline',
                            justifyContent: 'space-between',
                            gap: 12,
                            padding: '10px 14px',
                            borderRadius: 12,
                            background: 'rgba(248, 250, 252, 0.8)',
                            border: '1px solid var(--adm-line)'
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'baseline', gap: 14, flexWrap: 'wrap' }}>
                            <div>
                              <span className="adm-num" style={{ fontSize: 22, fontWeight: 700 }}>
                                ¥{plan.priceCnyMonth}
                              </span>
                              <span className="adm-hint"> / 月</span>
                            </div>
                            <div className="adm-hint">
                              年付 <strong className="adm-num" style={{ color: 'var(--adm-ink)' }}>¥{plan.priceCnyYear}</strong> / 年
                            </div>
                          </div>
                          {canChangePlanPrice && (
                            <button
                              type="button"
                              className="adm-btn adm-btn-xs adm-btn-danger"
                              onClick={() => openPriceModal(plan)}
                            >
                              修改价格 [2P]
                            </button>
                          )}
                        </div>

                        {/* Quota KV Grid */}
                        <div className="adm-kv-list">
                          <div className="adm-kv-row">
                            <span className="adm-kv-key">最大项目数 / 单项目版本数</span>
                            <span className="adm-kv-val adm-num">
                              {plan.maxProjects} 个 / {plan.maxVersionsPerProject} 版
                            </span>
                          </div>
                          <div className="adm-kv-row">
                            <span className="adm-kv-key">单次上传上限 / 总存储空间</span>
                            <span className="adm-kv-val adm-mono">
                              {plan.maxUploadMb} MB / {formatBytes(plan.maxStorageBytes)}
                            </span>
                          </div>
                          <div className="adm-kv-row">
                            <span className="adm-kv-key">版本保留 / 单版批注上限</span>
                            <span className="adm-kv-val adm-num">
                              {plan.versionRetentionDays} 天 / {plan.pinsPerVersion} 条
                            </span>
                          </div>
                          <div className="adm-kv-row">
                            <span className="adm-kv-key">每日 AI Token 配额</span>
                            <span className="adm-kv-val adm-mono">
                              {plan.aiTokensPerDay.toLocaleString('zh-CN')}
                            </span>
                          </div>
                        </div>

                        {/* Capabilities Tags */}
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          <span className={`adm-badge ${plan.customSlugAllowed ? 'is-emerald' : 'is-slate'}`}>
                            自定义 Slug：{plan.customSlugAllowed ? '允许' : '禁止'}
                          </span>
                          <span className={`adm-badge ${plan.customDomainAllowed ? 'is-emerald' : 'is-slate'}`}>
                            自定义域名：{plan.customDomainAllowed ? '允许' : '禁止'}
                          </span>
                          <span className={`adm-badge ${plan.hideBadgeAllowed ? 'is-emerald' : 'is-slate'}`}>
                            去品牌徽标：{plan.hideBadgeAllowed ? '允许' : '禁止'}
                          </span>
                          {plan.brandBadgeForced && (
                            <span className="adm-badge is-amber">强制品牌徽标</span>
                          )}
                        </div>

                        {/* Footer Actions */}
                        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
                          {canEditPlans && (
                            <button
                              type="button"
                              className="adm-btn adm-btn-sm"
                              onClick={() => openEditPlanModal(plan)}
                            >
                              <Icon name="edit" size={13} />
                              <span>编辑配额参数</span>
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* ==================== User Detail Slide-Over Drawer ==================== */}
      {selectedUserId && (
        <div
          className="adm-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="用户详情与治理"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) closeUserDrawer();
          }}
        >
          <div className="adm-drawer" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-drawer-head">
              <div style={{ minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <h2 className="adm-drawer-title">
                    {userDetail?.nickname || (userDetail ? getUserPrimaryAccount(userDetail) : '') || '用户详情'}
                  </h2>
                  {userDetail && (
                    <span
                      className={`adm-badge ${
                        (USER_STATUS_META[userDetail.status] || { badgeClass: 'is-slate' }).badgeClass
                      }`}
                    >
                      {(USER_STATUS_META[userDetail.status] || { label: userDetail.status }).label}
                    </span>
                  )}
                </div>
                <div className="adm-mono adm-hint" style={{ marginTop: 2 }}>
                  {userDetail ? getUserPrimaryAccount(userDetail) : selectedUserId}
                  {userDetail && getUserPrimaryAccount(userDetail) !== userDetail.id
                    ? ` · ${selectedUserId}`
                    : ''}
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭抽屉"
                onClick={closeUserDrawer}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            {/* Drawer Inner Tabs */}
            <div
              style={{
                flexShrink: 0,
                padding: '10px 20px',
                borderBottom: '1px solid var(--adm-line)',
                background: 'rgba(248, 250, 252, 0.72)',
                overflowX: 'auto',
                WebkitOverflowScrolling: 'touch'
              }}
            >
              <div className="adm-tabs" role="tablist" aria-label="用户详情分区">
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerTab === 'overview'}
                  className={`adm-tab${drawerTab === 'overview' ? ' is-active' : ''}`}
                  onClick={() => setDrawerTab('overview')}
                >
                  档案与套餐
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerTab === 'quota'}
                  className={`adm-tab${drawerTab === 'quota' ? ' is-active' : ''}`}
                  onClick={() => setDrawerTab('quota')}
                >
                  配额覆盖
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerTab === 'actions'}
                  className={`adm-tab${drawerTab === 'actions' ? ' is-active' : ''}`}
                  onClick={() => setDrawerTab('actions')}
                >
                  封禁与通知
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={drawerTab === 'records'}
                  className={`adm-tab${drawerTab === 'records' ? ' is-active' : ''}`}
                  onClick={() => setDrawerTab('records')}
                >
                  项目与审计
                </button>
              </div>
            </div>

            <div ref={drawerBodyRef} className="adm-drawer-body">
              {detailLoading && !userDetail ? (
                <div className="adm-loading-state">
                  <div className="adm-spinner" />
                  <span>正在加载用户详细信息...</span>
                </div>
              ) : detailError && !userDetail ? (
                <div className="adm-empty-state">
                  <div className="adm-err-text">{detailError}</div>
                  <button
                    type="button"
                    className="adm-btn adm-btn-sm"
                    onClick={() => void loadUserDetail(selectedUserId)}
                  >
                    重试
                  </button>
                </div>
              ) : userDetail ? (
                <>
                  {detailError && (
                    <div className="adm-err-text" role="alert">
                      详情刷新受限：{detailError}
                    </div>
                  )}

                  {/* Tab 1: Overview + Basic Info + Plan Change */}
                  {drawerTab === 'overview' && (
                    <>
                      {isBanned && (
                        <div className="adm-stepup-impact">
                          <div style={{ fontWeight: 650 }}>
                            账号当前处于
                            {userDetail.status === 'banned_permanent' ? '永久封禁' : '临时封禁'}状态
                          </div>
                          {userDetail.banReason && <div>封禁原因：{userDetail.banReason}</div>}
                          {userDetail.bannedUntil && (
                            <div>预计解封：{formatTime(userDetail.bannedUntil)}</div>
                          )}
                        </div>
                      )}

                      <div className="adm-kv-list">
                        <div className="adm-kv-row">
                          <span className="adm-kv-key">登录账号</span>
                          <span className="adm-kv-val adm-mono">
                            {getUserPrimaryAccount(userDetail) || '--'}
                          </span>
                        </div>
                        {getUserEmailDisplay(userDetail) && userDetail.phoneMasked && (
                          <div className="adm-kv-row">
                            <span className="adm-kv-key">脱敏手机号</span>
                            <span className="adm-kv-val adm-mono">{userDetail.phoneMasked}</span>
                          </div>
                        )}
                        <div className="adm-kv-row">
                          <span className="adm-kv-key">当前套餐 / 到期日</span>
                          <span className="adm-kv-val">
                            {userDetail.planName || userDetail.planCode}
                            {userDetail.planExpiresAt
                              ? ` · 至 ${formatTime(userDetail.planExpiresAt)}`
                              : ' · 长期/无到期'}
                          </span>
                        </div>
                        <div className="adm-kv-row">
                          <span className="adm-kv-key">资源使用概况</span>
                          <span className="adm-kv-val adm-num">
                            项目 {userDetail.projectCount}/{userDetail.projectQuota} · 存储{' '}
                            {formatBytes(userDetail.storageBytes)}
                            {userDetail.storageQuotaBytes
                              ? ` / ${formatBytes(userDetail.storageQuotaBytes)}`
                              : ''}
                          </span>
                        </div>
                        <div className="adm-kv-row">
                          <span className="adm-kv-key">今日 AI Token 用量</span>
                          <span className="adm-kv-val adm-mono">
                            {(userDetail.aiTokensToday ?? 0).toLocaleString('zh-CN')}
                            {userDetail.aiTokensDailyQuota
                              ? ` / ${userDetail.aiTokensDailyQuota.toLocaleString('zh-CN')}`
                              : ''}
                          </span>
                        </div>
                        <div className="adm-kv-row">
                          <span className="adm-kv-key">注册 / 最近登录</span>
                          <span className="adm-kv-val">
                            {formatTime(userDetail.createdAt)} / {formatTime(userDetail.lastLoginAt)}
                            {userDetail.lastLoginIpMasked ? ` (${userDetail.lastLoginIpMasked})` : ''}
                          </span>
                        </div>
                      </div>

                      {/* Edit Basic Info & Note */}
                      <form
                        className="adm-card"
                        noValidate
                        onSubmit={(e) => void handleSaveProfile(e)}
                      >
                        <div className="adm-card-head">
                          <h3 className="adm-card-title">基础资料、KYC 与内部备注</h3>
                        </div>
                        <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                          <div className="adm-grid-2">
                            <div className="adm-field">
                              <label className="adm-label">昵称</label>
                              <input
                                type="text"
                                className="adm-input"
                                disabled={!canUpdateUser || mutating || detailLoading}
                                value={editNickname}
                                onChange={(e) => setEditNickname(e.target.value)}
                              />
                            </div>
                            <div className="adm-field">
                              <label className="adm-label">KYC 认证状态</label>
                              <select
                                className="adm-select"
                                disabled={!canUpdateUser || mutating || detailLoading}
                                value={editKyc}
                                onChange={(e) => setEditKyc(e.target.value)}
                              >
                                {KYC_STATUS_OPTIONS.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>

                          <div className="adm-field">
                            <label className="adm-label">登录邮箱</label>
                            <input
                              type="email"
                              className="adm-input"
                              placeholder="name@company.com"
                              disabled={!canUpdateUser || mutating || detailLoading}
                              value={editEmail}
                              onChange={(e) => {
                                setEditEmail(e.target.value);
                                if (editEmailError) setEditEmailError(null);
                              }}
                            />
                            <div className="adm-hint">
                              {userDetail.phoneMasked
                                ? '选填；该用户已绑定手机号，清空并保存将解绑登录邮箱。'
                                : userDetail.email === undefined && userDetail.emailMasked
                                  ? '必填且不可清空（该用户未绑定手机号，邮箱为唯一登录凭证；当前角色无权查看完整邮箱，留空将保持原邮箱不变）。'
                                  : '必填且不可清空；该用户未绑定手机号，邮箱为唯一登录凭证。'}
                            </div>
                            {editEmailError && (
                              <div className="adm-err-text" role="alert">
                                {editEmailError}
                              </div>
                            )}
                          </div>

                          <div className="adm-field">
                            <label className="adm-label">管理员备注（仅后台可见）</label>
                            <textarea
                              className="adm-textarea"
                              style={{ minHeight: 68 }}
                              placeholder="记录企业对接人、风控观察或工单备注"
                              disabled={!canUpdateUser || mutating || detailLoading}
                              value={editNote}
                              onChange={(e) => setEditNote(e.target.value)}
                            />
                          </div>

                          <div className="adm-field">
                            <label className="adm-label">变更原因（审计记录）</label>
                            <input
                              type="text"
                              className="adm-input"
                              placeholder="选填，默认记录为资料维护"
                              disabled={!canUpdateUser || mutating || detailLoading}
                              value={editReason}
                              onChange={(e) => setEditReason(e.target.value)}
                            />
                          </div>

                          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                            <button
                              type="submit"
                              className="adm-btn adm-btn-sm adm-btn-primary"
                              disabled={!canUpdateUser || mutating || detailLoading}
                            >
                              {mutating ? '保存中...' : '保存基础资料'}
                            </button>
                          </div>
                        </div>
                      </form>

                      {/* Change User Plan */}
                      <form
                        className="adm-card"
                        noValidate
                        onSubmit={(e) => void handleChangePlan(e)}
                      >
                        <div className="adm-card-head">
                          <h3 className="adm-card-title">调整用户套餐与到期日</h3>
                        </div>
                        <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                          <div className="adm-grid-2">
                            <div className="adm-field">
                              <label className="adm-label">目标套餐</label>
                              <select
                                className="adm-select"
                                disabled={!canChangePlan || mutating}
                                value={targetPlanCode}
                                onChange={(e) => {
                                  setTargetPlanCode(e.target.value);
                                  if (planChangeError) setPlanChangeError(null);
                                }}
                              >
                                {planOptions.map((opt) => (
                                  <option key={opt.code} value={opt.code}>
                                    {opt.name} ({opt.code})
                                  </option>
                                ))}
                              </select>
                            </div>
                            <div className="adm-field">
                              <label className="adm-label">指定到期日（留空则不限期）</label>
                              <input
                                type="date"
                                className="adm-input"
                                disabled={!canChangePlan || mutating}
                                value={targetPlanExpires}
                                onChange={(e) => {
                                  setTargetPlanExpires(e.target.value);
                                  if (planChangeError) setPlanChangeError(null);
                                }}
                              />
                            </div>
                          </div>

                          <div className="adm-grid-2">
                            <div className="adm-field">
                              <label className="adm-label">或顺延天数（选填）</label>
                              <input
                                type="number"
                                min={1}
                                className="adm-input"
                                placeholder="例如 30"
                                disabled={!canChangePlan || mutating}
                                value={targetExtendDays}
                                onChange={(e) => {
                                  setTargetExtendDays(e.target.value);
                                  if (planChangeError) setPlanChangeError(null);
                                }}
                              />
                            </div>
                            <div className="adm-field">
                              <label className="adm-label">变更原因（必填）</label>
                              <input
                                type="text"
                                className="adm-input"
                                placeholder="例如：企业合同开通 / 活动赠送"
                                disabled={!canChangePlan || mutating}
                                value={planChangeReason}
                                onChange={(e) => {
                                  setPlanChangeReason(e.target.value);
                                  if (planChangeError) setPlanChangeError(null);
                                }}
                              />
                            </div>
                          </div>

                          {planChangeError && (
                            <div className="adm-err-text" role="alert">
                              {planChangeError}
                            </div>
                          )}

                          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                            <button
                              type="submit"
                              className="adm-btn adm-btn-sm adm-btn-emerald"
                              disabled={!canChangePlan || mutating}
                            >
                              {mutating ? '提交中...' : '确认调整套餐'}
                            </button>
                          </div>
                        </div>
                      </form>
                    </>
                  )}

                  {/* Tab 2: Effective Quota & Personal Overrides */}
                  {drawerTab === 'quota' && (
                    <>
                      {userDetail.effectiveQuota && (
                        <div className="adm-card">
                          <div className="adm-card-head">
                            <h3 className="adm-card-title">当前生效配额对照</h3>
                            <span className="adm-hint">套餐默认 + 个人覆盖合成结果</span>
                          </div>
                          <div className="adm-card-body">
                            <div className="adm-kv-list">
                              <div className="adm-kv-row">
                                <span className="adm-kv-key">最大项目数</span>
                                <span className="adm-kv-val adm-num">
                                  {userDetail.effectiveQuota.maxProjects} 个
                                </span>
                              </div>
                              <div className="adm-kv-row">
                                <span className="adm-kv-key">单次上传上限</span>
                                <span className="adm-kv-val adm-mono">
                                  {userDetail.effectiveQuota.maxUploadMb} MB
                                </span>
                              </div>
                              <div className="adm-kv-row">
                                <span className="adm-kv-key">总存储空间</span>
                                <span className="adm-kv-val adm-mono">
                                  {formatBytes(userDetail.effectiveQuota.maxStorageBytes)}
                                </span>
                              </div>
                              <div className="adm-kv-row">
                                <span className="adm-kv-key">单项目最大版本数</span>
                                <span className="adm-kv-val adm-num">
                                  {userDetail.effectiveQuota.maxVersionsPerProject} 版
                                </span>
                              </div>
                              {userDetail.effectiveQuota.versionRetentionDays !== undefined && (
                                <div className="adm-kv-row">
                                  <span className="adm-kv-key">版本保留天数</span>
                                  <span className="adm-kv-val adm-num">
                                    {userDetail.effectiveQuota.versionRetentionDays} 天
                                  </span>
                                </div>
                              )}
                              <div className="adm-kv-row">
                                <span className="adm-kv-key">单版本最大批注数</span>
                                <span className="adm-kv-val adm-num">
                                  {userDetail.effectiveQuota.pinsPerVersion} 条
                                </span>
                              </div>
                              <div className="adm-kv-row">
                                <span className="adm-kv-key">每日 AI Token 配额</span>
                                <span className="adm-kv-val adm-mono">
                                  {userDetail.effectiveQuota.aiTokensPerDay.toLocaleString('zh-CN')}
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>
                      )}

                      <form
                        className="adm-card"
                        noValidate
                        onSubmit={(e) => void handleSaveQuotaOverrides(e)}
                      >
                        <div className="adm-card-head">
                          <h3 className="adm-card-title">个人配额覆盖编辑器</h3>
                          <button
                            type="button"
                            className="adm-btn adm-btn-xs adm-btn-ghost"
                            disabled={!canOverrideQuota || mutating}
                            onClick={() => {
                              setQuotaForm(createQuotaForm(null));
                              if (quotaError) setQuotaError(null);
                            }}
                          >
                            清空全部恢复默认
                          </button>
                        </div>
                        <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                          <div className="adm-hint">
                            留空任意字段即恢复使用该用户当前套餐的默认值；提交保存需完成高危操作二次验证。
                          </div>

                          <div className="adm-grid-2">
                            <div className="adm-field">
                              <label className="adm-label">最大项目数（个）</label>
                              <input
                                type="number"
                                min={0}
                                className="adm-input"
                                placeholder="留空跟随套餐"
                                disabled={!canOverrideQuota || mutating}
                                value={quotaForm.maxProjects}
                                onChange={(e) => {
                                  setQuotaForm((f) => ({ ...f, maxProjects: e.target.value }));
                                  if (quotaError) setQuotaError(null);
                                }}
                              />
                            </div>
                            <div className="adm-field">
                              <label className="adm-label">单次上传上限（MB）</label>
                              <input
                                type="number"
                                min={1}
                                className="adm-input"
                                placeholder="留空跟随套餐"
                                disabled={!canOverrideQuota || mutating}
                                value={quotaForm.maxUploadMb}
                                onChange={(e) => {
                                  setQuotaForm((f) => ({ ...f, maxUploadMb: e.target.value }));
                                  if (quotaError) setQuotaError(null);
                                }}
                              />
                            </div>
                            <div className="adm-field">
                              <label className="adm-label">总存储上限（MB）</label>
                              <input
                                type="number"
                                min={1}
                                className="adm-input"
                                placeholder="留空跟随套餐"
                                disabled={!canOverrideQuota || mutating}
                                value={quotaForm.maxStorageMb}
                                onChange={(e) => {
                                  setQuotaForm((f) => ({ ...f, maxStorageMb: e.target.value }));
                                  if (quotaError) setQuotaError(null);
                                }}
                              />
                            </div>
                            <div className="adm-field">
                              <label className="adm-label">单项目最大版本数</label>
                              <input
                                type="number"
                                min={1}
                                className="adm-input"
                                placeholder="留空跟随套餐"
                                disabled={!canOverrideQuota || mutating}
                                value={quotaForm.maxVersionsPerProject}
                                onChange={(e) => {
                                  setQuotaForm((f) => ({
                                    ...f,
                                    maxVersionsPerProject: e.target.value
                                  }));
                                  if (quotaError) setQuotaError(null);
                                }}
                              />
                            </div>
                            <div className="adm-field">
                              <label className="adm-label">版本保留天数（天）</label>
                              <input
                                type="number"
                                min={1}
                                className="adm-input"
                                placeholder="留空跟随套餐"
                                disabled={!canOverrideQuota || mutating}
                                value={quotaForm.versionRetentionDays}
                                onChange={(e) => {
                                  setQuotaForm((f) => ({
                                    ...f,
                                    versionRetentionDays: e.target.value
                                  }));
                                  if (quotaError) setQuotaError(null);
                                }}
                              />
                            </div>
                            <div className="adm-field">
                              <label className="adm-label">单版本最大批注数</label>
                              <input
                                type="number"
                                min={0}
                                className="adm-input"
                                placeholder="留空跟随套餐"
                                disabled={!canOverrideQuota || mutating}
                                value={quotaForm.pinsPerVersion}
                                onChange={(e) => {
                                  setQuotaForm((f) => ({ ...f, pinsPerVersion: e.target.value }));
                                  if (quotaError) setQuotaError(null);
                                }}
                              />
                            </div>
                            <div className="adm-field">
                              <label className="adm-label">每日 AI Token 配额</label>
                              <input
                                type="number"
                                min={0}
                                className="adm-input"
                                placeholder="留空跟随套餐"
                                disabled={!canOverrideQuota || mutating}
                                value={quotaForm.aiTokensPerDay}
                                onChange={(e) => {
                                  setQuotaForm((f) => ({ ...f, aiTokensPerDay: e.target.value }));
                                  if (quotaError) setQuotaError(null);
                                }}
                              />
                            </div>
                          </div>

                          <div className="adm-grid-3">
                            <div className="adm-field">
                              <label className="adm-label">自定义 Slug</label>
                              <select
                                className="adm-select"
                                disabled={!canOverrideQuota || mutating}
                                value={quotaForm.customSlugAllowed}
                                onChange={(e) => {
                                  setQuotaForm((f) => ({ ...f, customSlugAllowed: e.target.value }));
                                  if (quotaError) setQuotaError(null);
                                }}
                              >
                                <option value="default">跟随套餐</option>
                                <option value="true">强制允许</option>
                                <option value="false">强制禁止</option>
                              </select>
                            </div>
                            <div className="adm-field">
                              <label className="adm-label">自定义域名</label>
                              <select
                                className="adm-select"
                                disabled={!canOverrideQuota || mutating}
                                value={quotaForm.customDomainAllowed}
                                onChange={(e) => {
                                  setQuotaForm((f) => ({ ...f, customDomainAllowed: e.target.value }));
                                  if (quotaError) setQuotaError(null);
                                }}
                              >
                                <option value="default">跟随套餐</option>
                                <option value="true">强制允许</option>
                                <option value="false">强制禁止</option>
                              </select>
                            </div>
                            <div className="adm-field">
                              <label className="adm-label">隐藏品牌徽标</label>
                              <select
                                className="adm-select"
                                disabled={!canOverrideQuota || mutating}
                                value={quotaForm.hideBrandBadge}
                                onChange={(e) => {
                                  setQuotaForm((f) => ({ ...f, hideBrandBadge: e.target.value }));
                                  if (quotaError) setQuotaError(null);
                                }}
                              >
                                <option value="default">跟随套餐</option>
                                <option value="true">强制允许</option>
                                <option value="false">强制禁止</option>
                              </select>
                            </div>
                          </div>

                          {quotaError && (
                            <div className="adm-err-text" role="alert">
                              {quotaError}
                            </div>
                          )}

                          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                            <button
                              type="submit"
                              className="adm-btn adm-btn-sm adm-btn-primary"
                              disabled={!canOverrideQuota || mutating}
                            >
                              <Icon name="lock" size={13} />
                              <span>{mutating ? '提交中...' : '二次验证并保存覆盖'}</span>
                            </button>
                          </div>
                        </div>
                      </form>
                    </>
                  )}

                  {/* Tab 3: Ban / Unban / Notify / Soft Delete */}
                  {drawerTab === 'actions' && (
                    <>
                      {/* Permanent Ban Notice for admins without permanent ban permission */}
                      {userDetail.status === 'banned_permanent' && !canBanPermanent && (
                        <div className="adm-stepup-impact">
                          <div style={{ fontWeight: 650 }}>永久封禁管控说明</div>
                          <div>
                            该用户当前处于永久封禁状态，不允许执行临时封禁降级，且仅具备永久封禁权限（user:ban_permanent）的管理员可执行解封操作。
                          </div>
                        </div>
                      )}

                      {/* Unban Card (when banned and permitted) */}
                      {isBanned && canUnbanCurrentUser && (
                        <form className="adm-card" noValidate onSubmit={(e) => void handleUnban(e)}>
                          <div className="adm-card-head">
                            <h3 className="adm-card-title">解除账号封禁</h3>
                          </div>
                          <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                            <div className="adm-field">
                              <label className="adm-label">解封理由（必填，至少 4 字）</label>
                              <input
                                type="text"
                                className="adm-input"
                                placeholder="填写核实依据或申诉通过编号"
                                disabled={mutating}
                                value={unbanReason}
                                onChange={(e) => {
                                  setUnbanReason(e.target.value);
                                  if (unbanError) setUnbanError(null);
                                }}
                              />
                            </div>
                            {unbanError && (
                              <div className="adm-err-text" role="alert">
                                {unbanError}
                              </div>
                            )}
                            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                              <button
                                type="submit"
                                className="adm-btn adm-btn-sm adm-btn-emerald"
                                disabled={mutating}
                              >
                                {mutating ? '提交中...' : '确认解除封禁'}
                              </button>
                            </div>
                          </div>
                        </form>
                      )}

                      {/* Temporary Ban (hidden for deleted and permanently banned users) */}
                      {canBanTemp &&
                        userDetail.status !== 'deleted' &&
                        userDetail.status !== 'banned_permanent' && (
                        <form className="adm-card" noValidate onSubmit={(e) => void handleTempBan(e)}>
                          <div className="adm-card-head">
                            <h3 className="adm-card-title">
                              <BanIcon size={14} />
                              <span>临时封禁用户</span>
                            </h3>
                          </div>
                          <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              {TEMP_BAN_PRESETS.map((preset) => (
                                <button
                                  key={preset.hours}
                                  type="button"
                                  className={`adm-btn adm-btn-xs${
                                    String(preset.hours) === tempBanHours ? ' adm-btn-primary' : ''
                                  }`}
                                  onClick={() => {
                                    setTempBanHours(String(preset.hours));
                                    if (tempBanError) setTempBanError(null);
                                  }}
                                >
                                  {preset.label}
                                </button>
                              ))}
                            </div>

                            <div className="adm-grid-2">
                              <div className="adm-field">
                                <label className="adm-label">封禁时长（小时）</label>
                                <input
                                  type="number"
                                  min={1}
                                  className="adm-input"
                                  disabled={mutating}
                                  value={tempBanHours}
                                  onChange={(e) => {
                                    setTempBanHours(e.target.value);
                                    if (tempBanError) setTempBanError(null);
                                  }}
                                />
                              </div>
                              <div className="adm-field">
                                <label className="adm-label">封禁原因（必填，至少 4 字）</label>
                                <input
                                  type="text"
                                  className="adm-input"
                                  placeholder="例如：短时异常刷接口 / 发布违规内容"
                                  disabled={mutating}
                                  value={tempBanReason}
                                  onChange={(e) => {
                                    setTempBanReason(e.target.value);
                                    if (tempBanError) setTempBanError(null);
                                  }}
                                />
                              </div>
                            </div>

                            <div
                              className="adm-hint"
                              style={{ display: 'flex', alignItems: 'center', gap: 6 }}
                            >
                              <Icon name="shield" size={13} />
                              <span>封禁操作将自动吊销该用户当前所有活跃登录会话</span>
                            </div>

                            {tempBanError && (
                              <div className="adm-err-text" role="alert">
                                {tempBanError}
                              </div>
                            )}

                            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                              <button
                                type="submit"
                                className="adm-btn adm-btn-sm adm-btn-danger"
                                disabled={mutating}
                              >
                                {mutating ? '提交中...' : '执行临时封禁'}
                              </button>
                            </div>
                          </div>
                        </form>
                      )}

                      {/* Direct Notification */}
                      {canUpdateUser && (
                        <form className="adm-card" noValidate onSubmit={(e) => void handleSendNotify(e)}>
                          <div className="adm-card-head">
                            <h3 className="adm-card-title">
                              <BellIcon size={14} />
                              <span>发送定向站内通知</span>
                            </h3>
                          </div>
                          <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
                            <div className="adm-grid-2">
                              <div className="adm-field">
                                <label className="adm-label">通知级别</label>
                                <select
                                  className="adm-select"
                                  disabled={mutating}
                                  value={notifyLevel}
                                  onChange={(e) =>
                                    setNotifyLevel(e.target.value as 'info' | 'warn' | 'critical')
                                  }
                                >
                                  <option value="info">普通提示 (info)</option>
                                  <option value="warn">重要提醒 (warn)</option>
                                  <option value="critical">紧急合规通知 (critical)</option>
                                </select>
                              </div>
                              <div className="adm-field">
                                <label className="adm-label">通知标题（必填）</label>
                                <input
                                  type="text"
                                  className="adm-input"
                                  placeholder="简明通知主题"
                                  disabled={mutating}
                                  value={notifyTitle}
                                  onChange={(e) => {
                                    setNotifyTitle(e.target.value);
                                    if (notifyError) setNotifyError(null);
                                  }}
                                />
                              </div>
                            </div>

                            <div className="adm-field">
                              <label className="adm-label">通知正文（必填）</label>
                              <textarea
                                className="adm-textarea"
                                style={{ minHeight: 72 }}
                                placeholder="填写要推送给该用户的站内消息内容"
                                disabled={mutating}
                                value={notifyBody}
                                onChange={(e) => {
                                  setNotifyBody(e.target.value);
                                  if (notifyError) setNotifyError(null);
                                }}
                              />
                            </div>

                            {notifyError && (
                              <div className="adm-err-text" role="alert">
                                {notifyError}
                              </div>
                            )}

                            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                              <button
                                type="submit"
                                className="adm-btn adm-btn-sm adm-btn-primary"
                                disabled={mutating}
                              >
                                {mutating ? '发送中...' : '发送站内通知'}
                              </button>
                            </div>
                          </div>
                        </form>
                      )}

                      {/* High-Risk Danger Zone */}
                      {canBanPermanent && userDetail.status !== 'deleted' && (
                        <div
                          className="adm-card"
                          style={{ borderColor: 'var(--adm-red-line)' }}
                        >
                          <div className="adm-card-head">
                            <h3 className="adm-card-title" style={{ color: 'var(--adm-red)' }}>
                              <Icon name="shield" size={14} />
                              <span>高危账号处置（需二次身份验证）</span>
                            </h3>
                          </div>
                          <div className="adm-card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                            <div
                              style={{
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 12,
                                flexWrap: 'wrap'
                              }}
                            >
                              <div>
                                <div style={{ fontSize: 13, fontWeight: 600 }}>永久封禁账号</div>
                                <div className="adm-hint">
                                  {userDetail.status === 'banned_permanent'
                                    ? '当前账号已处于永久封禁状态，如需恢复请使用上方解除封禁。'
                                    : '吊销全部会话并永久限制登录，需输入密码与 TOTP 动态码。'}
                                </div>
                              </div>
                              <button
                                type="button"
                                className="adm-btn adm-btn-sm adm-btn-danger"
                                disabled={mutating || userDetail.status === 'banned_permanent'}
                                title={
                                  userDetail.status === 'banned_permanent'
                                    ? '当前账号已处于永久封禁状态'
                                    : undefined
                                }
                                onClick={() => void handlePermanentBan()}
                              >
                                <Icon name="lock" size={13} />
                                <span>永久封禁</span>
                              </button>
                            </div>

                            <div
                              style={{
                                paddingTop: 12,
                                borderTop: '1px solid var(--adm-line)',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'space-between',
                                gap: 12,
                                flexWrap: 'wrap'
                              }}
                            >
                              <div>
                                <div style={{ fontSize: 13, fontWeight: 600 }}>注销软删除用户</div>
                                <div className="adm-hint">
                                  标记账号为已注销状态并停用名下服务访问，保留审计留痕。
                                </div>
                              </div>
                              <button
                                type="button"
                                className="adm-btn adm-btn-sm adm-btn-danger"
                                disabled={mutating}
                                onClick={() => void handleSoftDeleteUser()}
                              >
                                <Icon name="trash" size={13} />
                                <span>注销软删</span>
                              </button>
                            </div>
                          </div>
                        </div>
                      )}
                    </>
                  )}

                  {/* Tab 4: Projects & Recent Audits */}
                  {drawerTab === 'records' && (
                    <>
                      <div className="adm-card">
                        <div className="adm-card-head">
                          <h3 className="adm-card-title">名下项目列表</h3>
                          <span className="adm-hint adm-num">
                            共 {(userDetail.projects || []).length} 个
                          </span>
                        </div>
                        <div className="adm-card-body">
                          {(userDetail.projects || []).length === 0 ? (
                            <div className="adm-hint">该用户暂无项目。</div>
                          ) : (
                            <div className="adm-timeline">
                              {(userDetail.projects || []).map((proj) => (
                                <div key={proj.id} className="adm-timeline-item">
                                  <div style={{ minWidth: 0 }}>
                                    <div style={{ fontWeight: 600, fontSize: 13 }}>
                                      {proj.name}
                                    </div>
                                    <div className="adm-mono adm-hint" style={{ fontSize: 11.5 }}>
                                      /{proj.slug} · {formatBytes(proj.totalStorageBytes)} ·{' '}
                                      {proj.totalViews} 访问
                                    </div>
                                  </div>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                                    <span className="adm-badge is-slate">{proj.status}</span>
                                    <span className="adm-hint" style={{ fontSize: 11 }}>
                                      {formatTime(proj.updatedAt)}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="adm-card">
                        <div className="adm-card-head">
                          <h3 className="adm-card-title">最近管理审计记录</h3>
                          <span className="adm-hint adm-num">
                            共 {(userDetail.recentAudits || []).length} 条
                          </span>
                        </div>
                        <div className="adm-card-body">
                          {(userDetail.recentAudits || []).length === 0 ? (
                            <div className="adm-hint">暂无针对该用户的后台操作审计记录。</div>
                          ) : (
                            <div className="adm-timeline">
                              {(userDetail.recentAudits || []).map((log) => (
                                <div key={log.id} className="adm-timeline-item">
                                  <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                      <span className="adm-mono" style={{ fontSize: 12, fontWeight: 650 }}>
                                        {log.action}
                                      </span>
                                      <span
                                        className={`adm-badge ${
                                          log.result === 'ok' || log.result === 'success'
                                            ? 'is-emerald'
                                            : 'is-red'
                                        }`}
                                      >
                                        {log.result}
                                      </span>
                                    </div>
                                    {log.operationReason && (
                                      <div className="adm-hint">{log.operationReason}</div>
                                    )}
                                  </div>
                                  <div style={{ textAlign: 'right', flexShrink: 0 }}>
                                    <div style={{ fontSize: 12, fontWeight: 550 }}>
                                      {log.actorUsername || log.actorAdminId}
                                    </div>
                                    <div className="adm-hint" style={{ fontSize: 11 }}>
                                      {formatTime(log.createdAt)}
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </>
                  )}
                </>
              ) : null}
            </div>

            <div className="adm-drawer-foot">
              <button type="button" className="adm-btn adm-btn-sm" onClick={closeUserDrawer}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== Create / Edit Plan Modal ==================== */}
      {planModalMode && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={planModalMode === 'create' ? '新建套餐档位' : '编辑套餐配额参数'}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !planSubmitting) setPlanModalMode(null);
          }}
        >
          <div className="adm-modal is-lg" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <h3 className="adm-modal-title">
                {planModalMode === 'create' ? '新建套餐档位' : `编辑套餐参数 · ${planForm.code}`}
              </h3>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={planSubmitting}
                onClick={() => setPlanModalMode(null)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <form onSubmit={(e) => void handleSubmitPlanForm(e)}>
              <div className="adm-modal-body">
                <div className="adm-grid-2">
                  <div className="adm-field">
                    <label className="adm-label">套餐编码 (code)</label>
                    <input
                      type="text"
                      className="adm-input adm-mono"
                      placeholder="例如 pro / team / enterprise"
                      disabled={planModalMode === 'edit' || planSubmitting}
                      value={planForm.code}
                      onChange={(e) => setPlanForm((f) => ({ ...f, code: e.target.value }))}
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label">套餐展示名称</label>
                    <input
                      type="text"
                      className="adm-input"
                      placeholder="例如 专业版 Pro"
                      disabled={planSubmitting}
                      value={planForm.name}
                      onChange={(e) => setPlanForm((f) => ({ ...f, name: e.target.value }))}
                    />
                  </div>
                </div>

                <div className="adm-grid-3">
                  <div className="adm-field">
                    <label className="adm-label">最大项目数</label>
                    <input
                      type="number"
                      min={0}
                      className="adm-input"
                      disabled={planSubmitting}
                      value={planForm.maxProjects}
                      onChange={(e) => setPlanForm((f) => ({ ...f, maxProjects: e.target.value }))}
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label">单次上传 (MB)</label>
                    <input
                      type="number"
                      min={1}
                      className="adm-input"
                      disabled={planSubmitting}
                      value={planForm.maxUploadMb}
                      onChange={(e) => setPlanForm((f) => ({ ...f, maxUploadMb: e.target.value }))}
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label">总存储空间 (MB)</label>
                    <input
                      type="number"
                      min={1}
                      className="adm-input"
                      disabled={planSubmitting}
                      value={planForm.maxStorageMb}
                      onChange={(e) => setPlanForm((f) => ({ ...f, maxStorageMb: e.target.value }))}
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label">单项目最大版本数</label>
                    <input
                      type="number"
                      min={1}
                      className="adm-input"
                      disabled={planSubmitting}
                      value={planForm.maxVersionsPerProject}
                      onChange={(e) =>
                        setPlanForm((f) => ({ ...f, maxVersionsPerProject: e.target.value }))
                      }
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label">版本保留天数</label>
                    <input
                      type="number"
                      min={1}
                      className="adm-input"
                      disabled={planSubmitting}
                      value={planForm.versionRetentionDays}
                      onChange={(e) =>
                        setPlanForm((f) => ({ ...f, versionRetentionDays: e.target.value }))
                      }
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label">单版批注上限</label>
                    <input
                      type="number"
                      min={0}
                      className="adm-input"
                      disabled={planSubmitting}
                      value={planForm.pinsPerVersion}
                      onChange={(e) =>
                        setPlanForm((f) => ({ ...f, pinsPerVersion: e.target.value }))
                      }
                    />
                  </div>
                </div>

                <div className="adm-grid-2">
                  <div className="adm-field">
                    <label className="adm-label">每日 AI Token 配额</label>
                    <input
                      type="number"
                      min={0}
                      className="adm-input"
                      disabled={planSubmitting}
                      value={planForm.aiTokensPerDay}
                      onChange={(e) =>
                        setPlanForm((f) => ({ ...f, aiTokensPerDay: e.target.value }))
                      }
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label">排序权重 (sortOrder)</label>
                    <input
                      type="number"
                      min={0}
                      className="adm-input"
                      disabled={planSubmitting}
                      value={planForm.sortOrder}
                      onChange={(e) => setPlanForm((f) => ({ ...f, sortOrder: e.target.value }))}
                    />
                  </div>
                </div>

                {planModalMode === 'create' && (
                  <div className="adm-grid-2">
                    <div className="adm-field">
                      <label className="adm-label">初始月付价格（元）</label>
                      <input
                        type="number"
                        step="0.01"
                        min={0}
                        className="adm-input"
                        disabled={planSubmitting}
                        value={planForm.priceCnyMonth}
                        onChange={(e) =>
                          setPlanForm((f) => ({ ...f, priceCnyMonth: e.target.value }))
                        }
                      />
                    </div>
                    <div className="adm-field">
                      <label className="adm-label">初始年付价格（元）</label>
                      <input
                        type="number"
                        step="0.01"
                        min={0}
                        className="adm-input"
                        disabled={planSubmitting}
                        value={planForm.priceCnyYear}
                        onChange={(e) =>
                          setPlanForm((f) => ({ ...f, priceCnyYear: e.target.value }))
                        }
                      />
                    </div>
                  </div>
                )}

                <div className="adm-grid-2" style={{ gap: 10 }}>
                  <label className="adm-checkbox-row">
                    <input
                      type="checkbox"
                      checked={planForm.customSlugAllowed}
                      onChange={(e) =>
                        setPlanForm((f) => ({ ...f, customSlugAllowed: e.target.checked }))
                      }
                    />
                    <span>允许自定义项目 Slug</span>
                  </label>
                  <label className="adm-checkbox-row">
                    <input
                      type="checkbox"
                      checked={planForm.customDomainAllowed}
                      onChange={(e) =>
                        setPlanForm((f) => ({ ...f, customDomainAllowed: e.target.checked }))
                      }
                    />
                    <span>允许绑定自定义域名</span>
                  </label>
                  <label className="adm-checkbox-row">
                    <input
                      type="checkbox"
                      checked={planForm.hideBadgeAllowed}
                      onChange={(e) =>
                        setPlanForm((f) => ({ ...f, hideBadgeAllowed: e.target.checked }))
                      }
                    />
                    <span>允许隐藏灵果品牌徽标</span>
                  </label>
                  <label className="adm-checkbox-row">
                    <input
                      type="checkbox"
                      checked={planForm.brandBadgeForced}
                      onChange={(e) =>
                        setPlanForm((f) => ({ ...f, brandBadgeForced: e.target.checked }))
                      }
                    />
                    <span>强制显示平台品牌徽标</span>
                  </label>
                  <label className="adm-checkbox-row">
                    <input
                      type="checkbox"
                      checked={planForm.isActive}
                      onChange={(e) =>
                        setPlanForm((f) => ({ ...f, isActive: e.target.checked }))
                      }
                    />
                    <span>启用该套餐档位</span>
                  </label>
                </div>

                {planModalMode === 'edit' && (
                  <div className="adm-field">
                    <label className="adm-label">参数变更说明（选填）</label>
                    <input
                      type="text"
                      className="adm-input"
                      placeholder="说明本次配额调整背景（注：调价请使用独立的「修改价格 [2P]」入口）"
                      disabled={planSubmitting}
                      value={planForm.reason}
                      onChange={(e) => setPlanForm((f) => ({ ...f, reason: e.target.value }))}
                    />
                  </div>
                )}
              </div>

              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={planSubmitting}
                  onClick={() => setPlanModalMode(null)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="adm-btn adm-btn-primary"
                  disabled={planSubmitting}
                >
                  {planSubmitting
                    ? '保存中...'
                    : planModalMode === 'create'
                      ? '创建套餐'
                      : '保存配额参数'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==================== Plan Price Change Modal [2P] ==================== */}
      {priceModalPlan && (
        <div
          className="adm-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="修改套餐价格"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !priceSubmitting) setPriceModalPlan(null);
          }}
        >
          <div className="adm-modal" onMouseDown={(e) => e.stopPropagation()}>
            <div className="adm-modal-head">
              <div className="adm-modal-title-wrap">
                <span className="adm-modal-icon">
                  <Icon name="lock" size={15} />
                </span>
                <div>
                  <h3 className="adm-modal-title">修改套餐定价 · {priceModalPlan.name}</h3>
                  <div className="adm-stepup-meta">
                    <span className="adm-badge is-amber">[2P] 双人复核</span>
                    <span className="adm-badge is-slate adm-mono">{priceModalPlan.code}</span>
                  </div>
                </div>
              </div>
              <button
                type="button"
                className="adm-icon-btn"
                aria-label="关闭窗口"
                disabled={priceSubmitting}
                onClick={() => setPriceModalPlan(null)}
              >
                <Icon name="close" size={16} />
              </button>
            </div>

            <form onSubmit={(e) => void handleSubmitPriceChange(e)}>
              <div className="adm-modal-body">
                <div className="adm-kv-list">
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">当前月付价格</span>
                    <span className="adm-kv-val adm-mono">¥{priceModalPlan.priceCnyMonth}</span>
                  </div>
                  <div className="adm-kv-row">
                    <span className="adm-kv-key">当前年付价格</span>
                    <span className="adm-kv-val adm-mono">¥{priceModalPlan.priceCnyYear}</span>
                  </div>
                </div>

                <div className="adm-grid-2">
                  <div className="adm-field">
                    <label className="adm-label">新月付价格（人民币元）</label>
                    <input
                      type="number"
                      step="0.01"
                      min={0}
                      className="adm-input adm-mono"
                      disabled={priceSubmitting}
                      value={newPriceMonth}
                      onChange={(e) => setNewPriceMonth(e.target.value)}
                    />
                  </div>
                  <div className="adm-field">
                    <label className="adm-label">新年付价格（人民币元）</label>
                    <input
                      type="number"
                      step="0.01"
                      min={0}
                      className="adm-input adm-mono"
                      disabled={priceSubmitting}
                      value={newPriceYear}
                      onChange={(e) => setNewPriceYear(e.target.value)}
                    />
                  </div>
                </div>

                <div className="adm-hint">
                  点击提交后将唤起二次身份验证（Step-Up），并按平台风控策略进入双人复核（[2P]）流程。
                </div>
              </div>

              <div className="adm-modal-foot">
                <button
                  type="button"
                  className="adm-btn adm-btn-ghost"
                  disabled={priceSubmitting}
                  onClick={() => setPriceModalPlan(null)}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className="adm-btn adm-btn-danger"
                  disabled={priceSubmitting}
                >
                  <Icon name="shield" size={14} />
                  <span>{priceSubmitting ? '提交中...' : '验证并提交调价 [2P]'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

export default UsersPage;
