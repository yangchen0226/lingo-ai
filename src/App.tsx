import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ApiRequestError,
  clearProjectsListCache,
  isValidEmailAddress,
  PanoramaCardOffsets,
  PanoramaRequirement,
  PanoramaViewport,
  PrdRule,
  ProjectDetail,
  ProjectSummary,
  QuotaInfo,
  resolvePanoramaRequirements,
  ReviewPin,
  SiteMeta,
  StagingSummary,
  UserProfile,
  VersionItem
} from './api';
import { I18N, Lang } from './i18n';
import { Icon, LingoGem } from './Icons';
import { ProjectsWorkspace, ProjectSubTab } from './ProjectsWorkspace';
import { CanvasSidebar, CanvasRailTab, clearPagePrefetchHints } from './CanvasSidebar';
import { clearVersionDiffCache, formatFileSize } from './GitVersionTimeline';
import { editionInfo, hasCapability, loadCloudExtensions, setEditionInfo } from './edition';
import { lazyWithChunkRecovery } from './chunkRecovery';

const PanoramaGraph = lazyWithChunkRecovery(() =>
  import('./PanoramaGraph').then(m => ({ default: m.PanoramaGraph }))
);
const ReviewsWorkspace = lazyWithChunkRecovery(() =>
  import('./ReviewsWorkspace').then(m => ({ default: m.ReviewsWorkspace }))
);
const PrdWorkspace = lazyWithChunkRecovery(() =>
  import('./PrdWorkspace').then(m => ({ default: m.PrdWorkspace }))
);
const ReviewSpotlight = lazyWithChunkRecovery(() =>
  import('./ReviewSpotlight').then(m => ({ default: m.ReviewSpotlight }))
);
const McpConnectModal = lazyWithChunkRecovery(() =>
  import('./McpConnectModal').then(m => ({ default: m.McpConnectModal }))
);
const McpSkillPage = lazyWithChunkRecovery(() =>
  import('./McpSkillPage').then(m => ({ default: m.McpSkillPage }))
);
const SourcePullModal = lazyWithChunkRecovery(() =>
  import('./SourcePullModal').then(m => ({ default: m.SourcePullModal }))
);

type NavTab = 'projects' | 'deploy' | 'canvas' | 'reviews' | 'prd';

const LAST_PROJECT_STORAGE_KEY = 'lingo_last_project_id';
const LAST_OPENED_MAP_STORAGE_KEY = 'lingo_last_opened_map';
const SITE_META_STORAGE_KEY = 'lingo_site_meta_v1';
const SITE_META_CACHE_TTL_MS = 10 * 60 * 1000;

const POLL_ACTIVE_MS = 20_000;
const POLL_IDLE_MS = 60_000;
const POLL_IDLE_THRESHOLD_MS = 120_000;
const POLL_VISIBILITY_REFRESH_MIN_GAP_MS = 15_000;

const HIDDEN_LIVE_LAYER_STYLE: React.CSSProperties = {
  visibility: 'hidden',
  pointerEvents: 'none',
  position: 'absolute',
  inset: 0,
  zIndex: -1,
  overflow: 'hidden',
  animation: 'none'
};

function WorkspaceSuspenseFallback() {
  return (
    <div
      aria-busy="true"
      style={{
        flex: 1,
        width: '100%',
        minHeight: 240,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center'
      }}
    />
  );
}

function readLastOpenedMap(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(LAST_OPENED_MAP_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return parsed as Record<string, number>;
    }
  } catch {
    // Ignore storage errors
  }
  return {};
}

function stripFileExt(filename: string): string {
  return filename.replace(/\.(zip|html|htm)$/i, '').trim();
}

function ScannableQrSvg({ value, size = 112 }: { value: string; size?: number }) {
  const [qr, setQr] = useState<{ size: number; data: Uint8Array } | null>(null);
  const [qrError, setQrError] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setQrError(false);
    import('qrcode')
      .then(mod => {
        if (cancelled) return;
        const QRCode = mod.default || mod;
        const created = QRCode.create(value || 'https://lingo.ai', {
          errorCorrectionLevel: 'M'
        });
        setQr({ size: created.modules.size, data: created.modules.data });
      })
      .catch(() => {
        if (!cancelled) {
          setQr(null);
          setQrError(true);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [value, retrySeq]);

  if (qrError) {
    return (
      <div
        role="alert"
        style={{
          width: size,
          height: size,
          background: '#F8FAFC',
          border: '1px solid #E2E8F0',
          borderRadius: 8,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 6,
          padding: 8,
          textAlign: 'center',
          fontSize: 11,
          color: '#64748B'
        }}
      >
        <span>QR Error</span>
        <button
          type="button"
          className="lg-btn-ghost lg-btn-xs"
          onClick={() => setRetrySeq(n => n + 1)}
        >
          Retry
        </button>
      </div>
    );
  }

  if (!qr) {
    return (
      <div
        style={{ width: size, height: size, background: '#FFFFFF', borderRadius: 8 }}
        aria-busy="true"
      />
    );
  }
  const quiet = 2;
  const total = qr.size + quiet * 2;
  const rects: React.ReactNode[] = [];
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (qr.data[y * qr.size + x]) {
        rects.push(<rect key={`${x}-${y}`} x={x + quiet} y={y + quiet} width={1} height={1} fill="#0F172A" />);
      }
    }
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${total} ${total}`}
      shapeRendering="crispEdges"
      role="img"
      aria-label="QR Code"
    >
      <rect width={total} height={total} fill="#FFFFFF" />
      {rects}
    </svg>
  );
}

const AUTH_LOGOUT_STORAGE_KEY = 'lingo_auth_logout_at';
const AUTH_BROADCAST_CHANNEL = 'lingo_auth';
const DEFAULT_SITE_META: SiteMeta = {
  appOrigin: '',
  previewOrigin: '',
  isolatedPreview: false
};

function normalizeSafePreviewOrigin(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return '';
    if ((parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) {
      return '';
    }
    if (parsed.protocol !== 'https:') return '';
    if (parsed.origin === 'null') return '';
    if (typeof window !== 'undefined' && parsed.origin === window.location.origin) {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

function normalizeSiteMeta(meta: Partial<SiteMeta> | null | undefined): SiteMeta {
  const normalizedPreviewOrigin = normalizeSafePreviewOrigin(meta?.previewOrigin);
  const normalizedAppOrigin =
    typeof meta?.appOrigin === 'string' ? meta.appOrigin.replace(/\/$/, '') : '';
  const isolatedPreview = meta?.isolatedPreview === true && Boolean(normalizedPreviewOrigin);
  return {
    appOrigin: normalizedAppOrigin,
    previewOrigin: isolatedPreview ? normalizedPreviewOrigin : '',
    isolatedPreview,
    ...(meta?.edition ? { edition: meta.edition } : {}),
    ...(meta?.capabilities ? { capabilities: meta.capabilities } : {}),
    ...(meta?.cloud ? { cloud: meta.cloud } : {})
  };
}

function readCachedSiteMeta(): SiteMeta | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.sessionStorage.getItem(SITE_META_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { ts?: unknown; meta?: Partial<SiteMeta> } | null;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.ts !== 'number') return null;
    if (Date.now() - parsed.ts > SITE_META_CACHE_TTL_MS) return null;
    if (!parsed.meta || typeof parsed.meta !== 'object') return null;
    return normalizeSiteMeta(parsed.meta);
  } catch {
    return null;
  }
}

function writeCachedSiteMeta(meta: SiteMeta): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(
      SITE_META_STORAGE_KEY,
      JSON.stringify({ ts: Date.now(), meta })
    );
  } catch {
    // Ignore storage restrictions
  }
}

function areSiteMetasEqual(a: SiteMeta, b: SiteMeta): boolean {
  if (
    a.appOrigin !== b.appOrigin ||
    a.previewOrigin !== b.previewOrigin ||
    a.isolatedPreview !== b.isolatedPreview ||
    a.edition !== b.edition ||
    Boolean(a.cloud?.hosted) !== Boolean(b.cloud?.hosted)
  ) {
    return false;
  }
  const capsA = a.capabilities || {};
  const capsB = b.capabilities || {};
  const keysA = Object.keys(capsA);
  const keysB = Object.keys(capsB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (capsA[key] !== capsB[key]) return false;
  }
  return true;
}

function areQuotasEqual(a: QuotaInfo | null, b: QuotaInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.used === b.used && a.limit === b.limit && a.maxUploadMb === b.maxUploadMb;
}

function areProjectSummariesEqual(a: ProjectSummary[], b: ProjectSummary[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const pa = a[i];
    const pb = b[i];
    if (
      pa.id !== pb.id ||
      pa.slug !== pb.slug ||
      pa.name !== pb.name ||
      pa.currentVersion !== pb.currentVersion ||
      pa.shareUrl !== pb.shareUrl ||
      pa.passcodeEnabled !== pb.passcodeEnabled ||
      pa.watermarkEnabled !== pb.watermarkEnabled ||
      pa.shareToolbarEnabled !== pb.shareToolbarEnabled ||
      pa.shareAiChatEnabled !== pb.shareAiChatEnabled ||
      pa.expiryDays !== pb.expiryDays ||
      pa.totalViews !== pb.totalViews ||
      pa.unreadPins !== pb.unreadPins ||
      pa.updatedAt !== pb.updatedAt ||
      pa.pageCount !== pb.pageCount ||
      pa.requirementCount !== pb.requirementCount ||
      pa.versionCount !== pb.versionCount ||
      pa.latestCommitTitle !== pb.latestCommitTitle ||
      pa.latestSourceChannel !== pb.latestSourceChannel ||
      pa.latestVersionAt !== pb.latestVersionAt
    ) {
      return false;
    }
    const reqsA = pa.requirements || [];
    const reqsB = pb.requirements || [];
    if (reqsA.length !== reqsB.length) return false;
    for (let j = 0; j < reqsA.length; j++) {
      const ra = reqsA[j];
      const rb = reqsB[j];
      if (
        ra.id !== rb.id ||
        ra.name !== rb.name ||
        ra.entryPath !== rb.entryPath ||
        ra.pageCount !== rb.pageCount
      ) {
        return false;
      }
    }
  }
  return true;
}

function isMcpGuidePath(pathname: string): boolean {
  return pathname === '/mcp-guide' || pathname === '/mcp-guide/';
}

function arePanoramaOffsetsEqual(
  a?: PanoramaCardOffsets | null,
  b?: PanoramaCardOffsets | null
): boolean {
  const recA = a || {};
  const recB = b || {};
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    const va = recA[key];
    const vb = recB[key];
    if (!vb || va.x !== vb.x || va.y !== vb.y) return false;
  }
  return true;
}

function arePanoramaViewportsEqual(
  a?: PanoramaViewport | null,
  b?: PanoramaViewport | null
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) < 0.01 &&
    Math.abs(a.y - b.y) < 0.01 &&
    Math.abs(a.scale - b.scale) < 0.0001
  );
}

interface PanoramaLayoutQueueEntry {
  projectId: string;
  version: number;
  inFlight: boolean;
  pendingOffsets: PanoramaCardOffsets | undefined;
  pendingViewport: PanoramaViewport | null | undefined;
  hasLocalOffsets: boolean;
  localOffsets: PanoramaCardOffsets;
  hasLocalViewport: boolean;
  localViewport: PanoramaViewport | null;
  committedOffsets: PanoramaCardOffsets;
  committedViewport: PanoramaViewport | null;
  revision: number;
}

export function App() {
  const [lang, setLang] = useState<Lang>(() => {
    const saved = localStorage.getItem('lingo_lang');
    return saved === 'en' ? 'en' : 'zh';
  });
  const t = I18N[lang];

  const cachedSiteMetaSeed = useMemo(() => readCachedSiteMeta(), []);
  // Use cached seed ONLY for TLS preconnect hint; gate iframe navigation, prefetch,
  // and cloud extension mounting on verified /api/meta ('ready').
  const [siteMeta, setSiteMeta] = useState<SiteMeta>(cachedSiteMetaSeed ?? DEFAULT_SITE_META);
  const [siteMetaStatus, setSiteMetaStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [siteMetaRetrySeq, setSiteMetaRetrySeq] = useState<number>(0);

  const [user, setUser] = useState<UserProfile | null>(null);
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeProject, setActiveProject] = useState<ProjectDetail | null>(null);
  const activeProjectRef = useRef<ProjectDetail | null>(activeProject);
  activeProjectRef.current = activeProject;

  const [navTab, setNavTab] = useState<NavTab>('deploy');
  const [projectSubTab, setProjectSubTab] = useState<ProjectSubTab>('overview');
  const [lastOpenedMap, setLastOpenedMap] = useState<Record<string, number>>(() =>
    readLastOpenedMap()
  );

  // Pure New-Project Deploy Tab state
  const [deployFile, setDeployFile] = useState<File | null>(null);
  const [deployProjectName, setDeployProjectName] = useState('');
  const [deployCommitTitle, setDeployCommitTitle] = useState('');
  const [deployChangelog, setDeployChangelog] = useState('');
  const [deployReceipt, setDeployReceipt] = useState<ProjectDetail | null>(null);
  const [deployReceiptMcpOpen, setDeployReceiptMcpOpen] = useState(false);

  // Hot-Update Upload Modal state (v{N+1})
  const [showHotUpdateModal, setShowHotUpdateModal] = useState(false);
  const [hotUpdateFile, setHotUpdateFile] = useState<File | null>(null);
  const [hotUpdateCommitTitle, setHotUpdateCommitTitle] = useState('');
  const [hotUpdateChangelog, setHotUpdateChangelog] = useState('');
  const [hotUpdateDragging, setHotUpdateDragging] = useState(false);

  // Canvas Docked Left Rail & Historical Version Preview state
  const [previewVersion, setPreviewVersion] = useState<number | null>(null);
  const [historicalPanorama, setHistoricalPanorama] = useState<{
    key: string;
    entryFile: string;
    panorama: ProjectDetail['panorama'];
  } | null>(null);
  const [railTabPanorama, setRailTabPanorama] = useState<CanvasRailTab>('structure');
  const [railTabLive, setRailTabLive] = useState<CanvasRailTab>('git');
  const [mobileRailOpen, setMobileRailOpen] = useState(false);

  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Popovers & Modals
  const [showProjectPopover, setShowProjectPopover] = useState(false);
  const [showUserPopover, setShowUserPopover] = useState(false);
  const [showQrModal, setShowQrModal] = useState(false);
  const [showSetPwdModal, setShowSetPwdModal] = useState(false);
  const [showMcpModal, setShowMcpModal] = useState(false);
  const [showSourcePullModal, setShowSourcePullModal] = useState(false);
  const [mcpGuideOpen, setMcpGuideOpen] = useState<boolean>(
    () => typeof window !== 'undefined' && isMcpGuidePath(window.location.pathname)
  );
  const mcpGuideOpenRef = useRef(mcpGuideOpen);
  mcpGuideOpenRef.current = mcpGuideOpen;
  const guideNavSeqRef = useRef(0);
  const pendingOpenMcpModalAfterLoginRef = useRef(false);
  const userRef = useRef<UserProfile | null>(user);
  userRef.current = user;
  const showMcpModalRef = useRef(showMcpModal);
  showMcpModalRef.current = showMcpModal;
  const prevShowMcpModalRef = useRef(false);
  const mcpModalTriggerRef = useRef<HTMLElement | null>(null);
  const showSourcePullModalRef = useRef(showSourcePullModal);
  showSourcePullModalRef.current = showSourcePullModal;
  const prevShowSourcePullModalRef = useRef(false);
  const sourcePullModalTriggerRef = useRef<HTMLElement | null>(null);
  const sourcePullManageBtnRef = useRef<HTMLButtonElement | null>(null);
  const userMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const mcpGuideNavBtnRef = useRef<HTMLButtonElement | null>(null);
  const guideMobileBackRef = useRef<HTMLButtonElement | null>(null);
  const projectTreeAnchorRef = useRef<HTMLDivElement | null>(null);
  const prevMcpGuideOpenRef = useRef(mcpGuideOpen);
  const authChannelRef = useRef<BroadcastChannel | null>(null);
  const lastLogoutSignalRef = useRef<string | null>(null);
  const sessionVerifyInFlightRef = useRef(false);

  // Panorama Requirement Selection
  const [selectedRequirementId, setSelectedRequirementId] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<{
    projectKey: string;
    requirementId: string;
    seq: number;
  } | null>(null);
  const focusSeqRef = useRef(0);
  const switchSeqRef = useRef(0);

  // Settings form state
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const settingsBusyRef = useRef(false);
  const settingsPatchSeqRef = useRef(0);
  const activeSettingsPatchSeqRef = useRef(0);
  const projectMutationSeqRef = useRef<Map<string, number>>(new Map());
  const panoramaLayoutQueueRef = useRef<Map<string, PanoramaLayoutQueueEntry>>(new Map());
  const panoramaLayoutAuthGenRef = useRef(0);
  const panoramaFlushViewportRef = useRef<(() => void) | null>(null);
  const projectsListApplySeqRef = useRef(0);
  const handleRegisterFlushViewport = useCallback((fn: (() => void) | null) => {
    panoramaFlushViewportRef.current = fn;
  }, []);

  // Change-password modal state
  const [currentPwdInput, setCurrentPwdInput] = useState('');
  const [newPwdInput, setNewPwdInput] = useState('');
  const [confirmPwdInput, setConfirmPwdInput] = useState('');
  const [pwdModalErr, setPwdModalErr] = useState<string | null>(null);
  const [pwdModalBusy, setPwdModalBusy] = useState(false);

  // Review workspace filters
  const [reviewsStatus, setReviewsStatus] = useState<'open' | 'resolved' | 'synced' | 'all'>('all');
  const [reviewsPage, setReviewsPage] = useState<string>('all');
  const [reviewsUnreadOnly, setReviewsUnreadOnly] = useState(false);
  const [pageNotesOpen, setPageNotesOpen] = useState(false);

  // Confirmation dialog for destructive / irreversible actions
  const [confirmDialog, setConfirmDialog] = useState<null | {
    kind: 'delete-project' | 'delete-rule' | 'regenerate' | 'rollback';
    ruleId?: string;
    version?: number;
  }>(null);
  const [confirmInput, setConfirmInput] = useState('');

  // PRD inline editing (project-scoped so switching projects never saves drafts into the wrong project)
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [editingRuleProjectId, setEditingRuleProjectId] = useState<string | null>(null);
  const [editingRuleLang, setEditingRuleLang] = useState<Lang>(lang);
  const [ruleDraftTitle, setRuleDraftTitle] = useState('');
  const [ruleDraftDesc, setRuleDraftDesc] = useState('');
  const [prdSaving, setPrdSaving] = useState(false);
  const prdSavingRef = useRef(prdSaving);
  prdSavingRef.current = prdSaving;

  // Main Login & Register Page state
  const [authViewOpen, setAuthViewOpen] = useState(false);
  const [loginTab, setLoginTab] = useState<'login' | 'register'>('login');
  const [pendingStaging, setPendingStaging] = useState<{
    token: string;
    summary: StagingSummary;
  } | null>(null);

  const [emailInput, setEmailInput] = useState('');
  const [passwordInput, setPasswordInput] = useState('');
  const [registerNicknameInput, setRegisterNicknameInput] = useState('');
  const [registerPasswordInput, setRegisterPasswordInput] = useState('');
  const [registerConfirmPwdInput, setRegisterConfirmPwdInput] = useState('');
  const [loginError, setLoginError] = useState<string | null>(null);
  const [loginBusy, setLoginBusy] = useState(false);

  const authReqSeqRef = useRef(0);
  const pwdReqSeqRef = useRef(0);
  const authViewOpenRef = useRef(authViewOpen);
  authViewOpenRef.current = authViewOpen;
  const showSetPwdModalRef = useRef(showSetPwdModal);
  showSetPwdModalRef.current = showSetPwdModal;
  const loginBusyRef = useRef(loginBusy);
  loginBusyRef.current = loginBusy;
  const pwdModalBusyRef = useRef(pwdModalBusy);
  pwdModalBusyRef.current = pwdModalBusy;

  // Canvas & Live Stage state
  // Separate iframeTargetRoute (controlled jumps) from visiblePagePath / visibleRouteKey
  // (iframe internal nav & SPA route changes) so internal clicks never double-reload the iframe.
  const [canvasMode, setCanvasMode] = useState<'panorama' | 'live'>('panorama');
  const [liveMountedProjectId, setLiveMountedProjectId] = useState<string | null>(null);
  const [viewportMode, setViewportMode] = useState<'desktop' | 'mobile'>('desktop');
  const [iframeTargetRoute, setIframeTargetRoute] = useState<string>('index.html');
  const [iframeNavSeq, setIframeNavSeq] = useState<number>(0);
  const [visiblePagePath, setVisiblePagePath] = useState<string>('index.html');
  const [locatePinId, setLocatePinId] = useState<string | null>(null);
  const [pinMode, setPinMode] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const iframeConfirmedRouteRef = useRef<string | null>(null);

  // Bottom Floating ⌘J AI Review Spotlight focus trigger
  const [spotlightFocusSeq, setSpotlightFocusSeq] = useState(0);
  const analyzedAttemptsRef = useRef<Set<string>>(new Set());
  const activeProjectIdRef = useRef<string | null>(activeProject?.id || null);
  activeProjectIdRef.current = activeProject?.id || null;
  const unreadTotalRef = useRef(0);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const hotUpdateInputRef = useRef<HTMLInputElement | null>(null);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(prev => (prev === msg ? null : prev)), 2800);
  };

  const recordProjectOpened = (projectId: string) => {
    if (!projectId) return;
    const now = Date.now();
    try {
      window.localStorage.setItem(LAST_PROJECT_STORAGE_KEY, projectId);
    } catch {
      // Ignore storage errors
    }
    setLastOpenedMap(prev => {
      const fromStorage = readLastOpenedMap();
      const merged: Record<string, number> = { ...fromStorage };
      for (const [id, ts] of Object.entries(prev)) {
        if (typeof ts === 'number' && Number.isFinite(ts)) {
          merged[id] = Math.max(merged[id] || 0, ts);
        }
      }
      merged[projectId] = Math.max(merged[projectId] || 0, now);
      try {
        window.localStorage.setItem(LAST_OPENED_MAP_STORAGE_KEY, JSON.stringify(merged));
      } catch {
        // Ignore storage errors
      }
      return merged;
    });
  };

  const closePopovers = () => {
    setShowProjectPopover(false);
    setShowUserPopover(false);
  };

  const openHotUpdateModal = () => {
    if (!activeProject) return;
    closePopovers();
    setHotUpdateFile(null);
    setHotUpdateCommitTitle('');
    setHotUpdateChangelog('');
    setHotUpdateDragging(false);
    setShowHotUpdateModal(true);
  };

  const closeHotUpdateModal = () => {
    if (uploading) return;
    setShowHotUpdateModal(false);
    setHotUpdateFile(null);
    setHotUpdateCommitTitle('');
    setHotUpdateChangelog('');
    setHotUpdateDragging(false);
  };

  const openMcpModal = () => {
    const activeEl =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    mcpModalTriggerRef.current =
      activeEl && activeEl !== document.body && activeEl !== document.documentElement
        ? activeEl
        : null;
    setShowMcpModal(true);
  };

  const openSourcePullModal = (trigger?: HTMLElement | null) => {
    const activeEl =
      trigger ||
      (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    sourcePullModalTriggerRef.current =
      activeEl && activeEl !== document.body && activeEl !== document.documentElement
        ? activeEl
        : null;
    closePopovers();
    setShowSourcePullModal(true);
  };

  const syncProjectSummaryInList = (updatedProject: ProjectDetail) => {
    const targetId = updatedProject.id;
    const latestVer =
      updatedProject.versions.find(v => v.versionNum === updatedProject.currentVersion) ||
      updatedProject.versions[0];
    const realPages = new Set<string>();
    for (const node of updatedProject.panorama.nodes) {
      if (node.kind === 'ai_edge' || node.id.startsWith('__')) continue;
      realPages.add(node.path);
    }
    setProjects(prev =>
      prev.map(item =>
        item.id === targetId
          ? {
              ...item,
              name: updatedProject.name,
              slug: updatedProject.slug,
              shareUrl: updatedProject.shareUrl,
              currentVersion: updatedProject.currentVersion,
              passcodeEnabled: updatedProject.passcodeEnabled,
              watermarkEnabled: updatedProject.watermarkEnabled,
              shareToolbarEnabled: updatedProject.shareToolbarEnabled,
              shareAiChatEnabled: updatedProject.shareAiChatEnabled,
              expiryDays: updatedProject.expiryDays,
              totalViews: updatedProject.totalViews,
              unreadPins: updatedProject.unreadPins,
              updatedAt: updatedProject.updatedAt,
              pageCount: realPages.size || item.pageCount,
              versionCount: updatedProject.versions.length,
              ...(latestVer?.commitTitle ? { latestCommitTitle: latestVer.commitTitle } : {}),
              ...(latestVer?.sourceChannel ? { latestSourceChannel: latestVer.sourceChannel } : {}),
              ...(latestVer?.createdAt ? { latestVersionAt: latestVer.createdAt } : {})
            }
          : item
      )
    );
  };

  const mergeLocalPanoramaLayout = (
    next: ProjectDetail,
    opts?: { preserveAcknowledgedLayout?: boolean }
  ): ProjectDetail => {
    const key = `${next.id}:v${next.currentVersion}`;
    const entry = panoramaLayoutQueueRef.current.get(key);
    if (!entry) return next;
    const hasActiveLocal =
      entry.inFlight ||
      entry.pendingOffsets !== undefined ||
      entry.pendingViewport !== undefined ||
      entry.hasLocalOffsets ||
      entry.hasLocalViewport;
    if (hasActiveLocal) {
      const preservedOffsets = entry.hasLocalOffsets
        ? entry.localOffsets
        : next.panorama.cardOffsets;
      const preservedViewport = entry.hasLocalViewport
        ? entry.localViewport
        : next.panorama.viewport;
      return {
        ...next,
        panorama: {
          ...next.panorama,
          ...(preservedOffsets !== undefined ? { cardOffsets: preservedOffsets } : {}),
          ...(preservedViewport !== undefined ? { viewport: preservedViewport } : {})
        }
      };
    }
    // Non-panorama mutations (settings/pins/PRD/source-pull) may carry a pre-drag snapshot;
    // preserve locally acknowledged layout revisions for the same project version.
    if (opts?.preserveAcknowledgedLayout && entry.revision > 0) {
      return {
        ...next,
        panorama: {
          ...next.panorama,
          cardOffsets: entry.committedOffsets,
          viewport: entry.committedViewport
        }
      };
    }
    entry.committedOffsets = next.panorama.cardOffsets ? { ...next.panorama.cardOffsets } : {};
    entry.committedViewport = next.panorama.viewport ?? null;
    return next;
  };

  const applyProjectUpdate = (
    next: ProjectDetail,
    matchProjectId?: string,
    opts?: { preserveAcknowledgedLayout?: boolean }
  ) => {
    if (matchProjectId) {
      setActiveProject(prev =>
        prev && prev.id === matchProjectId ? mergeLocalPanoramaLayout(next, opts) : prev
      );
    } else {
      setActiveProject(mergeLocalPanoramaLayout(next, opts));
    }
  };

  const handleSourcePullProjectUpdated = (updatedProject: ProjectDetail) => {
    const targetId = updatedProject.id;
    const seq = ++settingsPatchSeqRef.current;
    projectMutationSeqRef.current.set(targetId, seq);
    if (activeProjectIdRef.current === targetId) {
      applyProjectUpdate(updatedProject, targetId, { preserveAcknowledgedLayout: true });
    }
    syncProjectSummaryInList(updatedProject);
  };

  const openMcpGuide = () => {
    guideNavSeqRef.current += 1;
    mcpGuideOpenRef.current = true;
    closePopovers();
    setShowQrModal(false);
    setShowSetPwdModal(false);
    setShowMcpModal(false);
    setShowSourcePullModal(false);
    setShowHotUpdateModal(false);
    setConfirmDialog(null);
    setPageNotesOpen(false);
    setMobileRailOpen(false);
    if (typeof window !== 'undefined' && !isMcpGuidePath(window.location.pathname)) {
      window.history.pushState(null, '', '/mcp-guide');
    }
    setMcpGuideOpen(true);
    if (typeof window !== 'undefined') {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  const closeMcpGuide = () => {
    guideNavSeqRef.current += 1;
    pendingOpenMcpModalAfterLoginRef.current = false;
    mcpGuideOpenRef.current = false;
    if (typeof window !== 'undefined' && isMcpGuidePath(window.location.pathname)) {
      window.history.pushState(null, '', '/');
    }
    setMcpGuideOpen(false);
  };

  const toggleLanguage = () => {
    const next: Lang = lang === 'zh' ? 'en' : 'zh';
    setLang(next);
    localStorage.setItem('lingo_lang', next);
    if (user) {
      api.setLang(next).catch(() => {});
    }
  };

  function resetLiveRoute(entryFile: string) {
    const safeEntry = entryFile || 'index.html';
    iframeConfirmedRouteRef.current = null;
    setIframeTargetRoute(safeEntry);
    setVisiblePagePath(safeEntry);
    setLocatePinId(null);
  }

  function canUseIsolatedPreview(passcodeEnabled?: boolean): boolean {
    return Boolean(siteMeta.isolatedPreview && siteMeta.previewOrigin && !passcodeEnabled);
  }

  const useIsolatedPreview = Boolean(
    activeProject && canUseIsolatedPreview(activeProject.passcodeEnabled)
  );

  function buildIframeSrc(
    slug: string,
    version: number,
    targetRoute: string,
    locatePin?: string | null,
    passcodeEnabled?: boolean,
    forceVersionedMount = false
  ): string {
    const useIsolated = canUseIsolatedPreview(passcodeEnabled);
    const origin = useIsolated ? siteMeta.previewOrigin.replace(/\/$/, '') : window.location.origin;
    const useVersionedMount = useIsolated || forceVersionedMount;
    const safePrefix = useVersionedMount
      ? `/s/${encodeURIComponent(slug)}/__v${version}/`
      : `/s/${encodeURIComponent(slug)}/`;
    const base = `${origin}${safePrefix}`;
    const rawTarget = (targetRoute || 'index.html').replace(/^\/+/, '');
    let url: URL;
    try {
      url = new URL(rawTarget, base);
      if (url.origin !== origin || !url.pathname.startsWith(safePrefix)) {
        url = new URL('index.html', base);
      }
    } catch {
      url = new URL('index.html', base);
    }
    url.searchParams.set('embed', '1');
    if (useVersionedMount) {
      url.searchParams.delete('v');
    } else {
      url.searchParams.set('v', String(version));
    }
    if (locatePin) {
      url.searchParams.set('locatePin', locatePin);
    } else {
      url.searchParams.delete('locatePin');
    }
    return useIsolated ? url.toString() : `${url.pathname}${url.search}${url.hash}`;
  }

  function jumpToLivePage(
    pagePath: string,
    openNotes = false,
    focusPin?: ReviewPin | string | null,
    options?: { targetVersion?: 'head' | 'current' }
  ) {
    setPinMode(false);
    const focusPinId = typeof focusPin === 'string' ? focusPin : focusPin?.id || null;
    const rawRoute = typeof focusPin === 'object' && focusPin?.routeKey ? focusPin.routeKey : pagePath;
    // Hashed fallback keys (?__lh=...) can't reconstruct original 1KB+ query params; fall back to pagePath
    const targetRoute = rawRoute.includes('?__lh=') ? pagePath : rawRoute;
    const wantsHead = (options?.targetVersion ?? 'head') === 'head';
    const switchingFromHistorical = wantsHead && previewVersion !== null;
    if (switchingFromHistorical) {
      setPreviewVersion(null);
    }

    const isSameConfirmedRoute =
      !switchingFromHistorical &&
      Boolean(activeProject) &&
      liveMountedProjectId === activeProject?.id &&
      Boolean(iframeRef.current?.contentWindow) &&
      iframeConfirmedRouteRef.current !== null &&
      iframeConfirmedRouteRef.current === targetRoute;

    setNavTab('canvas');
    setCanvasMode('live');
    if (openNotes) {
      closePopovers();
      setPageNotesOpen(true);
    }

    if (isSameConfirmedRoute) {
      // Already confirmed on the exact target route (live iframe kept mounted): focus in-place without reloading
      setVisiblePagePath(pagePath);
      if (focusPinId && iframeRef.current?.contentWindow) {
        // Prototype iframes may run on the dedicated isolated preview origin or an opaque
        // 'null' origin under CSP sandbox, so non-sensitive UI control messages target '*'.
        iframeRef.current.contentWindow.postMessage(
          { type: 'LINGO_FOCUS_PIN', pinId: focusPinId },
          '*'
        );
      }
      return;
    }

    // Navigating to a different route or mounting iframe fresh
    const wouldKeepSameSrc = iframeTargetRoute === targetRoute && locatePinId === focusPinId;
    iframeConfirmedRouteRef.current = null;
    setIframeTargetRoute(targetRoute);
    setVisiblePagePath(pagePath);
    setLocatePinId(focusPinId);
    if (wouldKeepSameSrc) {
      // Force reload when returning from an internally-navigated page back to the prior iframeTargetRoute
      setIframeNavSeq(seq => seq + 1);
    }
  }

  const clearAuthSessionState = () => {
    authReqSeqRef.current += 1;
    switchSeqRef.current += 1;
    pwdReqSeqRef.current += 1;
    settingsPatchSeqRef.current += 1;
    activeSettingsPatchSeqRef.current = 0;
    settingsBusyRef.current = false;
    projectMutationSeqRef.current.clear();
    panoramaLayoutAuthGenRef.current += 1;
    panoramaLayoutQueueRef.current.clear();
    setSettingsBusy(false);
    pendingOpenMcpModalAfterLoginRef.current = false;
    mcpModalTriggerRef.current = null;
    unreadTotalRef.current = 0;
    clearProjectsListCache();
    clearVersionDiffCache();
    clearPagePrefetchHints();
    iframeConfirmedRouteRef.current = null;
    setLiveMountedProjectId(null);
    setUser(null);
    setQuota(null);
    setProjects([]);
    setActiveProject(null);
    setSelectedRequirementId(null);
    setFocusRequest(null);
    setPreviewVersion(null);
    setHistoricalPanorama(null);
    setMobileRailOpen(false);
    setDeployFile(null);
    setDeployProjectName('');
    setDeployCommitTitle('');
    setDeployChangelog('');
    setDeployReceipt(null);
    setShowHotUpdateModal(false);
    setShowProjectPopover(false);
    setShowUserPopover(false);
    setShowQrModal(false);
    setShowSetPwdModal(false);
    setShowMcpModal(false);
    setShowSourcePullModal(false);
    setConfirmDialog(null);
    setPageNotesOpen(false);
    setCurrentPwdInput('');
    setNewPwdInput('');
    setConfirmPwdInput('');
    setPwdModalErr(null);
    setNavTab('deploy');
  };

  const broadcastAuthLogout = () => {
    const logoutAt = String(Date.now());
    lastLogoutSignalRef.current = logoutAt;
    try {
      window.localStorage.setItem(AUTH_LOGOUT_STORAGE_KEY, logoutAt);
    } catch {
      // Ignore storage restrictions
    }
    try {
      if (authChannelRef.current) {
        authChannelRef.current.postMessage({ type: 'logout', at: logoutAt });
      } else if (typeof BroadcastChannel !== 'undefined') {
        const ch = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
        ch.postMessage({ type: 'logout', at: logoutAt });
        ch.close();
      }
    } catch {
      // Ignore BroadcastChannel errors
    }
  };

  // Hydrate runtime site metadata (dedicated isolated preview origin) on mount or retry.
  // Revalidates in background if seeded optimistically from sessionStorage.
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 5000);
    setSiteMetaStatus('loading');
    api
      .getSiteMeta(controller.signal)
      .then(meta => {
        if (cancelled) return;
        const normalized = normalizeSiteMeta(meta);
        writeCachedSiteMeta(normalized);
        setEditionInfo({
          edition: normalized.edition,
          capabilities: normalized.capabilities
        });
        setSiteMeta(prev => (areSiteMetasEqual(prev, normalized) ? prev : normalized));
        setSiteMetaStatus('ready');
      })
      .catch(() => {
        if (!cancelled) {
          setSiteMetaStatus('error');
        }
      })
      .finally(() => {
        window.clearTimeout(timeoutId);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
      controller.abort();
    };
  }, [siteMetaRetrySeq]);

  // Inject <link rel="preconnect"> & <link rel="dns-prefetch"> for isolated preview origin
  // so cross-origin TLS handshake completes before the user opens Live Preview.
  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    const origin = siteMeta.previewOrigin;
    if (!origin || origin === window.location.origin) return;

    const added: HTMLLinkElement[] = [];
    const ensureLink = (rel: string, href: string, crossOrigin?: string) => {
      const existing = document.head.querySelector<HTMLLinkElement>(
        `link[rel="${rel}"][data-lingo-preconnect="1"]`
      );
      if (existing) {
        if (existing.href !== href) existing.href = href;
        return;
      }
      const el = document.createElement('link');
      el.rel = rel;
      el.href = href;
      if (crossOrigin !== undefined) el.crossOrigin = crossOrigin;
      el.dataset.lingoPreconnect = '1';
      document.head.appendChild(el);
      added.push(el);
    };

    ensureLink('preconnect', origin, 'anonymous');
    ensureLink('dns-prefetch', origin);

    return () => {
      for (const el of added) {
        el.remove();
      }
    };
  }, [siteMeta.previewOrigin]);

  // Load and mount optional Cloud frontend extensions once site metadata is verified
  const capabilitiesKey = useMemo(
    () => JSON.stringify(siteMeta.capabilities ?? {}),
    [siteMeta.capabilities]
  );
  useEffect(() => {
    if (siteMetaStatus !== 'ready') return;
    let cancelled = false;
    const cleanups: Array<() => void> = [];

    loadCloudExtensions()
      .then(extensions => {
        if (cancelled || extensions.length === 0) return;
        const current = editionInfo();
        for (const ext of extensions) {
          if (cancelled) break;
          try {
            const cleanup = ext.mount?.({
              edition: current.edition,
              hasCapability
            });
            if (typeof cleanup === 'function') {
              if (cancelled) {
                try {
                  cleanup();
                } catch (err) {
                  console.warn('[lingo:edition] Cloud extension cleanup failed:', ext.id, err);
                }
              } else {
                cleanups.push(cleanup);
              }
            }
          } catch (err) {
            console.warn('[lingo:edition] Cloud extension mount failed:', ext.id, err);
          }
        }
      })
      .catch(err => {
        console.warn('[lingo:edition] Failed to initialize cloud extensions:', err);
      });

    return () => {
      cancelled = true;
      while (cleanups.length > 0) {
        const fn = cleanups.pop();
        try {
          fn?.();
        } catch (err) {
          console.warn('[lingo:edition] Cloud extension unmount failed:', err);
        }
      }
    };
  }, [siteMetaStatus, siteMeta.edition, capabilitiesKey]);

  // Initial session hydration (parallelizes listProjects + last active project detail)
  useEffect(() => {
    const seq = authReqSeqRef.current;
    (async () => {
      try {
        const me = await api.getMe();
        if (authReqSeqRef.current !== seq) return;
        if (me.user) {
          setUser(me.user);
          setQuota(me.quota);
          const selSeq = switchSeqRef.current;
          let lastId: string | null = null;
          try {
            lastId = window.localStorage.getItem(LAST_PROJECT_STORAGE_KEY);
          } catch {
            lastId = null;
          }

          const listPromise = api.listProjects();
          const speculativeDetailPromise = lastId
            ? api.getProject(lastId).catch(() => null)
            : null;

          const list = await listPromise;
          if (authReqSeqRef.current !== seq) return;
          setProjects(list.projects);
          setQuota(list.quota);
          setNavTab('projects');
          unreadTotalRef.current = list.projects.reduce(
            (sum, item) => sum + (item.unreadPins || 0),
            0
          );
          if (list.projects.length > 0) {
            const hasLastInList = Boolean(lastId && list.projects.some(p => p.id === lastId));
            const targetId = hasLastInList ? (lastId as string) : list.projects[0].id;
            let detail =
              hasLastInList && speculativeDetailPromise ? await speculativeDetailPromise : null;
            if (!detail) {
              if (authReqSeqRef.current !== seq || switchSeqRef.current !== selSeq) return;
              detail = await api.getProject(targetId);
            }
            if (authReqSeqRef.current !== seq || switchSeqRef.current !== selSeq) return;
            applyProjectUpdate(detail.project);
            resetLiveRoute(detail.project.entryFile);
            recordProjectOpened(detail.project.id);
          }
        }
      } catch {
        // Guest session
      }
    })();
  }, []);

  // Cross-tab logout sync (storage + BroadcastChannel) and visibility session re-check for MCP modal
  useEffect(() => {
    const handleRemoteLogout = (signalAt: string | null) => {
      if (signalAt && lastLogoutSignalRef.current === signalAt) return;
      if (signalAt) lastLogoutSignalRef.current = signalAt;
      clearAuthSessionState();
    };

    const onStorage = (ev: StorageEvent) => {
      if (ev.key === AUTH_LOGOUT_STORAGE_KEY && ev.newValue) {
        handleRemoteLogout(ev.newValue);
      } else if (ev.key === LAST_OPENED_MAP_STORAGE_KEY) {
        const remote = readLastOpenedMap();
        setLastOpenedMap(prev => {
          const merged: Record<string, number> = { ...prev };
          for (const [id, ts] of Object.entries(remote)) {
            if (typeof ts === 'number' && Number.isFinite(ts)) {
              merged[id] = Math.max(merged[id] || 0, ts);
            }
          }
          return merged;
        });
      }
    };

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        channel = new BroadcastChannel(AUTH_BROADCAST_CHANNEL);
        authChannelRef.current = channel;
        channel.onmessage = (ev: MessageEvent) => {
          if (ev.data && typeof ev.data === 'object' && ev.data.type === 'logout') {
            const at = typeof ev.data.at === 'string' || typeof ev.data.at === 'number'
              ? String(ev.data.at)
              : null;
            handleRemoteLogout(at);
          }
        };
      }
    } catch {
      channel = null;
    }

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return;
      if ((!showMcpModalRef.current && !showSourcePullModalRef.current) || !userRef.current) return;
      if (sessionVerifyInFlightRef.current) return;
      const expectedUserId = userRef.current.id;
      const seq = authReqSeqRef.current;
      sessionVerifyInFlightRef.current = true;
      api
        .getMe()
        .then(me => {
          if (authReqSeqRef.current !== seq) return;
          if (!me.user || me.user.id !== expectedUserId) {
            clearAuthSessionState();
          }
        })
        .catch((err: unknown) => {
          if (authReqSeqRef.current !== seq) return;
          const status = (err as ApiRequestError | null)?.status;
          if (status === 401 || status === 403) {
            clearAuthSessionState();
          }
        })
        .finally(() => {
          sessionVerifyInFlightRef.current = false;
        });
    };

    window.addEventListener('storage', onStorage);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('storage', onStorage);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (channel) {
        channel.close();
        if (authChannelRef.current === channel) {
          authChannelRef.current = null;
        }
      }
    };
  }, []);

  // Sync /mcp-guide route with browser Back / Forward navigation
  useEffect(() => {
    const onPopState = () => {
      const nextOpen = isMcpGuidePath(window.location.pathname);
      guideNavSeqRef.current += 1;
      mcpGuideOpenRef.current = nextOpen;
      setMcpGuideOpen(nextOpen);
      if (nextOpen) {
        closePopovers();
        setShowQrModal(false);
        setShowSetPwdModal(false);
        setShowSourcePullModal(false);
        setShowHotUpdateModal(false);
        setConfirmDialog(null);
        setPageNotesOpen(false);
        setMobileRailOpen(false);
      } else {
        pendingOpenMcpModalAfterLoginRef.current = false;
      }
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Mobile /mcp-guide focus handoff and breakpoint cleanup for desktop ProjectTree
  useEffect(() => {
    const wasOpen = prevMcpGuideOpenRef.current;
    prevMcpGuideOpenRef.current = mcpGuideOpen;
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;

    const mq = window.matchMedia('(max-width: 768px)');
    let rafId: number | null = null;

    if (!wasOpen && mcpGuideOpen && mq.matches) {
      rafId = window.requestAnimationFrame(() => {
        guideMobileBackRef.current?.focus({ preventScroll: true });
      });
    } else if (wasOpen && !mcpGuideOpen && mq.matches) {
      rafId = window.requestAnimationFrame(() => {
        const activeEl = document.activeElement;
        if (!activeEl || activeEl === document.body || activeEl === document.documentElement) {
          mcpGuideNavBtnRef.current?.focus({ preventScroll: true });
        }
      });
    }

    if (!mcpGuideOpen) {
      return () => {
        if (rafId !== null) window.cancelAnimationFrame(rafId);
      };
    }

    const handleBreakpoint = (matches: boolean) => {
      if (!matches) return;
      const focusInsideTree = Boolean(
        projectTreeAnchorRef.current &&
          document.activeElement &&
          projectTreeAnchorRef.current.contains(document.activeElement)
      );
      setShowProjectPopover(false);
      if (focusInsideTree) {
        guideMobileBackRef.current?.focus({ preventScroll: true });
      }
    };

    handleBreakpoint(mq.matches);
    const onMqChange = (ev: MediaQueryListEvent) => handleBreakpoint(ev.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onMqChange);
      return () => {
        if (rafId !== null) window.cancelAnimationFrame(rafId);
        mq.removeEventListener('change', onMqChange);
      };
    }
    mq.addListener(onMqChange);
    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      mq.removeListener(onMqChange);
    };
  }, [mcpGuideOpen]);

  // Restore focus to trigger button (falling back to user menu pill) when MCP modal closes while still signed in
  useEffect(() => {
    if (prevShowMcpModalRef.current && !showMcpModal) {
      const trigger = mcpModalTriggerRef.current;
      mcpModalTriggerRef.current = null;
      if (user) {
        if (trigger && document.contains(trigger)) {
          trigger.focus({ preventScroll: true });
        } else {
          userMenuBtnRef.current?.focus({ preventScroll: true });
        }
      }
    }
    prevShowMcpModalRef.current = showMcpModal;
  }, [showMcpModal, user]);

  // Restore focus to trigger button when Source Pull modal closes
  useEffect(() => {
    if (prevShowSourcePullModalRef.current && !showSourcePullModal) {
      const trigger = sourcePullModalTriggerRef.current;
      sourcePullModalTriggerRef.current = null;
      if (trigger && document.contains(trigger)) {
        trigger.focus({ preventScroll: true });
      } else if (
        sourcePullManageBtnRef.current &&
        document.contains(sourcePullManageBtnRef.current)
      ) {
        sourcePullManageBtnRef.current.focus({ preventScroll: true });
      }
    }
    prevShowSourcePullModalRef.current = showSourcePullModal;
  }, [showSourcePullModal]);

  // Single pagehide flush owner: drain any debounced PanoramaGraph viewport first, then flush pending layout via keepalive
  useEffect(() => {
    const onPageHide = () => {
      panoramaFlushViewportRef.current?.();
      for (const entry of panoramaLayoutQueueRef.current.values()) {
        if (entry.pendingOffsets === undefined && entry.pendingViewport === undefined) continue;
        // Include latest local snapshot of any changed fields so a single keepalive PATCH carries the newest state
        const snapOffsets = entry.pendingOffsets ?? (entry.hasLocalOffsets ? entry.localOffsets : undefined);
        const snapViewport = entry.pendingViewport ?? (entry.hasLocalViewport ? entry.localViewport : undefined);
        entry.pendingOffsets = undefined;
        entry.pendingViewport = undefined;
        api
          .updatePanoramaLayout(entry.projectId, {
            ...(snapOffsets !== undefined ? { cardOffsets: snapOffsets } : {}),
            ...(snapViewport !== undefined ? { viewport: snapViewport } : {}),
            version: entry.version
          })
          .catch(() => {});
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, []);

  const isCanvasLiveViewNow =
    !mcpGuideOpen && navTab === 'canvas' && canvasMode === 'live' && Boolean(activeProject);
  const isCanvasLiveViewRef = useRef(isCanvasLiveViewNow);
  isCanvasLiveViewRef.current = isCanvasLiveViewNow;

  // Listen to postMessage from embedded live prototype iframe (strictly source & origin checked)
  useEffect(() => {
    const onMessage = async (ev: MessageEvent) => {
      if (!iframeRef.current || ev.source !== iframeRef.current.contentWindow) return;
      let iframeOrigin = window.location.origin;
      try {
        if (iframeRef.current.src) {
          iframeOrigin = new URL(iframeRef.current.src, window.location.href).origin;
        }
      } catch {
        // Ignore malformed src
      }
      // Live prototype iframes may run on window.location.origin (dev / passcode-protected),
      // on the dedicated isolated preview origin (e.g. https://preview.example.com), or in an
      // opaque 'null' origin under CSP sandbox; ev.source === iframeRef.current.contentWindow
      // strictly pins the sender.
      const allowedPreviewOrigin = siteMeta.previewOrigin || null;
      if (
        ev.origin !== window.location.origin &&
        ev.origin !== iframeOrigin &&
        ev.origin !== allowedPreviewOrigin &&
        ev.origin !== 'null'
      ) {
        return;
      }
      if (!ev.data || typeof ev.data !== 'object') return;
      if (ev.data.type === 'LINGO_PIN_CREATED' && activeProject) {
        const targetProjectId = activeProject.id;
        setPinMode(false);
        clearProjectsListCache();
        const refreshed = await api.getProject(targetProjectId);
        if (activeProjectIdRef.current !== targetProjectId) return;
        applyProjectUpdate(refreshed.project, targetProjectId, { preserveAcknowledgedLayout: true });
        if (isCanvasLiveViewRef.current) {
          showToast(lang === 'zh' ? '批注已落点保存' : 'Review pin saved');
        }
      } else if (ev.data.type === 'LINGO_PAGE_LOADED' && typeof ev.data.pagePath === 'string') {
        // Update visible page & SPA route metadata without modifying iframe src (prevents double reload!)
        const nextPage = ev.data.pagePath;
        const nextRoute =
          typeof ev.data.routeKey === 'string' && ev.data.routeKey ? ev.data.routeKey : nextPage;
        iframeConfirmedRouteRef.current = nextRoute;
        setVisiblePagePath(nextPage);
        setPinMode(false);
      } else if (ev.data.type === 'LINGO_OPEN_REVIEW' && activeProject && isCanvasLiveViewRef.current) {
        closePopovers();
        setSpotlightFocusSeq(seq => seq + 1);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [activeProject, lang, siteMeta.previewOrigin]);

  // Lazily mark activeProject as live-mounted on first Live visit, and clear on project removal
  useEffect(() => {
    if (isCanvasLiveViewNow && activeProject) {
      setLiveMountedProjectId(prev => (prev === activeProject.id ? prev : activeProject.id));
    } else if (!activeProject) {
      setLiveMountedProjectId(null);
      iframeConfirmedRouteRef.current = null;
    } else if (liveMountedProjectId && liveMountedProjectId !== activeProject.id) {
      setLiveMountedProjectId(null);
      iframeConfirmedRouteRef.current = null;
    }
  }, [isCanvasLiveViewNow, activeProject?.id, liveMountedProjectId]);

  // Turn off pinMode, notify lifecycle, pause same-origin media & blur hidden live iframe when leaving live view
  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (win) {
      win.postMessage({ type: 'LINGO_LIFECYCLE', visible: isCanvasLiveViewNow }, '*');
    }
    if (!isCanvasLiveViewNow) {
      setPinMode(false);
      if (win) {
        win.postMessage({ type: 'LINGO_SET_PIN_MODE', enabled: false }, '*');
      }
      try {
        const doc = iframeRef.current?.contentDocument;
        if (doc) {
          doc.querySelectorAll('audio, video').forEach(el => {
            try {
              (el as HTMLMediaElement).pause();
            } catch {
              // ignore
            }
          });
        }
      } catch {
        // cross-origin iframe cannot be accessed directly
      }
      if (typeof document !== 'undefined' && document.activeElement === iframeRef.current) {
        iframeRef.current?.blur();
      }
    }
  }, [isCanvasLiveViewNow]);

  // Reset pinMode and confirmed iframe route whenever the live iframe remounts on a new project, version, or origin
  useEffect(() => {
    setPinMode(false);
    iframeConfirmedRouteRef.current = null;
  }, [
    activeProject?.id,
    activeProject?.currentVersion,
    previewVersion,
    activeProject?.passcodeEnabled,
    useIsolatedPreview
  ]);

  // Fetch version-specific panorama whenever previewing a historical version
  useEffect(() => {
    if (
      !activeProject ||
      previewVersion === null ||
      previewVersion === activeProject.currentVersion
    ) {
      setHistoricalPanorama(null);
      return;
    }
    const targetKey = `${activeProject.id}:v${previewVersion}`;
    const controller = new AbortController();
    api
      .getVersionPanorama(activeProject.id, previewVersion, controller.signal)
      .then(res => {
        if (controller.signal.aborted) return;
        setHistoricalPanorama({
          key: targetKey,
          entryFile: res.entryFile,
          panorama: res.panorama
        });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setHistoricalPanorama(prev => (prev?.key === targetKey ? null : prev));
      });
    return () => controller.abort();
  }, [activeProject?.id, activeProject?.currentVersion, previewVersion]);

  useEffect(() => {
    if (navTab === 'deploy' || navTab === 'projects') {
      setSpotlightFocusSeq(0);
    }
  }, [navTab]);

  // Keyboard: ⌘J / Ctrl+J focuses bottom AI Review Spotlight, Esc closes overlays
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        if (
          showMcpModalRef.current ||
          showSourcePullModalRef.current ||
          mcpGuideOpenRef.current ||
          showHotUpdateModal
        ) {
          return;
        }
        e.preventDefault();
        if (activeProject) {
          if (navTab === 'deploy' || navTab === 'projects') setNavTab('canvas');
          closePopovers();
          setSpotlightFocusSeq(seq => seq + 1);
        }
      } else if (e.key === 'Escape') {
        if (showMcpModalRef.current || showSourcePullModalRef.current) return;
        setShowProjectPopover(false);
        setShowUserPopover(false);
        setShowQrModal(false);
        if (showHotUpdateModal && !uploading) {
          setShowHotUpdateModal(false);
        }
        if (showSetPwdModalRef.current && !pwdModalBusyRef.current) {
          pwdReqSeqRef.current += 1;
          setShowSetPwdModal(false);
          setCurrentPwdInput('');
          setNewPwdInput('');
          setConfirmPwdInput('');
          setPwdModalErr(null);
        }
        setConfirmDialog(null);
        setPageNotesOpen(false);
        setMobileRailOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeProject, navTab, showHotUpdateModal, uploading]);

  useEffect(() => {
    activeProjectIdRef.current = activeProject?.id || null;
  }, [activeProject?.id]);

  const newPinToastRef = useRef(t.newPinToast);
  newPinToastRef.current = t.newPinToast;

  // Visibility-aware, idle-adaptive inbox polling so visitor pins push automatically
  // with zero background traffic while hidden and zero wasted renders when unchanged.
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    let timerId: number | null = null;
    let inFlight = false;
    let hadError = false;
    let lastPollAt = Date.now();
    let lastActivityAt = Date.now();
    let lastMoveTrackAt = 0;

    const clearTimer = () => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    };

    const getNextDelay = () => {
      if (hadError) return POLL_IDLE_MS;
      return Date.now() - lastActivityAt >= POLL_IDLE_THRESHOLD_MS ? POLL_IDLE_MS : POLL_ACTIVE_MS;
    };

    const scheduleNext = () => {
      clearTimer();
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      timerId = window.setTimeout(() => {
        timerId = null;
        void runPoll();
      }, getNextDelay());
    };

    const runPoll = async () => {
      if (cancelled || inFlight) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      inFlight = true;
      lastPollAt = Date.now();
      const applySeq = ++projectsListApplySeqRef.current;
      try {
        const list = await api.listProjects();
        if (cancelled || projectsListApplySeqRef.current !== applySeq) return;
        hadError = false;
        setProjects(prev => (areProjectSummariesEqual(prev, list.projects) ? prev : list.projects));
        setQuota(prev => (areQuotasEqual(prev, list.quota) ? prev : list.quota));
        const totalUnread = list.projects.reduce(
          (sum, item) => sum + (item.unreadPins || 0),
          0
        );
        if (totalUnread > unreadTotalRef.current) {
          showToast(newPinToastRef.current);
          const currentId = activeProjectIdRef.current;
          if (currentId) {
            const summary = list.projects.find(item => item.id === currentId);
            if (summary && summary.unreadPins > 0) {
              const beforeProject = activeProjectRef.current;
              const pollKey =
                beforeProject && beforeProject.id === currentId
                  ? `${beforeProject.id}:v${beforeProject.currentVersion}`
                  : null;
              const pollRevBefore = pollKey
                ? panoramaLayoutQueueRef.current.get(pollKey)?.revision ?? 0
                : 0;
              const detail = await api.getProject(currentId);
              if (!cancelled && activeProjectRef.current?.id === currentId) {
                setActiveProject(prev => {
                  if (!prev || prev.id !== currentId) return prev;
                  const nextKey = `${detail.project.id}:v${detail.project.currentVersion}`;
                  const queueEntry = panoramaLayoutQueueRef.current.get(nextKey);
                  const bumpedDuringPoll =
                    prev.currentVersion === detail.project.currentVersion &&
                    queueEntry &&
                    pollKey === nextKey &&
                    queueEntry.revision > pollRevBefore;
                  if (bumpedDuringPoll) {
                    return {
                      ...detail.project,
                      panorama: {
                        ...detail.project.panorama,
                        cardOffsets: prev.panorama.cardOffsets,
                        viewport: prev.panorama.viewport
                      }
                    };
                  }
                  return mergeLocalPanoramaLayout(detail.project);
                });
              }
            }
          }
        }
        unreadTotalRef.current = totalUnread;
      } catch {
        hadError = true;
      } finally {
        inFlight = false;
        scheduleNext();
      }
    };

    const markActive = () => {
      const now = Date.now();
      const wasIdle = now - lastActivityAt >= POLL_IDLE_THRESHOLD_MS;
      lastActivityAt = now;
      if (
        wasIdle &&
        !hadError &&
        timerId !== null &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible'
      ) {
        scheduleNext();
      }
    };

    const onPointerMove = () => {
      const now = Date.now();
      if (now - lastMoveTrackAt < 5000) return;
      lastMoveTrackAt = now;
      markActive();
    };

    const onVisibilityChange = () => {
      if (cancelled) return;
      if (document.visibilityState === 'hidden') {
        clearTimer();
        return;
      }
      if (Date.now() - lastPollAt >= POLL_VISIBILITY_REFRESH_MIN_GAP_MS) {
        clearTimer();
        void runPoll();
      } else {
        scheduleNext();
      }
    };

    window.addEventListener('pointerdown', markActive, { passive: true });
    window.addEventListener('keydown', markActive, { passive: true });
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    document.addEventListener('visibilitychange', onVisibilityChange);
    scheduleNext();

    return () => {
      cancelled = true;
      clearTimer();
      window.removeEventListener('pointerdown', markActive);
      window.removeEventListener('keydown', markActive);
      window.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [user?.id]);

  // Switching projects resets AI triage cache & Spotlight focus trigger
  useEffect(() => {
    analyzedAttemptsRef.current = new Set();
    setSpotlightFocusSeq(0);
  }, [activeProject?.id]);

  // Automatically trigger AI rationality assessment + prompt generation for unanalyzed pins
  useEffect(() => {
    if (!activeProject?.isOwner || (navTab !== 'canvas' && navTab !== 'reviews')) return;
    const pending = activeProject.pins
      .filter(pin => !pin.aiAnalyzedAt && !analyzedAttemptsRef.current.has(pin.id))
      .slice(0, 4);
    if (pending.length === 0) return;
    const projectId = activeProject.id;
    for (const pin of pending) {
      analyzedAttemptsRef.current.add(pin.id);
      api
        .analyzePin(projectId, pin.id)
        .then(res => {
          setActiveProject(prev =>
            prev && prev.id === projectId
              ? { ...prev, pins: prev.pins.map(item => (item.id === pin.id ? res.pin : item)) }
              : prev
          );
        })
        .catch(() => {});
    }
  }, [activeProject?.id, activeProject?.isOwner, activeProject?.pins, navTab]);

  async function switchProject(
    projectId: string,
    options?: {
      targetPagePath?: string;
      targetRequirementId?: string | null;
      targetMode?: 'panorama' | 'live';
      targetTab?: NavTab;
      targetSubTab?: ProjectSubTab;
    }
  ) {
    const reqSeq = ++switchSeqRef.current;
    if (mcpGuideOpenRef.current) {
      closeMcpGuide();
    }
    const navSeq = guideNavSeqRef.current;

    const applyPostSwitchNavigation = (project: ProjectDetail) => {
      if (options?.targetSubTab) {
        setProjectSubTab(options.targetSubTab);
      }

      if (options?.targetPagePath) {
        setSelectedRequirementId(null);
        setFocusRequest(null);
        jumpToLivePage(options.targetPagePath, false);
        return;
      }

      if (options?.targetRequirementId) {
        setNavTab('canvas');
        setCanvasMode('panorama');
        setSelectedRequirementId(options.targetRequirementId);
        focusSeqRef.current += 1;
        setFocusRequest({
          projectKey: `${project.id}:v${project.currentVersion}`,
          requirementId: options.targetRequirementId,
          seq: focusSeqRef.current
        });
        return;
      }

      setSelectedRequirementId(null);
      setFocusRequest(null);

      if (options?.targetTab) {
        setNavTab(options.targetTab);
      }
      if (options?.targetMode) {
        setCanvasMode(options.targetMode);
      }
    };

    if (activeProject && projectId === activeProject.id) {
      setShowProjectPopover(false);
      recordProjectOpened(projectId);
      applyPostSwitchNavigation(activeProject);
      return;
    }

    settingsPatchSeqRef.current += 1;
    activeSettingsPatchSeqRef.current = 0;
    settingsBusyRef.current = false;
    setSettingsBusy(false);
    setShowSourcePullModal(false);
    try {
      const detail = await api.getProject(projectId);
      if (switchSeqRef.current !== reqSeq) return;
      const guideNavUnchanged = guideNavSeqRef.current === navSeq;
      clearPagePrefetchHints();
      iframeConfirmedRouteRef.current = null;
      setPreviewVersion(null);
      applyProjectUpdate(detail.project);
      recordProjectOpened(detail.project.id);
      if (!options?.targetPagePath || !guideNavUnchanged) {
        resetLiveRoute(detail.project.entryFile);
      }
      if (!options?.targetRequirementId || !guideNavUnchanged) {
        setSelectedRequirementId(null);
        setFocusRequest(null);
      }
      setShowProjectPopover(false);
      setReviewsPage('all');
      setReviewsStatus('all');
      setReviewsUnreadOnly(false);
      setEditingRuleId(null);
      setEditingRuleProjectId(null);
      setRuleDraftTitle('');
      setRuleDraftDesc('');
      analyzedAttemptsRef.current = new Set();
      if (guideNavUnchanged) {
        applyPostSwitchNavigation(detail.project);
      }
    } catch (err: any) {
      if (switchSeqRef.current !== reqSeq) return;
      showToast(err?.message || 'Switch failed');
    }
  }

  async function refreshProjectList() {
    const authSeq = authReqSeqRef.current;
    const applySeq = ++projectsListApplySeqRef.current;
    try {
      const list = await api.listProjects();
      if (authReqSeqRef.current !== authSeq || projectsListApplySeqRef.current !== applySeq) return;
      setProjects(list.projects);
      setQuota(list.quota);
      unreadTotalRef.current = list.projects.reduce((s, p) => s + (p.unreadPins || 0), 0);
      if (list.projects.length > 0 && !activeProjectRef.current) {
        const selSeq = switchSeqRef.current;
        const first = await api.getProject(list.projects[0].id);
        if (
          authReqSeqRef.current !== authSeq ||
          switchSeqRef.current !== selSeq ||
          activeProjectRef.current
        ) {
          return;
        }
        applyProjectUpdate(first.project);
        resetLiveRoute(first.project.entryFile);
        recordProjectOpened(first.project.id);
      }
    } catch {
      // Ignore
    }
  }

  async function handlePostLoginSuccess(
    loggedUser: UserProfile,
    nextQuota: QuotaInfo | null,
    claimedProject: ProjectDetail | null,
    claimError?: string | null
  ) {
    setUser(loggedUser);
    if (nextQuota) setQuota(nextQuota);
    setPendingStaging(null);
    setAuthViewOpen(false);
    setLoginError(null);
    setPasswordInput('');
    setRegisterNicknameInput('');
    setRegisterPasswordInput('');
    setRegisterConfirmPwdInput('');

    const shouldOpenMcpModal =
      pendingOpenMcpModalAfterLoginRef.current && mcpGuideOpenRef.current;
    pendingOpenMcpModalAfterLoginRef.current = false;

    if (claimedProject) {
      if (mcpGuideOpenRef.current) closeMcpGuide();
      switchSeqRef.current += 1;
      setPreviewVersion(null);
      applyProjectUpdate(claimedProject);
      resetLiveRoute(claimedProject.entryFile);
      recordProjectOpened(claimedProject.id);
      setSelectedRequirementId(null);
      setFocusRequest(null);
      setDeployFile(null);
      setDeployProjectName('');
      setDeployCommitTitle('');
      setDeployChangelog('');
      setDeployReceipt(claimedProject);
      setDeployReceiptMcpOpen(false);
      setNavTab('deploy');
      showToast(
        lang === 'zh'
          ? '欢迎进入灵果，已自动解析页面关联并生成外链'
          : 'Welcome to Lingo AI — Pages mapped & share link live'
      );
    } else if (claimError) {
      showToast(claimError);
    } else if (!shouldOpenMcpModal) {
      setNavTab('projects');
    }
    if (shouldOpenMcpModal && !claimedProject && mcpGuideOpenRef.current) {
      openMcpModal();
    }
    await refreshProjectList();
  }

  function handlePickDeployFile(file: File) {
    setDeployFile(file);
    setDeployReceipt(null);
    if (!deployProjectName.trim()) {
      setDeployProjectName(stripFileExt(file.name));
    }
  }

  async function handleDeploySubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!deployFile || uploading) return;
    setUploading(true);
    try {
      const customName = deployProjectName.trim();
      const commitTitle = deployCommitTitle.trim() || t.commitTitlePlaceholderInitial;
      const changelog = deployChangelog.trim();
      const res = await api.uploadPackage(deployFile, undefined, {
        ...(customName ? { name: customName } : {}),
        commitTitle,
        ...(changelog ? { changelog } : {})
      });
      if (res.requiresAuth && res.stagingToken && res.summary) {
        setPendingStaging({ token: res.stagingToken, summary: res.summary });
        openAuthView('login');
      } else if (res.project) {
        const finalProject = res.project;
        if (mcpGuideOpenRef.current) closeMcpGuide();
        switchSeqRef.current += 1;
        setPreviewVersion(null);
        applyProjectUpdate(finalProject);
        resetLiveRoute(finalProject.entryFile);
        recordProjectOpened(finalProject.id);
        setSelectedRequirementId(null);
        setFocusRequest(null);
        setDeployFile(null);
        setDeployProjectName('');
        setDeployCommitTitle('');
        setDeployChangelog('');
        setDeployReceipt(finalProject);
        setDeployReceiptMcpOpen(false);
        setNavTab('deploy');
        await refreshProjectList();
        showToast(
          lang === 'zh'
            ? '新项目已上线，页面关联与外链已就绪'
            : 'Project live — pages mapped & share link ready'
        );
      }
    } catch (err: any) {
      showToast(err?.message || 'Upload failed');
    } finally {
      setUploading(false);
    }
  }

  async function handleHotUpdateSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!activeProject || !hotUpdateFile || uploading) return;
    const targetProjectId = activeProject.id;
    setUploading(true);
    try {
      const commitTitle = hotUpdateCommitTitle.trim();
      const changelog = hotUpdateChangelog.trim();
      const res = await api.uploadPackage(hotUpdateFile, targetProjectId, {
        ...(commitTitle ? { commitTitle } : {}),
        ...(changelog ? { changelog } : {})
      });
      if (res.project) {
        if (activeProjectRef.current?.id === targetProjectId) {
          setPreviewVersion(null);
          applyProjectUpdate(res.project, targetProjectId);
          resetLiveRoute(res.project.entryFile);
          setSelectedRequirementId(null);
          setFocusRequest(null);
        }
        setShowHotUpdateModal(false);
        setHotUpdateFile(null);
        setHotUpdateCommitTitle('');
        setHotUpdateChangelog('');
        await refreshProjectList();
        showToast(
          lang === 'zh'
            ? `已热更新至 v${res.project.currentVersion}（外链地址不变）`
            : `Hot-updated to v${res.project.currentVersion} (same URL)`
        );
      }
    } catch (err: any) {
      showToast(err?.message || 'Upload failed');
    } finally {
      setUploading(false);
    }
  }

  async function handleTrySample(targetProjectId?: string) {
    setUploading(true);
    try {
      const res = await api.uploadSample(targetProjectId);
      if (res.requiresAuth && res.stagingToken && res.summary) {
        setPendingStaging({ token: res.stagingToken, summary: res.summary });
        openAuthView('login');
      } else if (res.project) {
        if (mcpGuideOpenRef.current) closeMcpGuide();
        switchSeqRef.current += 1;
        setPreviewVersion(null);
        applyProjectUpdate(res.project);
        resetLiveRoute(res.project.entryFile);
        recordProjectOpened(res.project.id);
        setSelectedRequirementId(null);
        setFocusRequest(null);
        setDeployFile(null);
        setDeployReceipt(res.project);
        setDeployReceiptMcpOpen(false);
        setNavTab('deploy');
        await refreshProjectList();
        showToast(
          lang === 'zh' ? '示例 CRM 原型已解析上线' : 'Sample CRM prototype deployed'
        );
      }
    } catch (err: any) {
      showToast(err?.message || 'Failed');
    } finally {
      setUploading(false);
    }
  }

  function handlePreviewHistoricalVersion(versionNum: number, pagePath?: string) {
    if (!activeProject) return;
    const isHead = versionNum === activeProject.currentVersion;
    setPreviewVersion(isHead ? null : versionNum);
    setPinMode(false);
    if (!isHead) {
      setPageNotesOpen(false);
    }
    const targetVer = activeProject.versions.find(v => v.versionNum === versionNum);
    const nextPath = pagePath || targetVer?.entryFile || activeProject.entryFile || 'index.html';
    setNavTab('canvas');
    setCanvasMode('live');
    iframeConfirmedRouteRef.current = null;
    setIframeTargetRoute(nextPath);
    setVisiblePagePath(nextPath);
    setLocatePinId(null);
    setIframeNavSeq(seq => seq + 1);
  }

  function handleReturnToHead() {
    if (!activeProject) return;
    setPreviewVersion(null);
    setPinMode(false);
    const nextPath = activeProject.entryFile || 'index.html';
    iframeConfirmedRouteRef.current = null;
    setIframeTargetRoute(nextPath);
    setVisiblePagePath(nextPath);
    setLocatePinId(null);
    setIframeNavSeq(seq => seq + 1);
  }

  function handleVersionMetaUpdated(projectId: string, versionNum: number, updated: VersionItem) {
    setActiveProject(prev => {
      if (!prev || prev.id !== projectId) return prev;
      const nextVersions = prev.versions.map(v =>
        v.versionNum === versionNum ? { ...v, ...updated } : v
      );
      return { ...prev, versions: nextVersions };
    });
    setProjects(prev =>
      prev.map(p =>
        p.id === projectId && p.currentVersion === versionNum
          ? {
              ...p,
              latestCommitTitle: updated.commitTitle ?? p.latestCommitTitle,
              latestSourceChannel: updated.sourceChannel ?? p.latestSourceChannel
            }
          : p
      )
    );
  }

  function openAuthView(tab: 'login' | 'register' = 'login') {
    authReqSeqRef.current += 1;
    setLoginTab(tab);
    setLoginError(null);
    setAuthViewOpen(true);
  }

  function closeAuthView() {
    if (loginBusy || loginBusyRef.current) return;
    authReqSeqRef.current += 1;
    pendingOpenMcpModalAfterLoginRef.current = false;
    setAuthViewOpen(false);
    setPasswordInput('');
    setRegisterPasswordInput('');
    setRegisterConfirmPwdInput('');
    setLoginError(null);
  }

  function closeSetPwdModal() {
    if (pwdModalBusy || pwdModalBusyRef.current) return;
    pwdReqSeqRef.current += 1;
    setShowSetPwdModal(false);
    setCurrentPwdInput('');
    setNewPwdInput('');
    setConfirmPwdInput('');
    setPwdModalErr(null);
  }

  function switchAuthTab(nextTab: 'login' | 'register') {
    if (loginBusy || loginBusyRef.current) return;
    authReqSeqRef.current += 1;
    setLoginTab(nextTab);
    setLoginError(null);
  }

  async function handlePasswordLoginSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (loginBusy || loginBusyRef.current) return;
    const email = emailInput.trim();
    if (!isValidEmailAddress(email)) {
      setLoginError(t.authInvalidEmail);
      return;
    }
    if (!passwordInput) {
      setLoginError(t.authEnterPassword);
      return;
    }
    if (passwordInput.length < 6 || passwordInput.length > 128) {
      setLoginError(t.authPwdTooShort);
      return;
    }
    const reqSeq = ++authReqSeqRef.current;
    loginBusyRef.current = true;
    setLoginBusy(true);
    setLoginError(null);
    try {
      const res = await api.passwordLogin(email, passwordInput, pendingStaging?.token);
      if (authReqSeqRef.current !== reqSeq || !authViewOpenRef.current) return;
      await handlePostLoginSuccess(res.user, res.quota, res.claimedProject, res.claimError);
    } catch (err: any) {
      if (authReqSeqRef.current !== reqSeq || !authViewOpenRef.current) return;
      setLoginError(err?.message || (lang === 'zh' ? '登录失败' : 'Sign in failed'));
    } finally {
      if (authReqSeqRef.current === reqSeq) {
        loginBusyRef.current = false;
        setLoginBusy(false);
      }
    }
  }

  async function handleRegisterSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (loginBusy || loginBusyRef.current) return;
    const email = emailInput.trim();
    const nickname = registerNicknameInput.trim();
    if (!isValidEmailAddress(email)) {
      setLoginError(t.authInvalidEmail);
      return;
    }
    if (registerPasswordInput.length < 6 || registerPasswordInput.length > 128) {
      setLoginError(t.authPwdTooShort);
      return;
    }
    if (registerPasswordInput !== registerConfirmPwdInput) {
      setLoginError(t.authPwdMismatch);
      return;
    }
    const reqSeq = ++authReqSeqRef.current;
    loginBusyRef.current = true;
    setLoginBusy(true);
    setLoginError(null);
    try {
      const res = await api.register(
        email,
        registerPasswordInput,
        nickname || undefined,
        pendingStaging?.token
      );
      if (authReqSeqRef.current !== reqSeq || !authViewOpenRef.current) return;
      await handlePostLoginSuccess(res.user, res.quota, res.claimedProject, res.claimError);
    } catch (err: any) {
      if (authReqSeqRef.current !== reqSeq || !authViewOpenRef.current) return;
      setLoginError(err?.message || (lang === 'zh' ? '注册失败' : 'Registration failed'));
    } finally {
      if (authReqSeqRef.current === reqSeq) {
        loginBusyRef.current = false;
        setLoginBusy(false);
      }
    }
  }

  async function handleSetPasswordSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (pwdModalBusy || pwdModalBusyRef.current) return;
    const requiresCurrentPwd = user?.hasPassword !== false;
    if (requiresCurrentPwd && !currentPwdInput) {
      setPwdModalErr(t.currentPwdRequired);
      return;
    }
    if (requiresCurrentPwd && currentPwdInput.length > 128) {
      setPwdModalErr(t.setPwdTooShort);
      return;
    }
    if (newPwdInput.length < 6 || newPwdInput.length > 128) {
      setPwdModalErr(t.setPwdTooShort);
      return;
    }
    if (newPwdInput !== confirmPwdInput) {
      setPwdModalErr(t.setPwdMismatch);
      return;
    }
    const reqSeq = ++pwdReqSeqRef.current;
    pwdModalBusyRef.current = true;
    setPwdModalBusy(true);
    setPwdModalErr(null);
    try {
      await api.setPassword(
        newPwdInput,
        requiresCurrentPwd ? currentPwdInput : undefined
      );
      if (pwdReqSeqRef.current !== reqSeq || !showSetPwdModalRef.current) return;
      setUser(prev => (prev ? { ...prev, hasPassword: true } : prev));
      setShowSetPwdModal(false);
      setCurrentPwdInput('');
      setNewPwdInput('');
      setConfirmPwdInput('');
      showToast(t.pwdSaved);
    } catch (err: any) {
      if (pwdReqSeqRef.current !== reqSeq || !showSetPwdModalRef.current) return;
      setPwdModalErr(err?.message || 'Failed');
    } finally {
      if (pwdReqSeqRef.current === reqSeq) {
        pwdModalBusyRef.current = false;
        setPwdModalBusy(false);
      }
    }
  }

  async function copyTextToClipboard(text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      textarea.remove();
    }
  }

  async function handleCopyShareUrl() {
    if (!activeProject) return;
    await copyTextToClipboard(activeProject.shareUrl);
    setCopied(true);
    showToast(t.copied);
    setTimeout(() => setCopied(false), 1800);
  }

  async function handleCopyLinkWithPasscode() {
    if (!activeProject) return;
    const text = `${activeProject.shareUrl}\n${t.passcodeLabel}: ${activeProject.passcode}`;
    await copyTextToClipboard(text);
    showToast(t.copiedLinkPassword);
  }

  async function performConfirm() {
    if (!activeProject || !confirmDialog) return;
    const project = activeProject;
    try {
      if (confirmDialog.kind === 'delete-project') {
        if (confirmInput.trim() !== project.name) return;
        await api.deleteProject(project.id);
        setConfirmDialog(null);
        iframeConfirmedRouteRef.current = null;
        setLiveMountedProjectId(null);
        setActiveProject(null);
        setPreviewVersion(null);
        setHistoricalPanorama(null);
        setSelectedRequirementId(null);
        setFocusRequest(null);
        setDeployReceipt(prev => (prev?.id === project.id ? null : prev));
        setNavTab('projects');
        const authSeq = authReqSeqRef.current;
        const list = await api.listProjects();
        if (authReqSeqRef.current !== authSeq) return;
        setProjects(list.projects);
        setQuota(list.quota);
        if (list.projects[0]) {
          const selSeq = switchSeqRef.current;
          const next = await api.getProject(list.projects[0].id);
          if (authReqSeqRef.current === authSeq && switchSeqRef.current === selSeq) {
            applyProjectUpdate(next.project);
            resetLiveRoute(next.project.entryFile);
            recordProjectOpened(next.project.id);
          }
        }
        showToast(lang === 'zh' ? '项目已删除' : 'Project deleted');
      } else if (confirmDialog.kind === 'delete-rule' && confirmDialog.ruleId) {
        const ruleId = confirmDialog.ruleId;
        const nextRules = project.prd.rules.filter(rule => rule.id !== ruleId);
        if (nextRules.length === 0) {
          showToast(lang === 'zh' ? '至少保留一条规范条目' : 'Keep at least one spec rule');
          setConfirmDialog(null);
          return;
        }
        setConfirmDialog(null);
        const ok = await persistManualRules(nextRules, t.prdRuleDeleted);
        if (ok && editingRuleId === ruleId) setEditingRuleId(null);
      } else if (confirmDialog.kind === 'regenerate') {
        const targetProjectId = project.id;
        const res = await api.regeneratePrd(targetProjectId);
        if (activeProjectRef.current?.id === targetProjectId) {
          applyProjectUpdate(res.project, targetProjectId, { preserveAcknowledgedLayout: true });
        }
        setConfirmDialog(null);
        showToast(lang === 'zh' ? '已重新提炼最新 PRD' : 'PRD regenerated');
      } else if (confirmDialog.kind === 'rollback' && confirmDialog.version) {
        const targetProjectId = project.id;
        const version = confirmDialog.version;
        const res = await api.rollback(targetProjectId, version);
        if (activeProjectRef.current?.id === targetProjectId) {
          setPreviewVersion(null);
          applyProjectUpdate(res.project, targetProjectId);
          resetLiveRoute(res.project.entryFile);
          setSelectedRequirementId(null);
          setFocusRequest(null);
        }
        await refreshProjectList();
        setConfirmDialog(null);
        setShowProjectPopover(false);
        const newVer = res.newVersion || res.project.currentVersion;
        showToast(
          lang === 'zh'
            ? `已回滚至 v${version}，生成新版本 v${newVer}`
            : `Rolled back to v${version} as v${newVer}`
        );
      }
    } catch (err: any) {
      showToast(err?.message || 'Action failed');
    }
  }

  async function enqueuePanoramaLayoutPatch(
    patch: { cardOffsets?: PanoramaCardOffsets; viewport?: PanoramaViewport | null },
    explicitProjectId?: string,
    explicitVersion?: number
  ) {
    const current = activeProjectRef.current;
    const targetProjectId = explicitProjectId || current?.id;
    const targetVersion =
      explicitVersion !== undefined ? explicitVersion : current?.currentVersion;
    if (!targetProjectId || targetVersion === undefined) return;

    const seqKey = `${targetProjectId}:v${targetVersion}`;
    const authGen = panoramaLayoutAuthGenRef.current;

    let entry = panoramaLayoutQueueRef.current.get(seqKey);
    if (!entry) {
      const sameCurrent =
        current && current.id === targetProjectId && current.currentVersion === targetVersion;
      const baseOffsets =
        sameCurrent && current.panorama.cardOffsets ? { ...current.panorama.cardOffsets } : {};
      const baseViewport = sameCurrent ? current.panorama.viewport ?? null : null;
      entry = {
        projectId: targetProjectId,
        version: targetVersion,
        inFlight: false,
        pendingOffsets: undefined,
        pendingViewport: undefined,
        hasLocalOffsets: false,
        localOffsets: baseOffsets,
        hasLocalViewport: false,
        localViewport: baseViewport,
        committedOffsets: baseOffsets,
        committedViewport: baseViewport,
        revision: 0
      };
      panoramaLayoutQueueRef.current.set(seqKey, entry);
    }

    entry.revision += 1;
    if (patch.cardOffsets !== undefined) {
      entry.pendingOffsets = patch.cardOffsets;
      entry.hasLocalOffsets = true;
      entry.localOffsets = patch.cardOffsets;
    }
    if (patch.viewport !== undefined) {
      entry.pendingViewport = patch.viewport;
      entry.hasLocalViewport = true;
      entry.localViewport = patch.viewport;
    }

    setActiveProject(prev =>
      prev && prev.id === targetProjectId && prev.currentVersion === targetVersion
        ? {
            ...prev,
            panorama: {
              ...prev.panorama,
              ...(patch.cardOffsets !== undefined ? { cardOffsets: patch.cardOffsets } : {}),
              ...(patch.viewport !== undefined ? { viewport: patch.viewport } : {})
            }
          }
        : prev
    );

    if (entry.inFlight) return;
    entry.inFlight = true;

    try {
      while (entry.pendingOffsets !== undefined || entry.pendingViewport !== undefined) {
        const snapOffsets = entry.pendingOffsets;
        const snapViewport = entry.pendingViewport;
        entry.pendingOffsets = undefined;
        entry.pendingViewport = undefined;
        try {
          const res = await api.updatePanoramaLayout(targetProjectId, {
            ...(snapOffsets !== undefined ? { cardOffsets: snapOffsets } : {}),
            ...(snapViewport !== undefined ? { viewport: snapViewport } : {}),
            version: targetVersion
          });
          if (panoramaLayoutAuthGenRef.current !== authGen) return;
          if (res.cardOffsets !== undefined) {
            entry.committedOffsets = res.cardOffsets || {};
          }
          if (res.viewport !== undefined) {
            entry.committedViewport = res.viewport ?? null;
          } else if (snapViewport !== undefined) {
            entry.committedViewport = snapViewport;
          }
          if (entry.pendingOffsets !== undefined || entry.pendingViewport !== undefined) {
            continue;
          }
          entry.hasLocalOffsets = false;
          entry.hasLocalViewport = false;
          entry.localOffsets = entry.committedOffsets;
          entry.localViewport = entry.committedViewport;

          const latest = activeProjectRef.current;
          if (!latest || latest.id !== targetProjectId || latest.currentVersion !== targetVersion) {
            continue;
          }
          const canonicalOffsets = entry.committedOffsets;
          const canonicalViewport = entry.committedViewport;
          setActiveProject(prev => {
            if (!prev || prev.id !== targetProjectId || prev.currentVersion !== targetVersion) {
              return prev;
            }
            const offsetsMatch =
              snapOffsets === undefined ||
              arePanoramaOffsetsEqual(prev.panorama.cardOffsets, canonicalOffsets);
            const viewportMatch =
              snapViewport === undefined ||
              arePanoramaViewportsEqual(prev.panorama.viewport, canonicalViewport);
            if (offsetsMatch && viewportMatch) {
              return prev;
            }
            return {
              ...prev,
              panorama: {
                ...prev.panorama,
                ...(snapOffsets !== undefined ? { cardOffsets: canonicalOffsets } : {}),
                ...(snapViewport !== undefined ? { viewport: canonicalViewport } : {})
              }
            };
          });
        } catch {
          if (panoramaLayoutAuthGenRef.current !== authGen) return;
          const rollbackOffsetsNeeded =
            snapOffsets !== undefined && entry.pendingOffsets === undefined;
          const rollbackViewportNeeded =
            snapViewport !== undefined && entry.pendingViewport === undefined;

          if (rollbackOffsetsNeeded) {
            entry.hasLocalOffsets = false;
            entry.localOffsets = entry.committedOffsets;
          }
          if (rollbackViewportNeeded) {
            entry.hasLocalViewport = false;
            entry.localViewport = entry.committedViewport;
          }

          if (rollbackOffsetsNeeded || rollbackViewportNeeded) {
            const rollbackOffsets = { ...entry.committedOffsets };
            const rollbackViewport = entry.committedViewport;
            const latest = activeProjectRef.current;
            if (
              latest &&
              latest.id === targetProjectId &&
              latest.currentVersion === targetVersion
            ) {
              setActiveProject(prev => {
                if (
                  !prev ||
                  prev.id !== targetProjectId ||
                  prev.currentVersion !== targetVersion
                ) {
                  return prev;
                }
                return {
                  ...prev,
                  panorama: {
                    ...prev.panorama,
                    ...(rollbackOffsetsNeeded ? { cardOffsets: rollbackOffsets } : {}),
                    ...(rollbackViewportNeeded ? { viewport: rollbackViewport } : {})
                  }
                };
              });
              showToast(t.flowLayoutSaveFailed);
            }
          }
          if (entry.pendingOffsets !== undefined || entry.pendingViewport !== undefined) {
            continue;
          }
        }
      }
    } finally {
      entry.inFlight = false;
    }
  }

  async function handleSavePanoramaLayout(
    nextOffsets: PanoramaCardOffsets,
    explicitProjectId?: string,
    explicitVersion?: number
  ) {
    return enqueuePanoramaLayoutPatch(
      { cardOffsets: nextOffsets },
      explicitProjectId,
      explicitVersion
    );
  }

  async function handleSavePanoramaViewport(
    nextViewport: PanoramaViewport | null,
    explicitProjectId?: string,
    explicitVersion?: number
  ) {
    return enqueuePanoramaLayoutPatch(
      { viewport: nextViewport },
      explicitProjectId,
      explicitVersion
    );
  }

  async function handlePatchSettings(patch: Parameters<typeof api.updateSettings>[1]) {
    if (!activeProject || settingsBusyRef.current) return;
    const targetProjectId = activeProject.id;
    const seq = ++settingsPatchSeqRef.current;
    projectMutationSeqRef.current.set(targetProjectId, seq);
    activeSettingsPatchSeqRef.current = seq;
    settingsBusyRef.current = true;
    setSettingsBusy(true);
    try {
      const res = await api.updateSettings(targetProjectId, patch);
      if (projectMutationSeqRef.current.get(targetProjectId) === seq) {
        syncProjectSummaryInList(res.project);
      }
      if (activeProjectIdRef.current === targetProjectId && seq === settingsPatchSeqRef.current) {
        applyProjectUpdate(res.project, targetProjectId, { preserveAcknowledgedLayout: true });
      }
    } catch (err: any) {
      showToast(err?.message || 'Update failed');
    } finally {
      if (activeSettingsPatchSeqRef.current === seq) {
        activeSettingsPatchSeqRef.current = 0;
        settingsBusyRef.current = false;
        setSettingsBusy(false);
      }
    }
  }

  async function saveBasicSettingsValues(values: {
    name: string;
    slug: string;
    watermarkText: string;
  }) {
    if (!activeProject) return;
    const targetProjectId = activeProject.id;
    const patch: Parameters<typeof api.updateSettings>[1] = {};
    const nextName = values.name.trim();
    const nextSlug = values.slug.trim().toLowerCase();
    const nextWatermark = values.watermarkText.trim();
    if (nextName && nextName !== activeProject.name) patch.name = nextName;
    if (nextSlug && nextSlug !== activeProject.slug) patch.slug = nextSlug;
    if (nextWatermark && nextWatermark !== activeProject.watermarkText) {
      patch.watermarkText = nextWatermark;
    }
    if (Object.keys(patch).length === 0) {
      return;
    }
    const seq = ++settingsPatchSeqRef.current;
    projectMutationSeqRef.current.set(targetProjectId, seq);
    setSettingsSaving(true);
    try {
      const res = await api.updateSettings(targetProjectId, patch);
      if (projectMutationSeqRef.current.get(targetProjectId) === seq) {
        syncProjectSummaryInList(res.project);
      }
      if (activeProjectIdRef.current === targetProjectId && seq === settingsPatchSeqRef.current) {
        applyProjectUpdate(res.project, targetProjectId, { preserveAcknowledgedLayout: true });
      }
      showToast(t.settingsSaved);
    } catch (err: any) {
      showToast(err?.message || 'Update failed');
    } finally {
      setSettingsSaving(false);
    }
  }

  function toggleIframePinMode() {
    const next = !pinMode;
    setPinMode(next);
    iframeRef.current?.contentWindow?.postMessage(
      { type: 'LINGO_SET_PIN_MODE', enabled: next },
      '*'
    );
  }

  async function copyPinPrompt(text: string) {
    await copyTextToClipboard(text);
    showToast(t.promptCopied);
  }

  function verdictLabel(verdict: 'valid' | 'duplicate' | 'unclear' | 'conflict' | null) {
    return verdict === 'valid'
      ? t.verdictValid
      : verdict === 'duplicate'
        ? t.verdictDuplicate
        : verdict === 'unclear'
          ? t.verdictUnclear
          : t.verdictConflict;
  }

  async function reanalyzePin(pinId: string) {
    if (!activeProject) return;
    const targetProjectId = activeProject.id;
    try {
      const res = await api.analyzePin(targetProjectId, pinId);
      if (activeProjectRef.current?.id === targetProjectId) {
        setActiveProject(prev =>
          prev && prev.id === targetProjectId
            ? { ...prev, pins: prev.pins.map(pin => (pin.id === pinId ? res.pin : pin)) }
            : prev
        );
      }
      showToast(lang === 'zh' ? '已重新评估合理性并刷新提示词' : 'Pin re-assessed');
    } catch (err: any) {
      showToast(err?.message || 'Analyze failed');
    }
  }

  function exportPrdMarkdown() {
    if (!activeProject) return;
    const fullMarkdown = (
      lang === 'zh'
        ? activeProject.prd.markdownZh || activeProject.prd.markdownEn
        : activeProject.prd.markdownEn || activeProject.prd.markdownZh
    )?.trim();

    let content: string;
    if (fullMarkdown) {
      content = fullMarkdown;
    } else {
      const lines = [
        `# ${activeProject.name} — PRD (v${activeProject.prd.basedOnVersion})`,
        '',
        `> Share URL: ${activeProject.shareUrl}`,
        ''
      ];
      for (const r of activeProject.prd.rules) {
        lines.push(`## ${r.code}. ${lang === 'zh' ? r.titleZh : r.titleEn} (${r.sourcePage})`);
        lines.push(lang === 'zh' ? r.descZh : r.descEn);
        lines.push('');
      }
      content = lines.join('\n');
    }

    const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${activeProject.slug}-prd-v${activeProject.currentVersion}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const pageOptions = useMemo(() => {
    if (!activeProject) return [] as Array<{ path: string; title: string }>;
    const seen = new Set<string>();
    const options: Array<{ path: string; title: string }> = [];
    for (const node of activeProject.panorama.nodes) {
      if (node.kind === 'ai_edge' || node.id.startsWith('__')) continue;
      if (seen.has(node.path)) continue;
      seen.add(node.path);
      options.push({ path: node.path, title: node.title || node.path });
    }
    return options;
  }, [activeProject]);

  const activeRequirements = useMemo<PanoramaRequirement[]>(() => {
    if (!activeProject) return [];
    return resolvePanoramaRequirements(
      activeProject.panorama.nodes,
      activeProject.panorama.edges,
      activeProject.entryFile,
      activeProject.panorama.requirements,
      activeProject.name
    );
  }, [activeProject]);

  const groupedPageOptions = useMemo(() => {
    if (activeRequirements.length <= 1) return null;
    const titleByPath = new Map(pageOptions.map(p => [p.path, p.title]));
    const used = new Set<string>();
    const groups: Array<{
      id: string;
      label: string;
      pages: Array<{ path: string; title: string }>;
    }> = [];

    for (const req of activeRequirements) {
      const pages: Array<{ path: string; title: string }> = [];
      const rawPaths =
        req.pagePaths.length > 0 ? req.pagePaths : req.pages.map(page => page.path);
      for (const path of rawPaths) {
        if (!path || used.has(path)) continue;
        used.add(path);
        const reqPageTitle = req.pages.find(p => p.path === path)?.title;
        pages.push({
          path,
          title: titleByPath.get(path) || reqPageTitle || path
        });
      }
      if (pages.length > 0) {
        groups.push({ id: req.id, label: req.name, pages });
      }
    }

    const leftovers = pageOptions.filter(p => !used.has(p.path));
    if (leftovers.length > 0) {
      groups.push({
        id: '__other__',
        label: lang === 'zh' ? '其他页面' : 'Other pages',
        pages: leftovers
      });
    }
    return groups;
  }, [activeRequirements, pageOptions, lang]);

  const historicalMatch = useMemo(() => {
    if (
      !activeProject ||
      previewVersion === null ||
      previewVersion === activeProject.currentVersion
    ) {
      return null;
    }
    const expectedKey = `${activeProject.id}:v${previewVersion}`;
    return historicalPanorama?.key === expectedKey ? historicalPanorama : null;
  }, [activeProject, previewVersion, historicalPanorama]);

  const livePageOptions = useMemo(() => {
    if (!activeProject) return [] as Array<{ path: string; title: string }>;
    const isHist = previewVersion !== null && previewVersion !== activeProject.currentVersion;
    if (!isHist) return pageOptions;
    if (!historicalMatch) return [] as Array<{ path: string; title: string }>;
    const seen = new Set<string>();
    const options: Array<{ path: string; title: string }> = [];
    for (const node of historicalMatch.panorama.nodes) {
      if (node.kind === 'ai_edge' || node.id.startsWith('__')) continue;
      if (seen.has(node.path)) continue;
      seen.add(node.path);
      options.push({ path: node.path, title: node.title || node.path });
    }
    return options;
  }, [activeProject, previewVersion, pageOptions, historicalMatch]);

  const liveRequirements = useMemo<PanoramaRequirement[]>(() => {
    if (!activeProject) return [];
    const isHist = previewVersion !== null && previewVersion !== activeProject.currentVersion;
    if (!isHist) return activeRequirements;
    if (!historicalMatch) return [];
    return resolvePanoramaRequirements(
      historicalMatch.panorama.nodes,
      historicalMatch.panorama.edges,
      historicalMatch.entryFile,
      historicalMatch.panorama.requirements,
      activeProject.name
    );
  }, [activeProject, previewVersion, activeRequirements, historicalMatch]);

  const liveGroupedPageOptions = useMemo(() => {
    if (liveRequirements.length <= 1) return null;
    const titleByPath = new Map(livePageOptions.map(p => [p.path, p.title]));
    const used = new Set<string>();
    const groups: Array<{
      id: string;
      label: string;
      pages: Array<{ path: string; title: string }>;
    }> = [];

    for (const req of liveRequirements) {
      const pages: Array<{ path: string; title: string }> = [];
      const rawPaths =
        req.pagePaths.length > 0 ? req.pagePaths : req.pages.map(page => page.path);
      for (const path of rawPaths) {
        if (!path || used.has(path)) continue;
        used.add(path);
        const reqPageTitle = req.pages.find(p => p.path === path)?.title;
        pages.push({
          path,
          title: titleByPath.get(path) || reqPageTitle || path
        });
      }
      if (pages.length > 0) {
        groups.push({ id: req.id, label: req.name, pages });
      }
    }

    const leftovers = livePageOptions.filter(p => !used.has(p.path));
    if (leftovers.length > 0) {
      groups.push({
        id: '__other__',
        label: lang === 'zh' ? '其他页面' : 'Other pages',
        pages: leftovers
      });
    }
    return groups;
  }, [liveRequirements, livePageOptions, lang]);

  const canvasMetrics = useMemo(() => {
    if (!activeProject) return { reqCount: 0, pageCount: 0, edgeCount: 0 };
    const realNodeIds = new Set(
      activeProject.panorama.nodes
        .filter(node => !node.id.startsWith('__') && node.kind !== 'ai_edge')
        .map(node => node.id)
    );
    const seenPairs = new Set<string>();
    for (const edge of activeProject.panorama.edges) {
      if (
        edge.kind !== 'flow' ||
        edge.from === edge.to ||
        !realNodeIds.has(edge.from) ||
        !realNodeIds.has(edge.to)
      ) {
        continue;
      }
      seenPairs.add(`${edge.from}\u0000${edge.to}`);
    }
    return {
      reqCount: activeRequirements.length,
      pageCount: realNodeIds.size,
      edgeCount: seenPairs.size
    };
  }, [activeProject, activeRequirements.length]);

  const sortedPins = useMemo(() => {
    if (!activeProject) return [];
    const statusOrder: Record<string, number> = { open: 0, resolved: 1, synced: 2 };
    return [...activeProject.pins].sort((a, b) => {
      const byStatus = (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9);
      if (byStatus !== 0) return byStatus;
      const aUnread = !a.seenAt && a.status === 'open' ? 0 : 1;
      const bUnread = !b.seenAt && b.status === 'open' ? 0 : 1;
      if (aUnread !== bUnread) return aUnread - bUnread;
      return b.pinIndex - a.pinIndex;
    });
  }, [activeProject?.pins]);

  const pagePins = useMemo(
    () => (activeProject ? activeProject.pins.filter(pin => pin.pagePath === visiblePagePath) : []),
    [activeProject?.pins, visiblePagePath]
  );

  const filteredReviewPins = useMemo(() => {
    return sortedPins.filter(pin => {
      if (reviewsStatus !== 'all' && pin.status !== reviewsStatus) return false;
      if (reviewsPage !== 'all' && pin.pagePath !== reviewsPage) return false;
      if (reviewsUnreadOnly && (pin.seenAt || pin.status !== 'open')) return false;
      return true;
    });
  }, [sortedPins, reviewsStatus, reviewsPage, reviewsUnreadOnly]);

  const openPinCount = activeProject
    ? activeProject.pins.filter(pin => pin.status === 'open').length
    : 0;
  const pageTitle =
    livePageOptions.find(page => page.path === visiblePagePath)?.title ||
    pageOptions.find(page => page.path === visiblePagePath)?.title ||
    visiblePagePath;

  // Always clear stale PRD drafts when activeProject changes (switch, delete, logout, upload)
  useEffect(() => {
    if (editingRuleProjectId && activeProject?.id !== editingRuleProjectId) {
      setEditingRuleId(null);
      setEditingRuleProjectId(null);
      setRuleDraftTitle('');
      setRuleDraftDesc('');
    }
  }, [activeProject?.id, editingRuleProjectId]);

  function startEditRule(rule: PrdRule) {
    if (!activeProject) return;
    setEditingRuleId(rule.id);
    setEditingRuleProjectId(activeProject.id);
    setEditingRuleLang(lang);
    setRuleDraftTitle(lang === 'zh' ? rule.titleZh : rule.titleEn);
    setRuleDraftDesc(lang === 'zh' ? rule.descZh : rule.descEn);
  }

  function startAddRule() {
    if (!activeProject) return;
    setEditingRuleId('__new__');
    setEditingRuleProjectId(activeProject.id);
    setEditingRuleLang(lang);
    setRuleDraftTitle('');
    setRuleDraftDesc('');
  }

  function cancelRuleEdit() {
    setEditingRuleId(null);
    setEditingRuleProjectId(null);
    setRuleDraftTitle('');
    setRuleDraftDesc('');
  }

  async function persistManualRules(nextRules: PrdRule[], successToast: string): Promise<boolean> {
    if (!activeProject) return false;
    const targetProjectId = activeProject.id;
    prdSavingRef.current = true;
    setPrdSaving(true);
    try {
      const res = await api.updatePrd(targetProjectId, nextRules, activeProject.prd.title);
      if (activeProjectRef.current?.id === targetProjectId) {
        applyProjectUpdate(res.project, targetProjectId, { preserveAcknowledgedLayout: true });
      }
      showToast(successToast);
      return true;
    } catch (err: any) {
      showToast(err?.message || 'PRD update failed');
      return false;
    } finally {
      prdSavingRef.current = false;
      setPrdSaving(false);
    }
  }

  async function persistPrdMarkdown(markdown: string, targetLang: Lang): Promise<boolean> {
    if (!activeProject || prdSavingRef.current) return false;
    const targetProjectId = activeProject.id;
    prdSavingRef.current = true;
    setPrdSaving(true);
    try {
      const extra =
        targetLang === 'zh' ? { markdownZh: markdown } : { markdownEn: markdown };
      const res = await api.updatePrd(
        targetProjectId,
        undefined,
        undefined,
        extra
      );
      if (activeProjectRef.current?.id === targetProjectId) {
        applyProjectUpdate(res.project, targetProjectId, { preserveAcknowledgedLayout: true });
      }
      showToast(t.prdMarkdownSaved);
      return true;
    } catch (err: any) {
      showToast(err?.message || 'PRD update failed');
      return false;
    } finally {
      prdSavingRef.current = false;
      setPrdSaving(false);
    }
  }

  async function saveRuleEdit() {
    if (prdSavingRef.current || !activeProject || !editingRuleId || editingRuleProjectId !== activeProject.id) {
      return;
    }
    const targetProjectId = activeProject.id;
    const title = ruleDraftTitle.trim();
    const desc = ruleDraftDesc.trim();
    if (!title && !desc) {
      showToast(lang === 'zh' ? '请填写标题或描述' : 'Please fill in a title or description');
      return;
    }
    const isZh = editingRuleLang === 'zh';
    let nextRules: PrdRule[];
    if (editingRuleId === '__new__') {
      nextRules = [
        ...activeProject.prd.rules,
        {
          id: `rule-manual-${Date.now()}`,
          code: String(activeProject.prd.rules.length + 1).padStart(2, '0'),
          titleZh: title,
          titleEn: title,
          descZh: desc,
          descEn: desc,
          sourcePage: visiblePagePath,
          tag: 'core',
          manual: true
        }
      ];
    } else {
      nextRules = activeProject.prd.rules.map(rule =>
        rule.id === editingRuleId
          ? {
              ...rule,
              titleZh: isZh ? title : rule.titleZh,
              titleEn: isZh ? rule.titleEn : title,
              descZh: isZh ? desc : rule.descZh,
              descEn: isZh ? rule.descEn : desc,
              manual: true
            }
          : rule
      );
    }
    const ok = await persistManualRules(nextRules, t.prdRuleSaved);
    if (ok && activeProjectRef.current?.id === targetProjectId) {
      cancelRuleEdit();
    }
  }

  async function setPinStatus(pinId: string, status: 'open' | 'resolved' | 'synced') {
    if (!activeProject) return;
    const targetProjectId = activeProject.id;
    try {
      const res = await api.updatePinStatus(targetProjectId, pinId, status);
      if (activeProjectRef.current?.id === targetProjectId) {
        applyProjectUpdate(res.project, targetProjectId, { preserveAcknowledgedLayout: true });
      }
      showToast(t.pinStatusUpdated);
    } catch (err: any) {
      showToast(err?.message || 'Update failed');
    }
  }

  async function markAllRead() {
    if (!activeProject) return;
    const targetProjectId = activeProject.id;
    const prevUnread = activeProject.unreadPins || 0;
    try {
      await api.markPinsSeen(targetProjectId);
      const now = Date.now();
      if (activeProjectRef.current?.id === targetProjectId) {
        setActiveProject(prev =>
          prev && prev.id === targetProjectId
            ? {
                ...prev,
                unreadPins: 0,
                pins: prev.pins.map(pin =>
                  pin.seenAt || pin.status !== 'open' ? pin : { ...pin, seenAt: now }
                )
              }
            : prev
        );
      }
      setProjects(prev =>
        prev.map(item => (item.id === targetProjectId ? { ...item, unreadPins: 0 } : item))
      );
      unreadTotalRef.current = Math.max(0, unreadTotalRef.current - prevUnread);
      showToast(t.markAllRead);
    } catch (err: any) {
      showToast(err?.message || 'Update failed');
    }
  }

  // ==================== Full-Screen Lingo AI Email Auth Page ====================
  if (authViewOpen) {
    return (
      <div className="lg-login-screen">
        {toast && <div className="lg-toast">{toast}</div>}
        <div className="lg-login-topbar">
          <button
            type="button"
            className="lg-pill-btn"
            disabled={loginBusy}
            onClick={closeAuthView}
          >
            {t.backBtn}
          </button>
          <button type="button" className="lg-pill-btn" onClick={toggleLanguage}>
            <span className="lg-with-icon">
              <Icon name="globe" size={13} />
              {t.langSwitch}
            </span>
          </button>
        </div>

        <div className="lg-login-card">
          <div className="lg-login-head">
            <div className="lg-login-brand-row">
              <LingoGem size={26} />
              <span className="lg-login-brand-title">{t.brandFull}</span>
            </div>
            <p className="lg-login-sub">{t.loginSub}</p>
            {pendingStaging && (
              <div className="lg-staged-badge" title={pendingStaging.summary.filename}>
                {t.stagedReady}
                {pendingStaging.summary.filename}
              </div>
            )}
          </div>

          <div className="lg-login-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={loginTab === 'login'}
              className={`lg-login-tab ${loginTab === 'login' ? 'active' : ''}`}
              disabled={loginBusy}
              onClick={() => switchAuthTab('login')}
            >
              {t.tabLogin}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={loginTab === 'register'}
              className={`lg-login-tab ${loginTab === 'register' ? 'active' : ''}`}
              disabled={loginBusy}
              onClick={() => switchAuthTab('register')}
            >
              {t.tabRegister}
            </button>
          </div>

          {loginTab === 'login' && (
            <form className="lg-login-body-slot" onSubmit={handlePasswordLoginSubmit} noValidate>
              <div className="lg-field-group">
                <div className="lg-input-row">
                  <input
                    className="lg-input"
                    type="email"
                    autoComplete="email"
                    placeholder={t.emailPlaceholder}
                    disabled={loginBusy}
                    value={emailInput}
                    onChange={e => setEmailInput(e.target.value)}
                    autoFocus
                  />
                </div>
                <div className="lg-input-row">
                  <input
                    className="lg-input"
                    type="password"
                    autoComplete="current-password"
                    placeholder={t.loginPwdPlaceholder}
                    disabled={loginBusy}
                    value={passwordInput}
                    onChange={e => setPasswordInput(e.target.value)}
                  />
                </div>
              </div>

              {loginError && (
                <div className="lg-login-err" role="alert">
                  {loginError}
                </div>
              )}

              <button type="submit" className="lg-login-submit" disabled={loginBusy}>
                {pendingStaging ? t.loginSubmitWithStaging : t.loginSubmit}
              </button>

              <div className="lg-login-switch">
                <span>{t.switchToRegisterPrompt}</span>
                <button
                  type="button"
                  className="lg-login-switch-btn"
                  disabled={loginBusy}
                  onClick={() => switchAuthTab('register')}
                >
                  {t.switchToRegisterAction}
                </button>
              </div>
            </form>
          )}

          {loginTab === 'register' && (
            <form className="lg-login-body-slot" onSubmit={handleRegisterSubmit} noValidate>
              <div className="lg-field-group">
                <div className="lg-input-row">
                  <input
                    className="lg-input"
                    type="email"
                    autoComplete="email"
                    placeholder={t.emailPlaceholder}
                    disabled={loginBusy}
                    value={emailInput}
                    onChange={e => setEmailInput(e.target.value)}
                    autoFocus
                  />
                </div>
                <div className="lg-input-row">
                  <input
                    className="lg-input"
                    type="text"
                    autoComplete="nickname"
                    maxLength={32}
                    placeholder={t.nicknamePlaceholder}
                    disabled={loginBusy}
                    value={registerNicknameInput}
                    onChange={e => setRegisterNicknameInput(e.target.value)}
                  />
                </div>
                <div className="lg-input-row">
                  <input
                    className="lg-input"
                    type="password"
                    autoComplete="new-password"
                    placeholder={t.registerPwdPlaceholder}
                    disabled={loginBusy}
                    value={registerPasswordInput}
                    onChange={e => setRegisterPasswordInput(e.target.value)}
                  />
                </div>
                <div className="lg-input-row">
                  <input
                    className="lg-input"
                    type="password"
                    autoComplete="new-password"
                    placeholder={t.registerConfirmPwdPlaceholder}
                    disabled={loginBusy}
                    value={registerConfirmPwdInput}
                    onChange={e => setRegisterConfirmPwdInput(e.target.value)}
                  />
                </div>
              </div>

              {loginError && (
                <div className="lg-login-err" role="alert">
                  {loginError}
                </div>
              )}

              <button type="submit" className="lg-login-submit" disabled={loginBusy}>
                {pendingStaging ? t.registerSubmitWithStaging : t.registerSubmit}
              </button>

              <div className="lg-login-switch">
                <span>{t.switchToLoginPrompt}</span>
                <button
                  type="button"
                  className="lg-login-switch-btn"
                  disabled={loginBusy}
                  onClick={() => switchAuthTab('login')}
                >
                  {t.switchToLoginAction}
                </button>
              </div>
            </form>
          )}

          <div className="lg-login-foot">{t.agreementText}</div>
        </div>
      </div>
    );
  }

  // ==================== Main Zen Workspace Shell ====================
  const isDeployCentered = !mcpGuideOpen && navTab === 'deploy';
  const isCanvasTabVisible = !mcpGuideOpen && navTab === 'canvas' && Boolean(activeProject);
  const isPanoramaView = isCanvasTabVisible && canvasMode === 'panorama';
  const isCanvasLiveView = isCanvasTabVisible && canvasMode === 'live';
  const keepLiveIframeMounted = Boolean(
    activeProject && (isCanvasLiveView || liveMountedProjectId === activeProject.id)
  );
  const isWorkspaceTab =
    !mcpGuideOpen &&
    (navTab === 'projects' ||
      navTab === 'reviews' ||
      navTab === 'prd' ||
      isCanvasLiveView);

  const effectiveLiveVersion =
    activeProject && previewVersion !== null && previewVersion !== activeProject.currentVersion
      ? previewVersion
      : activeProject?.currentVersion ?? 1;
  const isPreviewingHistorical = Boolean(
    activeProject && previewVersion !== null && previewVersion !== activeProject.currentVersion
  );
  const activeCanvasRailTab: CanvasRailTab =
    canvasMode === 'panorama' ? railTabPanorama : railTabLive;
  const maxVersionNum = activeProject
    ? activeProject.versions.reduce(
        (max, v) => Math.max(max, v.versionNum),
        activeProject.currentVersion
      )
    : 0;
  const nextVersionNum = maxVersionNum + 1;

  const renderNoProjectState = () => (
    <div className="lg-empty-tab-shell">
      <div className="lg-empty-tab-card">
        <div className="lg-pj-empty-icon">
          <Icon name="folderKanban" size={24} />
        </div>
        <h2>{t.noProjectTitle}</h2>
        <p>{t.noProjectDesc}</p>
        <div className="lg-pj-empty-actions">
          <button
            type="button"
            className="lg-btn-primary"
            onClick={() => setNavTab('projects')}
          >
            {t.goProjectsBtn}
          </button>
          <button
            type="button"
            className="lg-btn-ghost"
            onClick={() => {
              setDeployReceipt(null);
              setNavTab('deploy');
            }}
          >
            {t.goDeployBtn}
          </button>
        </div>
      </div>
    </div>
  );

  return (
    <div
      className={`lg-shell ${mcpGuideOpen || navTab !== 'deploy' ? 'dots-on' : ''} ${
        isPanoramaView ? 'shell-locked-all' : ''
      } ${isWorkspaceTab ? 'shell-locked-desktop' : ''}`}
      onClick={() => {
        setShowUserPopover(false);
        setShowProjectPopover(false);
      }}
    >
      <div className="lg-aurora" />
      <div className="lg-dot-layer" />
      {toast && <div className="lg-toast">{toast}</div>}

      {/* Hidden File Pickers */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".zip,.html,.htm"
        style={{ display: 'none' }}
        onChange={e => {
          const f = e.target.files?.[0];
          if (f) handlePickDeployFile(f);
          e.target.value = '';
        }}
      />
      <input
        ref={hotUpdateInputRef}
        type="file"
        accept=".zip,.html,.htm"
        style={{ display: 'none' }}
        onChange={e => {
          const f = e.target.files?.[0];
          if (f) setHotUpdateFile(f);
          e.target.value = '';
        }}
      />

      {/* Top Floating Chrome — 5-Tab Unified Capsule + Sleek Breadcrumb Switcher */}
      <header className={`lg-top-row ${mcpGuideOpen ? 'is-mcp-guide' : ''}`}>
        <div className="lg-top-left">
          {mcpGuideOpen && (
            <button
              ref={guideMobileBackRef}
              type="button"
              className="lg-guide-mobile-back"
              onClick={closeMcpGuide}
              aria-label={t.mcpGuideBackBtn}
            >
              <span className="lg-guide-mobile-back-arrow" aria-hidden="true">←</span>
              <LingoGem size={18} />
              <span className="lg-brand-text">{t.brand}</span>
            </button>
          )}
          {(projects.length > 0 || activeProject) && (
            <div
              ref={projectTreeAnchorRef}
              className={`lg-popover-anchor ${mcpGuideOpen ? 'lg-guide-hide-mobile' : ''}`}
              onClick={e => e.stopPropagation()}
            >
              <button
                type="button"
                className={`lg-pill-btn lg-crumb-trigger ${showProjectPopover ? 'is-open' : ''}`}
                aria-haspopup="menu"
                aria-expanded={showProjectPopover}
                aria-label={t.projectSwitcher}
                onClick={() => {
                  setShowUserPopover(false);
                  setShowProjectPopover(v => !v);
                }}
              >
                <Icon name="folder" size={14} />
                <span className="lg-switch-name">
                  {activeProject?.name || projects[0]?.name || t.navProjects}
                </span>
                {activeProject && (
                  <>
                    <span className="lg-crumb-dot" aria-hidden="true">·</span>
                    <span className="lg-crumb-ver">v{activeProject.currentVersion}</span>
                  </>
                )}
                <Icon
                  name="chevronDown"
                  size={12}
                  className={showProjectPopover ? 'lg-chevron-flipped' : undefined}
                />
              </button>

              {showProjectPopover && (
                <div className="lg-popover left lg-crumb-popover" role="menu">
                  <div className="lg-crumb-pop-head">{t.recentProjectsLabel}</div>
                  <div className="lg-crumb-pop-list">
                    {projects.slice(0, 5).map(p => {
                      const isCurrent = activeProject?.id === p.id;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="menuitem"
                          className={`lg-crumb-pop-item ${isCurrent ? 'is-current' : ''}`}
                          onClick={() => {
                            setShowProjectPopover(false);
                            void switchProject(p.id);
                          }}
                        >
                          <Icon name="folder" size={14} className="lg-crumb-pop-icon" />
                          <span className="lg-crumb-pop-name" title={p.name}>
                            {p.name}
                          </span>
                          <span className="lg-crumb-pop-ver">v{p.currentVersion}</span>
                          {p.unreadPins > 0 && (
                            <span className="lg-pill-badge">{p.unreadPins}</span>
                          )}
                          {isCurrent && <Icon name="check" size={13} className="lg-crumb-pop-check" />}
                        </button>
                      );
                    })}
                  </div>
                  <div className="lg-crumb-pop-foot">
                    <button
                      type="button"
                      className="lg-crumb-pop-all"
                      onClick={() => {
                        setShowProjectPopover(false);
                        if (mcpGuideOpen) closeMcpGuide();
                        setNavTab('projects');
                      }}
                    >
                      <span>{t.viewAllProjects}</span>
                      <Icon name="arrowRight" size={13} />
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Center Brand + 5-Tab Segmented Navigation Capsule */}
        <nav className="lg-capsule" aria-label={t.navAriaLabel}>
          <button
            type="button"
            className="lg-brand"
            onClick={() => {
              if (mcpGuideOpen) closeMcpGuide();
              setNavTab(user ? 'projects' : 'deploy');
            }}
            aria-label={t.brandFull}
          >
            <LingoGem size={19} />
            <span className="lg-brand-text">{t.brand}</span>
          </button>
          {(['projects', 'deploy', 'canvas', 'reviews', 'prd'] as const).map(tab => {
            const label =
              tab === 'projects'
                ? t.navProjects
                : tab === 'deploy'
                  ? t.navDeploy
                  : tab === 'canvas'
                    ? t.navCanvas
                    : tab === 'reviews'
                      ? t.navReviews
                      : t.navPrd;
            return (
              <button
                key={tab}
                type="button"
                className={`lg-seg-btn ${!mcpGuideOpen && navTab === tab ? 'active' : ''}`}
                aria-current={!mcpGuideOpen && navTab === tab ? 'page' : undefined}
                onClick={() => {
                  if (mcpGuideOpen) closeMcpGuide();
                  closePopovers();
                  setNavTab(tab);
                }}
              >
                {label}
                {tab === 'reviews' && activeProject && activeProject.unreadPins > 0 && (
                  <span className="lg-nav-badge">{activeProject.unreadPins}</span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Top-Right Minimal Controls: MCP & Skill + Language + Account */}
        <div className="lg-top-right">
          <button
            ref={mcpGuideNavBtnRef}
            type="button"
            className={`lg-pill-btn lg-mcp-guide-nav-btn ${mcpGuideOpen ? 'is-active' : ''}`}
            aria-current={mcpGuideOpen ? 'page' : undefined}
            onClick={() => {
              if (mcpGuideOpen) {
                closeMcpGuide();
              } else {
                openMcpGuide();
              }
            }}
          >
            <Icon name="plug" size={13} />
            <span>{t.mcpGuideNavBtn}</span>
          </button>

          <button type="button" className="lg-pill-btn lg-lang-btn" onClick={toggleLanguage}>
            {t.langSwitch}
          </button>

          {!user ? (
            <button
              type="button"
              className="lg-pill-btn dark"
              onClick={() => {
                closePopovers();
                openAuthView('login');
              }}
            >
              {t.signIn}
            </button>
          ) : (
            <div className="lg-popover-anchor" onClick={e => e.stopPropagation()}>
              <button
                ref={userMenuBtnRef}
                type="button"
                className="lg-pill-btn"
                aria-haspopup="menu"
                aria-expanded={showUserPopover}
                onClick={() => {
                  setShowProjectPopover(false);
                  setShowUserPopover(v => !v);
                }}
              >
                <span className="lg-user-name">{user.nickname}</span>
                <span className="lg-ver-pill">
                  {user.email ? t.emailAccount : t.accountBadge}
                </span>
              </button>

              {showUserPopover && (
                <div className="lg-popover right">
                  <div className="lg-user-head">
                    <div style={{ fontWeight: 700, fontSize: 13.5 }}>{user.nickname}</div>
                    <div
                      style={{
                        fontSize: 11.5,
                        color: '#64748B',
                        marginTop: 2,
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap'
                      }}
                      title={user.email || user.emailMasked || user.phoneMasked || user.nickname}
                    >
                      {user.email || user.emailMasked || user.phoneMasked || user.nickname}
                    </div>
                    {quota && (
                      <div style={{ marginTop: 10 }}>
                        <div className="lg-quota-row">
                          <span>{t.quotaTitle}</span>
                          <strong>
                            {quota.used} / {quota.limit}
                          </strong>
                        </div>
                        <div className="lg-quota-bar">
                          <div
                            style={{
                              width: `${Math.min(100, (quota.used / quota.limit) * 100)}%`
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    className="lg-menu-btn"
                    onClick={() => {
                      closePopovers();
                      openMcpModal();
                    }}
                  >
                    <span className="lg-with-icon">
                      <Icon name="plug" />
                      {t.mcpMenu}
                    </span>
                    <span className="lg-mcp-badge">MCP</span>
                  </button>

                  <button
                    type="button"
                    className="lg-menu-btn"
                    onClick={() => {
                      closePopovers();
                      pwdReqSeqRef.current += 1;
                      setCurrentPwdInput('');
                      setNewPwdInput('');
                      setConfirmPwdInput('');
                      setPwdModalErr(null);
                      setShowSetPwdModal(true);
                    }}
                  >
                    <span className="lg-with-icon">
                      <Icon name="key" />
                      {user.hasPassword === false ? t.setPwdBtnFirst : t.setPwdBtn}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="lg-menu-btn"
                    onClick={async () => {
                      try {
                        await api.logout();
                      } catch {
                        // Still clear local session & notify sibling tabs even if session already expired
                      }
                      clearAuthSessionState();
                      broadcastAuthLogout();
                    }}
                  >
                    <span className="lg-with-icon">
                      <Icon name="logout" />
                      {t.logoutBtn}
                    </span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      {/* Main Content Stage */}
      <main
        className={`lg-main ${isDeployCentered ? 'centered' : ''} ${
          mcpGuideOpen ? 'mcp-guide-main' : ''
        } ${
          !mcpGuideOpen && navTab === 'canvas' && activeProject ? 'canvas-full' : ''
        } ${
          !mcpGuideOpen && navTab === 'canvas' && canvasMode === 'panorama' && activeProject
            ? 'canvas-panorama'
            : ''
        } ${
          !mcpGuideOpen &&
          (navTab === 'projects' ||
            ((navTab === 'reviews' || navTab === 'prd') && Boolean(activeProject)))
            ? 'workspace-island'
            : ''
        }`}
      >
        {/* ==================== 0. DEDICATED MCP & SKILL GUIDE (/mcp-guide) ==================== */}
        {mcpGuideOpen && (
          <Suspense fallback={<WorkspaceSuspenseFallback />}>
            <McpSkillPage
              lang={lang}
              isLoggedIn={Boolean(user)}
              onBack={closeMcpGuide}
              onOpenTokenModal={() => {
                closePopovers();
                openMcpModal();
              }}
              onOpenLogin={() => {
                pendingOpenMcpModalAfterLoginRef.current = true;
                closePopovers();
                showToast(t.mcpGuideLoginPrompt);
                openAuthView('login');
              }}
              onToast={showToast}
            />
          </Suspense>
        )}

        {/* ==================== 1. PROJECTS MASTER-DETAIL HUB ==================== */}
        {!mcpGuideOpen && navTab === 'projects' && (
          <ProjectsWorkspace
            projects={projects}
            activeProject={activeProject}
            activeRequirements={activeRequirements}
            lastOpenedMap={lastOpenedMap}
            subTab={projectSubTab}
            previewVersion={previewVersion}
            copied={copied}
            uploading={uploading}
            settingsBusy={settingsBusy}
            settingsSaving={settingsSaving}
            lang={lang}
            sourcePullManageBtnRef={sourcePullManageBtnRef}
            onChangeSubTab={setProjectSubTab}
            onSelectProject={projectId => void switchProject(projectId)}
            onCreateNewProject={() => {
              setDeployReceipt(null);
              setNavTab('deploy');
            }}
            onTrySample={() => void handleTrySample()}
            onOpenCanvas={requirementId => {
              if (!activeProject) return;
              if (requirementId) {
                void switchProject(activeProject.id, {
                  targetTab: 'canvas',
                  targetMode: 'panorama',
                  targetRequirementId: requirementId
                });
              } else {
                setNavTab('canvas');
                setCanvasMode('panorama');
              }
            }}
            onOpenReviews={() => {
              if (!activeProject) return;
              setReviewsPage('all');
              setReviewsStatus('open');
              setReviewsUnreadOnly(false);
              setNavTab('reviews');
            }}
            onOpenPrd={() => setNavTab('prd')}
            onOpenHotUpdate={openHotUpdateModal}
            onOpenQr={() => {
              closePopovers();
              setShowQrModal(true);
            }}
            onOpenSourcePull={trigger => openSourcePullModal(trigger)}
            onCopyShareUrl={handleCopyShareUrl}
            onCopyLinkWithPasscode={handleCopyLinkWithPasscode}
            onPatchSettings={patch => void handlePatchSettings(patch)}
            onSaveBasicSettings={saveBasicSettingsValues}
            onRequestDeleteProject={() => {
              closePopovers();
              setConfirmInput('');
              setConfirmDialog({ kind: 'delete-project' });
            }}
            onPreviewVersion={handlePreviewHistoricalVersion}
            onReturnToHead={handleReturnToHead}
            onRequestRollback={ver => {
              closePopovers();
              setConfirmDialog({ kind: 'rollback', version: ver });
            }}
            onVersionMetaUpdated={handleVersionMetaUpdated}
            onToast={showToast}
          />
        )}

        {/* ==================== 2. PURE NEW-PROJECT DEPLOY VIEW ==================== */}
        {!mcpGuideOpen && navTab === 'deploy' && (
          <div className="lg-deploy-wrap lg-deploy-pure">
            {deployReceipt ? (
              (() => {
                const latestVer =
                  deployReceipt.versions.find(v => v.versionNum === deployReceipt.currentVersion) ||
                  deployReceipt.versions[0];
                const receiptPages = new Set(
                  deployReceipt.panorama.nodes
                    .filter(n => n.kind !== 'ai_edge' && !n.id.startsWith('__'))
                    .map(n => n.path)
                ).size;
                const mcpSnippet =
                  lang === 'zh'
                    ? `请使用灵果 MCP 工具 lingo_push_prototype 热更新项目 ${deployReceipt.name}（projectId: ${deployReceipt.id}），保持永久链接 ${deployReceipt.shareUrl} 不变，并在 commitTitle 与 changelog 中简要说明本次改动。`
                    : `Use Lingo MCP tool lingo_push_prototype to hot-update project "${deployReceipt.name}" (projectId: ${deployReceipt.id}), keeping ${deployReceipt.shareUrl} unchanged, with a concise commitTitle and changelog.`;
                return (
                  <div className="lg-card lg-receipt-card">
                    <div className="lg-receipt-head">
                      <span className="lg-receipt-badge">
                        <Icon name="check" size={14} />
                        <span>{t.receiptSuccessBadge}</span>
                      </span>
                      <div className="lg-receipt-meta-badges">
                        <span className="lg-pj-head-pill">v{deployReceipt.currentVersion}</span>
                        {latestVer?.shortSha && (
                          <code className="lg-pj-sha-pill">{latestVer.shortSha}</code>
                        )}
                      </div>
                    </div>

                    <h2 className="lg-receipt-title">{deployReceipt.name}</h2>

                    <div className="lg-receipt-stats">
                      <span>
                        {receiptPages} {t.flowPages}
                      </span>
                      <span>·</span>
                      <span>
                        {latestVer?.fileCount ?? 0} {t.gitFilesUnit}
                      </span>
                      {latestVer && (
                        <>
                          <span>·</span>
                          <span>{formatFileSize(latestVer.sizeBytes)}</span>
                        </>
                      )}
                    </div>

                    <div className="lg-url-bar">
                      <span className="lg-url-text" title={deployReceipt.shareUrl}>
                        {deployReceipt.shareUrl}
                      </span>
                      <div className="lg-url-actions">
                        <button
                          type="button"
                          className="lg-btn-primary"
                          onClick={async () => {
                            await copyTextToClipboard(deployReceipt.shareUrl);
                            setCopied(true);
                            showToast(t.copied);
                            setTimeout(() => setCopied(false), 1800);
                          }}
                        >
                          <span className="lg-with-icon">
                            <Icon name={copied ? 'check' : 'copy'} size={13} />
                            {copied ? t.copied : t.copyLink}
                          </span>
                        </button>
                      </div>
                    </div>

                    <div className="lg-receipt-actions">
                      <button
                        type="button"
                        className="lg-pj-btn-primary"
                        onClick={() => {
                          void switchProject(deployReceipt.id, {
                            targetTab: 'canvas',
                            targetMode: 'panorama'
                          });
                        }}
                      >
                        <Icon name="external" size={14} />
                        <span>{t.receiptOpenCanvas}</span>
                      </button>
                      <button
                        type="button"
                        className="lg-pj-btn-outline"
                        onClick={() => {
                          void switchProject(deployReceipt.id, {
                            targetTab: 'projects',
                            targetSubTab: 'overview'
                          });
                        }}
                      >
                        <Icon name="folderKanban" size={14} />
                        <span>{t.receiptManageProject}</span>
                      </button>
                      <button
                        type="button"
                        className="lg-btn-ghost"
                        onClick={() => {
                          setDeployReceipt(null);
                          setDeployFile(null);
                          setDeployProjectName('');
                          setDeployCommitTitle('');
                          setDeployChangelog('');
                        }}
                      >
                        <Icon name="plus" size={13} />
                        <span>{t.receiptPublishAnother}</span>
                      </button>
                    </div>

                    <div className="lg-receipt-mcp">
                      <button
                        type="button"
                        className="lg-receipt-mcp-toggle"
                        aria-expanded={deployReceiptMcpOpen}
                        onClick={() => setDeployReceiptMcpOpen(v => !v)}
                      >
                        <span className="lg-with-icon">
                          <Icon name="plug" size={13} />
                          <span>{t.receiptMcpHintTitle}</span>
                        </span>
                        <Icon
                          name={deployReceiptMcpOpen ? 'chevronDown' : 'chevronRight'}
                          size={13}
                        />
                      </button>
                      {deployReceiptMcpOpen && (
                        <div className="lg-receipt-mcp-body">
                          <p>{mcpSnippet}</p>
                          <button
                            type="button"
                            className="lg-btn-ghost lg-btn-xs"
                            onClick={async () => {
                              await copyTextToClipboard(mcpSnippet);
                              showToast(t.copied);
                            }}
                          >
                            <Icon name="copy" size={12} />
                            <span>{t.receiptMcpHintCopy}</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()
            ) : (
              <>
                <h1 className="lg-hero-title">{t.heroTitle}</h1>
                <p className="lg-hero-sub">{t.heroSub}</p>

                <form className="lg-card lg-deploy-form-card" onSubmit={handleDeploySubmit}>
                  {!deployFile ? (
                    <div
                      className={`lg-dropzone ${dragging ? 'dragging' : ''}`}
                      onDragOver={e => {
                        e.preventDefault();
                        setDragging(true);
                      }}
                      onDragLeave={() => setDragging(false)}
                      onDrop={e => {
                        e.preventDefault();
                        setDragging(false);
                        const f = e.dataTransfer.files?.[0];
                        if (f) handlePickDeployFile(f);
                      }}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <div className="lg-drop-icon">
                        <Icon name="uploadCloud" size={22} />
                      </div>
                      <div className="lg-drop-title">{uploading ? t.uploading : t.dropTitle}</div>
                      <div className="lg-drop-hint">{t.dropHint}</div>
                    </div>
                  ) : (
                    <div className="lg-deploy-file-pill">
                      <div className="lg-deploy-file-main">
                        <div className="lg-deploy-file-icon">
                          <Icon name="file" size={18} />
                        </div>
                        <div className="lg-deploy-file-info">
                          <strong title={deployFile.name}>{deployFile.name}</strong>
                          <span>
                            {formatFileSize(deployFile.size)} · {t.deploySelectedFileReady}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="lg-btn-ghost lg-btn-xs"
                        disabled={uploading}
                        onClick={() => setDeployFile(null)}
                      >
                        {t.deployRemoveFile}
                      </button>
                    </div>
                  )}

                  <div className="lg-deploy-fields">
                    <div className="lg-deploy-field-row">
                      <div className="lg-deploy-field">
                        <label className="lg-settings-label" htmlFor="lg-deploy-name">
                          {t.deployProjectNameLabel}
                        </label>
                        <input
                          id="lg-deploy-name"
                          type="text"
                          className="lg-settings-input"
                          maxLength={80}
                          placeholder={t.deployProjectNamePlaceholder}
                          disabled={uploading}
                          value={deployProjectName}
                          onChange={e => setDeployProjectName(e.target.value)}
                        />
                      </div>
                      <div className="lg-deploy-field">
                        <label className="lg-settings-label" htmlFor="lg-deploy-commit">
                          {t.commitTitleLabel}
                        </label>
                        <input
                          id="lg-deploy-commit"
                          type="text"
                          className="lg-settings-input"
                          maxLength={72}
                          placeholder={t.commitTitlePlaceholderInitial}
                          disabled={uploading}
                          value={deployCommitTitle}
                          onChange={e => setDeployCommitTitle(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="lg-deploy-field">
                      <label className="lg-settings-label" htmlFor="lg-deploy-changelog">
                        {t.changelogLabel}
                      </label>
                      <textarea
                        id="lg-deploy-changelog"
                        className="lg-settings-textarea"
                        maxLength={500}
                        rows={2}
                        placeholder={t.changelogPlaceholder}
                        disabled={uploading}
                        value={deployChangelog}
                        onChange={e => setDeployChangelog(e.target.value)}
                      />
                    </div>
                  </div>

                  <button
                    type="submit"
                    className={`lg-deploy-submit-btn ${deployFile ? 'is-ready' : ''}`}
                    disabled={!deployFile || uploading}
                  >
                    <Icon name="upload" size={14} />
                    <span>{uploading ? t.uploading : t.deploySubmitBtn}</span>
                  </button>

                  <div style={{ textAlign: 'center' }}>
                    <button
                      type="button"
                      className="lg-sample-link"
                      disabled={uploading}
                      onClick={() => void handleTrySample()}
                    >
                      {t.trySample}
                    </button>
                  </div>
                </form>
              </>
            )}
          </div>
        )}

        {/* ==================== 3. CANVAS VIEW (DOCKED 3-COLUMN STAGE) ==================== */}
        {!mcpGuideOpen && navTab === 'canvas' && !activeProject && renderNoProjectState()}
        {(isCanvasTabVisible || keepLiveIframeMounted) && activeProject && (
          <div
            className="lg-canvas-wrap"
            style={isCanvasTabVisible ? undefined : HIDDEN_LIVE_LAYER_STYLE}
            aria-hidden={!isCanvasTabVisible || undefined}
          >
            {isCanvasTabVisible && (
            <div className="lg-canvas-head">
              <div className="lg-subtoolbar">
                <button
                  type="button"
                  className={`lg-sub-btn lg-rail-mobile-trigger ${mobileRailOpen ? 'active' : ''}`}
                  aria-label={t.canvasRailToggleAria}
                  aria-expanded={mobileRailOpen}
                  onClick={() => setMobileRailOpen(v => !v)}
                >
                  <Icon name="sidebar" size={14} />
                </button>
                <button
                  type="button"
                  className={`lg-sub-btn ${canvasMode === 'panorama' ? 'active' : ''}`}
                  aria-pressed={canvasMode === 'panorama'}
                  onClick={() => {
                    setFocusRequest(null);
                    setCanvasMode('panorama');
                  }}
                >
                  {t.modePanorama}
                </button>
                <button
                  type="button"
                  className={`lg-sub-btn ${canvasMode === 'live' ? 'active' : ''}`}
                  aria-pressed={canvasMode === 'live'}
                  onClick={() => {
                    setFocusRequest(null);
                    setCanvasMode('live');
                  }}
                >
                  {t.modeLive}
                </button>

                {canvasMode === 'live' && (
                  <>
                    <span className="lg-toolbar-divider" aria-hidden="true" />
                    <button
                      type="button"
                      className={`lg-sub-btn lg-vp-toggle ${viewportMode === 'desktop' ? 'active' : ''}`}
                      aria-pressed={viewportMode === 'desktop'}
                      onClick={() => setViewportMode('desktop')}
                    >
                      <span className="lg-with-icon">
                        <Icon name="monitor" size={13} />
                        {t.vpDesktop}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`lg-sub-btn lg-vp-toggle ${viewportMode === 'mobile' ? 'active' : ''}`}
                      aria-pressed={viewportMode === 'mobile'}
                      onClick={() => setViewportMode('mobile')}
                    >
                      <span className="lg-with-icon">
                        <Icon name="phone" size={13} />
                        {t.vpMobile}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`lg-sub-btn ${pinMode ? 'pin-on' : ''}`}
                      aria-pressed={pinMode}
                      disabled={isPreviewingHistorical}
                      title={isPreviewingHistorical ? t.gitHistoricalPinDisabled : undefined}
                      onClick={toggleIframePinMode}
                    >
                      <span className="lg-with-icon">
                        <Icon name="pin" size={13} />
                        {pinMode ? t.pinModeActive : t.pinModeBtn}
                      </span>
                    </button>

                    {livePageOptions.length > 1 && (
                      <select
                        className="lg-page-select"
                        aria-label={t.pageSwitcherLabel}
                        value={visiblePagePath}
                        onChange={e => jumpToLivePage(e.target.value, false, null, { targetVersion: 'current' })}
                      >
                        {!livePageOptions.some(p => p.path === visiblePagePath) && (
                          <option value={visiblePagePath}>{visiblePagePath}</option>
                        )}
                        {liveGroupedPageOptions
                          ? liveGroupedPageOptions.map(group => (
                              <optgroup key={group.id} label={group.label}>
                                {group.pages.map(page => (
                                  <option key={page.path} value={page.path}>
                                    {page.title}
                                  </option>
                                ))}
                              </optgroup>
                            ))
                          : livePageOptions.map(page => (
                              <option key={page.path} value={page.path}>
                                {page.title}
                              </option>
                            ))}
                      </select>
                    )}
                  </>
                )}
              </div>

              <div className="lg-canvas-summary">
                {canvasMode === 'panorama' && (
                  <>
                    <span>
                      {canvasMetrics.reqCount > 0 ? `${canvasMetrics.reqCount} ${t.flowReqs} · ` : ''}
                      {canvasMetrics.pageCount} {t.flowPages} · {canvasMetrics.edgeCount} {t.flowLinks}
                    </span>
                    <span className="lg-summary-sep" aria-hidden="true" />
                  </>
                )}
                <button
                  type="button"
                  className="lg-canvas-head-chip"
                  onClick={handleCopyShareUrl}
                >
                  <Icon name={copied ? 'check' : 'copy'} size={12} />
                  <span>{copied ? t.copied : t.copyLink}</span>
                </button>
                {canvasMode === 'panorama' ? (
                  <button
                    type="button"
                    className="lg-canvas-head-chip is-emerald"
                    onClick={() => {
                      setReviewsPage('all');
                      setReviewsStatus('all');
                      setReviewsUnreadOnly(activeProject.unreadPins > 0);
                      setNavTab('reviews');
                    }}
                  >
                    {openPinCount} {t.inboxPending}
                    {activeProject.unreadPins > 0 && ` · ${activeProject.unreadPins} ${t.inboxUnread}`}
                  </button>
                ) : !isPreviewingHistorical ? (
                  <button
                    type="button"
                    className={`lg-canvas-head-chip ${pageNotesOpen ? 'is-emerald' : ''}`}
                    aria-expanded={pageNotesOpen}
                    onClick={() => {
                      closePopovers();
                      setPageNotesOpen(v => !v);
                    }}
                  >
                    <Icon name="inbox" size={12} />
                    <span>
                      {t.pageNotes}
                      {pagePins.length > 0 ? ` (${pagePins.length})` : ''}
                    </span>
                  </button>
                ) : null}
              </div>
            </div>
            )}

            <div className="lg-canvas-body">
              {isCanvasTabVisible && (
              <CanvasSidebar
                project={activeProject}
                projects={projects}
                requirements={
                  canvasMode === 'live' && isPreviewingHistorical
                    ? liveRequirements
                    : activeRequirements
                }
                displayNodes={
                  canvasMode === 'live' && isPreviewingHistorical
                    ? historicalMatch?.panorama.nodes ?? []
                    : undefined
                }
                displayEntryFile={
                  canvasMode === 'live' && isPreviewingHistorical
                    ? historicalMatch?.entryFile
                    : undefined
                }
                isHistoricalPreview={canvasMode === 'live' && isPreviewingHistorical}
                canvasMode={canvasMode}
                visiblePagePath={visiblePagePath}
                selectedRequirementId={selectedRequirementId}
                railTab={activeCanvasRailTab}
                previewVersion={previewVersion}
                copied={copied}
                uploading={uploading}
                mobileOpen={mobileRailOpen}
                lang={lang}
                getPagePrefetchUrl={pagePath => {
                  if (
                    !activeProject ||
                    activeProject.passcodeEnabled ||
                    siteMetaStatus !== 'ready'
                  ) {
                    return null;
                  }
                  return buildIframeSrc(
                    activeProject.slug,
                    effectiveLiveVersion,
                    pagePath,
                    null,
                    false,
                    isPreviewingHistorical
                  );
                }}
                onChangeRailTab={tab => {
                  if (canvasMode === 'panorama') {
                    setRailTabPanorama(tab);
                  } else {
                    setRailTabLive(tab);
                  }
                }}
                onCloseMobile={() => setMobileRailOpen(false)}
                onCopyShareUrl={handleCopyShareUrl}
                onOpenSettings={() => {
                  setProjectSubTab('settings');
                  setNavTab('projects');
                }}
                onSelectPanorama={() => {
                  setFocusRequest(null);
                  setCanvasMode('panorama');
                }}
                onSelectRequirement={reqId => {
                  setSelectedRequirementId(reqId);
                  focusSeqRef.current += 1;
                  setFocusRequest({
                    projectKey: `${activeProject.id}:v${activeProject.currentVersion}`,
                    requirementId: reqId,
                    seq: focusSeqRef.current
                  });
                }}
                onSelectPage={pagePath =>
                  jumpToLivePage(pagePath, false, null, {
                    targetVersion: canvasMode === 'live' && isPreviewingHistorical ? 'current' : 'head'
                  })
                }
                onSwitchProject={projectId => void switchProject(projectId)}
                onViewAllProjects={() => setNavTab('projects')}
                onOpenHotUpdate={openHotUpdateModal}
                onPreviewVersion={handlePreviewHistoricalVersion}
                onReturnToHead={handleReturnToHead}
                onRequestRollback={ver => {
                  closePopovers();
                  setConfirmDialog({ kind: 'rollback', version: ver });
                }}
                onVersionMetaUpdated={handleVersionMetaUpdated}
                onToast={showToast}
              />
              )}

              <div className="lg-canvas-stage" style={{ position: 'relative' }}>
                {isPanoramaView && (
                  <div className="lg-pano-board">
                    <Suspense fallback={<WorkspaceSuspenseFallback />}>
                      <PanoramaGraph
                        projectKey={`${activeProject.id}:v${activeProject.currentVersion}`}
                        layoutKey={`${activeProject.id}:v${activeProject.currentVersion}`}
                        nodes={activeProject.panorama.nodes}
                        edges={activeProject.panorama.edges}
                        entryFile={activeProject.entryFile}
                        pins={activeProject.pins}
                        lang={lang}
                        requirements={activeRequirements}
                        selectedRequirementId={selectedRequirementId}
                        focusRequest={focusRequest}
                        initialCardOffsets={activeProject.panorama.cardOffsets}
                        initialViewport={activeProject.panorama.viewport}
                        onConsumeFocusRequest={seq =>
                          setFocusRequest(prev => (prev && prev.seq === seq ? null : prev))
                        }
                        registerFlushViewport={handleRegisterFlushViewport}
                        onSaveCardOffsets={offsets =>
                          void handleSavePanoramaLayout(
                            offsets,
                            activeProject.id,
                            activeProject.currentVersion
                          )
                        }
                        onSaveViewport={viewport =>
                          void handleSavePanoramaViewport(
                            viewport,
                            activeProject.id,
                            activeProject.currentVersion
                          )
                        }
                        onSelectRequirement={reqId => {
                          setSelectedRequirementId(reqId);
                          if (reqId === null) setFocusRequest(null);
                        }}
                        onOpenPage={pagePath => jumpToLivePage(pagePath, false)}
                        onOpenPagePins={pagePath => {
                          setReviewsPage(pagePath);
                          setReviewsStatus('all');
                          setReviewsUnreadOnly(false);
                          setNavTab('reviews');
                        }}
                      />
                    </Suspense>
                  </div>
                )}

                {keepLiveIframeMounted && (
                  <div
                    className="lg-live-stage-col"
                    style={isCanvasLiveView ? undefined : HIDDEN_LIVE_LAYER_STYLE}
                    aria-hidden={!isCanvasLiveView || undefined}
                  >
                    {isCanvasLiveView && isPreviewingHistorical && previewVersion !== null && (
                      <div className="lg-hist-banner" role="status">
                        <div className="lg-hist-banner-text">
                          <Icon name="history" size={14} />
                          <span>
                            {t.gitHistoricalBannerPrefix} <strong>v{previewVersion}</strong>（
                            {t.gitHistoricalBannerCurrent} v{activeProject.currentVersion}）
                          </span>
                        </div>
                        <div className="lg-hist-banner-actions">
                          <button
                            type="button"
                            className="lg-hist-btn"
                            onClick={handleReturnToHead}
                          >
                            {t.gitReturnHeadBtn} v{activeProject.currentVersion}
                          </button>
                          <button
                            type="button"
                            className="lg-hist-btn is-primary"
                            onClick={() =>
                              setConfirmDialog({ kind: 'rollback', version: previewVersion })
                            }
                          >
                            {t.rollbackBtn}
                          </button>
                        </div>
                      </div>
                    )}

                    <div className={`lg-live-wrap ${viewportMode === 'mobile' ? 'is-mobile' : ''}`}>
                      <div
                        className={`lg-iframe-stage ${viewportMode === 'mobile' ? 'mobile' : ''} ${
                          isCanvasLiveView && pageNotesOpen ? 'with-notes' : ''
                        }`}
                      >
                        {activeProject.passcodeEnabled || siteMetaStatus === 'ready' ? (
                          <iframe
                            key={`${activeProject.id}:${effectiveLiveVersion}:${activeProject.passcodeEnabled ? 1 : 0}:${useIsolatedPreview ? 1 : 0}:${iframeNavSeq}`}
                            ref={iframeRef}
                            title={activeProject.name}
                            tabIndex={isCanvasLiveView ? 0 : -1}
                            aria-hidden={!isCanvasLiveView || undefined}
                            src={buildIframeSrc(
                              activeProject.slug,
                              effectiveLiveVersion,
                              iframeTargetRoute,
                              isPreviewingHistorical ? null : locatePinId,
                              activeProject.passcodeEnabled,
                              isPreviewingHistorical
                            )}
                          />
                        ) : siteMetaStatus === 'error' ? (
                          <div
                            role="alert"
                            style={{
                              width: '100%',
                              height: '100%',
                              display: 'flex',
                              flexDirection: 'column',
                              alignItems: 'center',
                              justifyContent: 'center',
                              gap: 12,
                              background: '#FFFFFF',
                              color: '#475569',
                              fontSize: 13
                            }}
                          >
                            <span>
                              {lang === 'zh'
                                ? '预览配置加载失败，请重试以恢复交互与批注桥接'
                                : 'Failed to load preview settings. Retry to restore live preview.'}
                            </span>
                            <button
                              type="button"
                              className="lg-btn-pill"
                              onClick={() => setSiteMetaRetrySeq(seq => seq + 1)}
                            >
                              {lang === 'zh' ? '重试加载' : 'Retry'}
                            </button>
                          </div>
                        ) : (
                          <div
                            aria-busy="true"
                            aria-label={activeProject.name}
                            style={{ width: '100%', height: '100%', background: '#FFFFFF' }}
                          />
                        )}
                      </div>

                      {isCanvasLiveView && pageNotesOpen && !isPreviewingHistorical && (
                        <>
                          <div
                            className="lg-sheet-backdrop"
                            aria-hidden="true"
                            onClick={() => setPageNotesOpen(false)}
                          />
                          <aside
                            className="lg-side-drawer"
                            aria-label={t.pageNotes}
                            onClick={e => e.stopPropagation()}
                          >
                            <div className="lg-side-drawer-head">
                              <strong>
                                {t.pageNotes} · {pageTitle}
                              </strong>
                              <button
                                type="button"
                                className="lg-icon-btn"
                                aria-label={t.closeBtn}
                                onClick={() => setPageNotesOpen(false)}
                              >
                                <Icon name="close" />
                              </button>
                            </div>

                            {pagePins.length === 0 ? (
                              <p className="lg-side-drawer-empty">{t.pageNotesEmpty}</p>
                            ) : (
                              <div className="lg-side-drawer-list">
                                {pagePins.map(pin => {
                                  const prompt = lang === 'zh' ? pin.aiPromptZh : pin.aiPromptEn;
                                  const reason = lang === 'zh' ? pin.aiReasonZh : pin.aiReasonEn;
                                  return (
                                    <div className="lg-page-note" key={pin.id}>
                                      <div className="lg-page-note-top">
                                        <strong>#{pin.pinIndex}</strong>
                                        <div className="lg-status-pills">
                                          {(['open', 'resolved', 'synced'] as const).map(st => (
                                            <button
                                              key={st}
                                              type="button"
                                              className={`lg-status-pill ${pin.status === st ? 'active' : ''}`}
                                              onClick={() => setPinStatus(pin.id, st)}
                                            >
                                              {st === 'open'
                                                ? t.pinStatusOpen
                                                : st === 'resolved'
                                                  ? t.pinStatusResolved
                                                  : t.pinStatusSynced}
                                            </button>
                                          ))}
                                        </div>
                                      </div>
                                      <p>{pin.content}</p>
                                      {(pin.anchorText || pin.anchorSelector) && (
                                        <button
                                          type="button"
                                          className="lg-anchor-chip"
                                          onClick={() => jumpToLivePage(pin.pagePath, true, pin)}
                                        >
                                          <Icon name="pin" size={11} />
                                          <span>{pin.anchorText || pin.anchorSelector}</span>
                                        </button>
                                      )}
                                      <div className="lg-page-note-ai">
                                        <span className={`lg-verdict ${pin.aiVerdict || 'pending'}`}>
                                          {pin.aiVerdict ? verdictLabel(pin.aiVerdict) : t.inboxAiPending}
                                        </span>
                                        {reason && <span>{reason}</span>}
                                      </div>
                                      {prompt && (
                                        <button
                                          type="button"
                                          className="lg-btn-primary lg-btn-xs"
                                          onClick={() => copyPinPrompt(prompt)}
                                        >
                                          <span className="lg-with-icon">
                                            <Icon name="copy" size={12} />
                                            {t.copyPrompt}
                                          </span>
                                        </button>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </aside>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ==================== 4. REVIEWS WORKSPACE (FULL-WIDTH MASTER-DETAIL) ==================== */}
        {!mcpGuideOpen && navTab === 'reviews' && !activeProject && renderNoProjectState()}
        {!mcpGuideOpen && navTab === 'reviews' && activeProject && (
          <Suspense fallback={<WorkspaceSuspenseFallback />}>
            <ReviewsWorkspace
              key={activeProject.id}
              pins={activeProject.pins}
              filteredPins={filteredReviewPins}
              openPinCount={openPinCount}
              unreadPins={activeProject.unreadPins}
              reviewsStatus={reviewsStatus}
              reviewsPage={reviewsPage}
              reviewsUnreadOnly={reviewsUnreadOnly}
              pageOptions={pageOptions}
              lang={lang}
              onChangeStatusFilter={setReviewsStatus}
              onChangePageFilter={setReviewsPage}
              onChangeUnreadOnly={setReviewsUnreadOnly}
              onClearFilters={() => {
                setReviewsStatus('all');
                setReviewsPage('all');
                setReviewsUnreadOnly(false);
              }}
              onMarkAllRead={markAllRead}
              onSetPinStatus={setPinStatus}
              onLocatePin={pin => jumpToLivePage(pin.pagePath, true, pin)}
              onCopyPrompt={copyPinPrompt}
              onReanalyzePin={reanalyzePin}
              verdictLabel={verdictLabel}
            />
          </Suspense>
        )}

        {/* ==================== 5. PRD SPECIFICATION WORKSPACE (FULL-WIDTH TWO-PANE) ==================== */}
        {!mcpGuideOpen && navTab === 'prd' && !activeProject && renderNoProjectState()}
        {!mcpGuideOpen && navTab === 'prd' && activeProject && (
          <Suspense fallback={<WorkspaceSuspenseFallback />}>
            <PrdWorkspace
              key={activeProject.id}
              projectName={activeProject.name}
              basedOnVersion={activeProject.prd.basedOnVersion}
              rules={activeProject.prd.rules}
              markdownZh={activeProject.prd.markdownZh}
              markdownEn={activeProject.prd.markdownEn}
              skillName={activeProject.prd.skillName}
              skillVersion={activeProject.prd.skillVersion}
              generatedBy={activeProject.prd.generatedBy}
              pageOptions={pageOptions}
              lang={lang}
              editingRuleId={editingRuleProjectId === activeProject.id ? editingRuleId : null}
              ruleDraftTitle={ruleDraftTitle}
              ruleDraftDesc={ruleDraftDesc}
              prdSaving={prdSaving}
              onChangeDraftTitle={val => {
                if (!prdSavingRef.current) setRuleDraftTitle(val);
              }}
              onChangeDraftDesc={val => {
                if (!prdSavingRef.current) setRuleDraftDesc(val);
              }}
              onStartEditRule={startEditRule}
              onStartAddRule={startAddRule}
              onCancelEdit={cancelRuleEdit}
              onSaveRuleEdit={saveRuleEdit}
              onSaveMarkdown={persistPrdMarkdown}
              onRequestDeleteRule={ruleId => {
                closePopovers();
                setConfirmDialog({ kind: 'delete-rule', ruleId });
              }}
              onRequestRegenerate={() => {
                closePopovers();
                setConfirmDialog({ kind: 'regenerate' });
              }}
              onExportMd={exportPrdMarkdown}
              onJumpSourcePage={pagePath => jumpToLivePage(pagePath)}
            />
          </Suspense>
        )}
      </main>

      {/* ==================== Bottom Floating ⌘J Multi-Turn AI Review Spotlight ==================== */}
      {!mcpGuideOpen && activeProject && navTab !== 'deploy' && navTab !== 'projects' && (
        <Suspense fallback={null}>
          <ReviewSpotlight
            key={activeProject.id}
            projectId={activeProject.id}
            projectName={activeProject.name}
            lang={lang}
            pagePath={visiblePagePath}
            scope={navTab === 'canvas' && canvasMode === 'live' ? 'page' : 'project'}
            focusSeq={spotlightFocusSeq}
            onOpenPage={targetPath => {
              const alreadyOnTargetLivePage =
                navTab === 'canvas' &&
                canvasMode === 'live' &&
                targetPath === visiblePagePath;
              if (targetPath && !alreadyOnTargetLivePage) {
                jumpToLivePage(targetPath);
              } else {
                showToast(lang === 'zh' ? '已在当前页面' : 'Already on this page');
              }
            }}
            onOpenRule={code => {
              setNavTab('prd');
              showToast(
                lang === 'zh'
                  ? `已切换至 PRD 文档（规则 ${code}）`
                  : `Opened PRD spec (Rule ${code})`
              );
            }}
            onToast={showToast}
          />
        </Suspense>
      )}

      {/* ==================== Change Account Password Modal ==================== */}
      {showSetPwdModal && (
        <div className="lg-modal-layer" role="presentation">
          <div className="lg-modal-backdrop" onClick={closeSetPwdModal} />
          <form
            className="lg-modal"
            role="dialog"
            aria-modal="true"
            aria-label={user?.hasPassword === false ? t.setPwdModalTitleFirst : t.setPwdModalTitle}
            onSubmit={handleSetPasswordSubmit}
          >
            <div className="lg-modal-head">
              <strong>
                {user?.hasPassword === false ? t.setPwdModalTitleFirst : t.setPwdModalTitle}
              </strong>
              <button
                type="button"
                className="lg-icon-btn"
                aria-label={t.closeBtn}
                disabled={pwdModalBusy}
                onClick={closeSetPwdModal}
              >
                <Icon name="close" />
              </button>
            </div>
            <div className="lg-modal-body">
              <p>{user?.hasPassword === false ? t.setPwdModalDescFirst : t.setPwdModalDesc}</p>
              {user?.hasPassword !== false && (
                <input
                  className="lg-settings-input"
                  type="password"
                  autoComplete="current-password"
                  placeholder={t.currentPwdPlaceholder}
                  disabled={pwdModalBusy}
                  value={currentPwdInput}
                  onChange={e => setCurrentPwdInput(e.target.value)}
                  autoFocus
                />
              )}
              <input
                className="lg-settings-input"
                type="password"
                autoComplete="new-password"
                placeholder={t.setPwdInputPlaceholder}
                disabled={pwdModalBusy}
                value={newPwdInput}
                onChange={e => setNewPwdInput(e.target.value)}
                autoFocus={user?.hasPassword === false}
              />
              <input
                className="lg-settings-input"
                type="password"
                autoComplete="new-password"
                placeholder={t.setPwdConfirmPlaceholder}
                disabled={pwdModalBusy}
                value={confirmPwdInput}
                onChange={e => setConfirmPwdInput(e.target.value)}
                style={{ marginBottom: 0 }}
              />
              {pwdModalErr && (
                <div className="lg-login-err" role="alert" style={{ fontSize: 12, textAlign: 'left' }}>
                  {pwdModalErr}
                </div>
              )}
            </div>
            <div className="lg-modal-actions">
              <button
                type="button"
                className="lg-btn-ghost"
                disabled={pwdModalBusy}
                onClick={closeSetPwdModal}
              >
                {t.cancelBtn}
              </button>
              <button type="submit" className="lg-btn-primary" disabled={pwdModalBusy}>
                {t.saveBtn}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ==================== MCP Connect & Token Management Modal ==================== */}
      {showMcpModal && user && (
        <Suspense fallback={null}>
          <McpConnectModal
            lang={lang}
            onClose={() => setShowMcpModal(false)}
            onToast={showToast}
            onOpenGuide={openMcpGuide}
          />
        </Suspense>
      )}

      {/* ==================== Share-Link Source Pull Auth Modal ==================== */}
      {showSourcePullModal && activeProject && (
        <Suspense fallback={null}>
          <SourcePullModal
            project={activeProject}
            lang={lang}
            appOrigin={siteMeta.appOrigin}
            onClose={() => setShowSourcePullModal(false)}
            onToast={showToast}
            onUpdated={handleSourcePullProjectUpdated}
          />
        </Suspense>
      )}

      {/* ==================== QR Code Modal ==================== */}
      {showQrModal && activeProject && (
        <div className="lg-modal-layer" role="presentation">
          <div className="lg-modal-backdrop" onClick={() => setShowQrModal(false)} />
          <div className="lg-modal" role="dialog" aria-modal="true" aria-label={t.qrBtn}>
            <div className="lg-modal-head">
              <strong>{t.qrBtn}</strong>
              <button
                type="button"
                className="lg-icon-btn"
                aria-label={t.closeBtn}
                onClick={() => setShowQrModal(false)}
              >
                <Icon name="close" />
              </button>
            </div>
            <div className="lg-modal-body lg-qr-modal-body">
              <ScannableQrSvg value={activeProject.shareUrl} size={168} />
              <div className="lg-modal-url">{activeProject.shareUrl}</div>
              <button type="button" className="lg-btn-primary" onClick={handleCopyShareUrl}>
                {copied ? t.copied : t.copyLink}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================== Hot-Update New Version Modal ==================== */}
      {showHotUpdateModal && activeProject && (
        <div className="lg-modal-layer" role="presentation">
          <div className="lg-modal-backdrop" onClick={closeHotUpdateModal} />
          <form
            className="lg-modal lg-hotupdate-modal"
            role="dialog"
            aria-modal="true"
            aria-label={t.hotUpdateModalTitle}
            onSubmit={handleHotUpdateSubmit}
          >
            <div className="lg-modal-head">
              <strong className="lg-with-icon">
                <Icon name="gitCommit" size={16} />
                <span>
                  {t.hotUpdateModalTitle} (v{nextVersionNum})
                </span>
              </strong>
              <button
                type="button"
                className="lg-icon-btn"
                aria-label={t.closeBtn}
                disabled={uploading}
                onClick={closeHotUpdateModal}
              >
                <Icon name="close" />
              </button>
            </div>
            <div className="lg-modal-body">
              <p className="lg-hotupdate-note">{t.hotUpdateKeepUrlNote}</p>

              {!hotUpdateFile ? (
                <div
                  className={`lg-dropzone lg-dropzone-compact ${hotUpdateDragging ? 'dragging' : ''}`}
                  onDragOver={e => {
                    e.preventDefault();
                    setHotUpdateDragging(true);
                  }}
                  onDragLeave={() => setHotUpdateDragging(false)}
                  onDrop={e => {
                    e.preventDefault();
                    setHotUpdateDragging(false);
                    const f = e.dataTransfer.files?.[0];
                    if (f) setHotUpdateFile(f);
                  }}
                  onClick={() => hotUpdateInputRef.current?.click()}
                >
                  <div className="lg-drop-icon lg-drop-icon-sm">
                    <Icon name="uploadCloud" size={18} />
                  </div>
                  <div className="lg-drop-title">{t.hotUpdatePickFile}</div>
                </div>
              ) : (
                <div className="lg-deploy-file-pill">
                  <div className="lg-deploy-file-main">
                    <div className="lg-deploy-file-icon">
                      <Icon name="file" size={16} />
                    </div>
                    <div className="lg-deploy-file-info">
                      <strong title={hotUpdateFile.name}>{hotUpdateFile.name}</strong>
                      <span>{formatFileSize(hotUpdateFile.size)}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="lg-btn-ghost lg-btn-xs"
                    disabled={uploading}
                    onClick={() => setHotUpdateFile(null)}
                  >
                    {t.deployRemoveFile}
                  </button>
                </div>
              )}

              <div>
                <label className="lg-settings-label" htmlFor="lg-hu-title">
                  {t.commitTitleLabel}
                </label>
                <input
                  id="lg-hu-title"
                  className="lg-settings-input"
                  maxLength={72}
                  placeholder={t.commitTitlePlaceholderUpdate}
                  disabled={uploading}
                  value={hotUpdateCommitTitle}
                  onChange={e => setHotUpdateCommitTitle(e.target.value)}
                />
              </div>

              <div>
                <label className="lg-settings-label" htmlFor="lg-hu-changelog">
                  {t.changelogLabel}
                </label>
                <textarea
                  id="lg-hu-changelog"
                  className="lg-settings-textarea"
                  maxLength={500}
                  rows={3}
                  placeholder={t.changelogPlaceholder}
                  disabled={uploading}
                  value={hotUpdateChangelog}
                  onChange={e => setHotUpdateChangelog(e.target.value)}
                />
              </div>
            </div>
            <div className="lg-modal-actions">
              <button
                type="button"
                className="lg-btn-ghost"
                disabled={uploading}
                onClick={closeHotUpdateModal}
              >
                {t.cancelBtn}
              </button>
              <button
                type="submit"
                className="lg-btn-primary"
                disabled={!hotUpdateFile || uploading}
              >
                {uploading ? t.uploading : t.hotUpdateSubmitBtn}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ==================== Confirmation Modal ==================== */}
      {confirmDialog && activeProject && (
        <div className="lg-modal-layer" role="presentation">
          <div className="lg-modal-backdrop" onClick={() => setConfirmDialog(null)} />
          <div
            className="lg-modal"
            role="dialog"
            aria-modal="true"
            aria-labelledby="lg-confirm-title"
          >
            <div className="lg-modal-head">
              <strong id="lg-confirm-title">
                {confirmDialog.kind === 'delete-project'
                  ? lang === 'zh'
                    ? `永久删除项目「${activeProject.name}」？`
                    : `Delete "${activeProject.name}" permanently?`
                  : confirmDialog.kind === 'delete-rule'
                    ? t.deleteRuleTitle
                    : confirmDialog.kind === 'regenerate'
                      ? t.regenerateTitle
                      : `${t.rollbackTitle} v${confirmDialog.version}`}
              </strong>
              <button
                type="button"
                className="lg-icon-btn"
                aria-label={t.closeBtn}
                onClick={() => setConfirmDialog(null)}
              >
                <Icon name="close" />
              </button>
            </div>
            <div className="lg-modal-body">
              <p>
                {confirmDialog.kind === 'delete-project'
                  ? t.dangerZoneDesc
                  : confirmDialog.kind === 'delete-rule'
                    ? t.deleteRuleBody
                    : confirmDialog.kind === 'regenerate'
                      ? t.regenerateBody
                      : `${t.gitRevertExplain}（v${nextVersionNum}）。${t.rollbackBody}`}
              </p>
              {confirmDialog.kind === 'delete-project' && (
                <input
                  className="lg-settings-input"
                  value={confirmInput}
                  onChange={e => setConfirmInput(e.target.value)}
                  placeholder={t.deleteConfirmName}
                  aria-label={t.deleteConfirmName}
                  autoFocus
                  style={{ marginBottom: 0 }}
                />
              )}
            </div>
            <div className="lg-modal-actions">
              <button
                type="button"
                className="lg-btn-ghost"
                onClick={() => setConfirmDialog(null)}
              >
                {t.cancelBtn}
              </button>
              <button
                type="button"
                className={`lg-btn-primary ${
                  confirmDialog.kind === 'delete-project' || confirmDialog.kind === 'delete-rule'
                    ? 'danger'
                    : ''
                }`}
                disabled={
                  confirmDialog.kind === 'delete-project' &&
                  confirmInput.trim() !== activeProject.name
                }
                onClick={performConfirm}
              >
                {confirmDialog.kind === 'delete-project'
                  ? t.confirmDeleteProject
                  : confirmDialog.kind === 'delete-rule'
                    ? t.confirmDeleteRule
                    : confirmDialog.kind === 'regenerate'
                      ? t.confirmRegenerate
                      : t.confirmRollback}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
