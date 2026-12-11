import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  PanoramaNode,
  PanoramaRequirement,
  ProjectDetail,
  ProjectSummary,
  VersionItem
} from './api';
import { I18N, Lang } from './i18n';
import { Icon } from './Icons';
import { GitVersionTimeline, prefetchVersionDiff } from './GitVersionTimeline';

export type CanvasRailTab = 'structure' | 'git';

const HOVER_INTENT_MS = 130;
const MAX_PREFETCHED_PAGE_HINTS = 16;
const prefetchedPageLinks = new Map<string, HTMLLinkElement>();

export function clearPagePrefetchHints(): void {
  for (const el of prefetchedPageLinks.values()) {
    el.remove();
  }
  prefetchedPageLinks.clear();
}

function hintPrefetchPageUrl(rawUrl: string | null | undefined): void {
  if (!rawUrl || typeof document === 'undefined' || typeof window === 'undefined') return;
  let normalized: string;
  try {
    const parsed = new URL(rawUrl, window.location.href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
    normalized = parsed.toString();
  } catch {
    return;
  }
  const existing = prefetchedPageLinks.get(normalized);
  if (existing) {
    prefetchedPageLinks.delete(normalized);
    prefetchedPageLinks.set(normalized, existing);
    return;
  }
  while (prefetchedPageLinks.size >= MAX_PREFETCHED_PAGE_HINTS) {
    const oldest = prefetchedPageLinks.entries().next().value;
    if (!oldest) break;
    oldest[1].remove();
    prefetchedPageLinks.delete(oldest[0]);
  }
  const link = document.createElement('link');
  link.rel = 'prefetch';
  link.as = 'document';
  link.href = normalized;
  link.dataset.lingoPrefetch = '1';
  document.head.appendChild(link);
  prefetchedPageLinks.set(normalized, link);
}

export interface CanvasSidebarProps {
  project: ProjectDetail;
  projects: ProjectSummary[];
  requirements: PanoramaRequirement[];
  displayNodes?: PanoramaNode[];
  displayEntryFile?: string;
  isHistoricalPreview?: boolean;
  canvasMode: 'panorama' | 'live';
  visiblePagePath: string;
  selectedRequirementId: string | null;
  railTab: CanvasRailTab;
  previewVersion: number | null;
  copied: boolean;
  uploading: boolean;
  mobileOpen: boolean;
  lang: Lang;
  getPagePrefetchUrl?: (pagePath: string) => string | null;
  onChangeRailTab: (tab: CanvasRailTab) => void;
  onCloseMobile: () => void;
  onCopyShareUrl: () => void;
  onOpenSettings: () => void;
  onSelectPanorama: () => void;
  onSelectRequirement: (requirementId: string) => void;
  onSelectPage: (pagePath: string) => void;
  onSwitchProject: (projectId: string) => void;
  onViewAllProjects: () => void;
  onOpenHotUpdate: () => void;
  onPreviewVersion: (versionNum: number, pagePath?: string) => void;
  onReturnToHead: () => void;
  onRequestRollback: (versionNum: number) => void;
  onVersionMetaUpdated: (projectId: string, versionNum: number, updated: VersionItem) => void;
  onToast: (msg: string) => void;
}

function shortPageFile(pagePath: string): string {
  const parts = pagePath.split('/').filter(Boolean);
  if (parts.length <= 1) return pagePath;
  return parts[parts.length - 1];
}

export function CanvasSidebar({
  project,
  projects,
  requirements,
  displayNodes,
  displayEntryFile,
  isHistoricalPreview = false,
  canvasMode,
  visiblePagePath,
  selectedRequirementId,
  railTab,
  previewVersion,
  copied,
  uploading,
  mobileOpen,
  lang,
  getPagePrefetchUrl,
  onChangeRailTab,
  onCloseMobile,
  onCopyShareUrl,
  onOpenSettings,
  onSelectPanorama,
  onSelectRequirement,
  onSelectPage,
  onSwitchProject,
  onViewAllProjects,
  onOpenHotUpdate,
  onPreviewVersion,
  onReturnToHead,
  onRequestRollback,
  onVersionMetaUpdated,
  onToast
}: CanvasSidebarProps) {
  const t = I18N[lang];
  const effectiveNodes = displayNodes ?? project.panorama.nodes;
  const effectiveEntryFile = displayEntryFile ?? project.entryFile;
  const effectiveVersion =
    isHistoricalPreview && previewVersion !== null ? previewVersion : project.currentVersion;

  const [expandedReqs, setExpandedReqs] = useState<Record<string, boolean>>({});
  const hoverPrefetchTimerRef = useRef<number | null>(null);

  const cancelHoverPrefetch = () => {
    if (hoverPrefetchTimerRef.current !== null) {
      window.clearTimeout(hoverPrefetchTimerRef.current);
      hoverPrefetchTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => cancelHoverPrefetch();
  }, []);

  const scheduleGitTabPrefetch = () => {
    if (railTab === 'git') return;
    cancelHoverPrefetch();
    const targetVersion = previewVersion ?? project.currentVersion;
    const pid = project.id;
    const vCount = project.versions.length;
    hoverPrefetchTimerRef.current = window.setTimeout(() => {
      hoverPrefetchTimerRef.current = null;
      prefetchVersionDiff(pid, targetVersion, vCount);
    }, HOVER_INTENT_MS);
  };

  const schedulePageHoverPrefetch = (pagePath: string, isActivePage: boolean) => {
    if (isActivePage || !getPagePrefetchUrl) return;
    cancelHoverPrefetch();
    hoverPrefetchTimerRef.current = window.setTimeout(() => {
      hoverPrefetchTimerRef.current = null;
      const url = getPagePrefetchUrl(pagePath);
      if (url) {
        hintPrefetchPageUrl(url);
      }
    }, HOVER_INTENT_MS);
  };

  // Initialize expanded requirements when project or displayed version changes;
  // afterwards only explicit chevron clicks expand/collapse a requirement group.
  useEffect(() => {
    const initial: Record<string, boolean> = {};
    requirements.forEach((req, idx) => {
      initial[req.id] = requirements.length <= 4 || idx < 2;
    });
    setExpandedReqs(initial);
  }, [project.id, effectiveVersion, requirements.length]);

  const openPinsByPage = useMemo(() => {
    const map = new Map<string, number>();
    if (isHistoricalPreview) return map;
    for (const pin of project.pins) {
      if (pin.status !== 'open') continue;
      map.set(pin.pagePath, (map.get(pin.pagePath) || 0) + 1);
    }
    return map;
  }, [project.pins, isHistoricalPreview]);

  const totalOpenPins = useMemo(
    () => (isHistoricalPreview ? 0 : project.pins.filter(pin => pin.status === 'open').length),
    [project.pins, isHistoricalPreview]
  );

  const totalPageCount = useMemo(() => {
    const seen = new Set<string>();
    for (const n of effectiveNodes) {
      if (n.kind === 'ai_edge' || n.id.startsWith('__')) continue;
      seen.add(n.path);
    }
    return seen.size;
  }, [effectiveNodes]);

  const otherProjects = useMemo(
    () => projects.filter(p => p.id !== project.id).slice(0, 3),
    [projects, project.id]
  );

  const toggleReq = (reqId: string) => {
    setExpandedReqs(prev => ({ ...prev, [reqId]: !prev[reqId] }));
  };

  const singleReqPages = useMemo(() => {
    if (requirements.length === 1) return requirements[0].pages;
    const seen = new Set<string>();
    const list: Array<{ path: string; title: string; isEntry: boolean }> = [];
    for (const node of effectiveNodes) {
      if (node.kind === 'ai_edge' || node.id.startsWith('__') || seen.has(node.path)) continue;
      seen.add(node.path);
      list.push({
        path: node.path,
        title: node.title || node.path,
        isEntry: node.path === effectiveEntryFile
      });
    }
    return list;
  }, [requirements, effectiveNodes, effectiveEntryFile]);

  const railContent = (
    <aside
      className={`lg-canvas-rail ${mobileOpen ? 'is-mobile-open' : ''}`}
      aria-label={t.projectTreeAria}
    >
      {/* Top Segmented Switch: [项目结构 | Git 版本 (N)] */}
      <div className="lg-rail-top">
        <div className="lg-rail-seg" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={railTab === 'structure'}
            className={`lg-rail-seg-btn ${railTab === 'structure' ? 'active' : ''}`}
            onClick={() => onChangeRailTab('structure')}
          >
            {t.canvasRailStructure}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={railTab === 'git'}
            className={`lg-rail-seg-btn ${railTab === 'git' ? 'active is-git' : ''}`}
            onMouseEnter={scheduleGitTabPrefetch}
            onMouseLeave={cancelHoverPrefetch}
            onClick={() => {
              cancelHoverPrefetch();
              onChangeRailTab('git');
            }}
          >
            <span>{t.canvasRailGit}</span>
            <span className="lg-rail-seg-count">({project.versions.length})</span>
          </button>
        </div>
        <button
          type="button"
          className="lg-rail-mobile-close"
          aria-label={t.closeBtn}
          onClick={onCloseMobile}
        >
          <Icon name="close" size={14} />
        </button>
      </div>

      {/* Body */}
      <div className="lg-rail-body">
        {railTab === 'structure' ? (
          <div className="lg-rail-structure">
            {/* Enlarged Primary Project Hero Card */}
            <div className="lg-rail-hero">
              <div className="lg-rail-hero-top">
                <div className="lg-rail-hero-title-wrap">
                  <span className="lg-dot-live" />
                  <h2 className="lg-rail-hero-title" title={project.name}>
                    {project.name}
                  </h2>
                </div>
                <div className="lg-rail-hero-actions">
                  <button
                    type="button"
                    className="lg-rail-icon-btn"
                    title={copied ? t.copied : t.copyLink}
                    aria-label={t.copyLink}
                    onClick={onCopyShareUrl}
                  >
                    <Icon name={copied ? 'check' : 'copy'} size={13} />
                  </button>
                  <button
                    type="button"
                    className="lg-rail-icon-btn"
                    title={t.moreSettings}
                    aria-label={t.moreSettings}
                    onClick={() => {
                      onCloseMobile();
                      onOpenSettings();
                    }}
                  >
                    <Icon name="settings" size={13} />
                  </button>
                </div>
              </div>
              <div className="lg-rail-hero-meta">
                <span>v{effectiveVersion}</span>
                <span>·</span>
                <span>
                  {totalPageCount} {t.flowPages}
                </span>
                {requirements.length > 0 && (
                  <>
                    <span>·</span>
                    <span>
                      {requirements.length} {t.flowReqs}
                    </span>
                  </>
                )}
                {!isHistoricalPreview && (
                  <>
                    <span>·</span>
                    <span>
                      {totalOpenPins} {t.inboxPending}
                    </span>
                  </>
                )}
              </div>
            </div>

            <div className="lg-rail-divider" />

            {/* Requirements & Pages Tree */}
            <div className="lg-rail-tree">
              {requirements.length > 1 ? (
                requirements.map(req => {
                  const isOpen = Boolean(expandedReqs[req.id]);
                  const isSelectedReq =
                    canvasMode === 'panorama' && selectedRequirementId === req.id;

                  return (
                    <div key={req.id} className="lg-rail-req-group">
                      <div
                        className={`lg-rail-req-row ${isSelectedReq ? 'is-selected' : ''}`}
                      >
                        <button
                          type="button"
                          className="lg-rail-req-main"
                          onClick={() => {
                            if (canvasMode === 'panorama') {
                              onSelectRequirement(req.id);
                            } else {
                              onSelectPage(req.entryPath);
                            }
                            onCloseMobile();
                          }}
                        >
                          <span className="lg-rail-req-name" title={req.name}>
                            {req.name}
                          </span>
                          <span className="lg-rail-req-count">
                            {req.pageCount} {t.projectTreePagesCount}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="lg-rail-chevron-btn"
                          aria-expanded={isOpen}
                          aria-label={isOpen ? t.projectTreeCollapse : t.projectTreeExpand}
                          onClick={e => {
                            e.stopPropagation();
                            toggleReq(req.id);
                          }}
                        >
                          <Icon
                            name={isOpen ? 'chevronDown' : 'chevronRight'}
                            size={13}
                          />
                        </button>
                      </div>

                      {isOpen && (
                        <div className="lg-rail-page-list">
                          {req.pages.map(pg => {
                            const isActivePage =
                              canvasMode === 'live' && visiblePagePath === pg.path;
                            const pinCount = openPinsByPage.get(pg.path) || 0;
                            return (
                              <button
                                key={pg.path}
                                type="button"
                                className={`lg-rail-page-row ${isActivePage ? 'is-active' : ''}`}
                                onMouseEnter={() => schedulePageHoverPrefetch(pg.path, isActivePage)}
                                onMouseLeave={cancelHoverPrefetch}
                                onClick={() => {
                                  cancelHoverPrefetch();
                                  onSelectPage(pg.path);
                                  onCloseMobile();
                                }}
                              >
                                <Icon name="file" size={13} className="lg-rail-page-icon" />
                                <span className="lg-rail-page-title" title={pg.title}>
                                  {pg.title}
                                </span>
                                <code className="lg-rail-page-file" title={pg.path}>
                                  {shortPageFile(pg.path)}
                                </code>
                                {pinCount > 0 && (
                                  <span className="lg-rail-page-pin-badge">{pinCount}</span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })
              ) : (
                <div className="lg-rail-flat-tree">
                  <button
                    type="button"
                    className={`lg-rail-pano-shortcut ${
                      canvasMode === 'panorama' ? 'is-active' : ''
                    }`}
                    onClick={() => {
                      onSelectPanorama();
                      onCloseMobile();
                    }}
                  >
                    <Icon name="layers" size={13} />
                    <span>{t.projectTreePanorama}</span>
                    <span className="lg-rail-req-count">
                      {singleReqPages.length} {t.projectTreePagesCount}
                    </span>
                  </button>
                  <div className="lg-rail-page-list is-flat">
                    {singleReqPages.map(pg => {
                      const isActivePage =
                        canvasMode === 'live' && visiblePagePath === pg.path;
                      const pinCount = openPinsByPage.get(pg.path) || 0;
                      return (
                        <button
                          key={pg.path}
                          type="button"
                          className={`lg-rail-page-row ${isActivePage ? 'is-active' : ''}`}
                          onMouseEnter={() => schedulePageHoverPrefetch(pg.path, isActivePage)}
                          onMouseLeave={cancelHoverPrefetch}
                          onClick={() => {
                            cancelHoverPrefetch();
                            onSelectPage(pg.path);
                            onCloseMobile();
                          }}
                        >
                          <Icon name="file" size={13} className="lg-rail-page-icon" />
                          <span className="lg-rail-page-title" title={pg.title}>
                            {pg.title}
                          </span>
                          <code className="lg-rail-page-file" title={pg.path}>
                            {shortPageFile(pg.path)}
                          </code>
                          {pinCount > 0 && (
                            <span className="lg-rail-page-pin-badge">{pinCount}</span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Bottom Quick Switch */}
            <div className="lg-rail-quick">
              <div className="lg-rail-quick-head">
                <Icon name="bolt" size={12} />
                <span>{t.canvasQuickSwitch}</span>
              </div>
              {otherProjects.length > 0 && (
                <div className="lg-rail-quick-list">
                  {otherProjects.map(p => (
                    <button
                      key={p.id}
                      type="button"
                      className="lg-rail-quick-item"
                      onClick={() => {
                        onSwitchProject(p.id);
                        onCloseMobile();
                      }}
                    >
                      <Icon name="file" size={13} className="lg-rail-quick-icon" />
                      <span className="lg-rail-quick-name" title={p.name}>
                        {p.name}
                      </span>
                      <span className="lg-rail-quick-meta">
                        v{p.currentVersion}
                        {typeof p.pageCount === 'number' && p.pageCount > 0
                          ? ` · ${p.pageCount} ${t.projectTreePagesCount}`
                          : ''}
                      </span>
                    </button>
                  ))}
                </div>
              )}
              <button
                type="button"
                className="lg-rail-all-link"
                onClick={() => {
                  onCloseMobile();
                  onViewAllProjects();
                }}
              >
                <span>{t.viewAllProjects}</span>
                <Icon name="arrowRight" size={13} />
              </button>
            </div>
          </div>
        ) : (
          <GitVersionTimeline
            project={project}
            lang={lang}
            mode="sidebar"
            previewVersion={previewVersion}
            uploading={uploading}
            onOpenHotUpdate={onOpenHotUpdate}
            onPreviewVersion={(ver, path) => {
              onPreviewVersion(ver, path);
              onCloseMobile();
            }}
            onReturnToHead={onReturnToHead}
            onRequestRollback={onRequestRollback}
            onVersionMetaUpdated={onVersionMetaUpdated}
            onToast={onToast}
          />
        )}
      </div>
    </aside>
  );

  return (
    <>
      {mobileOpen && (
        <div
          className="lg-rail-mobile-backdrop"
          aria-hidden="true"
          onClick={onCloseMobile}
        />
      )}
      {railContent}
    </>
  );
}
