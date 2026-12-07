import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiRequestError, ApiTokenInfo } from './api';
import { I18N, Lang } from './i18n';
import { Icon } from './Icons';

type ClientTab = 'claude' | 'cursor' | 'codex' | 'generic';
type ExpiryOption = '30' | '90' | '365' | 'never';
type CopyTarget = 'url' | 'config' | 'token' | 'full-config';

export interface McpConnectModalProps {
  lang: Lang;
  onClose: () => void;
  onToast: (msg: string) => void;
  onOpenGuide?: () => void;
}

const TOKEN_PLACEHOLDER = '<YOUR_LINGO_TOKEN>';
const CLIENT_TABS: readonly ClientTab[] = ['claude', 'cursor', 'codex', 'generic'];
const EXPIRY_DAYS_MAP: Record<ExpiryOption, 30 | 90 | 365 | null> = {
  '30': 30,
  '90': 90,
  '365': 365,
  never: null
};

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

function getFallbackMcpUrl(): string {
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return `${window.location.origin}/mcp`;
  }
  return '/mcp';
}

function sanitizeMcpUrl(rawUrl: string): string {
  const fallback = getFallbackMcpUrl();
  if (typeof rawUrl !== 'string') return fallback;
  // Reject control characters (including CR/LF/NUL/DEL) anywhere in the input
  if (/[\u0000-\u001F\u007F-\u009F]/.test(rawUrl)) return fallback;
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return fallback;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return fallback;
    }
    if (!parsed.hostname || parsed.username || parsed.password) {
      return fallback;
    }
    return parsed.href;
  } catch {
    return fallback;
  }
}

function shellSingleQuote(val: string): string {
  return `'${val.replace(/'/g, `'"'"'`)}'`;
}

function tomlString(val: string): string {
  return JSON.stringify(val).replace(/\u007f/g, '\\u007f');
}

function toEpochMs(ts: number): number {
  return ts < 1e12 ? ts * 1000 : ts;
}

function formatDate(ts: number, lang: Lang): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  const date = new Date(toEpochMs(ts));
  if (Number.isNaN(date.getTime())) return '—';
  const locale = lang === 'zh' ? 'zh-CN' : 'en-US';
  try {
    return new Intl.DateTimeFormat(locale, {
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
  const locale = lang === 'zh' ? 'zh-CN' : 'en-US';
  try {
    return new Intl.DateTimeFormat(locale, {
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

async function copyToClipboard(
  text: string,
  isStillValid: () => boolean
): Promise<boolean> {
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

  const prevFocused =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.top = '-9999px';
  textarea.style.left = '-9999px';
  textarea.style.opacity = '0';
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

function buildConfigSnippet(tab: ClientTab, url: string, token: string, lang: Lang): string {
  const safeUrl = sanitizeMcpUrl(url);
  if (tab === 'claude') {
    return `claude mcp add --transport http lingo ${shellSingleQuote(safeUrl)} \\\n  --header ${shellSingleQuote(`Authorization: Bearer ${token}`)}`;
  }
  if (tab === 'codex') {
    const comment =
      lang === 'zh'
        ? '# 或写入 ~/.codex/config.toml:'
        : '# Or add to ~/.codex/config.toml:';
    return [
      `export LINGO_MCP_TOKEN=${shellSingleQuote(token)}`,
      `codex mcp add lingo --url ${shellSingleQuote(safeUrl)} --bearer-token-env-var LINGO_MCP_TOKEN`,
      '',
      comment,
      '# [mcp_servers.lingo]',
      `# url = ${tomlString(safeUrl)}`,
      '# bearer_token_env_var = "LINGO_MCP_TOKEN"'
    ].join('\n');
  }
  // Cursor (~/.cursor/mcp.json) & Generic MCP JSON
  return JSON.stringify(
    {
      mcpServers: {
        lingo: {
          url: safeUrl,
          headers: {
            Authorization: `Bearer ${token}`
          }
        }
      }
    },
    null,
    2
  );
}

export function McpConnectModal({
  lang,
  onClose,
  onToast,
  onOpenGuide
}: McpConnectModalProps) {
  const t = I18N[lang];

  const [clientTab, setClientTab] = useState<ClientTab>('claude');
  const [mcpUrl, setMcpUrl] = useState<string>('');
  const [limit, setLimit] = useState<number | null>(null);
  const [tokens, setTokens] = useState<ApiTokenInfo[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Token creation state (plaintext token exists ONLY in component memory)
  const [tokenName, setTokenName] = useState<string>('');
  const [expiryOption, setExpiryOption] = useState<ExpiryOption>('90');
  const [creating, setCreating] = useState<boolean>(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [newToken, setNewToken] = useState<{ id: string; token: string } | null>(null);

  // Two-stage inline revoke state
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  // Copy button feedback state (1.5s)
  const [copiedKey, setCopiedKey] = useState<CopyTarget | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const tabBtnRefs = useRef<Partial<Record<ClientTab, HTMLButtonElement | null>>>({});

  const mountedRef = useRef<boolean>(true);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onOpenGuideRef = useRef(onOpenGuide);
  onOpenGuideRef.current = onOpenGuide;
  const loadErrorFallbackRef = useRef(t.mcpTokensLoadError);
  loadErrorFallbackRef.current = t.mcpTokensLoadError;
  const creatingCloseBlockedMsgRef = useRef(t.mcpCreatingCloseBlocked);
  creatingCloseBlockedMsgRef.current = t.mcpCreatingCloseBlocked;

  const listReqSeqRef = useRef<number>(0);
  const listAbortRef = useRef<AbortController | null>(null);
  const copyOpSeqRef = useRef<number>(0);
  const creatingRef = useRef<boolean>(false);
  const revokingRef = useRef<boolean>(false);
  const copyTimerRef = useRef<number | null>(null);
  const revokeTimerRef = useRef<number | null>(null);

  const clearRevokeConfirm = useCallback(() => {
    if (revokeTimerRef.current !== null) {
      window.clearTimeout(revokeTimerRef.current);
      revokeTimerRef.current = null;
    }
    setConfirmRevokeId(null);
  }, []);

  const handleClose = useCallback(() => {
    if (creatingRef.current) {
      onToastRef.current(creatingCloseBlockedMsgRef.current);
      return;
    }
    copyOpSeqRef.current += 1;
    setNewToken(null);
    onCloseRef.current();
  }, []);

  const handleOpenGuide = useCallback(() => {
    if (creatingRef.current) {
      onToastRef.current(creatingCloseBlockedMsgRef.current);
      return;
    }
    copyOpSeqRef.current += 1;
    setNewToken(null);
    onOpenGuideRef.current?.();
  }, []);

  const loadTokens = useCallback(async () => {
    if (listAbortRef.current) {
      listAbortRef.current.abort();
    }
    const controller = new AbortController();
    listAbortRef.current = controller;
    const seq = ++listReqSeqRef.current;

    setLoading(true);
    setLoadError(null);

    try {
      const data = await api.listTokens(controller.signal);
      if (!mountedRef.current || controller.signal.aborted || listReqSeqRef.current !== seq) {
        return;
      }
      if (data.mcpUrl) setMcpUrl(sanitizeMcpUrl(data.mcpUrl));
      if (typeof data.limit === 'number') setLimit(data.limit);
      setTokens(Array.isArray(data.tokens) ? data.tokens : []);
    } catch (err: unknown) {
      const isAbort =
        controller.signal.aborted ||
        (typeof err === 'object' &&
          err !== null &&
          (err as { name?: string }).name === 'AbortError');
      if (!mountedRef.current || isAbort || listReqSeqRef.current !== seq) {
        return;
      }
      const message =
        err instanceof Error && err.message ? err.message : loadErrorFallbackRef.current;
      setLoadError(message);
    } finally {
      if (listAbortRef.current === controller) {
        listAbortRef.current = null;
      }
      if (mountedRef.current && listReqSeqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  // Unmount-only cleanup (decoupled from loadTokens & language changes)
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listReqSeqRef.current += 1;
      copyOpSeqRef.current += 1;
      if (listAbortRef.current) {
        listAbortRef.current.abort();
        listAbortRef.current = null;
      }
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      if (revokeTimerRef.current !== null) {
        window.clearTimeout(revokeTimerRef.current);
        revokeTimerRef.current = null;
      }
    };
  }, []);

  // Initial list load
  useEffect(() => {
    void loadTokens();
  }, [loadTokens]);

  // Move focus inside dialog on open
  useEffect(() => {
    const target =
      closeBtnRef.current && !closeBtnRef.current.disabled
        ? closeBtnRef.current
        : dialogRef.current
          ? getFocusableElements(dialogRef.current)[0] || dialogRef.current
          : null;
    target?.focus();
  }, []);

  // Capture-phase keyboard handling: focus trap (Tab), Escape guard, block background ⌘J/Ctrl+J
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

  const effectiveMcpUrl = useMemo(() => sanitizeMcpUrl(mcpUrl), [mcpUrl]);

  const newTokenPlaintext = newToken?.token || null;

  const configSnippet = useMemo(
    () =>
      buildConfigSnippet(
        clientTab,
        effectiveMcpUrl,
        newTokenPlaintext || TOKEN_PLACEHOLDER,
        lang
      ),
    [clientTab, effectiveMcpUrl, newTokenPlaintext, lang]
  );

  const clientHint = useMemo(() => {
    if (clientTab === 'claude') return t.mcpClientHintClaude;
    if (clientTab === 'cursor') return t.mcpClientHintCursor;
    if (clientTab === 'codex') return t.mcpClientHintCodex;
    return t.mcpClientHintGeneric;
  }, [
    clientTab,
    t.mcpClientHintClaude,
    t.mcpClientHintCursor,
    t.mcpClientHintCodex,
    t.mcpClientHintGeneric
  ]);

  const selectClientTab = useCallback((nextTab: ClientTab, moveFocus = false) => {
    copyOpSeqRef.current += 1;
    setClientTab(nextTab);
    if (moveFocus) {
      tabBtnRefs.current[nextTab]?.focus();
    }
  }, []);

  const handleTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    let nextIndex: number | null = null;
    if (e.key === 'ArrowRight') {
      nextIndex = (currentIndex + 1) % CLIENT_TABS.length;
    } else if (e.key === 'ArrowLeft') {
      nextIndex = (currentIndex - 1 + CLIENT_TABS.length) % CLIENT_TABS.length;
    } else if (e.key === 'Home') {
      nextIndex = 0;
    } else if (e.key === 'End') {
      nextIndex = CLIENT_TABS.length - 1;
    }
    if (nextIndex !== null) {
      e.preventDefault();
      selectClientTab(CLIENT_TABS[nextIndex], true);
    }
  };

  const triggerCopy = async (key: CopyTarget, text: string) => {
    const opSeq = ++copyOpSeqRef.current;
    const isStillValid = () => mountedRef.current && copyOpSeqRef.current === opSeq;
    const ok = await copyToClipboard(text, isStillValid);
    if (!isStillValid()) return;
    if (!ok) {
      onToast(t.mcpCopyFailed);
      return;
    }
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    setCopiedKey(key);
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) {
        setCopiedKey(prev => (prev === key ? null : prev));
      }
    }, 1500);
  };

  const handleCreateToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creatingRef.current) return;

    const trimmed = tokenName.trim();
    if (!trimmed) {
      setCreateError(t.mcpTokenNameRequired);
      return;
    }

    const expiresInDays = EXPIRY_DAYS_MAP[expiryOption];
    creatingRef.current = true;
    setCreating(true);
    setCreateError(null);

    try {
      const created = await api.createToken(trimmed, expiresInDays);
      if (!mountedRef.current) return;
      // Invalidate any earlier in-flight listTokens() request before optimistic prepend & refresh
      listReqSeqRef.current += 1;
      if (listAbortRef.current) {
        listAbortRef.current.abort();
        listAbortRef.current = null;
      }
      copyOpSeqRef.current += 1;
      if (created.mcpUrl) setMcpUrl(sanitizeMcpUrl(created.mcpUrl));
      setNewToken({ id: created.tokenInfo.id, token: created.token });
      setTokenName('');
      setTokens(prev => [
        created.tokenInfo,
        ...prev.filter(item => item.id !== created.tokenInfo.id)
      ]);
      onToast(t.mcpTokenCreatedToast);
      void loadTokens();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const reqErr = err as ApiRequestError | null;
      const code = reqErr?.code || '';
      const msg = reqErr?.message || '';
      if (reqErr?.status === 409 && code === 'TOKEN_LIMIT_REACHED') {
        setCreateError(
          limit !== null ? `${t.mcpTokenLimitReached} (${limit})` : t.mcpTokenLimitReached
        );
      } else if (code === 'TOKEN_NAME_REQUIRED' || msg.includes('TOKEN_NAME_REQUIRED')) {
        setCreateError(t.mcpTokenNameRequired);
      } else if (code === 'INVALID_EXPIRY' || msg.includes('INVALID_EXPIRY')) {
        setCreateError(t.mcpInvalidExpiry);
      } else {
        setCreateError(msg || 'Failed');
      }
    } finally {
      creatingRef.current = false;
      if (mountedRef.current) {
        setCreating(false);
      }
    }
  };

  const handleRevokeClick = async (e: React.MouseEvent, token: ApiTokenInfo) => {
    e.stopPropagation();
    if (revokingRef.current) return;

    const targetId = token.id;

    if (confirmRevokeId !== targetId) {
      if (revokeTimerRef.current !== null) {
        window.clearTimeout(revokeTimerRef.current);
      }
      setConfirmRevokeId(targetId);
      revokeTimerRef.current = window.setTimeout(() => {
        revokeTimerRef.current = null;
        if (mountedRef.current) {
          setConfirmRevokeId(prev => (prev === targetId ? null : prev));
        }
      }, 3000);
      return;
    }

    // Second click confirms revoke
    clearRevokeConfirm();
    revokingRef.current = true;
    setRevokingId(targetId);
    try {
      const res = await api.revokeToken(targetId);
      if (!mountedRef.current) return;
      if (!res || res.ok !== true || res.id !== targetId) {
        throw new Error(t.mcpRevokeFailed);
      }
      listReqSeqRef.current += 1;
      if (listAbortRef.current) {
        listAbortRef.current.abort();
        listAbortRef.current = null;
      }
      copyOpSeqRef.current += 1;
      setNewToken(prev => (prev && prev.id === targetId ? null : prev));
      setTokens(prev => prev.filter(item => item.id !== targetId));
      setCreateError(null);
      onToast(t.mcpRevokedToast);
      await loadTokens();
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error && err.message ? err.message : t.mcpRevokeFailed;
      onToast(msg);
    } finally {
      revokingRef.current = false;
      if (mountedRef.current) {
        setRevokingId(null);
      }
    }
  };

  const nowMs = Date.now();

  return (
    <div
      className="lg-modal-layer"
      role="presentation"
      onClick={e => e.stopPropagation()}
    >
      <div className="lg-modal-backdrop" onClick={handleClose} />
      <div
        ref={dialogRef}
        className="lg-modal lg-modal-wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="lg-mcp-modal-title"
        tabIndex={-1}
        onClick={clearRevokeConfirm}
      >
        <div className="lg-modal-head">
          <div className="lg-mcp-head-title">
            <span className="lg-mcp-head-icon">
              <Icon name="plug" size={15} />
            </span>
            <div className="lg-mcp-head-text">
              <strong id="lg-mcp-modal-title">{t.mcpModalTitle}</strong>
              <span className="lg-mcp-head-sub">{t.mcpModalSub}</span>
            </div>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="lg-icon-btn"
            aria-label={t.closeBtn}
            disabled={creating}
            title={creating ? t.mcpCreatingCloseBlocked : t.closeBtn}
            onClick={handleClose}
          >
            <Icon name="close" />
          </button>
        </div>

        <div className="lg-modal-body lg-mcp-body">
          {/* ① Endpoint & One-Click Client Setup */}
          <section className="lg-mcp-section">
            <div className="lg-mcp-section-head">
              <h3 className="lg-mcp-section-title">{t.mcpSectionConfig}</h3>
              {newToken && (
                <span className="lg-mcp-filled-badge">
                  <Icon name="check" size={11} />
                  {t.mcpTokenFilledBadge}
                </span>
              )}
            </div>

            <div className="lg-mcp-endpoint-row">
              <div className="lg-mcp-endpoint-meta">
                <span className="lg-mcp-endpoint-label">{t.mcpEndpointLabel}</span>
                <code className="lg-mcp-endpoint-url" title={effectiveMcpUrl}>
                  {effectiveMcpUrl}
                </code>
              </div>
              <button
                type="button"
                className={`lg-btn-ghost lg-btn-sm lg-mcp-copy-btn ${
                  copiedKey === 'url' ? 'is-copied' : ''
                }`}
                onClick={() => triggerCopy('url', effectiveMcpUrl)}
              >
                <span className="lg-with-icon">
                  <Icon name={copiedKey === 'url' ? 'check' : 'copy'} size={13} />
                  {copiedKey === 'url' ? t.copied : t.mcpCopyUrl}
                </span>
              </button>
            </div>

            <div className="lg-mcp-tabs-wrap">
              <div className="lg-mcp-tabs" role="tablist" aria-label={t.mcpSectionConfig}>
                {(
                  [
                    { id: 'claude', label: t.mcpTabClaude },
                    { id: 'cursor', label: t.mcpTabCursor },
                    { id: 'codex', label: t.mcpTabCodex },
                    { id: 'generic', label: t.mcpTabGeneric }
                  ] as const
                ).map((tab, index) => (
                  <button
                    key={tab.id}
                    ref={el => {
                      tabBtnRefs.current[tab.id] = el;
                    }}
                    id={`lg-mcp-tab-${tab.id}`}
                    type="button"
                    role="tab"
                    tabIndex={clientTab === tab.id ? 0 : -1}
                    aria-selected={clientTab === tab.id}
                    aria-controls="lg-mcp-tabpanel"
                    className={`lg-mcp-tab ${clientTab === tab.id ? 'active' : ''}`}
                    onClick={() => selectClientTab(tab.id)}
                    onKeyDown={e => handleTabKeyDown(e, index)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            <div
              id="lg-mcp-tabpanel"
              role="tabpanel"
              aria-labelledby={`lg-mcp-tab-${clientTab}`}
              className="lg-mcp-code"
            >
              <div className="lg-mcp-code-head">
                <span className="lg-mcp-code-hint">{clientHint}</span>
                <button
                  type="button"
                  className={`lg-btn-ghost lg-btn-xs lg-mcp-code-copy ${
                    copiedKey === 'config' ? 'is-copied' : ''
                  }`}
                  onClick={() => triggerCopy('config', configSnippet)}
                >
                  <span className="lg-with-icon">
                    <Icon name={copiedKey === 'config' ? 'check' : 'copy'} size={12} />
                    {copiedKey === 'config' ? t.copied : t.mcpCopyConfig}
                  </span>
                </button>
              </div>
              <pre className="lg-mcp-pre">
                <code>{configSnippet}</code>
              </pre>
            </div>
          </section>

          {/* ② Create New Token */}
          <section className="lg-mcp-section">
            <div className="lg-mcp-section-head">
              <h3 className="lg-mcp-section-title">{t.mcpSectionCreate}</h3>
            </div>

            <form className="lg-mcp-create-form" onSubmit={handleCreateToken} noValidate>
              <div className="lg-mcp-create-grid">
                <div className="lg-mcp-field lg-mcp-field-name">
                  <label className="lg-settings-label" htmlFor="lg-mcp-token-name">
                    {t.mcpTokenNameLabel}
                  </label>
                  <input
                    id="lg-mcp-token-name"
                    className="lg-settings-input lg-mcp-input"
                    type="text"
                    required
                    maxLength={64}
                    placeholder={t.mcpTokenNamePlaceholder}
                    disabled={creating}
                    value={tokenName}
                    onChange={e => {
                      setTokenName(e.target.value);
                      if (createError) setCreateError(null);
                    }}
                  />
                </div>

                <div className="lg-mcp-field lg-mcp-field-expiry">
                  <label className="lg-settings-label" htmlFor="lg-mcp-token-expiry">
                    {t.mcpExpiryLabel}
                  </label>
                  <select
                    id="lg-mcp-token-expiry"
                    className="lg-settings-input lg-mcp-select"
                    disabled={creating}
                    value={expiryOption}
                    onChange={e => setExpiryOption(e.target.value as ExpiryOption)}
                  >
                    <option value="30">{t.mcpExpiry30}</option>
                    <option value="90">{t.mcpExpiry90}</option>
                    <option value="365">{t.mcpExpiry365}</option>
                    <option value="never">{t.mcpExpiryNever}</option>
                  </select>
                </div>

                <div className="lg-mcp-field-submit">
                  <button
                    type="submit"
                    className="lg-btn-primary lg-mcp-create-btn"
                    disabled={creating}
                  >
                    <span className="lg-with-icon">
                      <Icon name="key" size={13} />
                      {creating ? t.mcpCreatingBtn : t.mcpCreateBtn}
                    </span>
                  </button>
                </div>
              </div>

              {createError && (
                <div className="lg-mcp-inline-err" role="alert">
                  {createError}
                </div>
              )}
            </form>

            {newToken && (
              <div className="lg-mcp-token-box" role="status" aria-live="polite">
                <div className="lg-mcp-token-box-head">
                  <strong>{t.mcpCreatedTitle}</strong>
                </div>

                <div className="lg-mcp-token-value-row">
                  <input
                    className="lg-mcp-token-input"
                    type="text"
                    readOnly
                    value={newToken.token}
                    aria-label={t.mcpCreatedTitle}
                    onFocus={e => e.currentTarget.select()}
                  />
                  <div className="lg-mcp-token-actions">
                    <button
                      type="button"
                      className={`lg-btn-primary lg-btn-sm ${
                        copiedKey === 'token' ? 'is-copied' : ''
                      }`}
                      onClick={() => triggerCopy('token', newToken.token)}
                    >
                      <span className="lg-with-icon">
                        <Icon name={copiedKey === 'token' ? 'check' : 'copy'} size={13} />
                        {copiedKey === 'token' ? t.copied : t.mcpCopyToken}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={`lg-btn-ghost lg-btn-sm ${
                        copiedKey === 'full-config' ? 'is-copied' : ''
                      }`}
                      onClick={() => triggerCopy('full-config', configSnippet)}
                    >
                      <span className="lg-with-icon">
                        <Icon name={copiedKey === 'full-config' ? 'check' : 'copy'} size={13} />
                        {copiedKey === 'full-config' ? t.copied : t.mcpCopyFullConfig}
                      </span>
                    </button>
                  </div>
                </div>

                <div className="lg-mcp-warn">
                  <Icon name="shield" size={13} />
                  <span>{t.mcpCreatedWarn}</span>
                </div>
              </div>
            )}
          </section>

          {/* ③ Issued Tokens List */}
          <section className="lg-mcp-section">
            <div className="lg-mcp-section-head">
              <h3 className="lg-mcp-section-title">{t.mcpSectionTokens}</h3>
              {limit !== null && (
                <span className="lg-mcp-count-pill">
                  {tokens.length} / {limit}
                </span>
              )}
            </div>

            {loading && tokens.length === 0 ? (
              <div className="lg-mcp-list-state">{t.mcpTokensLoading}</div>
            ) : loadError && tokens.length === 0 ? (
              <div className="lg-mcp-list-state is-error">
                <span>{loadError}</span>
                <button
                  type="button"
                  className="lg-btn-ghost lg-btn-xs"
                  onClick={() => loadTokens()}
                >
                  {t.mcpRetry}
                </button>
              </div>
            ) : tokens.length === 0 ? (
              <div className="lg-mcp-list-state">{t.mcpTokensEmpty}</div>
            ) : (
              <div className="lg-mcp-list">
                {loadError && (
                  <div className="lg-mcp-list-state is-error">
                    <span>{loadError}</span>
                    <button
                      type="button"
                      className="lg-btn-ghost lg-btn-xs"
                      onClick={() => loadTokens()}
                    >
                      {t.mcpRetry}
                    </button>
                  </div>
                )}
                {tokens.map(token => {
                  const isExpired =
                    token.expiresAt !== null && toEpochMs(token.expiresAt) <= nowMs;
                  const isConfirming = confirmRevokeId === token.id;
                  const isRevoking = revokingId === token.id;

                  return (
                    <div className="lg-mcp-row" key={token.id}>
                      <div className="lg-mcp-row-main">
                        <div className="lg-mcp-row-top">
                          <strong className="lg-mcp-row-name" title={token.name}>
                            {token.name}
                          </strong>
                          <code className="lg-mcp-prefix">{token.prefix}…</code>
                          {isExpired && (
                            <span className="lg-mcp-expired-badge">{t.mcpExpiredBadge}</span>
                          )}
                        </div>
                        <div className="lg-mcp-row-meta">
                          <span>
                            {t.mcpCreatedAt} {formatDate(token.createdAt, lang)}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span>
                            {t.mcpLastUsedAt}{' '}
                            {token.lastUsedAt
                              ? formatDateTime(token.lastUsedAt, lang)
                              : t.mcpNeverUsed}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className={isExpired ? 'is-expired' : undefined}>
                            {t.mcpExpiresAt}{' '}
                            {token.expiresAt === null
                              ? t.mcpNeverExpires
                              : formatDate(token.expiresAt, lang)}
                          </span>
                        </div>
                      </div>

                      <button
                        type="button"
                        className={`lg-mcp-revoke-btn ${isConfirming ? 'is-confirming' : ''}`}
                        disabled={isRevoking}
                        onClick={e => handleRevokeClick(e, token)}
                      >
                        {isRevoking
                          ? t.mcpRevoking
                          : isConfirming
                            ? t.mcpRevokeConfirm
                            : t.mcpRevokeBtn}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <div className="lg-mcp-security-hint">
            <Icon name="shield" size={13} />
            <span>{t.mcpSecurityHint}</span>
          </div>

          {onOpenGuide && (
            <div className="lg-mcp-guide-link-bar">
              <button
                type="button"
                className="lg-mcp-guide-link-btn"
                disabled={creating}
                onClick={handleOpenGuide}
              >
                <span className="lg-with-icon">
                  <Icon name="sparkles" size={13} />
                  <span>{t.mcpModalOpenGuide}</span>
                </span>
                <span aria-hidden="true">→</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
