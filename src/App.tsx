import React, { useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  api,
  ApiRequestError,
  isValidEmailAddress,
  PanoramaCardOffsets,
  PanoramaRequirement,
  PanoramaViewport,
  PrdRule,
  ProjectDetail,
  ProjectSummary,
  ProjectTreePayload,
  QuotaInfo,
  resolvePanoramaRequirements,
  resolveSourcePull,
  ReviewPin,
  SiteMeta,
  StagingSummary,
  UserProfile
} from './api';
import { I18N, Lang } from './i18n';
import { Icon, LingoGem } from './Icons';
import { PanoramaGraph } from './PanoramaGraph';
import { ProjectTree } from './ProjectTree';
import { ReviewsWorkspace } from './ReviewsWorkspace';
import { PrdWorkspace } from './PrdWorkspace';
import { ReviewSpotlight } from './ReviewSpotlight';
import { McpConnectModal } from './McpConnectModal';
import { McpSkillPage } from './McpSkillPage';
import { SourcePullModal } from './SourcePullModal';
import { editionInfo, hasCapability, loadCloudExtensions, setEditionInfo } from './edition';

function ProjectTreeTriggerIcon() {
  return (
    <svg
      className="lg-icon lg-tree-trigger-icon"
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4.3l1.7 2H19.5A1.5 1.5 0 0 1 21 8.5v9A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5v-11z" />
      <path d="M8 12h4" />
      <path d="M8 15h7" />
    </svg>
  );
}

function ScannableQrSvg({ value, size = 112 }: { value: string; size?: number }) {
  const qr = useMemo(() => {
    try {
      const created = QRCode.create(value || 'https://lingo.ai', {
        errorCorrectionLevel: 'M'
      });
      return { size: created.modules.size, data: created.modules.data };
    } catch {
      return null;
    }
  }, [value]);

  if (!qr) return null;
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

  const [siteMeta, setSiteMeta] = useState<SiteMeta>(DEFAULT_SITE_META);
  const [siteMetaStatus, setSiteMetaStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [siteMetaRetrySeq, setSiteMetaRetrySeq] = useState<number>(0);

  const [user, setUser] = useState<UserProfile | null>(null);
  const [quota, setQuota] = useState<QuotaInfo | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeProject, setActiveProject] = useState<ProjectDetail | null>(null);
  const activeProjectRef = useRef<ProjectDetail | null>(activeProject);
  activeProjectRef.current = activeProject;

  const [navTab, setNavTab] = useState<'deploy' | 'canvas' | 'reviews' | 'prd'>('deploy');
  const [showNewDeployDropzone, setShowNewDeployDropzone] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Popovers, Project Tree & Modals (progressive disclosure — keeps main canvas calm & minimal)
  const [showProjectTree, setShowProjectTree] = useState(false);
  const [projectTreePinned, setProjectTreePinned] = useState(false);
  const projectTreePinnedRef = useRef(projectTreePinned);
  projectTreePinnedRef.current = projectTreePinned;

  const [showProjectPopover, setShowProjectPopover] = useState(false);
  const [showUserPopover, setShowUserPopover] = useState(false);
  const [showQrModal, setShowQrModal] = useState(false);
  const [showSettingsModal, setShowSettingsModal] = useState(false);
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

  // Panorama Requirement Selection & Tree Cache
  const [selectedRequirementId, setSelectedRequirementId] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<{
    projectKey: string;
    requirementId: string;
    seq: number;
  } | null>(null);
  const focusSeqRef = useRef(0);
  const switchSeqRef = useRef(0);
  const treeCacheRef = useRef<Record<string, ProjectTreePayload>>({});
  const [treeCache, setTreeCache] = useState<Record<string, ProjectTreePayload>>({});
  const [loadingTreeIds, setLoadingTreeIds] = useState<Record<string, boolean>>({});
  const [treeErrors, setTreeErrors] = useState<Record<string, string | null>>({});
  const treeEpochRef = useRef<Map<string, number>>(new Map());
  const treeAbortRef = useRef<Map<string, AbortController>>(new Map());

  // Settings form state
  const [settingsName, setSettingsName] = useState('');
  const [settingsSlug, setSettingsSlug] = useState('');
  const [settingsWatermark, setSettingsWatermark] = useState('');
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const settingsBusyRef = useRef(false);
  const settingsPatchSeqRef = useRef(0);
  const activeSettingsPatchSeqRef = useRef(0);
  const projectMutationSeqRef = useRef<Map<string, number>>(new Map());
  const panoramaLayoutQueueRef = useRef<Map<string, PanoramaLayoutQueueEntry>>(new Map());
  const panoramaLayoutAuthGenRef = useRef(0);
  const panoramaFlushViewportRef = useRef<(() => void) | null>(null);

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

  const closePopovers = (forceCloseTree = false) => {
    setShowProjectPopover(false);
    setShowUserPopover(false);
    if (forceCloseTree || !projectTreePinnedRef.current) {
      setShowProjectTree(false);
      if (forceCloseTree) setProjectTreePinned(false);
    }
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
              updatedAt: updatedProject.updatedAt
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
    closePopovers(true);
    setShowQrModal(false);
    setShowSettingsModal(false);
    setShowSetPwdModal(false);
    setShowMcpModal(false);
    setShowSourcePullModal(false);
    setConfirmDialog(null);
    setPageNotesOpen(false);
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

  function bumpTreeEpoch(projectId: string): number {
    const nextEpoch = (treeEpochRef.current.get(projectId) || 0) + 1;
    treeEpochRef.current.set(projectId, nextEpoch);
    return nextEpoch;
  }

  function isAbortError(err: unknown, signal?: AbortSignal): boolean {
    if (signal?.aborted) return true;
    if (!err || typeof err !== 'object') return false;
    return (err as { name?: string }).name === 'AbortError';
  }

  function invalidateTreeCache(projectId?: string) {
    if (!projectId) {
      const affectedIds = new Set<string>([
        ...treeEpochRef.current.keys(),
        ...treeAbortRef.current.keys(),
        ...Object.keys(treeCacheRef.current)
      ]);
      for (const id of affectedIds) {
        bumpTreeEpoch(id);
      }
      for (const controller of treeAbortRef.current.values()) {
        controller.abort();
      }
      treeAbortRef.current.clear();
      treeCacheRef.current = {};
      setTreeCache({});
      setLoadingTreeIds({});
      setTreeErrors({});
      return;
    }

    bumpTreeEpoch(projectId);
    const inFlight = treeAbortRef.current.get(projectId);
    if (inFlight) {
      treeAbortRef.current.delete(projectId);
      inFlight.abort();
    }
    if (treeCacheRef.current[projectId]) {
      const next = { ...treeCacheRef.current };
      delete next[projectId];
      treeCacheRef.current = next;
      setTreeCache(next);
    }
    setLoadingTreeIds(prev => {
      if (!prev[projectId]) return prev;
      const next = { ...prev };
      delete next[projectId];
      return next;
    });
    setTreeErrors(prev => {
      if (!(projectId in prev)) return prev;
      const next = { ...prev };
      delete next[projectId];
      return next;
    });
  }

  async function loadProjectTree(projectId: string, force = false) {
    if (!projectId) return;
    if (!force && treeCacheRef.current[projectId]) return;
    if (!force && treeAbortRef.current.has(projectId)) return;

    if (force) {
      const prevController = treeAbortRef.current.get(projectId);
      if (prevController) {
        treeAbortRef.current.delete(projectId);
        prevController.abort();
      }
    }

    const myEpoch = bumpTreeEpoch(projectId);
    const controller = new AbortController();
    treeAbortRef.current.set(projectId, controller);

    setLoadingTreeIds(prev => ({ ...prev, [projectId]: true }));
    setTreeErrors(prev => ({ ...prev, [projectId]: null }));
    try {
      const payload = await api.getProjectTree(projectId, controller.signal);
      if (controller.signal.aborted || treeEpochRef.current.get(projectId) !== myEpoch) {
        return;
      }
      treeCacheRef.current = { ...treeCacheRef.current, [projectId]: payload };
      setTreeCache(treeCacheRef.current);
    } catch (err: any) {
      if (isAbortError(err, controller.signal) || treeEpochRef.current.get(projectId) !== myEpoch) {
        return;
      }
      setTreeErrors(prev => ({ ...prev, [projectId]: err?.message || 'Load failed' }));
    } finally {
      if (treeAbortRef.current.get(projectId) === controller) {
        treeAbortRef.current.delete(projectId);
      }
      if (treeEpochRef.current.get(projectId) === myEpoch) {
        setLoadingTreeIds(prev => ({ ...prev, [projectId]: false }));
      }
    }
  }

  useEffect(() => {
    return () => {
      for (const controller of treeAbortRef.current.values()) {
        controller.abort();
      }
      treeAbortRef.current.clear();
    };
  }, []);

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
    passcodeEnabled?: boolean
  ): string {
    const useIsolated = canUseIsolatedPreview(passcodeEnabled);
    const origin = useIsolated ? siteMeta.previewOrigin.replace(/\/$/, '') : window.location.origin;
    const safePrefix = useIsolated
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
    if (useIsolated) {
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
    focusPin?: ReviewPin | string | null
  ) {
    setPinMode(false);
    const focusPinId = typeof focusPin === 'string' ? focusPin : focusPin?.id || null;
    const rawRoute = typeof focusPin === 'object' && focusPin?.routeKey ? focusPin.routeKey : pagePath;
    // Hashed fallback keys (?__lh=...) can't reconstruct original 1KB+ query params; fall back to pagePath
    const targetRoute = rawRoute.includes('?__lh=') ? pagePath : rawRoute;

    const isSameConfirmedRoute =
      navTab === 'canvas' &&
      canvasMode === 'live' &&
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
      // Already confirmed on the exact target route: focus in-place without touching controlled iframe src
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
    invalidateTreeCache();
    setUser(null);
    setQuota(null);
    setProjects([]);
    setActiveProject(null);
    setSelectedRequirementId(null);
    setFocusRequest(null);
    setShowProjectTree(false);
    setProjectTreePinned(false);
    setShowProjectPopover(false);
    setShowUserPopover(false);
    setShowQrModal(false);
    setShowSettingsModal(false);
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

  // Hydrate runtime site metadata (dedicated isolated preview origin) on mount or retry
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const timeoutId = window.setTimeout(() => controller.abort(), 5000);
    setSiteMetaStatus('loading');
    api
      .getSiteMeta(controller.signal)
      .then(meta => {
        if (cancelled) return;
        const normalizedPreviewOrigin = normalizeSafePreviewOrigin(meta?.previewOrigin);
        const normalizedAppOrigin =
          typeof meta?.appOrigin === 'string' ? meta.appOrigin.replace(/\/$/, '') : '';
        const isolatedPreview = meta?.isolatedPreview === true && Boolean(normalizedPreviewOrigin);
        setEditionInfo({
          edition: meta?.edition,
          capabilities: meta?.capabilities
        });
        setSiteMeta({
          appOrigin: normalizedAppOrigin,
          previewOrigin: isolatedPreview ? normalizedPreviewOrigin : '',
          isolatedPreview,
          ...(meta?.edition ? { edition: meta.edition } : {}),
          ...(meta?.capabilities ? { capabilities: meta.capabilities } : {}),
          ...(meta?.cloud ? { cloud: meta.cloud } : {})
        });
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

  // Load and mount optional Cloud frontend extensions once site metadata is ready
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
  }, [siteMetaStatus, siteMeta.edition]);

  // Initial session hydration
  useEffect(() => {
    const seq = authReqSeqRef.current;
    (async () => {
      try {
        const me = await api.getMe();
        if (authReqSeqRef.current !== seq) return;
        if (me.user) {
          setUser(me.user);
          setQuota(me.quota);
          const list = await api.listProjects();
          if (authReqSeqRef.current !== seq) return;
          setProjects(list.projects);
          setQuota(list.quota);
          unreadTotalRef.current = list.projects.reduce(
            (sum, item) => sum + (item.unreadPins || 0),
            0
          );
          if (list.projects.length > 0) {
            const detail = await api.getProject(list.projects[0].id);
            if (authReqSeqRef.current !== seq) return;
            applyProjectUpdate(detail.project);
            resetLiveRoute(detail.project.entryFile);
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
        closePopovers(true);
        setShowQrModal(false);
        setShowSettingsModal(false);
        setShowSetPwdModal(false);
        setShowSourcePullModal(false);
        setConfirmDialog(null);
        setPageNotesOpen(false);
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
      setShowProjectTree(false);
      setProjectTreePinned(false);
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
        invalidateTreeCache(targetProjectId);
        const refreshed = await api.getProject(targetProjectId);
        if (activeProjectIdRef.current !== targetProjectId) return;
        applyProjectUpdate(refreshed.project, targetProjectId, { preserveAcknowledgedLayout: true });
        showToast(lang === 'zh' ? '批注已落点保存' : 'Review pin saved');
      } else if (ev.data.type === 'LINGO_PAGE_LOADED' && typeof ev.data.pagePath === 'string') {
        // Update visible page & SPA route metadata without modifying iframe src (prevents double reload!)
        const nextPage = ev.data.pagePath;
        const nextRoute =
          typeof ev.data.routeKey === 'string' && ev.data.routeKey ? ev.data.routeKey : nextPage;
        iframeConfirmedRouteRef.current = nextRoute;
        setVisiblePagePath(nextPage);
        setPinMode(false);
      } else if (ev.data.type === 'LINGO_OPEN_REVIEW' && activeProject) {
        closePopovers();
        setSpotlightFocusSeq(seq => seq + 1);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [activeProject, lang, siteMeta.previewOrigin]);

  // Reset pinMode and confirmed iframe route when switching away from live preview
  useEffect(() => {
    if (navTab !== 'canvas' || canvasMode !== 'live') {
      setPinMode(false);
      iframeConfirmedRouteRef.current = null;
    }
  }, [navTab, canvasMode]);

  // Reset pinMode and confirmed iframe route whenever the live iframe remounts on a new project, version, or origin
  useEffect(() => {
    setPinMode(false);
    iframeConfirmedRouteRef.current = null;
  }, [
    activeProject?.id,
    activeProject?.currentVersion,
    activeProject?.passcodeEnabled,
    useIsolatedPreview
  ]);

  useEffect(() => {
    if (navTab === 'deploy') {
      setSpotlightFocusSeq(0);
    }
  }, [navTab]);

  // Keyboard: ⌘J / Ctrl+J focuses bottom AI Review Spotlight, Esc closes overlays
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        if (showMcpModalRef.current || showSourcePullModalRef.current || mcpGuideOpenRef.current) return;
        e.preventDefault();
        if (activeProject) {
          if (navTab === 'deploy') setNavTab('canvas');
          closePopovers();
          setSpotlightFocusSeq(seq => seq + 1);
        }
      } else if (e.key === 'Escape') {
        if (showMcpModalRef.current || showSourcePullModalRef.current) return;
        setShowProjectPopover(false);
        setShowUserPopover(false);
        if (!projectTreePinnedRef.current) {
          setShowProjectTree(false);
        }
        setShowQrModal(false);
        setShowSettingsModal(false);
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
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeProject, navTab]);

  useEffect(() => {
    activeProjectIdRef.current = activeProject?.id || null;
  }, [activeProject?.id]);

  useEffect(() => {
    if (!activeProject) return;
    setSettingsName(activeProject.name);
    setSettingsSlug(activeProject.slug);
    setSettingsWatermark(activeProject.watermarkText);
  }, [activeProject?.id]);

  // Poll inbox so visitor pins from shared links are pushed automatically to the owner
  useEffect(() => {
    if (!user) return;
    let cancelled = false;
    const tick = async () => {
      try {
        const list = await api.listProjects();
        if (cancelled) return;
        setProjects(list.projects);
        setQuota(list.quota);
        const totalUnread = list.projects.reduce(
          (sum, item) => sum + (item.unreadPins || 0),
          0
        );
        if (totalUnread > unreadTotalRef.current) {
          invalidateTreeCache();
          showToast(t.newPinToast);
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
        // Ignore transient polling errors
      }
    };
    const timer = setInterval(tick, 20000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [user, lang]);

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
      targetTab?: 'deploy' | 'canvas' | 'reviews' | 'prd';
      openVersions?: boolean;
    }
  ) {
    const reqSeq = ++switchSeqRef.current;
    if (!options?.openVersions && mcpGuideOpenRef.current) {
      closeMcpGuide();
    }
    const navSeq = guideNavSeqRef.current;

    const applyPostSwitchNavigation = (project: ProjectDetail) => {
      if (options?.openVersions) {
        setShowProjectTree(false);
        setProjectTreePinned(false);
        setShowUserPopover(false);
        setShowProjectPopover(true);
        return;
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
      setShowNewDeployDropzone(false);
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
      iframeConfirmedRouteRef.current = null;
      applyProjectUpdate(detail.project);
      if (!options?.targetPagePath || !guideNavUnchanged) {
        resetLiveRoute(detail.project.entryFile);
      }
      if (!options?.targetRequirementId || !guideNavUnchanged) {
        setSelectedRequirementId(null);
        setFocusRequest(null);
      }
      setShowNewDeployDropzone(false);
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

  async function refreshProjectList(selectedProject?: ProjectDetail | null) {
    try {
      const list = await api.listProjects();
      setProjects(list.projects);
      setQuota(list.quota);
      unreadTotalRef.current = list.projects.reduce((s, p) => s + (p.unreadPins || 0), 0);
      if (selectedProject) {
        applyProjectUpdate(selectedProject);
        setShowNewDeployDropzone(false);
      } else if (list.projects.length > 0 && !activeProject) {
        const first = await api.getProject(list.projects[0].id);
        applyProjectUpdate(first.project);
        resetLiveRoute(first.project.entryFile);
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
      applyProjectUpdate(claimedProject);
      resetLiveRoute(claimedProject.entryFile);
      setSelectedRequirementId(null);
      setFocusRequest(null);
      setShowNewDeployDropzone(false);
      setNavTab('canvas');
      setCanvasMode('panorama');
      showToast(
        lang === 'zh'
          ? '欢迎进入灵果，已自动解析页面关联并生成外链'
          : 'Welcome to Lingo AI — Pages mapped & share link live'
      );
    } else if (claimError) {
      showToast(claimError);
    }
    if (shouldOpenMcpModal && !claimedProject && mcpGuideOpenRef.current) {
      openMcpModal();
    }
    await refreshProjectList(claimedProject);
  }

  async function handleFileSelected(file: File, targetProjectId?: string) {
    setUploading(true);
    try {
      const res = await api.uploadPackage(file, targetProjectId);
      if (res.requiresAuth && res.stagingToken && res.summary) {
        setPendingStaging({ token: res.stagingToken, summary: res.summary });
        openAuthView('login');
      } else if (res.project) {
        if (mcpGuideOpenRef.current) closeMcpGuide();
        invalidateTreeCache(res.project.id);
        applyProjectUpdate(res.project);
        resetLiveRoute(res.project.entryFile);
        setSelectedRequirementId(null);
        setFocusRequest(null);
        setShowNewDeployDropzone(false);
        setNavTab('canvas');
        setCanvasMode('panorama');
        await refreshProjectList(res.project);
        showToast(
          targetProjectId
            ? lang === 'zh'
              ? `已热更新至 v${res.project.currentVersion}（外链地址不变）`
              : `Hot-updated to v${res.project.currentVersion} (same URL)`
            : lang === 'zh'
              ? '原型部署完成，画布已自动梳理页面关联'
              : 'Prototype deployed — pages & transitions mapped'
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
        invalidateTreeCache(res.project.id);
        applyProjectUpdate(res.project);
        resetLiveRoute(res.project.entryFile);
        setSelectedRequirementId(null);
        setFocusRequest(null);
        setShowNewDeployDropzone(false);
        setNavTab('canvas');
        setCanvasMode('panorama');
        await refreshProjectList(res.project);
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
        invalidateTreeCache(project.id);
        setConfirmDialog(null);
        setShowSettingsModal(false);
        setActiveProject(null);
        setSelectedRequirementId(null);
        setFocusRequest(null);
        setShowNewDeployDropzone(true);
        setNavTab('deploy');
        const list = await api.listProjects();
        setProjects(list.projects);
        setQuota(list.quota);
        if (list.projects[0]) {
          const next = await api.getProject(list.projects[0].id);
          applyProjectUpdate(next.project);
          resetLiveRoute(next.project.entryFile);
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
        const res = await api.rollbackProject(targetProjectId, version);
        invalidateTreeCache(targetProjectId);
        if (activeProjectRef.current?.id === targetProjectId) {
          applyProjectUpdate(res.project, targetProjectId);
          resetLiveRoute(res.project.entryFile);
          setSelectedRequirementId(null);
          setFocusRequest(null);
        }
        await refreshProjectList(res.project);
        setConfirmDialog(null);
        setShowProjectPopover(false);
        showToast(lang === 'zh' ? `已回滚至 v${version} 版本` : `Rolled back to v${version}`);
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
      invalidateTreeCache(targetProjectId);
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

  function openSettingsModal() {
    if (!activeProject) return;
    closePopovers();
    setSettingsName(activeProject.name);
    setSettingsSlug(activeProject.slug);
    setSettingsWatermark(activeProject.watermarkText);
    setShowSettingsModal(true);
  }

  async function saveProjectSettings(e: React.FormEvent) {
    e.preventDefault();
    if (!activeProject) return;
    const targetProjectId = activeProject.id;
    const patch: Parameters<typeof api.updateSettings>[1] = {};
    const nextName = settingsName.trim();
    const nextSlug = settingsSlug.trim().toLowerCase();
    const nextWatermark = settingsWatermark.trim();
    if (nextName && nextName !== activeProject.name) patch.name = nextName;
    if (nextSlug && nextSlug !== activeProject.slug) patch.slug = nextSlug;
    if (nextWatermark && nextWatermark !== activeProject.watermarkText) {
      patch.watermarkText = nextWatermark;
    }
    if (Object.keys(patch).length === 0) {
      setShowSettingsModal(false);
      return;
    }
    const seq = ++settingsPatchSeqRef.current;
    projectMutationSeqRef.current.set(targetProjectId, seq);
    setSettingsSaving(true);
    try {
      const res = await api.updateSettings(targetProjectId, patch);
      invalidateTreeCache(targetProjectId);
      if (projectMutationSeqRef.current.get(targetProjectId) === seq) {
        syncProjectSummaryInList(res.project);
      }
      if (activeProjectIdRef.current === targetProjectId && seq === settingsPatchSeqRef.current) {
        applyProjectUpdate(res.project, targetProjectId, { preserveAcknowledgedLayout: true });
      }
      setShowSettingsModal(false);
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
    pageOptions.find(page => page.path === visiblePagePath)?.title || visiblePagePath;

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
      invalidateTreeCache(targetProjectId);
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
      invalidateTreeCache(targetProjectId);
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
  const isPanoramaView =
    !mcpGuideOpen && navTab === 'canvas' && canvasMode === 'panorama' && Boolean(activeProject);
  const isWorkspaceTab =
    !mcpGuideOpen && (navTab === 'reviews' || navTab === 'prd') && Boolean(activeProject);

  return (
    <div
      className={`lg-shell ${mcpGuideOpen || navTab !== 'deploy' ? 'dots-on' : ''} ${
        isPanoramaView ? 'shell-locked-all' : ''
      } ${isWorkspaceTab ? 'shell-locked-desktop' : ''}`}
      onClick={() => {
        setShowUserPopover(false);
        setShowProjectPopover(false);
        if (!projectTreePinned) {
          setShowProjectTree(false);
        }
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
          if (f) handleFileSelected(f);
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
          if (f && activeProject) handleFileSelected(f, activeProject.id);
          e.target.value = '';
        }}
      />

      {/* Top Floating Chrome — Classic v1 Centered Unified Capsule */}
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
                className={`lg-pill-btn lg-tree-trigger ${showProjectTree ? 'is-open' : ''}`}
                aria-haspopup="tree"
                aria-expanded={showProjectTree}
                aria-label={t.projectTreeOpenBtnAria}
                onClick={() => {
                  setShowUserPopover(false);
                  setShowProjectPopover(false);
                  setShowProjectTree(prev => {
                    const next = !prev;
                    if (!next) setProjectTreePinned(false);
                    return next;
                  });
                }}
              >
                <ProjectTreeTriggerIcon />
                {activeProject && <span className="lg-dot-live" />}
                <span className="lg-switch-name">
                  {activeProject?.name || projects[0]?.name || t.projectTreeTitle}
                </span>
                {activeRequirements.length > 1 && (
                  <span className="lg-req-count-pill">
                    {activeRequirements.length} {t.projectTreeReqSuffix}
                  </span>
                )}
                {activeProject && (
                  <span className="lg-ver-pill">v{activeProject.currentVersion}</span>
                )}
                <Icon
                  name="chevronDown"
                  size={12}
                  className={showProjectTree ? 'lg-chevron-flipped' : undefined}
                />
              </button>

              <ProjectTree
                open={showProjectTree}
                pinned={projectTreePinned}
                projects={projects}
                activeProject={activeProject}
                activeRequirements={activeRequirements}
                visiblePagePath={visiblePagePath}
                selectedRequirementId={selectedRequirementId}
                canvasMode={canvasMode}
                navTab={navTab}
                lang={lang}
                uploading={uploading}
                treeCache={treeCache}
                loadingTreeIds={loadingTreeIds}
                treeErrors={treeErrors}
                onClose={() => {
                  setShowProjectTree(false);
                  setProjectTreePinned(false);
                }}
                onTogglePin={() => setProjectTreePinned(v => !v)}
                onRequestLoadTree={(projectId, force) => {
                  loadProjectTree(projectId, force);
                }}
                onSelectProject={projectId => {
                  switchProject(projectId);
                }}
                onSelectProjectPanorama={projectId => {
                  switchProject(projectId, { targetTab: 'canvas', targetMode: 'panorama' });
                }}
                onSelectRequirement={(projectId, requirementId) => {
                  switchProject(projectId, {
                    targetTab: 'canvas',
                    targetMode: 'panorama',
                    targetRequirementId: requirementId
                  });
                }}
                onOpenRequirementEntry={(projectId, entryPath) => {
                  switchProject(projectId, { targetPagePath: entryPath });
                }}
                onSelectPage={(projectId, pagePath) => {
                  switchProject(projectId, { targetPagePath: pagePath });
                }}
                onOpenVersions={projectId => {
                  switchProject(projectId, { openVersions: true });
                }}
                onUploadNewProject={() => {
                  if (mcpGuideOpen) closeMcpGuide();
                  setShowProjectPopover(false);
                  setShowNewDeployDropzone(true);
                  setNavTab('deploy');
                }}
                onUploadNewVersion={() => {
                  hotUpdateInputRef.current?.click();
                }}
              />

              {showProjectPopover && activeProject && (
                <div className="lg-popover left lg-project-popover" role="menu">
                  <div className="lg-pop-head-row">
                    <div className="lg-pop-section-label" style={{ marginBottom: 0 }}>
                      {t.versionHistory} · {activeProject.name}
                    </div>
                    <button
                      type="button"
                      className="lg-icon-btn lg-pop-close-btn"
                      aria-label={t.closeBtn}
                      onClick={() => setShowProjectPopover(false)}
                    >
                      <Icon name="close" size={13} />
                    </button>
                  </div>
                  <div className="lg-stat-grid">
                    <div className="lg-stat-box">
                      <span>{t.totalViews}</span>
                      <strong>{activeProject.analytics.totalViews}</strong>
                    </div>
                    <div className="lg-stat-box">
                      <span>{t.avgStay}</span>
                      <strong>{activeProject.analytics.avgDurationSec}s</strong>
                    </div>
                    <div className="lg-stat-box">
                      <span>{t.mobileRatio}</span>
                      <strong>{activeProject.analytics.mobileRatio}%</strong>
                    </div>
                  </div>

                  <div className="lg-ver-scroll">
                    {activeProject.versions.map(v => (
                      <div className="lg-ver-row" key={v.versionNum}>
                        <div className="lg-ver-row-main">
                          <strong>v{v.versionNum}</strong>
                          <span title={v.originalFilename}>{v.originalFilename}</span>
                        </div>
                        {v.versionNum === activeProject.currentVersion ? (
                          <span className="lg-ver-pill">{t.currentBadge}</span>
                        ) : (
                          <button
                            type="button"
                            className="lg-btn-ghost lg-btn-xs"
                            onClick={() => {
                              closePopovers();
                              setConfirmDialog({ kind: 'rollback', version: v.versionNum });
                            }}
                          >
                            {t.rollbackBtn}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Center Brand + Segmented Navigation Capsule (Original v1 Layout) */}
        <nav className="lg-capsule" aria-label={t.navAriaLabel}>
          <button
            type="button"
            className="lg-brand"
            onClick={() => {
              if (mcpGuideOpen) closeMcpGuide();
              setNavTab('deploy');
              setShowNewDeployDropzone(false);
            }}
            aria-label={t.brandFull}
          >
            <LingoGem size={19} />
            <span className="lg-brand-text">{t.brand}</span>
          </button>
          {(['deploy', 'canvas', 'reviews', 'prd'] as const).map(tab => {
            const label =
              tab === 'deploy'
                ? t.navDeploy
                : tab === 'canvas'
                  ? t.navCanvas
                  : tab === 'reviews'
                    ? t.navReviews
                    : t.navPrd;
            const needsProject = tab !== 'deploy';
            return (
              <button
                key={tab}
                type="button"
                className={`lg-seg-btn ${!mcpGuideOpen && navTab === tab ? 'active' : ''}`}
                aria-current={!mcpGuideOpen && navTab === tab ? 'page' : undefined}
                onClick={() => {
                  if (needsProject && !activeProject) {
                    showToast(
                      lang === 'zh' ? '请先上传或体验示例原型包' : 'Upload a prototype first'
                    );
                    return;
                  }
                  if (mcpGuideOpen) closeMcpGuide();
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
                  if (!projectTreePinned || window.innerWidth <= 640) {
                    setShowProjectTree(false);
                  }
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
          !mcpGuideOpen && (navTab === 'reviews' || navTab === 'prd') && activeProject
            ? 'workspace-island'
            : ''
        }`}
      >
        {/* ==================== 0. DEDICATED MCP & SKILL GUIDE (/mcp-guide) ==================== */}
        {mcpGuideOpen ? (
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
        ) : (
          <>
        {/* ==================== 1. DEPLOY VIEW (Classic Minimalist Single Card) ==================== */}
        {navTab === 'deploy' && (
          <div className="lg-deploy-wrap">
            {!activeProject || showNewDeployDropzone ? (
              <>
                <h1 className="lg-hero-title">{t.heroTitle}</h1>
                <p className="lg-hero-sub">{t.heroSub}</p>

                <div className="lg-card">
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
                      if (f) handleFileSelected(f);
                    }}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <div className="lg-drop-icon">
                      <Icon name="upload" size={20} />
                    </div>
                    <div className="lg-drop-title">{uploading ? t.uploading : t.dropTitle}</div>
                    <div className="lg-drop-hint">{t.dropHint}</div>
                  </div>

                  <div style={{ textAlign: 'center' }}>
                    <button
                      type="button"
                      className="lg-sample-link"
                      disabled={uploading}
                      onClick={() => handleTrySample()}
                    >
                      {t.trySample}
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <div className="lg-card lg-share-card">
                <div className="lg-share-header">
                  <div className="lg-share-title-group">
                    <span className="lg-dot-live" />
                    <strong className="lg-share-name">{activeProject.name}</strong>
                    <button
                      type="button"
                      className="lg-ver-pill clickable"
                      title={t.versionHistory}
                      onClick={e => {
                        e.stopPropagation();
                        setShowUserPopover(false);
                        setShowProjectTree(false);
                        setProjectTreePinned(false);
                        setShowProjectPopover(true);
                      }}
                    >
                      v{activeProject.currentVersion}
                    </button>
                    {activeProject.unreadPins > 0 && (
                      <button
                        type="button"
                        className="lg-inbox-chip"
                        onClick={() => {
                          setReviewsPage('all');
                          setReviewsStatus('all');
                          setReviewsUnreadOnly(true);
                          setNavTab('reviews');
                        }}
                      >
                        {activeProject.unreadPins} {t.inboxUnread}
                      </button>
                    )}
                  </div>

                  <div className="lg-share-top-actions">
                    <button
                      type="button"
                      className="lg-btn-ghost lg-btn-sm"
                      disabled={uploading}
                      onClick={() => hotUpdateInputRef.current?.click()}
                    >
                      <span className="lg-with-icon">
                        <Icon name="upload" size={13} />
                        {t.updateVersion}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="lg-icon-btn"
                      title={t.moreSettings}
                      aria-label={t.moreSettings}
                      onClick={openSettingsModal}
                    >
                      <Icon name="sliders" size={15} />
                    </button>
                  </div>
                </div>

                {/* Single Clean URL Action Bar */}
                <div className="lg-url-bar">
                  <span className="lg-url-text" title={activeProject.shareUrl}>
                    {activeProject.shareUrl}
                  </span>
                  <div className="lg-url-actions">
                    <button type="button" className="lg-btn-primary" onClick={handleCopyShareUrl}>
                      <span className="lg-with-icon">
                        <Icon name={copied ? 'check' : 'copy'} size={13} />
                        {copied ? t.copied : t.copyLink}
                      </span>
                    </button>
                    {activeProject.passcodeEnabled && (
                      <button
                        type="button"
                        className="lg-icon-btn lg-url-icon-btn"
                        title={t.copyLinkPassword}
                        aria-label={t.copyLinkPassword}
                        onClick={handleCopyLinkWithPasscode}
                      >
                        <Icon name="key" size={14} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="lg-icon-btn lg-url-icon-btn"
                      title={t.qrBtn}
                      aria-label={t.qrBtn}
                      onClick={() => {
                        closePopovers();
                        setShowQrModal(true);
                      }}
                    >
                      <Icon name="qr" size={15} />
                    </button>
                    <a
                      className="lg-btn-ghost"
                      href={`/p/${activeProject.slug}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <span className="lg-with-icon">
                        <Icon name="external" size={13} />
                        {t.openVisitor}
                      </span>
                    </a>
                  </div>
                </div>

                {/* Classic v1 Horizontal Security & Expiry Strip */}
                <div className="lg-sec-controls">
                  <div className="lg-sec-item">
                    <button
                      type="button"
                      className={`lg-toggle-chip ${activeProject.passcodeEnabled ? 'active' : ''}`}
                      disabled={settingsBusy}
                      onClick={() =>
                        handlePatchSettings({ passcodeEnabled: !activeProject.passcodeEnabled })
                      }
                    >
                      <Icon name="lock" size={13} />
                      <span>{t.passcodeLabel}</span>
                      {activeProject.passcodeEnabled && (
                        <span className="lg-pass-code-inline">{activeProject.passcode}</span>
                      )}
                      <span
                        className={`lg-mini-switch ${activeProject.passcodeEnabled ? 'on' : ''}`}
                        aria-hidden="true"
                      >
                        <span />
                      </span>
                    </button>
                    {activeProject.passcodeEnabled && (
                      <button
                        type="button"
                        className="lg-icon-btn"
                        title={lang === 'zh' ? '更换口令' : 'Refresh passcode'}
                        aria-label="Refresh passcode"
                        disabled={settingsBusy}
                        onClick={() => handlePatchSettings({ refreshPasscode: true })}
                      >
                        <Icon name="refresh" size={13} />
                      </button>
                    )}
                  </div>

                  <button
                    type="button"
                    className={`lg-toggle-chip ${activeProject.watermarkEnabled ? 'active' : ''}`}
                    disabled={settingsBusy}
                    onClick={() =>
                      handlePatchSettings({ watermarkEnabled: !activeProject.watermarkEnabled })
                    }
                  >
                    <Icon name="shield" size={13} />
                    <span>{t.watermarkLabel}</span>
                    <span
                      className={`lg-mini-switch ${activeProject.watermarkEnabled ? 'on' : ''}`}
                      aria-hidden="true"
                    >
                      <span />
                    </span>
                  </button>

                  {(() => {
                    const sourcePull = resolveSourcePull(activeProject.sourcePull);
                    const sourcePullActive = sourcePull.enabled && sourcePull.hasKey;
                    return (
                      <div className="lg-sec-item">
                        <button
                          type="button"
                          role={sourcePull.hasKey ? 'switch' : undefined}
                          aria-checked={sourcePull.hasKey ? sourcePull.enabled : undefined}
                          className={`lg-toggle-chip ${sourcePullActive ? 'active' : ''}`}
                          disabled={settingsBusy}
                          onClick={e => {
                            if (sourcePull.hasKey) {
                              void handlePatchSettings({ sourcePullEnabled: !sourcePull.enabled });
                            } else {
                              openSourcePullModal(e.currentTarget);
                            }
                          }}
                        >
                          <Icon name="download" size={13} />
                          <span>{t.sourcePullLabel}</span>
                          {!sourcePull.hasKey && (
                            <span className="lg-sec-hint-inline">{t.sourcePullNeedsKey}</span>
                          )}
                          <span
                            className={`lg-mini-switch ${sourcePullActive ? 'on' : ''}`}
                            aria-hidden="true"
                          >
                            <span />
                          </span>
                        </button>
                        <button
                          ref={sourcePullManageBtnRef}
                          type="button"
                          className="lg-icon-btn"
                          title={t.sourcePullManage}
                          aria-label={t.sourcePullManage}
                          disabled={settingsBusy}
                          onClick={e => openSourcePullModal(e.currentTarget)}
                        >
                          <Icon name="key" size={13} />
                        </button>
                      </div>
                    );
                  })()}

                  {(() => {
                    const shareToolbarOn = activeProject.shareToolbarEnabled !== false;
                    return (
                      <button
                        type="button"
                        role="switch"
                        aria-checked={shareToolbarOn}
                        className={`lg-toggle-chip ${shareToolbarOn ? 'active' : ''}`}
                        title={t.shareToolbarHint}
                        aria-label={t.shareToolbarAria}
                        disabled={settingsBusy}
                        onClick={() =>
                          handlePatchSettings({ shareToolbarEnabled: !shareToolbarOn })
                        }
                      >
                        <Icon name="panelTop" size={13} />
                        <span>{t.shareToolbarLabel}</span>
                        {!shareToolbarOn && (
                          <span className="lg-sec-hint-inline is-muted">
                            {t.shareToolbarOffBadge}
                          </span>
                        )}
                        <span
                          className={`lg-mini-switch ${shareToolbarOn ? 'on' : ''}`}
                          aria-hidden="true"
                        >
                          <span />
                        </span>
                      </button>
                    );
                  })()}

                  {(() => {
                    const shareAiChatOn = activeProject.shareAiChatEnabled !== false;
                    return (
                      <button
                        type="button"
                        role="switch"
                        aria-checked={shareAiChatOn}
                        className={`lg-toggle-chip ${shareAiChatOn ? 'active' : ''}`}
                        title={t.shareAiChatHint}
                        aria-label={t.shareAiChatLabel}
                        disabled={settingsBusy}
                        onClick={() =>
                          handlePatchSettings({ shareAiChatEnabled: !shareAiChatOn })
                        }
                      >
                        <Icon name="sparkles" size={13} />
                        <span>{t.shareAiChatLabel}</span>
                        <span
                          className={`lg-mini-switch ${shareAiChatOn ? 'on' : ''}`}
                          aria-hidden="true"
                        >
                          <span />
                        </span>
                      </button>
                    );
                  })()}

                  <button
                    type="button"
                    className="lg-toggle-chip"
                    disabled={settingsBusy}
                    onClick={() => {
                      const nextDays =
                        activeProject.expiryDays === 7
                          ? 30
                          : activeProject.expiryDays === 30
                            ? 0
                            : 7;
                      handlePatchSettings({ expiryDays: nextDays });
                    }}
                  >
                    <Icon name="clock" size={13} />
                    <span>
                      {activeProject.expiryDays === 7
                        ? t.expiry7
                        : activeProject.expiryDays === 30
                          ? t.expiry30
                          : t.expiry0}
                    </span>
                  </button>
                </div>
              </div>
            )}

            {/* Subtle Bottom Project Switcher Pills (Classic v1 Touch) */}
            {projects.length > 0 && (
              <div className="lg-recent-strip">
                {projects.slice(0, 5).map(p => (
                  <button
                    key={p.id}
                    type="button"
                    className={`lg-recent-pill ${
                      !showNewDeployDropzone && activeProject?.id === p.id ? 'current' : ''
                    }`}
                    onClick={() => switchProject(p.id)}
                  >
                    <span>{p.name}</span>
                    <span className="lg-recent-ver">v{p.currentVersion}</span>
                    {p.unreadPins > 0 && <span className="lg-pill-badge">{p.unreadPins}</span>}
                  </button>
                ))}
                <button
                  type="button"
                  className={`lg-recent-pill ${showNewDeployDropzone ? 'current' : ''}`}
                  onClick={() => setShowNewDeployDropzone(v => !v)}
                >
                  <Icon name="plus" size={12} />
                  <span>{t.newDeploy}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {/* ==================== 2. CANVAS VIEW (PAGE FLOW & INTERACTIVE STAGE) ==================== */}
        {navTab === 'canvas' && activeProject && (
          <div className="lg-canvas-wrap">
            <div className="lg-canvas-head">
              <div className="lg-subtoolbar">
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
                    onClick={toggleIframePinMode}
                  >
                    <span className="lg-with-icon">
                      <Icon name="pin" size={13} />
                      {pinMode ? t.pinModeActive : t.pinModeBtn}
                    </span>
                  </button>

                  {pageOptions.length > 1 && (
                    <select
                      className="lg-page-select"
                      aria-label={t.pageSwitcherLabel}
                      value={visiblePagePath}
                      onChange={e => jumpToLivePage(e.target.value)}
                    >
                      {!pageOptions.some(p => p.path === visiblePagePath) && (
                        <option value={visiblePagePath}>{visiblePagePath}</option>
                      )}
                      {groupedPageOptions
                        ? groupedPageOptions.map(group => (
                            <optgroup key={group.id} label={group.label}>
                              {group.pages.map(page => (
                                <option key={page.path} value={page.path}>
                                  {page.title}
                                </option>
                              ))}
                            </optgroup>
                          ))
                        : pageOptions.map(page => (
                            <option key={page.path} value={page.path}>
                              {page.title}
                            </option>
                          ))}
                    </select>
                  )}

                  <button
                    type="button"
                    className={`lg-sub-btn ${pageNotesOpen ? 'active' : ''}`}
                    aria-expanded={pageNotesOpen}
                    onClick={() => {
                      closePopovers();
                      setPageNotesOpen(v => !v);
                    }}
                  >
                    <span className="lg-with-icon">
                      <Icon name="inbox" size={13} />
                      {t.pageNotes}
                      {pagePins.length > 0 ? ` (${pagePins.length})` : ''}
                    </span>
                  </button>
                </>
              )}
            </div>

            <div className="lg-canvas-summary">
              <span>
                {canvasMetrics.reqCount > 0 ? `${canvasMetrics.reqCount} ${t.flowReqs} · ` : ''}
                {canvasMetrics.pageCount} {t.flowPages} · {canvasMetrics.edgeCount} {t.flowLinks}
              </span>
              <span className="lg-summary-sep" aria-hidden="true" />
              <button type="button" className="lg-summary-link" onClick={handleCopyShareUrl}>
                <span className="lg-with-icon">
                  <Icon name={copied ? 'check' : 'copy'} size={12} />
                  {copied ? t.copied : t.copyLink}
                </span>
              </button>
              <span className="lg-summary-sep" aria-hidden="true" />
              <button
                type="button"
                className="lg-summary-link"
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
            </div>
            </div>

            {canvasMode === 'panorama' ? (
              <div className="lg-pano-board">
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
                  registerFlushViewport={fn => {
                    panoramaFlushViewportRef.current = fn;
                  }}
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
              </div>
            ) : (
              <div className={`lg-live-wrap ${viewportMode === 'mobile' ? 'is-mobile' : ''}`}>
                <div
                  className={`lg-iframe-stage ${viewportMode === 'mobile' ? 'mobile' : ''} ${
                    pageNotesOpen ? 'with-notes' : ''
                  }`}
                >
                  {activeProject.passcodeEnabled || siteMetaStatus === 'ready' ? (
                    <iframe
                      key={`${activeProject.id}:${activeProject.currentVersion}:${activeProject.passcodeEnabled ? 1 : 0}:${useIsolatedPreview ? 1 : 0}:${iframeNavSeq}`}
                      ref={iframeRef}
                      title={activeProject.name}
                      src={buildIframeSrc(
                        activeProject.slug,
                        activeProject.currentVersion,
                        iframeTargetRoute,
                        locatePinId,
                        activeProject.passcodeEnabled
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

                {pageNotesOpen && (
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
            )}
          </div>
        )}

        {/* ==================== 3. REVIEWS WORKSPACE (FULL-WIDTH MASTER-DETAIL) ==================== */}
        {navTab === 'reviews' && activeProject && (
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
        )}

        {/* ==================== 4. PRD SPECIFICATION WORKSPACE (FULL-WIDTH TWO-PANE) ==================== */}
        {navTab === 'prd' && activeProject && (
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
        )}
          </>
        )}
      </main>

      {/* ==================== Bottom Floating ⌘J Multi-Turn AI Review Spotlight ==================== */}
      {!mcpGuideOpen && activeProject && navTab !== 'deploy' && (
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
      )}

      {/* ==================== Project Settings Modal (Progressive Disclosure) ==================== */}
      {showSettingsModal && activeProject && (
        <div className="lg-modal-layer" role="presentation">
          <div className="lg-modal-backdrop" onClick={() => setShowSettingsModal(false)} />
          <form
            className="lg-modal"
            role="dialog"
            aria-modal="true"
            aria-label={t.moreSettings}
            onSubmit={saveProjectSettings}
          >
            <div className="lg-modal-head">
              <strong>{t.moreSettings}</strong>
              <button
                type="button"
                className="lg-icon-btn"
                aria-label={t.closeBtn}
                onClick={() => setShowSettingsModal(false)}
              >
                <Icon name="close" />
              </button>
            </div>
            <div className="lg-modal-body">
              <div>
                <label className="lg-settings-label">{t.projectNameLabel}</label>
                <input
                  className="lg-settings-input"
                  value={settingsName}
                  maxLength={80}
                  onChange={e => setSettingsName(e.target.value)}
                />
              </div>

              <div>
                <label className="lg-settings-label">{t.customSlugLabel}</label>
                <div className="lg-settings-slug-row">
                  <span className="lg-settings-slug-prefix">/p/</span>
                  <input
                    className="lg-settings-input"
                    value={settingsSlug}
                    maxLength={32}
                    onChange={e =>
                      setSettingsSlug(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))
                    }
                  />
                </div>
                <div className="lg-settings-hint">{t.slugHint}</div>
              </div>

              <div>
                <label className="lg-settings-label">{t.watermarkTextLabel}</label>
                <input
                  className="lg-settings-input"
                  value={settingsWatermark}
                  maxLength={100}
                  placeholder={t.watermarkPlaceholder}
                  onChange={e => setSettingsWatermark(e.target.value)}
                />
              </div>
            </div>

            <div className="lg-modal-actions lg-modal-actions-split">
              <button
                type="button"
                className="lg-btn-danger-ghost"
                onClick={() => {
                  closePopovers();
                  setConfirmInput('');
                  setConfirmDialog({ kind: 'delete-project' });
                }}
              >
                <span className="lg-with-icon">
                  <Icon name="trash" size={13} />
                  {t.deleteProject}
                </span>
              </button>
              <div className="lg-modal-actions-right">
                <button
                  type="button"
                  className="lg-btn-ghost"
                  onClick={() => setShowSettingsModal(false)}
                >
                  {t.cancelBtn}
                </button>
                <button type="submit" className="lg-btn-primary" disabled={settingsSaving}>
                  {t.saveBtn}
                </button>
              </div>
            </div>
          </form>
        </div>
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
        <McpConnectModal
          lang={lang}
          onClose={() => setShowMcpModal(false)}
          onToast={showToast}
          onOpenGuide={openMcpGuide}
        />
      )}

      {/* ==================== Share-Link Source Pull Auth Modal ==================== */}
      {showSourcePullModal && activeProject && (
        <SourcePullModal
          project={activeProject}
          lang={lang}
          appOrigin={siteMeta.appOrigin}
          onClose={() => setShowSourcePullModal(false)}
          onToast={showToast}
          onUpdated={handleSourcePullProjectUpdated}
        />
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
                      : t.rollbackBody}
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
