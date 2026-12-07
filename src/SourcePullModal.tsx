import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ProjectDetail, resolveSourcePull } from './api';
import { I18N, Lang } from './i18n';
import { Icon } from './Icons';

export interface SourcePullModalProps {
  project: ProjectDetail;
  lang: Lang;
  appOrigin?: string;
  onClose: () => void;
  onToast: (msg: string) => void;
  onUpdated: (project: ProjectDetail) => void;
}

interface FreshSourcePullToken {
  projectId: string;
  token: string;
  prefix: string;
  createdAt: number;
  mcpUrl: string;
}

type CopyTarget = 'key' | 'link' | 'config' | 'template';
type ConfirmAction = 'rotate' | 'revoke';
type BusyAction = 'generate' | 'rotate' | 'revoke' | 'toggle';

const KEY_PLACEHOLDER = '<YOUR_SOURCE_PULL_KEY>';
const CONFIRM_RESET_MS = 4000;
const CONFIRM_ARM_GUARD_MS = 350;
const MUTATION_TIMEOUT_MS = 15000;
const RECONCILE_TIMEOUT_MS = 5000;
const FOCUSABLE_SELECTOR = [
  'a[href]:not([tabindex="-1"])',
  'button:not([disabled]):not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])'
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(el => {
    if (el.tabIndex < 0 || el.getAttribute('aria-hidden') === 'true') return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    return el.offsetParent !== null || style.position === 'fixed';
  });
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

function normalizeSafeMcpUrl(raw?: string | null): string {
  if (typeof raw !== 'string' || /[\u0000-\u001F\u007F-\u009F]/.test(raw)) return '';
  const trimmed = raw.trim();
  if (
    !trimmed ||
    /\s/.test(trimmed) ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#')
  ) {
    return '';
  }
  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === 'https:';
    const isLoopbackHttp = parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname);
    if ((!isHttps && !isLoopbackHttp) || !parsed.hostname) {
      return '';
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return '';
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${cleanPath || '/mcp'}`;
  } catch {
    return '';
  }
}

function deriveMcpUrlFromShareUrl(shareUrl?: string | null, slug?: string | null): string {
  if (typeof shareUrl !== 'string' || /[\u0000-\u001F\u007F-\u009F]/.test(shareUrl)) return '';
  const trimmed = shareUrl.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes('\\')) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return '';
    const cleanPath = parsed.pathname.replace(/\/+$/, '');
    let basePath: string | null = null;
    const trimmedSlug = typeof slug === 'string' ? slug.trim() : '';
    if (trimmedSlug) {
      const exactSuffix = `/p/${trimmedSlug}`;
      const encodedSuffix = `/p/${encodeURIComponent(trimmedSlug)}`;
      if (cleanPath.endsWith(exactSuffix)) {
        basePath = cleanPath.slice(0, -exactSuffix.length);
      } else if (cleanPath.endsWith(encodedSuffix)) {
        basePath = cleanPath.slice(0, -encodedSuffix.length);
      }
    }
    if (basePath === null) {
      const match = /^(.*)\/p\/[^/]+$/.exec(cleanPath);
      if (match) {
        basePath = match[1];
      }
    }
    if (basePath === null) return '';
    return normalizeSafeMcpUrl(`${parsed.origin}${basePath}/mcp`);
  } catch {
    return '';
  }
}

function deriveMcpUrlFromOrigin(origin?: string | null): string {
  if (typeof origin !== 'string' || !origin.trim()) return '';
  const trimmed = origin.trim().replace(/\/+$/, '');
  if (!trimmed || trimmed === 'null') return '';
  return normalizeSafeMcpUrl(`${trimmed}/mcp`);
}

function resolveDefaultMcpUrl(project: ProjectDetail, appOrigin?: string): string {
  if (typeof project.shareUrl === 'string' && project.shareUrl.trim()) {
    return deriveMcpUrlFromShareUrl(project.shareUrl, project.slug);
  }
  if (typeof appOrigin === 'string' && appOrigin.trim()) {
    return deriveMcpUrlFromOrigin(appOrigin);
  }
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return deriveMcpUrlFromOrigin(window.location.origin);
  }
  return '';
}

function toEpochMs(ts: number): number {
  return ts < 1e12 ? ts * 1000 : ts;
}

function formatDate(ts: number, lang: Lang): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  const date = new Date(toEpochMs(ts));
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat(lang === 'zh' ? 'zh-CN' : 'en-US', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(date);
  } catch {
    return date.toLocaleDateString();
  }
}

function formatDateTime(ts: number, lang: Lang): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  const date = new Date(toEpochMs(ts));
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat(lang === 'zh' ? 'zh-CN' : 'en-US', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

async function copyToClipboard(text: string, isStillValid: () => boolean): Promise<boolean> {
  if (!isStillValid()) return false;
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return isStillValid();
    } catch {
      // Fallback to execCommand below
    }
  }
  if (!isStillValid()) return false;

  const prevFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0';
  document.body.appendChild(textarea);
  try {
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);
    return Boolean(document.execCommand('copy'));
  } catch {
    return false;
  } finally {
    textarea.value = '';
    textarea.remove();
    if (prevFocused && prevFocused.isConnected) {
      try {
        prevFocused.focus({ preventScroll: true });
      } catch {
        // Ignore focus restoration errors
      }
    }
  }
}

function buildMcpConfigJson(mcpUrl: string, tokenOrPlaceholder: string): string {
  const safeUrl = normalizeSafeMcpUrl(mcpUrl);
  if (!safeUrl) return '';
  return JSON.stringify({
    mcpServers: {
      'lingo-shared': {
        type: 'http',
        url: safeUrl,
        headers: {
          Authorization: `Bearer ${tokenOrPlaceholder}`
        }
      }
    }
  });
}

function buildShareLinkWithKey(shareUrl: string, token: string, lang: Lang): string {
  return lang === 'zh'
    ? `${shareUrl}\n源码鉴权码（与访问口令无关）：${token}`
    : `${shareUrl}\nSource pull key (independent of viewing passcode): ${token}`;
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError';
}

export function SourcePullModal({
  project,
  lang,
  appOrigin,
  onClose,
  onToast,
  onUpdated
}: SourcePullModalProps) {
  const t = I18N[lang];
  const sp = resolveSourcePull(project.sourcePull);

  const [freshToken, setFreshToken] = useState<FreshSourcePullToken | null>(null);
  const [serverMcpUrl, setServerMcpUrl] = useState<{ projectId: string; url: string } | null>(null);
  const [busyAction, setBusyAction] = useState<BusyAction | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<ConfirmAction | null>(null);
  const [confirmLiveMessage, setConfirmLiveMessage] = useState<string>('');
  const [copiedTarget, setCopiedTarget] = useState<CopyTarget | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const mountedRef = useRef<boolean>(true);
  const projectIdRef = useRef<string>(project.id);
  projectIdRef.current = project.id;

  const busyRef = useRef<BusyAction | null>(null);
  const pendingConfirmRef = useRef<ConfirmAction | null>(null);
  const confirmArmedAtRef = useRef<number>(0);
  const opSeqRef = useRef<number>(0);
  const copyOpSeqRef = useRef<number>(0);
  const copyTimerRef = useRef<number | null>(null);
  const confirmTimerRef = useRef<number | null>(null);
  const activeCtrlRef = useRef<AbortController | null>(null);
  const reconcileCtrlRef = useRef<AbortController | null>(null);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onUpdatedRef = useRef(onUpdated);
  onUpdatedRef.current = onUpdated;
  const confirmCancelledTextRef = useRef(t.sourcePullConfirmCancelled);
  confirmCancelledTextRef.current = t.sourcePullConfirmCancelled;

  const defaultMcpUrl = useMemo(
    () => resolveDefaultMcpUrl(project, appOrigin),
    [project.shareUrl, project.slug, appOrigin]
  );

  const effectiveMcpUrl = useMemo(() => {
    if (serverMcpUrl && serverMcpUrl.projectId === project.id) {
      return normalizeSafeMcpUrl(serverMcpUrl.url);
    }
    return defaultMcpUrl;
  }, [serverMcpUrl, project.id, defaultMcpUrl]);

  const abortInFlight = useCallback(() => {
    if (activeCtrlRef.current) {
      activeCtrlRef.current.abort();
      activeCtrlRef.current = null;
    }
    if (reconcileCtrlRef.current) {
      reconcileCtrlRef.current.abort();
      reconcileCtrlRef.current = null;
    }
  }, []);

  const clearConfirm = useCallback((announceCancelled = false) => {
    if (confirmTimerRef.current !== null) {
      window.clearTimeout(confirmTimerRef.current);
      confirmTimerRef.current = null;
    }
    const wasArmed = pendingConfirmRef.current !== null;
    pendingConfirmRef.current = null;
    confirmArmedAtRef.current = 0;
    setPendingConfirm(null);
    if (wasArmed && announceCancelled) {
      setConfirmLiveMessage(confirmCancelledTextRef.current);
    }
  }, []);

  const clearCopyFeedback = useCallback(() => {
    copyOpSeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopiedTarget(null);
  }, []);

  const handleClose = useCallback(() => {
    if (busyRef.current !== null) return;
    clearConfirm(false);
    setConfirmLiveMessage('');
    clearCopyFeedback();
    setFreshToken(null);
    onCloseRef.current();
  }, [clearConfirm, clearCopyFeedback]);

  // Unmount cleanup
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      opSeqRef.current += 1;
      copyOpSeqRef.current += 1;
      abortInFlight();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (confirmTimerRef.current !== null) {
        window.clearTimeout(confirmTimerRef.current);
        confirmTimerRef.current = null;
      }
    };
  }, [abortInFlight]);

  // Reset transient state if project switches while open
  useEffect(() => {
    opSeqRef.current += 1;
    abortInFlight();
    busyRef.current = null;
    setBusyAction(null);
    clearConfirm(false);
    setConfirmLiveMessage('');
    clearCopyFeedback();
    setFreshToken(null);
    setServerMcpUrl(null);
    setError(null);
  }, [project.id, abortInFlight, clearConfirm, clearCopyFeedback]);

  const visibleFreshToken =
    freshToken &&
    project.id === freshToken.projectId &&
    sp.hasKey &&
    sp.keyPrefix === freshToken.prefix &&
    sp.keyCreatedAt === freshToken.createdAt
      ? freshToken
      : null;

  // Clear stale freshToken state immediately if externally revoked/rotated or project switched
  useEffect(() => {
    if (freshToken && !visibleFreshToken) {
      clearCopyFeedback();
      setFreshToken(null);
    }
  }, [freshToken, visibleFreshToken, clearCopyFeedback]);

  // Initial focus inside dialog
  useEffect(() => {
    const target =
      closeBtnRef.current && !closeBtnRef.current.disabled
        ? closeBtnRef.current
        : dialogRef.current
          ? getFocusableElements(dialogRef.current)[0] || dialogRef.current
          : null;
    target?.focus();
  }, []);

  // Capture-phase Escape, Tab focus trap, and block background ⌘J/Ctrl+J
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        handleClose();
        return;
      }
      if (e.key === 'Tab') {
        const dialog = dialogRef.current;
        if (!dialog) return;
        const focusables = getFocusableElements(dialog);
        if (focusables.length === 0) {
          e.preventDefault();
          dialog.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;
        const inside = Boolean(active && dialog.contains(active));
        if (e.shiftKey) {
          if (!inside || active === first || active === dialog) {
            e.preventDefault();
            last.focus();
          }
        } else if (!inside || active === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [handleClose]);

  const triggerCopy = async (target: CopyTarget, text: string) => {
    if (!text) return;
    const opSeq = ++copyOpSeqRef.current;
    const isStillValid = () => mountedRef.current && copyOpSeqRef.current === opSeq;
    const ok = await copyToClipboard(text, isStillValid);
    if (!isStillValid()) return;
    if (!ok) {
      onToastRef.current(t.mcpCopyFailed);
      return;
    }
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    setCopiedTarget(target);
    onToastRef.current(t.sourcePullCopied);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) {
        setCopiedTarget(prev => (prev === target ? null : prev));
      }
    }, 1500);
  };

  const reconcileProjectState = async (targetProjectId: string, seq: number): Promise<boolean> => {
    const recCtrl = new AbortController();
    reconcileCtrlRef.current = recCtrl;
    const recTimer = window.setTimeout(() => recCtrl.abort(), RECONCILE_TIMEOUT_MS);
    try {
      const latest = await api.getProject(targetProjectId, recCtrl.signal);
      if (!mountedRef.current || opSeqRef.current !== seq || projectIdRef.current !== targetProjectId) {
        return false;
      }
      onUpdatedRef.current(latest.project);
      return true;
    } catch {
      return false;
    } finally {
      window.clearTimeout(recTimer);
      if (reconcileCtrlRef.current === recCtrl) {
        reconcileCtrlRef.current = null;
      }
    }
  };

  const handleMutationError = async (
    err: unknown,
    timedOut: boolean,
    ctrl: AbortController,
    targetProjectId: string,
    seq: number,
    fallbackMsg: string
  ) => {
    if (!mountedRef.current || opSeqRef.current !== seq || projectIdRef.current !== targetProjectId) {
      return;
    }
    if (timedOut || ctrl.signal.aborted || isAbortError(err)) {
      const synced = await reconcileProjectState(targetProjectId, seq);
      if (!mountedRef.current || opSeqRef.current !== seq || projectIdRef.current !== targetProjectId) {
        return;
      }
      setError(synced ? t.sourcePullTimeoutSynced : t.sourcePullTimeoutFailed);
      return;
    }
    setError(err instanceof Error && err.message ? err.message : fallbackMsg);
  };

  const runCreateOrRotate = async (kind: 'generate' | 'rotate') => {
    if (busyRef.current !== null) return;
    clearConfirm(false);
    setConfirmLiveMessage('');
    clearCopyFeedback();
    const targetProjectId = project.id;
    const seq = ++opSeqRef.current;
    const ctrl = new AbortController();
    activeCtrlRef.current = ctrl;
    let timedOut = false;
    const timerId = window.setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, MUTATION_TIMEOUT_MS);

    busyRef.current = kind;
    setBusyAction(kind);
    setError(null);
    try {
      const res = await api.createSourcePullKey(targetProjectId, ctrl.signal);
      window.clearTimeout(timerId);
      if (!mountedRef.current || opSeqRef.current !== seq || projectIdRef.current !== targetProjectId) {
        return;
      }
      const nextSp = resolveSourcePull(res.project.sourcePull);
      const hasExplicitMcpUrl = typeof res.mcpUrl === 'string' && res.mcpUrl.trim().length > 0;
      const safeUrl = hasExplicitMcpUrl
        ? normalizeSafeMcpUrl(res.mcpUrl)
        : resolveDefaultMcpUrl(res.project, appOrigin);
      const issuedPrefix = res.prefix || nextSp.keyPrefix || '';
      const issuedCreatedAt =
        typeof res.createdAt === 'number' && Number.isFinite(res.createdAt)
          ? res.createdAt
          : nextSp.keyCreatedAt || 0;

      setServerMcpUrl(
        hasExplicitMcpUrl
          ? { projectId: targetProjectId, url: res.mcpUrl.trim() }
          : safeUrl
            ? { projectId: targetProjectId, url: safeUrl }
            : null
      );
      onUpdatedRef.current(res.project);
      setFreshToken({
        projectId: targetProjectId,
        token: res.token,
        prefix: issuedPrefix,
        createdAt: issuedCreatedAt,
        mcpUrl: safeUrl
      });
      onToastRef.current(t.sourcePullKeyGenerated);
    } catch (err: unknown) {
      window.clearTimeout(timerId);
      await handleMutationError(err, timedOut, ctrl, targetProjectId, seq, 'Request failed');
    } finally {
      window.clearTimeout(timerId);
      if (activeCtrlRef.current === ctrl) activeCtrlRef.current = null;
      if (busyRef.current === kind && opSeqRef.current === seq) busyRef.current = null;
      if (mountedRef.current && opSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  };

  const runToggleEnabled = async () => {
    if (busyRef.current !== null) return;
    clearConfirm(false);
    setConfirmLiveMessage('');
    const targetProjectId = project.id;
    const seq = ++opSeqRef.current;
    const ctrl = new AbortController();
    activeCtrlRef.current = ctrl;
    let timedOut = false;
    const timerId = window.setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, MUTATION_TIMEOUT_MS);

    busyRef.current = 'toggle';
    setBusyAction('toggle');
    setError(null);
    try {
      const res = await api.updateSettings(
        targetProjectId,
        { sourcePullEnabled: !sp.enabled },
        ctrl.signal
      );
      window.clearTimeout(timerId);
      if (!mountedRef.current || opSeqRef.current !== seq || projectIdRef.current !== targetProjectId) {
        return;
      }
      onUpdatedRef.current(res.project);
    } catch (err: unknown) {
      window.clearTimeout(timerId);
      await handleMutationError(err, timedOut, ctrl, targetProjectId, seq, 'Update failed');
    } finally {
      window.clearTimeout(timerId);
      if (activeCtrlRef.current === ctrl) activeCtrlRef.current = null;
      if (busyRef.current === 'toggle' && opSeqRef.current === seq) busyRef.current = null;
      if (mountedRef.current && opSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  };

  const runRevoke = async () => {
    if (busyRef.current !== null) return;
    clearConfirm(false);
    setConfirmLiveMessage('');
    clearCopyFeedback();
    const targetProjectId = project.id;
    const seq = ++opSeqRef.current;
    const ctrl = new AbortController();
    activeCtrlRef.current = ctrl;
    let timedOut = false;
    const timerId = window.setTimeout(() => {
      timedOut = true;
      ctrl.abort();
    }, MUTATION_TIMEOUT_MS);

    busyRef.current = 'revoke';
    setBusyAction('revoke');
    setError(null);
    try {
      const res = await api.revokeSourcePullKey(targetProjectId, ctrl.signal);
      window.clearTimeout(timerId);
      if (!mountedRef.current || opSeqRef.current !== seq || projectIdRef.current !== targetProjectId) {
        return;
      }
      setFreshToken(null);
      onUpdatedRef.current(res.project);
      onToastRef.current(t.sourcePullKeyRevoked);
    } catch (err: unknown) {
      window.clearTimeout(timerId);
      await handleMutationError(err, timedOut, ctrl, targetProjectId, seq, 'Revoke failed');
    } finally {
      window.clearTimeout(timerId);
      if (activeCtrlRef.current === ctrl) activeCtrlRef.current = null;
      if (busyRef.current === 'revoke' && opSeqRef.current === seq) busyRef.current = null;
      if (mountedRef.current && opSeqRef.current === seq) {
        setBusyAction(null);
      }
    }
  };

  const handleTwoStepAction = (e: React.MouseEvent, action: ConfirmAction) => {
    e.stopPropagation();
    if (busyRef.current !== null) return;
    if (pendingConfirmRef.current !== action) {
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
      pendingConfirmRef.current = action;
      confirmArmedAtRef.current = Date.now();
      setPendingConfirm(action);
      setConfirmLiveMessage(t.sourcePullConfirmArmed);
      confirmTimerRef.current = window.setTimeout(() => {
        confirmTimerRef.current = null;
        if (mountedRef.current && pendingConfirmRef.current === action) {
          pendingConfirmRef.current = null;
          confirmArmedAtRef.current = 0;
          setPendingConfirm(null);
          setConfirmLiveMessage(confirmCancelledTextRef.current);
        }
      }, CONFIRM_RESET_MS);
      return;
    }
    if (Date.now() - confirmArmedAtRef.current < CONFIRM_ARM_GUARD_MS) {
      return;
    }
    if (action === 'rotate') {
      void runCreateOrRotate('rotate');
    } else {
      void runRevoke();
    }
  };

  const isBusy = busyAction !== null;
  const safeFreshMcpUrl = visibleFreshToken ? normalizeSafeMcpUrl(visibleFreshToken.mcpUrl) : '';
  const canCopyFreshMcpConfig = Boolean(safeFreshMcpUrl);
  const safeTemplateMcpUrl = normalizeSafeMcpUrl(effectiveMcpUrl);
  const canCopyTemplateMcpConfig = Boolean(safeTemplateMcpUrl);

  return (
    <div className="lg-modal-layer" role="presentation" onClick={e => e.stopPropagation()}>
      <div className="lg-modal-backdrop" onClick={handleClose} />
      <div
        ref={dialogRef}
        className="lg-modal lg-sp-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lg-sp-modal-title"
        tabIndex={-1}
        onClick={() => clearConfirm(true)}
      >
        <div className="lg-modal-head">
          <div className="lg-mcp-head-title">
            <span className="lg-mcp-head-icon">
              <Icon name="key" size={15} />
            </span>
            <div className="lg-mcp-head-text">
              <strong id="lg-sp-modal-title">{t.sourcePullTitle}</strong>
              <span className="lg-mcp-head-sub">{t.sourcePullSub}</span>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="lg-icon-btn"
            aria-label={t.closeBtn}
            disabled={isBusy}
            onClick={handleClose}
          >
            <Icon name="close" />
          </button>
        </div>

        <div className="lg-modal-body lg-sp-body">
          <div className="lg-sr-only" role="status" aria-live="polite" aria-atomic="true">
            {confirmLiveMessage}
          </div>

          {error && (
            <div className="lg-mcp-inline-err" role="alert">
              {error}
            </div>
          )}

          {visibleFreshToken !== null ? (
            /* State 2: Just generated / rotated (once-only plaintext view) */
            <section className="lg-sp-section">
              <div className="lg-sp-token-box">
                <div className="lg-sp-token-head">
                  <div className="lg-sp-token-badges">
                    <span className="lg-sp-once-badge" role="status">
                      {t.sourcePullOnceBadge}
                    </span>
                    {sp.enabled && (
                      <span className="lg-sp-active-pill">
                        <span className="lg-sp-active-dot" aria-hidden="true" />
                        {t.sourcePullActiveBadge}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className={`lg-btn-ghost lg-btn-xs lg-sp-copy-btn ${
                      copiedTarget === 'key' ? 'is-copied' : ''
                    }`}
                    onClick={() => triggerCopy('key', visibleFreshToken.token)}
                  >
                    <span className="lg-with-icon">
                      <Icon name={copiedTarget === 'key' ? 'check' : 'copy'} size={12} />
                      {copiedTarget === 'key' ? t.sourcePullCopied : t.sourcePullCopyKey}
                    </span>
                  </button>
                </div>
                <code className="lg-sp-token-code" aria-label={t.sourcePullTitle}>
                  {visibleFreshToken.token}
                </code>
              </div>

              <div className="lg-sp-copy-grid">
                <button
                  type="button"
                  className={`lg-btn-ghost lg-btn-sm lg-sp-copy-btn ${
                    copiedTarget === 'link' ? 'is-copied' : ''
                  }`}
                  onClick={() =>
                    triggerCopy('link', buildShareLinkWithKey(project.shareUrl, visibleFreshToken.token, lang))
                  }
                >
                  <span className="lg-with-icon">
                    <Icon name={copiedTarget === 'link' ? 'check' : 'copy'} size={13} />
                    {copiedTarget === 'link' ? t.sourcePullCopied : t.sourcePullCopyLink}
                  </span>
                </button>
                <button
                  type="button"
                  className={`lg-btn-ghost lg-btn-sm lg-sp-copy-btn ${
                    copiedTarget === 'config' ? 'is-copied' : ''
                  }`}
                  disabled={!canCopyFreshMcpConfig}
                  onClick={() => {
                    if (!canCopyFreshMcpConfig) return;
                    void triggerCopy(
                      'config',
                      buildMcpConfigJson(safeFreshMcpUrl, visibleFreshToken.token)
                    );
                  }}
                >
                  <span className="lg-with-icon">
                    <Icon name={copiedTarget === 'config' ? 'check' : 'copy'} size={13} />
                    {copiedTarget === 'config' ? t.sourcePullCopied : t.sourcePullCopyConfig}
                  </span>
                </button>
              </div>

              {!canCopyFreshMcpConfig && (
                <p className="lg-sp-https-hint" role="note">
                  {t.sourcePullHttpsRequired}
                </p>
              )}

              <div className="lg-sp-scope-note">
                <Icon name="shield" size={13} />
                <span>{t.sourcePullScopeNote}</span>
              </div>

              <div className="lg-sp-footer-end">
                <button
                  type="button"
                  className="lg-btn-primary"
                  onClick={() => {
                    clearCopyFeedback();
                    setFreshToken(null);
                  }}
                >
                  <span className="lg-with-icon">
                    <Icon name="check" size={13} />
                    {t.sourcePullSaved}
                  </span>
                </button>
              </div>
            </section>
          ) : !sp.hasKey ? (
            /* State 1: No key yet */
            <section className="lg-sp-section">
              <div className="lg-sp-scope-note">
                <Icon name="shield" size={13} />
                <span>{t.sourcePullScopeNote}</span>
              </div>

              <button
                type="button"
                className="lg-btn-primary lg-sp-generate-btn"
                disabled={isBusy}
                onClick={() => runCreateOrRotate('generate')}
              >
                <span className="lg-with-icon">
                  <Icon name="key" size={14} />
                  {t.sourcePullGenerate}
                </span>
              </button>

              <p className="lg-sp-once-note">{t.sourcePullOnceNote}</p>
            </section>
          ) : (
            /* State 3: Key exists */
            <section className="lg-sp-section">
              <div className="lg-sp-status-card">
                <div className="lg-sp-status-top">
                  <code className="lg-mcp-prefix">
                    {sp.keyPrefix ? `${sp.keyPrefix}…` : 'lgs_…'}
                  </code>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={sp.enabled}
                    className={`lg-toggle-chip lg-sp-switch-chip ${sp.enabled ? 'active' : ''}`}
                    disabled={isBusy}
                    onClick={e => {
                      e.stopPropagation();
                      void runToggleEnabled();
                    }}
                  >
                    <span>{t.sourcePullEnabledLabel}</span>
                    <span className={`lg-mini-switch ${sp.enabled ? 'on' : ''}`} aria-hidden="true">
                      <span />
                    </span>
                  </button>
                </div>

                <div className="lg-mcp-row-meta">
                  <span>
                    {t.sourcePullCreatedAt}{' '}
                    {sp.keyCreatedAt ? formatDate(sp.keyCreatedAt, lang) : '—'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    {t.sourcePullLastUsed}{' '}
                    {sp.keyLastUsedAt
                      ? formatDateTime(sp.keyLastUsedAt, lang)
                      : t.sourcePullNeverUsed}
                  </span>
                </div>

                {!sp.enabled && (
                  <div className="lg-sp-disabled-note">{t.sourcePullDisabledNote}</div>
                )}
              </div>

              <div className="lg-sp-scope-note">
                <Icon name="shield" size={13} />
                <span>{t.sourcePullScopeNote}</span>
              </div>

              <button
                type="button"
                className={`lg-btn-ghost lg-btn-sm lg-sp-template-btn lg-sp-copy-btn ${
                  copiedTarget === 'template' ? 'is-copied' : ''
                }`}
                disabled={!canCopyTemplateMcpConfig}
                onClick={() => {
                  if (!canCopyTemplateMcpConfig) return;
                  void triggerCopy(
                    'template',
                    buildMcpConfigJson(safeTemplateMcpUrl, KEY_PLACEHOLDER)
                  );
                }}
              >
                <span className="lg-with-icon">
                  <Icon name={copiedTarget === 'template' ? 'check' : 'copy'} size={13} />
                  {copiedTarget === 'template' ? t.sourcePullCopied : t.sourcePullCopyConfigTemplate}
                </span>
              </button>

              {!canCopyTemplateMcpConfig && (
                <p className="lg-sp-https-hint" role="note">
                  {t.sourcePullHttpsRequired}
                </p>
              )}

              <div className="lg-sp-actions-row">
                <button
                  type="button"
                  className={`lg-sp-action-btn ${
                    pendingConfirm === 'rotate' ? 'is-confirming-warn' : ''
                  }`}
                  disabled={isBusy}
                  onClick={e => handleTwoStepAction(e, 'rotate')}
                >
                  <span className="lg-with-icon">
                    <Icon name="refresh" size={12} />
                    {pendingConfirm === 'rotate'
                      ? sp.enabled
                        ? t.sourcePullRotateConfirm
                        : t.sourcePullRotateEnableConfirm
                      : t.sourcePullRotate}
                  </span>
                </button>
                <button
                  type="button"
                  className={`lg-mcp-revoke-btn ${
                    pendingConfirm === 'revoke' ? 'is-confirming' : ''
                  }`}
                  disabled={isBusy}
                  onClick={e => handleTwoStepAction(e, 'revoke')}
                >
                  {pendingConfirm === 'revoke' ? t.sourcePullRevokeConfirm : t.sourcePullRevoke}
                </button>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
