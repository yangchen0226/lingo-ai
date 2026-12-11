import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  ProjectDetail,
  VersionDiffPayload,
  VersionDiffSummary,
  VersionItem,
  VersionSourceChannel
} from './api';
import { I18N, Lang } from './i18n';
import { Icon } from './Icons';

export function formatRelativeTime(ts: number, lang: Lang): string {
  if (!ts || !Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return lang === 'zh' ? '刚刚' : 'just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return lang === 'zh' ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return lang === 'zh' ? `${diffHour} 小时前` : `${diffHour}h ago`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay === 1) return lang === 'zh' ? '昨天' : 'Yesterday';
  if (diffDay < 7) return lang === 'zh' ? `${diffDay} 天前` : `${diffDay}d ago`;
  if (diffDay < 14) return lang === 'zh' ? '上周' : 'Last week';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  if (d.getFullYear() === new Date().getFullYear()) {
    return `${mm}-${dd}`;
  }
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export function formatFullDateTime(ts: number, lang: Lang): string {
  if (!ts || !Number.isFinite(ts)) return '';
  try {
    return new Intl.DateTimeFormat(lang === 'zh' ? 'zh-CN' : 'en-US', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(ts));
  } catch {
    return new Date(ts).toISOString();
  }
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb >= 100 ? Math.round(kb) : kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}

export function formatBytesDelta(delta: number): string {
  if (!Number.isFinite(delta) || delta === 0) return '0 B';
  const sign = delta > 0 ? '+' : '-';
  return `${sign}${formatFileSize(Math.abs(delta))}`;
}

export function sourceChannelLabel(
  channel: VersionSourceChannel | undefined,
  lang: Lang
): { label: string; tone: string } | null {
  if (!channel) return null;
  const t = I18N[lang];
  switch (channel) {
    case 'mcp':
      return { label: t.gitSourceMcp, tone: 'mcp' };
    case 'web':
      return { label: t.gitSourceWeb, tone: 'web' };
    case 'sample':
      return { label: t.gitSourceSample, tone: 'sample' };
    case 'rollback':
      return { label: t.gitSourceRollback, tone: 'rollback' };
    case 'import':
      return { label: t.gitSourceImport, tone: 'import' };
    default:
      return null;
  }
}

export function getCommitDisplayTitle(v: VersionItem, lang: Lang): string {
  const t = I18N[lang];
  const explicit = v.commitTitle?.trim();
  if (explicit) return explicit;
  if (v.rollbackTargetVersion) {
    return `${t.gitRollbackFrom} v${v.rollbackTargetVersion}`;
  }
  const firstLine = v.changelog?.split('\n')[0]?.trim();
  if (firstLine) return firstLine;
  if (v.versionNum === 1) {
    return t.commitTitlePlaceholderInitial;
  }
  return v.originalFilename || `v${v.versionNum}`;
}

export function renderDiffSummaryPills(
  summary: VersionDiffSummary | null | undefined,
  v: VersionItem,
  lang: Lang,
  compact = false
): React.ReactNode {
  const t = I18N[lang];
  if (!summary) {
    return (
      <span className="lg-git-diff-meta">
        {v.fileCount} {t.gitFilesUnit} · {formatFileSize(v.sizeBytes)}
      </span>
    );
  }

  const isPureInitial =
    v.versionNum === 1 &&
    summary.pagesAdded > 0 &&
    summary.pagesModified === 0 &&
    summary.pagesRemoved === 0;

  if (isPureInitial) {
    return (
      <>
        <span className="lg-git-pill-add">
          +{summary.pagesAdded} {t.gitPagesAdded}
        </span>
        <span className="lg-git-diff-meta">
          · {summary.totalFiles} {t.gitFilesUnit}
        </span>
      </>
    );
  }

  return (
    <>
      <span className={`lg-git-pill-add ${summary.pagesAdded === 0 ? 'is-zero' : ''}`}>
        +{summary.pagesAdded}
        {!compact ? ` ${t.gitPagesAdded}` : ''}
      </span>
      <span className={`lg-git-pill-mod ${summary.pagesModified === 0 ? 'is-zero' : ''}`}>
        ~{summary.pagesModified}
        {!compact ? ` ${t.gitPagesAdded}` : ''}
      </span>
      <span className={`lg-git-pill-del ${summary.pagesRemoved === 0 ? 'is-zero' : ''}`}>
        -{summary.pagesRemoved}
        {!compact ? ` ${t.gitPagesAdded}` : ''}
      </span>
      <span className="lg-git-diff-meta">
        · {summary.totalFiles} {t.gitFilesUnit}
        {summary.bytesDelta !== 0 ? ` ${formatBytesDelta(summary.bytesDelta)}` : ''}
      </span>
    </>
  );
}

const DIFF_CACHE_MAX_ENTRIES = 120;
const HOVER_PREFETCH_DELAY_MS = 120;
const SIDEBAR_IDLE_FALLBACK_MS = 180;

const diffLruCache = new Map<string, VersionDiffPayload>();
const diffInFlightRequests = new Map<string, Promise<VersionDiffPayload | null>>();

export function makeVersionDiffCacheKey(
  projectId: string,
  versionNum: number,
  versionCount: number
): string {
  return `${projectId}:${versionNum}:${versionCount}`;
}

function getCachedDiff(key: string): VersionDiffPayload | undefined {
  const existing = diffLruCache.get(key);
  if (!existing) return undefined;
  // Refresh LRU recency
  diffLruCache.delete(key);
  diffLruCache.set(key, existing);
  return existing;
}

function setCachedDiff(key: string, payload: VersionDiffPayload): void {
  if (diffLruCache.has(key)) {
    diffLruCache.delete(key);
  }
  diffLruCache.set(key, payload);
  if (diffLruCache.size > DIFF_CACHE_MAX_ENTRIES) {
    const oldestKey = diffLruCache.keys().next().value;
    if (oldestKey !== undefined) {
      diffLruCache.delete(oldestKey);
    }
  }
}

let diffCacheGen = 0;

export function clearVersionDiffCache(): void {
  diffCacheGen += 1;
  diffLruCache.clear();
  diffInFlightRequests.clear();
}

export function prefetchVersionDiff(
  projectId: string,
  versionNum: number,
  versionCount: number
): void {
  if (!projectId || !versionNum) return;
  const key = makeVersionDiffCacheKey(projectId, versionNum, versionCount);
  if (diffLruCache.has(key) || diffInFlightRequests.has(key)) return;
  const gen = diffCacheGen;
  const req = api
    .getVersionDiff(projectId, versionNum)
    .then(res => {
      if (diffCacheGen !== gen) return null;
      if (res?.diff) {
        setCachedDiff(key, res.diff);
        return res.diff;
      }
      return null;
    })
    .catch(() => null)
    .finally(() => {
      if (diffCacheGen === gen && diffInFlightRequests.get(key) === req) {
        diffInFlightRequests.delete(key);
      }
    });
  diffInFlightRequests.set(key, req);
}

export interface GitVersionTimelineProps {
  project: ProjectDetail;
  lang: Lang;
  mode?: 'sidebar' | 'workbench';
  previewVersion: number | null;
  uploading?: boolean;
  onOpenHotUpdate: () => void;
  onPreviewVersion: (versionNum: number, pagePath?: string) => void;
  onReturnToHead?: () => void;
  onRequestRollback: (versionNum: number) => void;
  onVersionMetaUpdated: (projectId: string, versionNum: number, updated: VersionItem) => void;
  onToast: (msg: string) => void;
}

export function GitVersionTimeline({
  project,
  lang,
  mode = 'sidebar',
  previewVersion,
  uploading = false,
  onOpenHotUpdate,
  onPreviewVersion,
  onReturnToHead,
  onRequestRollback,
  onVersionMetaUpdated,
  onToast
}: GitVersionTimelineProps) {
  const t = I18N[lang];

  const sortedVersions = useMemo(
    () => [...project.versions].sort((a, b) => b.versionNum - a.versionNum),
    [project.versions]
  );

  const [expandedVersion, setExpandedVersion] = useState<number>(() => {
    if (previewVersion !== null) return previewVersion;
    return project.currentVersion;
  });

  // Hoisted module-level LRU diff cache; local tick triggers re-render on cache fill
  const [, setDiffCacheTick] = useState(0);
  const [diffLoading, setDiffLoading] = useState<Record<string, boolean>>({});
  const [diffError, setDiffError] = useState<Record<string, string>>({});
  const [filesExpanded, setFilesExpanded] = useState<Record<number, boolean>>({});

  // Inline commit editor state
  const [editingVersion, setEditingVersion] = useState<number | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftChangelog, setDraftChangelog] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);

  const mountedRef = useRef(true);
  const userSelectedRef = useRef(false);
  const hoverPrefetchTimerRef = useRef<number | null>(null);
  const activeProjectIdRef = useRef(project.id);
  activeProjectIdRef.current = project.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (hoverPrefetchTimerRef.current !== null) {
        window.clearTimeout(hoverPrefetchTimerRef.current);
        hoverPrefetchTimerRef.current = null;
      }
    };
  }, []);

  // Sync expanded version when project changes or previewVersion changes externally
  useEffect(() => {
    userSelectedRef.current = false;
    setExpandedVersion(previewVersion ?? project.currentVersion);
    setEditingVersion(null);
  }, [project.id, project.currentVersion]);

  useEffect(() => {
    setEditingVersion(null);
  }, [expandedVersion]);

  useEffect(() => {
    if (previewVersion !== null) {
      setExpandedVersion(previewVersion);
    }
  }, [previewVersion]);

  const makeCacheKey = (versionNum: number) =>
    makeVersionDiffCacheKey(project.id, versionNum, project.versions.length);

  const cancelHoverPrefetch = () => {
    if (hoverPrefetchTimerRef.current !== null) {
      window.clearTimeout(hoverPrefetchTimerRef.current);
      hoverPrefetchTimerRef.current = null;
    }
  };

  const scheduleHoverPrefetch = (versionNum: number) => {
    cancelHoverPrefetch();
    const key = makeCacheKey(versionNum);
    if (diffLruCache.has(key) || diffInFlightRequests.has(key)) return;
    const pid = project.id;
    const vCount = project.versions.length;
    hoverPrefetchTimerRef.current = window.setTimeout(() => {
      hoverPrefetchTimerRef.current = null;
      prefetchVersionDiff(pid, versionNum, vCount);
    }, HOVER_PREFETCH_DELAY_MS);
  };

  const fetchDiff = async (versionNum: number, force = false) => {
    const key = makeCacheKey(versionNum);
    if (!force && getCachedDiff(key)) return;

    const existingReq = !force ? diffInFlightRequests.get(key) : undefined;
    if (existingReq) {
      setDiffLoading(prev => (prev[key] ? prev : { ...prev, [key]: true }));
      try {
        const resolved = await existingReq;
        if (!mountedRef.current) return;
        if (resolved) {
          setDiffCacheTick(n => n + 1);
          return;
        }
      } finally {
        if (mountedRef.current) {
          setDiffLoading(prev => (prev[key] ? { ...prev, [key]: false } : prev));
        }
      }
      if (getCachedDiff(key)) return;
    }

    setDiffLoading(prev => ({ ...prev, [key]: true }));
    setDiffError(prev => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });

    const gen = diffCacheGen;
    const req = api
      .getVersionDiff(project.id, versionNum)
      .then(res => {
        if (diffCacheGen !== gen) return null;
        if (res?.diff) {
          setCachedDiff(key, res.diff);
          return res.diff;
        }
        return null;
      })
      .finally(() => {
        if (diffCacheGen === gen && diffInFlightRequests.get(key) === req) {
          diffInFlightRequests.delete(key);
        }
      });

    diffInFlightRequests.set(key, req);

    try {
      const diff = await req;
      if (!mountedRef.current) return;
      if (diff) {
        setDiffCacheTick(n => n + 1);
      }
    } catch (err: any) {
      if (!mountedRef.current) return;
      setDiffError(prev => ({ ...prev, [key]: err?.message || t.gitDiffError }));
    } finally {
      if (mountedRef.current) {
        setDiffLoading(prev => ({ ...prev, [key]: false }));
      }
    }
  };

  // Lazy-load diff whenever expandedVersion changes; in sidebar mode defer initial fetch
  // to browser idle time so it never competes with the live preview iframe asset burst.
  useEffect(() => {
    if (!expandedVersion) return;
    const matched = sortedVersions.find(v => v.versionNum === expandedVersion);
    if (!matched) return;
    const key = makeCacheKey(expandedVersion);
    if (getCachedDiff(key)) return;

    const shouldDefer = mode === 'sidebar' && !userSelectedRef.current;
    if (!shouldDefer) {
      void fetchDiff(expandedVersion);
      return;
    }

    let cancelled = false;
    const trigger = () => {
      if (cancelled) return;
      void fetchDiff(expandedVersion);
    };

    const win = window as Window & {
      requestIdleCallback?: (cb: IdleRequestCallback, opts?: IdleRequestOptions) => number;
      cancelIdleCallback?: (id: number) => void;
    };

    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(trigger, { timeout: 600 });
      return () => {
        cancelled = true;
        win.cancelIdleCallback?.(idleId);
      };
    }

    const timerId = window.setTimeout(trigger, SIDEBAR_IDLE_FALLBACK_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timerId);
    };
  }, [expandedVersion, project.id, project.versions.length, mode]);

  const startEditCommit = (v: VersionItem) => {
    setEditingVersion(v.versionNum);
    setDraftTitle(v.commitTitle || '');
    setDraftChangelog(v.changelog || '');
  };

  const cancelEditCommit = () => {
    setEditingVersion(null);
    setDraftTitle('');
    setDraftChangelog('');
  };

  const handleSaveCommitMeta = async (e: React.FormEvent, versionNum: number) => {
    e.preventDefault();
    if (savingMeta) return;
    const trimmedTitle = draftTitle.trim();
    if (!trimmedTitle) {
      onToast(t.gitCommitTitleRequired);
      return;
    }
    const targetProjectId = project.id;
    setSavingMeta(true);
    try {
      const res = await api.updateVersionMeta(targetProjectId, versionNum, {
        commitTitle: trimmedTitle,
        changelog: draftChangelog.trim()
      });
      if (res?.version) {
        onVersionMetaUpdated(targetProjectId, versionNum, res.version);
      }
      if (activeProjectIdRef.current === targetProjectId) {
        setEditingVersion(null);
      }
      onToast(t.gitCommitUpdated);
    } catch (err: any) {
      onToast(err?.message || 'Update failed');
    } finally {
      setSavingMeta(false);
    }
  };

  return (
    <div className={`lg-git-timeline is-${mode}`}>
      <div className="lg-git-header">
        <div className="lg-git-header-title">
          <Icon name="gitBranch" size={14} />
          <span>
            {t.gitHistoryPrefix} {sortedVersions.length} {t.gitHistoryUnit}
          </span>
        </div>
        <button
          type="button"
          className="lg-git-upload-btn"
          disabled={uploading}
          onClick={onOpenHotUpdate}
        >
          <Icon name="plus" size={13} />
          <span>{t.updateVersion}</span>
        </button>
      </div>

      <div className="lg-git-list" role="list">
        {sortedVersions.map((v, idx) => {
          const isHead = v.versionNum === project.currentVersion;
          const isExpanded = expandedVersion === v.versionNum;
          const isPreviewing = previewVersion === v.versionNum && !isHead;
          const isLast = idx === sortedVersions.length - 1;
          const key = makeCacheKey(v.versionNum);
          const diff = getCachedDiff(key);
          const isLoadingDiff = Boolean(diffLoading[key]);
          const errDiff = diffError[key];
          const source = sourceChannelLabel(v.sourceChannel, lang);
          const titleText = getCommitDisplayTitle(v, lang);
          const effectiveSummary = diff?.summary ?? v.diffSummary;
          const isPurged = Boolean(v.isPurged || diff?.purged);
          const isBaselineUnavailable = Boolean(!isPurged && diff?.baselineUnavailable);
          const showFiles = Boolean(filesExpanded[v.versionNum]);
          const isEditingThis = editingVersion === v.versionNum;
          const effectiveSha = diff?.shortSha || v.shortSha;

          return (
            <div
              key={v.versionNum}
              role="listitem"
              className={`lg-git-item ${isExpanded ? 'is-expanded' : ''} ${
                isHead ? 'is-head' : ''
              } ${isPreviewing ? 'is-previewing' : ''}`}
            >
              {/* Left Vertical Graph Rail */}
              <div className="lg-git-rail" aria-hidden="true">
                <span
                  className={`lg-git-node ${isHead ? 'is-head' : ''} ${
                    isPreviewing ? 'is-previewing' : ''
                  } ${v.sourceChannel === 'rollback' ? 'is-rollback' : ''}`}
                />
                {!isLast && <span className="lg-git-line" />}
              </div>

              {/* Commit Card */}
              <div className="lg-git-card">
                <div
                  className="lg-git-card-head"
                  role="button"
                  tabIndex={0}
                  aria-expanded={isExpanded}
                  onMouseEnter={() => {
                    if (!isExpanded && !isPurged) {
                      scheduleHoverPrefetch(v.versionNum);
                    }
                  }}
                  onMouseLeave={cancelHoverPrefetch}
                  onClick={() => {
                    cancelHoverPrefetch();
                    userSelectedRef.current = true;
                    setExpandedVersion(prev => (prev === v.versionNum ? v.versionNum : v.versionNum));
                  }}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      cancelHoverPrefetch();
                      userSelectedRef.current = true;
                      setExpandedVersion(v.versionNum);
                    }
                  }}
                >
                  <div className="lg-git-meta-top">
                    <div className="lg-git-badges">
                      <span className={`lg-git-ver ${isHead ? 'is-head' : ''}`}>
                        v{v.versionNum}
                      </span>
                      {isHead && <span className="lg-git-head-badge">{t.gitHeadBadge}</span>}
                      {isPreviewing && (
                        <span className="lg-git-preview-badge">{t.gitPreviewingBadge}</span>
                      )}
                      {effectiveSha && <code className="lg-git-sha">{effectiveSha}</code>}
                      {source && (
                        <span className={`lg-git-source tone-${source.tone}`}>
                          {source.label}
                        </span>
                      )}
                    </div>
                    <span
                      className="lg-git-time"
                      title={formatFullDateTime(v.createdAt, lang)}
                    >
                      {formatRelativeTime(v.createdAt, lang)}
                    </span>
                  </div>

                  <div className={`lg-git-commit-title ${isExpanded ? 'is-full' : ''}`}>
                    {titleText}
                  </div>

                  <div className="lg-git-diff-bar">
                    {renderDiffSummaryPills(effectiveSummary, v, lang, !isExpanded)}
                  </div>
                </div>

                {/* Expanded Commit Details */}
                {isExpanded && (
                  <div className="lg-git-card-body">
                    {/* Changelog / Inline Commit Editor */}
                    {isEditingThis ? (
                      <form
                        className="lg-git-edit-form"
                        onSubmit={e => handleSaveCommitMeta(e, v.versionNum)}
                      >
                        <input
                          type="text"
                          className="lg-git-edit-input"
                          maxLength={72}
                          placeholder={t.commitTitleLabel}
                          value={draftTitle}
                          disabled={savingMeta}
                          onChange={e => setDraftTitle(e.target.value)}
                          autoFocus
                        />
                        <textarea
                          className="lg-git-edit-textarea"
                          maxLength={500}
                          rows={3}
                          placeholder={t.changelogPlaceholder}
                          value={draftChangelog}
                          disabled={savingMeta}
                          onChange={e => setDraftChangelog(e.target.value)}
                        />
                        <div className="lg-git-edit-actions">
                          <button
                            type="button"
                            className="lg-btn-ghost lg-btn-xs"
                            disabled={savingMeta}
                            onClick={cancelEditCommit}
                          >
                            {t.cancelBtn}
                          </button>
                          <button
                            type="submit"
                            className="lg-btn-primary lg-btn-xs"
                            disabled={savingMeta || !draftTitle.trim()}
                          >
                            {t.gitEditCommitSave}
                          </button>
                        </div>
                      </form>
                    ) : (
                      <div className="lg-git-changelog-box">
                        <div className="lg-git-changelog-text">
                          {v.changelog?.trim() ? (
                            v.changelog
                          ) : (
                            <span className="lg-git-changelog-empty">{t.gitNoChangelog}</span>
                          )}
                        </div>
                        {!isPurged && (
                          <button
                            type="button"
                            className="lg-git-edit-icon-btn"
                            title={t.gitEditCommitAria}
                            aria-label={t.gitEditCommitAria}
                            onClick={e => {
                              e.stopPropagation();
                              startEditCommit(v);
                            }}
                          >
                            <Icon name="edit" size={12} />
                          </button>
                        )}
                      </div>
                    )}

                    {/* Diff Section */}
                    {isLoadingDiff && !diff ? (
                      <div className="lg-git-diff-state">{t.gitDiffLoading}</div>
                    ) : errDiff && !diff ? (
                      <div className="lg-git-diff-state is-error">
                        <span>{errDiff}</span>
                        <button
                          type="button"
                          className="lg-git-retry-btn"
                          onClick={() => void fetchDiff(v.versionNum, true)}
                        >
                          {t.projectTreeRetry}
                        </button>
                      </div>
                    ) : isPurged ? (
                      <div className="lg-git-purged-note">{t.gitPurgedNote}</div>
                    ) : diff ? (
                      <div className="lg-git-diff-detail">
                        {isBaselineUnavailable && (
                          <div className="lg-git-purged-note">{t.gitBaselineUnavailableNote}</div>
                        )}
                        {diff.pages.length > 0 ? (
                          <div className="lg-git-diff-section">
                            <div className="lg-git-diff-label">{t.gitChangedPagesTitle}</div>
                            <div className="lg-git-page-list">
                              {diff.pages.map(pg => {
                                const code =
                                  pg.status === 'added'
                                    ? 'A'
                                    : pg.status === 'modified'
                                      ? 'M'
                                      : 'D';
                                const canPreview = pg.status !== 'removed' && !isPurged;
                                if (!canPreview) {
                                  return (
                                    <div
                                      key={`${pg.status}:${pg.path}`}
                                      className="lg-git-page-row is-removed"
                                    >
                                      <span className={`lg-git-status-badge status-${pg.status}`}>
                                        {code}
                                      </span>
                                      <span className="lg-git-page-title">{pg.title || pg.path}</span>
                                      <code className="lg-git-page-path">{pg.path}</code>
                                    </div>
                                  );
                                }
                                return (
                                  <button
                                    key={`${pg.status}:${pg.path}`}
                                    type="button"
                                    className="lg-git-page-row is-clickable"
                                    onClick={() => onPreviewVersion(v.versionNum, pg.path)}
                                  >
                                    <span className={`lg-git-status-badge status-${pg.status}`}>
                                      {code}
                                    </span>
                                    <span className="lg-git-page-title">{pg.title || pg.path}</span>
                                    <code className="lg-git-page-path">{pg.path}</code>
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        ) : (
                          diff.files.length === 0 && !isBaselineUnavailable && (
                            <div className="lg-git-diff-state">{t.gitNoDiffChanges}</div>
                          )
                        )}

                        {diff.files.length > 0 && (
                          <div className="lg-git-files-block">
                            <button
                              type="button"
                              className="lg-git-files-toggle"
                              aria-expanded={showFiles}
                              onClick={() =>
                                setFilesExpanded(prev => ({
                                  ...prev,
                                  [v.versionNum]: !prev[v.versionNum]
                                }))
                              }
                            >
                              <Icon
                                name={showFiles ? 'chevronDown' : 'chevronRight'}
                                size={12}
                              />
                              <span>
                                {showFiles
                                  ? `${t.gitHideChangedFiles} (${diff.files.length})`
                                  : `${t.gitViewChangedFiles} (${diff.files.length})`}
                              </span>
                            </button>

                            {showFiles && (
                              <div className="lg-git-file-list">
                                {diff.files.map(f => {
                                  const code =
                                    f.status === 'added'
                                      ? 'A'
                                      : f.status === 'modified'
                                        ? 'M'
                                        : 'D';
                                  return (
                                    <div key={`${f.status}:${f.path}`} className="lg-git-file-row">
                                      <span className={`lg-git-status-badge status-${f.status}`}>
                                        {code}
                                      </span>
                                      <code className="lg-git-file-path" title={f.path}>
                                        {f.path}
                                      </code>
                                      <span className="lg-git-file-delta">
                                        {formatBytesDelta(f.deltaBytes)}
                                      </span>
                                    </div>
                                  );
                                })}
                                {diff.filesTruncated && (
                                  <div className="lg-git-truncated-note">
                                    {t.gitFilesTruncatedNote}
                                  </div>
                                )}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    ) : null}

                    {/* Action Bar */}
                    <div className="lg-git-actions">
                      {!isHead && !isPurged && (
                        <>
                          {isPreviewing ? (
                            <button
                              type="button"
                              className="lg-git-action-btn is-emerald"
                              onClick={() => onReturnToHead?.()}
                            >
                              <Icon name="undo" size={12} />
                              <span>{t.gitReturnHeadBtn}</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="lg-git-action-btn"
                              onClick={() => onPreviewVersion(v.versionNum)}
                            >
                              <Icon name="eye" size={12} />
                              <span>{t.gitPreviewVersionBtn}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            className="lg-git-action-btn is-amber"
                            onClick={() => onRequestRollback(v.versionNum)}
                          >
                            <Icon name="history" size={12} />
                            <span>{t.rollbackBtn}</span>
                          </button>
                        </>
                      )}

                      {isHead && previewVersion !== null && previewVersion !== project.currentVersion && (
                        <button
                          type="button"
                          className="lg-git-action-btn is-emerald"
                          onClick={() => onReturnToHead?.()}
                        >
                          <Icon name="undo" size={12} />
                          <span>{t.gitReturnHeadBtn}</span>
                        </button>
                      )}

                      {!isPurged && (
                        <a
                          className="lg-git-action-btn"
                          href={api.getVersionDownloadUrl(project.id, v.versionNum)}
                          download
                        >
                          <Icon name="download" size={12} />
                          <span>{t.gitDownloadZipBtn}</span>
                        </a>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
