/// <reference types="vite/client" />
import React, {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from 'react';
import { Icon, IconName, LingoGem } from '../Icons';
import { isChunkLoadError, lazyWithChunkRecovery } from '../chunkRecovery';
import {
  ADMIN_ROLE_LABELS,
  adminApi,
  AdminPermission,
  AdminProfile,
  hasAdminPermission,
  onAdminUnauthorized,
  OverviewTodos
} from './adminApi';
import { AdminLogin } from './AdminLogin';
import { StepUpModal, StepUpRequest, StepUpResult } from './StepUpModal';
import './admin.css';

export type { AdminProfile, StepUpRequest, StepUpResult };

export type AdminTab =
  | 'overview'
  | 'users'
  | 'projects'
  | 'review'
  | 'ai_models'
  | 'config'
  | 'cost'
  | 'risk'
  | 'audit';

export interface AdminPageProps {
  admin: AdminProfile;
  onToast: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  onNavigate: (tab: AdminTab) => void;
  requestStepUp: (
    opts: StepUpRequest
  ) => Promise<{ token: string; reason: string } | null>;
}

interface AdminMenuDef {
  tab: AdminTab;
  path: string;
  label: string;
  shortLabel: string;
  icon: IconName;
  modulePath: string;
  exportName: string;
  requiredPermissions: AdminPermission[] | null;
}

const ADMIN_MENU: AdminMenuDef[] = [
  {
    tab: 'overview',
    path: '/admin/overview',
    label: '运营与健康总览',
    shortLabel: '总览',
    icon: 'monitor',
    modulePath: './pages/OverviewPage.tsx',
    exportName: 'OverviewPage',
    requiredPermissions: null
  },
  {
    tab: 'users',
    path: '/admin/users',
    label: '用户与套餐治理',
    shortLabel: '用户套餐',
    icon: 'key',
    modulePath: './pages/UsersPage.tsx',
    exportName: 'UsersPage',
    requiredPermissions: ['user:read', 'plan:read']
  },
  {
    tab: 'projects',
    path: '/admin/projects',
    label: '项目与版本治理',
    shortLabel: '项目版本',
    icon: 'globe',
    modulePath: './pages/ProjectsPage.tsx',
    exportName: 'ProjectsPage',
    requiredPermissions: ['project:read', 'version:read']
  },
  {
    tab: 'review',
    path: '/admin/review',
    label: '合规审核与举报工单',
    shortLabel: '审核工单',
    icon: 'shield',
    modulePath: './pages/ReviewModerationPage.tsx',
    exportName: 'ReviewModerationPage',
    requiredPermissions: ['report:read', 'pin:moderate', 'content:takedown_451', 'appeal:decide']
  },
  {
    tab: 'ai_models',
    path: '/admin/ai-models',
    label: 'AI 模型配置',
    shortLabel: 'AI 模型',
    icon: 'sparkles',
    modulePath: './pages/AiModelsPage.tsx',
    exportName: 'AiModelsPage',
    requiredPermissions: ['config:read']
  },
  {
    tab: 'config',
    path: '/admin/config',
    label: '系统配置中心',
    shortLabel: '配置中心',
    icon: 'sliders',
    modulePath: './pages/ConfigCenterPage.tsx',
    exportName: 'ConfigCenterPage',
    requiredPermissions: ['config:read']
  },
  {
    tab: 'cost',
    path: '/admin/cost',
    label: 'AI 与短信成本账本',
    shortLabel: '成本账本',
    icon: 'inbox',
    modulePath: './pages/CostLedgerPage.tsx',
    exportName: 'CostLedgerPage',
    requiredPermissions: ['ai:usage_read', 'plan:read']
  },
  {
    tab: 'risk',
    path: '/admin/risk',
    label: '风控限流与黑名单',
    shortLabel: '风控限流',
    icon: 'lock',
    modulePath: './pages/RiskPage.tsx',
    exportName: 'RiskPage',
    requiredPermissions: ['risk:blacklist_edit', 'ratelimit:override']
  },
  {
    tab: 'audit',
    path: '/admin/audit',
    label: '审计日志与运维工具',
    shortLabel: '审计运维',
    icon: 'history',
    modulePath: './pages/AuditOpsPage.tsx',
    exportName: 'AuditOpsPage',
    requiredPermissions: ['audit:read', 'op:backup_run', 'op:cache_flush', 'op:job_rerun']
  }
];

type PageModuleRecord = Record<string, unknown> & {
  default?: React.ComponentType<AdminPageProps>;
};

// Vite discovers all ./pages/*.tsx modules automatically at build time without breaking Wave-1 tsc.
const PAGE_LOADERS = import.meta.glob<PageModuleRecord>('./pages/*.tsx');

function createPlaceholderPage(def: AdminMenuDef): React.ComponentType<AdminPageProps> {
  return function AdminPagePlaceholder({ onNavigate }) {
    return (
      <div className="adm-page">
        <div className="adm-page-head">
          <div>
            <h1 className="adm-page-title">{def.label}</h1>
            <p className="adm-page-sub">
              页面模块 <span className="adm-mono">{def.modulePath}</span> 尚未就绪
            </p>
          </div>
        </div>
        <div className="adm-empty-state">
          <Icon name={def.icon} size={22} />
          <div>等待页面组件导出 {def.exportName} 后自动接入。</div>
          {def.tab !== 'overview' && (
            <button
              type="button"
              className="adm-btn adm-btn-sm"
              onClick={() => onNavigate('overview')}
            >
              返回运营与健康总览
            </button>
          )}
        </div>
      </div>
    );
  };
}

const LAZY_PAGES: Record<AdminTab, React.LazyExoticComponent<React.ComponentType<AdminPageProps>>> =
  ADMIN_MENU.reduce(
    (acc, def) => {
      acc[def.tab] = lazyWithChunkRecovery(async () => {
        const loader = PAGE_LOADERS[def.modulePath];
        if (!loader) {
          return { default: createPlaceholderPage(def) };
        }
        const mod = await loader();
        const Comp = (mod[def.exportName] || mod.default) as
          | React.ComponentType<AdminPageProps>
          | undefined;
        return {
          default: Comp || createPlaceholderPage(def)
        };
      });
      return acc;
    },
    {} as Record<AdminTab, React.LazyExoticComponent<React.ComponentType<AdminPageProps>>>
  );

function parseTabFromPathname(pathname: string): AdminTab | null {
  const clean = pathname.replace(/\/+$/, '');
  const match = clean.match(/^\/admin(?:\/([a-z0-9_-]+))?/i);
  if (!match) return null;
  const seg = (match[1] || '').toLowerCase();
  if (!seg) return 'overview';
  const normalizedSeg = seg.replace(/-/g, '_');
  const found = ADMIN_MENU.find(
    (m) =>
      m.tab === seg ||
      m.tab === normalizedSeg ||
      m.path.replace(/\/+$/, '').toLowerCase() === clean.toLowerCase()
  );
  return found ? found.tab : null;
}

function getTabPath(tab: AdminTab): string {
  const found = ADMIN_MENU.find((m) => m.tab === tab);
  return found ? found.path : '/admin/overview';
}

function isTabAllowed(admin: AdminProfile, item: AdminMenuDef): boolean {
  if (!item.requiredPermissions || item.requiredPermissions.length === 0) return true;
  return hasAdminPermission(admin, item.requiredPermissions);
}

// ==================== Error Boundary ====================

interface BoundaryProps {
  resetKey: string;
  children: React.ReactNode;
}

interface BoundaryState {
  error: Error | null;
}

class AdminPageErrorBoundary extends Component<BoundaryProps, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  componentDidUpdate(prevProps: BoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.error) {
      this.setState({ error: null });
    }
  }

  render() {
    if (this.state.error) {
      const staleChunk = isChunkLoadError(this.state.error);
      return (
        <div className="adm-empty-state" role="alert">
          <Icon name="shield" size={22} />
          <div style={{ fontWeight: 650, color: '#0F172A' }}>
            {staleChunk ? '系统已发布新版本，需要刷新页面' : '当前页面渲染遇到异常'}
          </div>
          <div className="adm-hint">
            {staleChunk ? '旧版页面资源已失效，点击下方按钮即可加载最新版本。' : this.state.error.message}
          </div>
          <button
            type="button"
            className="adm-btn adm-btn-sm"
            onClick={() => {
              if (staleChunk) {
                window.location.reload();
              } else {
                this.setState({ error: null });
              }
            }}
          >
            <Icon name="refresh" size={13} />
            <span>{staleChunk ? '刷新加载最新版' : '重新加载页面'}</span>
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// ==================== Compact Linear Menu Icon (Matches src/Icons.tsx) ====================

function MenuBarsIcon({ size = 16 }: { size?: number }) {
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
    >
      <path d="M4 7h16" />
      <path d="M4 12h16" />
      <path d="M4 17h16" />
    </svg>
  );
}

function SidebarToggleIcon({ collapsed, size = 15 }: { collapsed: boolean; size?: number }) {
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
    >
      <rect x="3" y="4" width="18" height="16" rx="2.5" />
      <path d="M9 4v16" />
      {collapsed ? <path d="M13 10l2.5 2-2.5 2" /> : <path d="M15.5 10 13 12l2.5 2" />}
    </svg>
  );
}

// ==================== Toast & Step-Up State Types ====================

interface ToastItem {
  id: number;
  message: string;
  tone: 'info' | 'success' | 'error';
}

interface PendingStepUp {
  request: StepUpRequest;
  resolve: (result: { token: string; reason: string } | null) => void;
}

// ==================== Main Admin Shell Component ====================

export function AdminApp() {
  const [admin, setAdmin] = useState<AdminProfile | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(true);
  const [isolationMode, setIsolationMode] = useState<'three_domain' | 'single_port' | null>(null);
  const [activeTab, setActiveTab] = useState<AdminTab>(() => {
    return parseTabFromPathname(window.location.pathname) || 'overview';
  });

  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [todos, setTodos] = useState<OverviewTodos | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastSeqRef = useRef(1);

  const [pendingStepUp, setPendingStepUp] = useState<PendingStepUp | null>(null);
  const pendingStepUpRef = useRef<PendingStepUp | null>(null);

  const pushToast = useCallback(
    (message: string, tone: 'info' | 'success' | 'error' = 'info') => {
      const id = toastSeqRef.current++;
      setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
      window.setTimeout(() => {
        setToasts((prev) => prev.filter((item) => item.id !== id));
      }, 3800);
    },
    []
  );

  const dismissToast = useCallback((id: number) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  // Global Promise-based Step-Up Modal Scheduler
  const requestStepUp = useCallback(
    (opts: StepUpRequest): Promise<{ token: string; reason: string } | null> => {
      if (pendingStepUpRef.current) {
        pendingStepUpRef.current.resolve(null);
      }
      return new Promise((resolve) => {
        const entry: PendingStepUp = { request: opts, resolve };
        pendingStepUpRef.current = entry;
        setPendingStepUp(entry);
      });
    },
    []
  );

  const handleStepUpSuccess = useCallback((result: StepUpResult) => {
    const cur = pendingStepUpRef.current;
    pendingStepUpRef.current = null;
    setPendingStepUp(null);
    cur?.resolve({ token: result.token, reason: result.reason });
  }, []);

  const handleStepUpCancel = useCallback(() => {
    const cur = pendingStepUpRef.current;
    pendingStepUpRef.current = null;
    setPendingStepUp(null);
    cur?.resolve(null);
  }, []);

  // Cancel any dangling step-up promise on unmount
  useEffect(() => {
    return () => {
      if (pendingStepUpRef.current) {
        pendingStepUpRef.current.resolve(null);
        pendingStepUpRef.current = null;
      }
    };
  }, []);

  const refreshTodos = useCallback(async () => {
    try {
      const data = await adminApi.getOverviewTodos();
      setTodos(data);
    } catch {
      // Non-fatal: e.g. role without overview todo access or backend still starting
    }
  }, []);

  // Bootstrap session via GET /api/admin/v1/auth/me
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const me = await adminApi.getMe();
        if (!alive) return;
        if (me?.admin) {
          setAdmin(me.admin);
          if (me.isolationMode) {
            setIsolationMode(me.isolationMode);
          } else if (typeof me.singlePortMode === 'boolean') {
            setIsolationMode(me.singlePortMode ? 'single_port' : 'three_domain');
          }
          if (
            typeof me.pendingApplyCount === 'number' ||
            typeof me.pendingApprovalsCount === 'number'
          ) {
            setTodos((prev) => ({
              openReportsCount: prev?.openReportsCount ?? 0,
              pendingApprovalsCount:
                me.pendingApprovalsCount ?? prev?.pendingApprovalsCount ?? 0,
              pendingApplyConfigsCount:
                me.pendingApplyCount ?? prev?.pendingApplyConfigsCount ?? 0,
              pendingApplyKeys: prev?.pendingApplyKeys,
              items: prev?.items
            }));
          }
        } else {
          setAdmin(null);
        }
      } catch {
        if (alive) setAdmin(null);
      } finally {
        if (alive) setCheckingAuth(false);
      }
    })();

    const unsub = onAdminUnauthorized(() => {
      setAdmin(null);
      setTodos(null);
      pushToast('管理员会话已过期，请重新登录', 'error');
    });

    return () => {
      alive = false;
      unsub();
    };
  }, [pushToast]);

  // Visible menu items filtered by current admin RBAC permissions
  const visibleMenu = useMemo(() => {
    if (!admin) return [];
    return ADMIN_MENU.filter((item) => isTabAllowed(admin, item));
  }, [admin]);

  // Keep activeTab valid for current admin permissions and synced with URL
  useEffect(() => {
    if (!admin || visibleMenu.length === 0) return;
    const isAllowed = visibleMenu.some((m) => m.tab === activeTab);
    if (!isAllowed) {
      const fallback = visibleMenu[0].tab;
      setActiveTab(fallback);
      const targetPath = getTabPath(fallback);
      if (window.location.pathname !== targetPath) {
        window.history.replaceState({ tab: fallback }, '', targetPath);
      }
      return;
    }

    const expectedPath = getTabPath(activeTab);
    if (
      window.location.pathname === '/admin' ||
      window.location.pathname === '/admin/'
    ) {
      window.history.replaceState({ tab: activeTab }, '', expectedPath);
    }
  }, [admin, activeTab, visibleMenu]);

  // Sync browser Back / Forward navigation
  useEffect(() => {
    const handlePopState = () => {
      const parsed = parseTabFromPathname(window.location.pathname);
      if (parsed) {
        setActiveTab(parsed);
      }
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  // Refresh pending_apply & dual-approval counters when authenticated / changing tab
  useEffect(() => {
    if (!admin) return;
    void refreshTodos();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void refreshTodos();
      }
    }, 60000);
    return () => window.clearInterval(timer);
  }, [admin, activeTab, refreshTodos]);

  // Update document title
  const activeItem = useMemo(() => {
    return (
      visibleMenu.find((m) => m.tab === activeTab) ||
      visibleMenu[0] ||
      ADMIN_MENU[0]
    );
  }, [visibleMenu, activeTab]);

  useEffect(() => {
    document.title = admin
      ? `${activeItem.label} · 灵果管理后台`
      : '管理员登录 · 灵果管理后台';
  }, [admin, activeItem]);

  const handleNavigate = useCallback(
    (tab: AdminTab) => {
      if (admin) {
        const targetDef = ADMIN_MENU.find((m) => m.tab === tab);
        if (targetDef && !isTabAllowed(admin, targetDef)) {
          pushToast('当前管理员角色无权访问该模块', 'error');
          return;
        }
      }
      setActiveTab(tab);
      setMobileNavOpen(false);
      const targetPath = getTabPath(tab);
      if (window.location.pathname !== targetPath) {
        window.history.pushState({ tab }, '', targetPath);
      }
    },
    [admin, pushToast]
  );

  const handleAuthenticated = useCallback(
    (profile: AdminProfile, notice?: string) => {
      setAdmin(profile);
      const parsed = parseTabFromPathname(window.location.pathname) || 'overview';
      const targetDef = ADMIN_MENU.find((m) => m.tab === parsed);
      const initialTab =
        targetDef && isTabAllowed(profile, targetDef) ? parsed : 'overview';
      setActiveTab(initialTab);
      const targetPath = getTabPath(initialTab);
      if (window.location.pathname !== targetPath) {
        window.history.replaceState({ tab: initialTab }, '', targetPath);
      }
      pushToast(notice || `欢迎回来，${profile.username}`, 'success');
    },
    [pushToast]
  );

  const handleLogout = useCallback(async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    try {
      await adminApi.logout();
      setAdmin(null);
      setTodos(null);
      pushToast('已安全退出管理后台', 'info');
    } catch {
      pushToast('退出登录请求失败，服务端会话可能仍有效，请检查网络后重试', 'error');
    } finally {
      setLoggingOut(false);
    }
  }, [loggingOut, pushToast]);

  // 1. Auth checking screen
  if (checkingAuth) {
    return (
      <div className="adm-login-page">
        <div className="adm-aurora" />
        <div
          className="adm-login-card"
          style={{ alignItems: 'center', padding: '44px 28px', gap: 14 }}
        >
          <LingoGem size={28} />
          <div className="adm-spinner" />
          <div className="adm-hint">正在校验管理员安全会话...</div>
        </div>
      </div>
    );
  }

  // 2. Unauthenticated -> Independent Login + TOTP MFA
  if (!admin) {
    return (
      <>
        <AdminLogin onAuthenticated={handleAuthenticated} />
        {toasts.length > 0 && (
          <div className="adm-toast-stack" aria-live="polite">
            {toasts.map((t) => (
              <div
                key={t.id}
                className={`adm-toast is-${t.tone}`}
                onClick={() => dismissToast(t.id)}
              >
                <span>{t.message}</span>
              </div>
            ))}
          </div>
        )}
      </>
    );
  }

  const ActivePageComponent = LAZY_PAGES[activeItem.tab];
  const pendingApplyCount = todos?.pendingApplyConfigsCount ?? 0;
  const pendingApprovalsCount = todos?.pendingApprovalsCount ?? 0;
  const openReportsCount = todos?.openReportsCount ?? 0;
  const roleLabel = ADMIN_ROLE_LABELS[admin.role] || admin.role;

  function getNavBadge(tab: AdminTab): number {
    if (tab === 'review') return openReportsCount;
    if (tab === 'ai_models') {
      return (todos?.pendingApplyKeys || []).filter((k) => k.startsWith('ai.')).length;
    }
    if (tab === 'config') return pendingApplyCount;
    if (tab === 'audit') return pendingApprovalsCount;
    return 0;
  }

  return (
    <div className="adm-root">
      <div className="adm-aurora" />

      <div className="adm-shell">
        {mobileNavOpen && (
          <div
            className="adm-sidebar-backdrop"
            onClick={() => setMobileNavOpen(false)}
          />
        )}

        {/* Left Fixed 240px Collapsible Sidebar */}
        <aside
          className={`adm-sidebar${sidebarCollapsed ? ' is-collapsed' : ''}${
            mobileNavOpen ? ' is-mobile-open' : ''
          }`}
          aria-label="管理后台导航"
        >
          <div className="adm-sidebar-head">
            <button
              type="button"
              className="adm-brand-lockup"
              onClick={() => handleNavigate(visibleMenu[0]?.tab || 'overview')}
              title="灵果管理后台"
            >
              <LingoGem size={22} />
              {!sidebarCollapsed && (
                <span className="adm-brand-titles">
                  <span className="adm-brand-name">灵果控制台</span>
                  <span className="adm-brand-sub">Admin Console</span>
                </span>
              )}
            </button>

            {!sidebarCollapsed && (
              <button
                type="button"
                className="adm-icon-btn"
                title="收起侧边栏"
                aria-label="收起侧边栏"
                onClick={() => setSidebarCollapsed(true)}
              >
                <SidebarToggleIcon collapsed={false} />
              </button>
            )}
          </div>

          <div className="adm-sidebar-section-label">治理与运维</div>

          <nav className="adm-sidebar-nav">
            {visibleMenu.map((item) => {
              const isActive = item.tab === activeItem.tab;
              const badgeCount = getNavBadge(item.tab);
              return (
                <button
                  key={item.tab}
                  type="button"
                  className={`adm-nav-item${isActive ? ' is-active' : ''}`}
                  title={sidebarCollapsed ? item.label : undefined}
                  aria-current={isActive ? 'page' : undefined}
                  onClick={() => handleNavigate(item.tab)}
                >
                  <Icon name={item.icon} size={15} />
                  <span className="adm-nav-label">{item.label}</span>
                  {badgeCount > 0 && (
                    <span className="adm-nav-count">
                      {badgeCount > 99 ? '99+' : badgeCount}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          <div className="adm-sidebar-foot">
            {sidebarCollapsed ? (
              <button
                type="button"
                className="adm-icon-btn"
                title="展开侧边栏"
                aria-label="展开侧边栏"
                onClick={() => setSidebarCollapsed(false)}
              >
                <SidebarToggleIcon collapsed={true} />
              </button>
            ) : (
              <div className="adm-sidebar-foot-meta">
                <span>
                  {isolationMode === 'single_port'
                    ? '单端口双提交模式'
                    : isolationMode === 'three_domain'
                      ? '三域隔离模式'
                      : 'TOTP 安全会话'}
                </span>
                <span className="adm-dot is-ok" title="会话有效" />
              </div>
            )}
          </div>
        </aside>

        {/* Right Fluid Main Area */}
        <div className="adm-main-col">
          <header className="adm-topbar">
            <div className="adm-topbar-left">
              <button
                type="button"
                className="adm-icon-btn adm-mobile-menu-btn"
                aria-label="打开菜单"
                onClick={() => setMobileNavOpen((v) => !v)}
              >
                <MenuBarsIcon size={17} />
              </button>

              <div className="adm-breadcrumb">
                <span className="adm-breadcrumb-root">管理后台</span>
                <span className="adm-breadcrumb-sep">
                  <Icon name="chevronRight" size={12} />
                </span>
                <span className="adm-breadcrumb-cur">{activeItem.label}</span>
              </div>
            </div>

            <div className="adm-topbar-right">
              {pendingApprovalsCount > 0 &&
                hasAdminPermission(admin, [
                  'audit:read',
                  'op:backup_run',
                  'op:cache_flush',
                  'op:job_rerun'
                ]) && (
                  <button
                    type="button"
                    className="adm-approval-pill"
                    onClick={() => handleNavigate('audit')}
                    title="查看待双人复核的高危操作申请"
                  >
                    <Icon name="clock" size={12} />
                    <span>待双人复核 {pendingApprovalsCount}</span>
                  </button>
                )}

              <div className="adm-admin-chip" title={`${admin.username} (${roleLabel})`}>
                <span className={`adm-role-badge role-${admin.role}`}>
                  {roleLabel}
                </span>
                <span className="adm-admin-username">{admin.username}</span>
              </div>

              <a
                href="/"
                className="adm-btn adm-btn-sm adm-btn-ghost"
                title="返回灵果主站工作台"
              >
                <Icon name="external" size={13} />
                <span>返回工作台</span>
              </a>

              <button
                type="button"
                className="adm-btn adm-btn-sm"
                disabled={loggingOut}
                onClick={handleLogout}
              >
                <Icon name="logout" size={13} />
                <span>{loggingOut ? '退出中' : '退出'}</span>
              </button>
            </div>
          </header>

          {/* Pending Apply Config Reminder Banner */}
          {pendingApplyCount > 0 && (
            <div className="adm-banner-pending" role="status">
              <div className="adm-banner-pending-main">
                <Icon name="sliders" size={14} />
                <span>
                  当前有 <strong>{pendingApplyCount}</strong> 项需重启或 Nginx/DNS 联动的配置处于{' '}
                  <span className="adm-mono">pending_apply</span> 状态，完成基础设施同步后正式生效。
                </span>
              </div>
              {hasAdminPermission(admin, 'config:read') && (
                <button
                  type="button"
                  className="adm-btn adm-btn-xs"
                  onClick={() => handleNavigate('config')}
                >
                  <span>前往配置中心核对</span>
                  <Icon name="chevronRight" size={12} />
                </button>
              )}
            </div>
          )}

          {/* Active Page Viewport */}
          <main className="adm-content">
            <AdminPageErrorBoundary resetKey={activeItem.tab}>
              <Suspense
                fallback={
                  <div className="adm-loading-state">
                    <div className="adm-spinner" />
                    <span>正在加载 {activeItem.label}...</span>
                  </div>
                }
              >
                <ActivePageComponent
                  admin={admin}
                  onToast={pushToast}
                  onNavigate={handleNavigate}
                  requestStepUp={requestStepUp}
                />
              </Suspense>
            </AdminPageErrorBoundary>
          </main>
        </div>
      </div>

      {/* Global Step-Up 2FA Modal */}
      <StepUpModal
        request={pendingStepUp?.request || null}
        adminUsername={admin.username}
        onSuccess={handleStepUpSuccess}
        onCancel={handleStepUpCancel}
      />

      {/* Global Toast Stack */}
      {toasts.length > 0 && (
        <div className="adm-toast-stack" aria-live="polite">
          {toasts.map((t) => (
            <div
              key={t.id}
              className={`adm-toast is-${t.tone}`}
              role="status"
              onClick={() => dismissToast(t.id)}
            >
              {t.tone === 'success' && <Icon name="check" size={14} />}
              {t.tone === 'error' && <Icon name="shield" size={14} />}
              <span>{t.message}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export default AdminApp;
