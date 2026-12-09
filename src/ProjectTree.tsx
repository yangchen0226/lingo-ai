import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  PanoramaRequirement,
  ProjectDetail,
  ProjectSummary,
  ProjectTreePayload
} from './api';
import { I18N, Lang } from './i18n';
import { Icon } from './Icons';

export interface ProjectTreeProps {
  open: boolean;
  pinned: boolean;
  projects: ProjectSummary[];
  activeProject: ProjectDetail | null;
  activeRequirements: PanoramaRequirement[];
  visiblePagePath: string;
  selectedRequirementId: string | null;
  canvasMode: 'panorama' | 'live';
  navTab: 'deploy' | 'canvas' | 'reviews' | 'prd';
  lang: Lang;
  uploading: boolean;
  treeCache: Record<string, ProjectTreePayload>;
  loadingTreeIds: Record<string, boolean>;
  treeErrors: Record<string, string | null>;
  onClose: () => void;
  onTogglePin: () => void;
  onRequestLoadTree: (projectId: string, force?: boolean) => void;
  onSelectProject: (projectId: string) => void;
  onSelectProjectPanorama: (projectId: string) => void;
  onSelectRequirement: (projectId: string, requirementId: string) => void;
  onOpenRequirementEntry: (projectId: string, entryPath: string) => void;
  onSelectPage: (projectId: string, pagePath: string) => void;
  onOpenVersions: (projectId: string) => void;
  onUploadNewProject: () => void;
  onUploadNewVersion: () => void;
}

interface ResolvedPageItem {
  path: string;
  title: string;
  isEntry: boolean;
  openPins: number;
  totalPins: number;
}

interface ResolvedReqItem {
  id: string;
  name: string;
  entryPath: string;
  pageCount: number;
  pages: ResolvedPageItem[];
  isPreviewOnly: boolean;
}

interface ResolvedProjectData {
  summary: ProjectSummary;
  isCurrent: boolean;
  loaded: boolean;
  loading: boolean;
  error: string | null;
  requirements: ResolvedReqItem[];
  flatPages: ResolvedPageItem[];
  totalPageCount: number;
}

interface FlatTreeRow {
  key: string;
  parentKey: string | null;
  expandable: boolean;
  expanded: boolean;
  onToggleExpand?: (expand: boolean) => void;
  onActivate: () => void;
}

function FolderSvg({ open }: { open: boolean }) {
  return (
    <svg
      className="lg-icon lg-tree-node-icon"
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {open ? (
        <>
          <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2.4H19a2 2 0 0 1 2 2v1.6H3V7z" />
          <path d="M3 11h18l-1.5 7.2a2 2 0 0 1-2 1.6H6.5a2 2 0 0 1-2-1.6L3 11z" />
        </>
      ) : (
        <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2.4H19a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
      )}
    </svg>
  );
}

function LayersSvg() {
  return (
    <svg
      className="lg-icon lg-tree-node-icon"
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m12 3 9 4.5-9 4.5-9-4.5L12 3z" />
      <path d="m3 12 9 4.5 9-4.5" />
      <path d="m3 16.5 9 4.5 9-4.5" />
    </svg>
  );
}

function PageSvg() {
  return (
    <svg
      className="lg-icon lg-tree-node-icon"
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8l-5-5z" />
      <path d="M14 3v5h5" />
    </svg>
  );
}

function MapSvg() {
  return (
    <svg
      className="lg-icon lg-tree-node-icon"
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="6" height="6" rx="1.5" />
      <rect x="15" y="4" width="6" height="6" rx="1.5" />
      <rect x="15" y="14" width="6" height="6" rx="1.5" />
      <path d="M9 7h6" />
      <path d="M12 7v10h3" />
    </svg>
  );
}

function TackSvg({ pinned }: { pinned: boolean }) {
  return (
    <svg
      className="lg-icon"
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill={pinned ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M15 4.5 19.5 9l-2 2-1.5-.5-3.5 3.5.5 2.5-1.5 1.5-3.2-3.2L4.5 19.5l4.7-4.8L6 11.5 7.5 10l2.5.5L13.5 7 13 5.5 15 4.5z" />
    </svg>
  );
}

function TreeHeaderSvg() {
  return (
    <svg
      className="lg-icon"
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 5h6" />
      <path d="M7 5v12a2 2 0 0 0 2 2h4" />
      <path d="M7 11h6" />
      <rect x="13" y="9" width="7" height="4" rx="1" />
      <rect x="13" y="17" width="7" height="4" rx="1" />
    </svg>
  );
}

function reqKey(projectId: string, reqId: string) {
  return `req::${projectId}::${reqId}`;
}

function projectKey(projectId: string) {
  return `proj::${projectId}`;
}

function panoramaKey(projectId: string) {
  return `pano::${projectId}`;
}

function pageKey(projectId: string, reqId: string, pagePath: string) {
  return `page::${projectId}::${reqId}::${pagePath}`;
}

export function ProjectTree({
  open,
  pinned,
  projects,
  activeProject,
  activeRequirements,
  visiblePagePath,
  selectedRequirementId,
  canvasMode,
  navTab,
  lang,
  uploading,
  treeCache,
  loadingTreeIds,
  treeErrors,
  onClose,
  onTogglePin,
  onRequestLoadTree,
  onSelectProject,
  onSelectProjectPanorama,
  onSelectRequirement,
  onOpenRequirementEntry,
  onSelectPage,
  onOpenVersions,
  onUploadNewProject,
  onUploadNewVersion
}: ProjectTreeProps) {
  const t = I18N[lang];
  const treeRef = useRef<HTMLDivElement | null>(null);
  const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() =>
    activeProject ? new Set([activeProject.id]) : new Set()
  );
  const [expandedReqs, setExpandedReqs] = useState<Set<string>>(() => new Set());
  const [focusedKey, setFocusedKey] = useState<string | null>(null);

  // Auto-expand active project & its active/primary requirement whenever active project changes or tree opens
  useEffect(() => {
    if (!activeProject) return;
    setExpandedProjects(prev => {
      if (prev.has(activeProject.id)) return prev;
      const next = new Set(prev);
      next.add(activeProject.id);
      return next;
    });
  }, [activeProject?.id, open]);

  useEffect(() => {
    if (!activeProject || activeRequirements.length < 2) return;
    const targetReq =
      (selectedRequirementId &&
        activeRequirements.find(r => r.id === selectedRequirementId)?.id) ||
      activeRequirements.find(r => r.isPrimary)?.id ||
      activeRequirements[0]?.id;
    if (!targetReq) return;
    const key = reqKey(activeProject.id, targetReq);
    setExpandedReqs(prev => {
      if (prev.has(key)) return prev;
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }, [activeProject?.id, activeRequirements, selectedRequirementId]);

  const sortedProjects = useMemo(() => {
    const map = new Map<string, ProjectSummary>();
    for (const p of projects) {
      map.set(p.id, p);
    }
    if (activeProject && !map.has(activeProject.id)) {
      map.set(activeProject.id, {
        id: activeProject.id,
        slug: activeProject.slug,
        name: activeProject.name,
        currentVersion: activeProject.currentVersion,
        shareUrl: activeProject.shareUrl,
        passcodeEnabled: activeProject.passcodeEnabled,
        watermarkEnabled: activeProject.watermarkEnabled,
        shareToolbarEnabled: activeProject.shareToolbarEnabled,
        shareAiChatEnabled: activeProject.shareAiChatEnabled,
        expiryDays: activeProject.expiryDays,
        totalViews: activeProject.totalViews,
        unreadPins: activeProject.unreadPins,
        updatedAt: activeProject.updatedAt
      });
    }
    return [...map.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }, [projects, activeProject]);

  const resolvedProjects = useMemo<ResolvedProjectData[]>(() => {
    return sortedProjects.map(summary => {
      const isCurrent = Boolean(activeProject && summary.id === activeProject.id);

      // 1. Active project: derive live from activeProject.panorama + activeProject.pins (zero fetch)
      if (isCurrent && activeProject) {
        const pinMap = new Map<string, { open: number; total: number }>();
        for (const pin of activeProject.pins || []) {
          const stat = pinMap.get(pin.pagePath) || { open: 0, total: 0 };
          stat.total += 1;
          if (pin.status === 'open') stat.open += 1;
          pinMap.set(pin.pagePath, stat);
        }

        const nodeTitleMap = new Map<string, string>();
        for (const node of activeProject.panorama?.nodes || []) {
          if (!node.id.startsWith('__') && node.kind !== 'ai_edge') {
            nodeTitleMap.set(node.path, node.title || node.path);
          }
        }

        const reqs: ResolvedReqItem[] = activeRequirements.map(req => {
          const rawPages =
            req.pages && req.pages.length > 0
              ? req.pages
              : (req.pagePaths || []).map(p => ({
                  path: p,
                  title: nodeTitleMap.get(p) || p,
                  isEntry: p === req.entryPath,
                  depth: p === req.entryPath ? 0 : 1
                }));
          const pages: ResolvedPageItem[] = rawPages.map(p => {
            const st = pinMap.get(p.path) || { open: 0, total: 0 };
            return {
              path: p.path,
              title: p.title || nodeTitleMap.get(p.path) || p.path,
              isEntry: p.isEntry || p.path === req.entryPath,
              openPins: st.open,
              totalPins: st.total
            };
          });
          return {
            id: req.id,
            name: req.name,
            entryPath: req.entryPath,
            pageCount: pages.length || req.pageCount,
            pages,
            isPreviewOnly: false
          };
        });

        const flatPages =
          reqs.length === 1
            ? reqs[0].pages
            : reqs.flatMap(r => r.pages);

        return {
          summary: {
            ...summary,
            name: activeProject.name,
            currentVersion: activeProject.currentVersion,
            unreadPins: activeProject.unreadPins
          },
          isCurrent: true,
          loaded: true,
          loading: false,
          error: null,
          requirements: reqs,
          flatPages,
          totalPageCount: flatPages.length
        };
      }

      // 2. Cached non-active project from /api/projects/:id/tree
      const cached = treeCache[summary.id];
      if (cached) {
        const pageMetaMap = new Map<
          string,
          { title: string; openPins: number; totalPins: number; requirementId: string }
        >();
        for (const p of cached.pages || []) {
          pageMetaMap.set(p.path, {
            title: p.title || p.path,
            openPins: p.openPins || 0,
            totalPins: p.totalPins || 0,
            requirementId: p.requirementId
          });
        }

        const rawReqs = Array.isArray(cached.requirements) ? cached.requirements : [];
        let reqs: ResolvedReqItem[] = rawReqs.map(req => {
          const fromReqPages =
            Array.isArray(req.pages) && req.pages.length > 0
              ? req.pages
              : Array.isArray(req.pagePaths) && req.pagePaths.length > 0
                ? req.pagePaths.map(p => ({
                    path: p,
                    title: pageMetaMap.get(p)?.title || p,
                    isEntry: p === req.entryPath,
                    depth: p === req.entryPath ? 0 : 1
                  }))
                : (cached.pages || [])
                    .filter(p => p.requirementId === req.id)
                    .map(p => ({
                      path: p.path,
                      title: p.title || p.path,
                      isEntry: p.path === req.entryPath,
                      depth: p.path === req.entryPath ? 0 : 1
                    }));

          const pages: ResolvedPageItem[] = fromReqPages.map(p => {
            const meta = pageMetaMap.get(p.path);
            return {
              path: p.path,
              title: p.title || meta?.title || p.path,
              isEntry: p.isEntry || p.path === req.entryPath,
              openPins: meta?.openPins || 0,
              totalPins: meta?.totalPins || 0
            };
          });

          return {
            id: req.id,
            name: req.name,
            entryPath: req.entryPath,
            pageCount: pages.length || req.pageCount || 0,
            pages,
            isPreviewOnly: false
          };
        });

        if (reqs.length === 0 && Array.isArray(cached.pages) && cached.pages.length > 0) {
          const fallbackPages: ResolvedPageItem[] = cached.pages.map(p => ({
            path: p.path,
            title: p.title || p.path,
            isEntry: p.path === cached.entryPath,
            openPins: p.openPins || 0,
            totalPins: p.totalPins || 0
          }));
          reqs = [
            {
              id: 'req-default',
              name: summary.name,
              entryPath: cached.entryPath || fallbackPages[0].path,
              pageCount: fallbackPages.length,
              pages: fallbackPages,
              isPreviewOnly: false
            }
          ];
        }

        const flatPages = reqs.length === 1 ? reqs[0].pages : reqs.flatMap(r => r.pages);
        return {
          summary,
          isCurrent: false,
          loaded: true,
          loading: false,
          error: null,
          requirements: reqs,
          flatPages,
          totalPageCount: flatPages.length
        };
      }

      // 3. Unloaded non-active project: use ProjectSummary.requirements immediately as instant preview
      const briefReqs = Array.isArray(summary.requirements) ? summary.requirements : [];
      const previewReqs: ResolvedReqItem[] = briefReqs.map(brief => ({
        id: brief.id,
        name: brief.name,
        entryPath: brief.entryPath,
        pageCount: brief.pageCount || 0,
        pages: [],
        isPreviewOnly: true
      }));

      return {
        summary,
        isCurrent: false,
        loaded: false,
        loading: Boolean(loadingTreeIds[summary.id]),
        error: treeErrors[summary.id] || null,
        requirements: previewReqs,
        flatPages: [],
        totalPageCount: previewReqs.reduce((acc, item) => acc + item.pageCount, 0)
      };
    });
  }, [sortedProjects, activeProject, activeRequirements, treeCache, loadingTreeIds, treeErrors]);

  const toggleProjectExpand = (proj: ResolvedProjectData, forceState?: boolean) => {
    const id = proj.summary.id;
    const currentlyExpanded = expandedProjects.has(id);
    const nextExpanded = forceState !== undefined ? forceState : !currentlyExpanded;
    setExpandedProjects(prev => {
      const next = new Set(prev);
      if (nextExpanded) next.add(id);
      else next.delete(id);
      return next;
    });
    if (nextExpanded && !proj.isCurrent && !proj.loaded && !proj.loading) {
      onRequestLoadTree(id);
    }
  };

  const toggleRequirementExpand = (
    proj: ResolvedProjectData,
    reqId: string,
    forceState?: boolean
  ) => {
    const key = reqKey(proj.summary.id, reqId);
    const currentlyExpanded = expandedReqs.has(key);
    const nextExpanded = forceState !== undefined ? forceState : !currentlyExpanded;
    setExpandedReqs(prev => {
      const next = new Set(prev);
      if (nextExpanded) next.add(key);
      else next.delete(key);
      return next;
    });
    if (nextExpanded && !proj.isCurrent && !proj.loaded && !proj.loading) {
      onRequestLoadTree(proj.summary.id);
    }
  };

  const maybeCloseAfterNav = () => {
    if (!pinned || window.innerWidth <= 640) {
      onClose();
    }
  };

  // Build flat visible rows for keyboard navigation (matching exact rendered order)
  const flatRows = useMemo<FlatTreeRow[]>(() => {
    const rows: FlatTreeRow[] = [];
    for (const proj of resolvedProjects) {
      const pKey = projectKey(proj.summary.id);
      const isExpanded = expandedProjects.has(proj.summary.id);
      rows.push({
        key: pKey,
        parentKey: null,
        expandable: true,
        expanded: isExpanded,
        onToggleExpand: expand => toggleProjectExpand(proj, expand),
        onActivate: () => {
          if (proj.isCurrent) {
            toggleProjectExpand(proj);
          } else {
            onSelectProject(proj.summary.id);
            setExpandedProjects(prev => {
              const next = new Set(prev);
              next.add(proj.summary.id);
              return next;
            });
          }
        }
      });

      if (!isExpanded) continue;

      const hasMultiReq = proj.requirements.length >= 2;
      if (hasMultiReq) {
        for (const req of proj.requirements) {
          const rKey = reqKey(proj.summary.id, req.id);
          const isReqExpanded = expandedReqs.has(rKey);
          rows.push({
            key: rKey,
            parentKey: pKey,
            expandable: true,
            expanded: isReqExpanded,
            onToggleExpand: expand => toggleRequirementExpand(proj, req.id, expand),
            onActivate: () => {
              onSelectRequirement(proj.summary.id, req.id);
              maybeCloseAfterNav();
            }
          });
          if (isReqExpanded && proj.loaded) {
            for (const page of req.pages) {
              rows.push({
                key: pageKey(proj.summary.id, req.id, page.path),
                parentKey: rKey,
                expandable: false,
                expanded: false,
                onActivate: () => {
                  onSelectPage(proj.summary.id, page.path);
                  maybeCloseAfterNav();
                }
              });
            }
          }
        }
      } else {
        // Single-requirement project: fold redundant Level 2 and show Panorama shortcut + pages
        rows.push({
          key: panoramaKey(proj.summary.id),
          parentKey: pKey,
          expandable: false,
          expanded: false,
          onActivate: () => {
            onSelectProjectPanorama(proj.summary.id);
            maybeCloseAfterNav();
          }
        });
        if (proj.loaded) {
          for (const page of proj.flatPages) {
            rows.push({
              key: pageKey(proj.summary.id, 'single', page.path),
              parentKey: pKey,
              expandable: false,
              expanded: false,
              onActivate: () => {
                onSelectPage(proj.summary.id, page.path);
                maybeCloseAfterNav();
              }
            });
          }
        }
      }
    }
    return rows;
  }, [
    resolvedProjects,
    expandedProjects,
    expandedReqs,
    pinned,
    onSelectProject,
    onSelectProjectPanorama,
    onSelectRequirement,
    onSelectPage,
    onClose
  ]);

  // Keep focusedKey valid when open
  const activeFocusedKey = useMemo(() => {
    if (focusedKey && flatRows.some(row => row.key === focusedKey)) {
      return focusedKey;
    }
    if (activeProject) {
      const curKey = projectKey(activeProject.id);
      if (flatRows.some(row => row.key === curKey)) return curKey;
    }
    return flatRows[0]?.key || null;
  }, [focusedKey, flatRows, activeProject]);

  const focusRowByKey = (targetKey: string) => {
    setFocusedKey(targetKey);
    window.requestAnimationFrame(() => {
      const container = treeRef.current;
      if (!container) return;
      const escaped =
        typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(targetKey)
          : targetKey.replace(/"/g, '\\"');
      const el = container.querySelector<HTMLElement>(`[data-tree-key="${escaped}"]`);
      if (el) {
        el.focus();
        el.scrollIntoView({ block: 'nearest' });
      }
    });
  };

  const handleTreeKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      if (!pinned) {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
      return;
    }

    if (flatRows.length === 0) return;
    const currentIndex = flatRows.findIndex(row => row.key === activeFocusedKey);
    const idx = currentIndex >= 0 ? currentIndex : 0;
    const current = flatRows[idx];
    if (!current) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = flatRows[Math.min(flatRows.length - 1, idx + 1)];
      if (next) focusRowByKey(next.key);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = flatRows[Math.max(0, idx - 1)];
      if (prev) focusRowByKey(prev.key);
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusRowByKey(flatRows[0].key);
    } else if (e.key === 'End') {
      e.preventDefault();
      focusRowByKey(flatRows[flatRows.length - 1].key);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (current.expandable && !current.expanded) {
        current.onToggleExpand?.(true);
      } else if (current.expandable && current.expanded) {
        const firstChild = flatRows[idx + 1];
        if (firstChild && firstChild.parentKey === current.key) {
          focusRowByKey(firstChild.key);
        }
      }
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (current.expandable && current.expanded) {
        current.onToggleExpand?.(false);
      } else if (current.parentKey) {
        focusRowByKey(current.parentKey);
      }
    } else if (e.key === 'Enter' || e.key === ' ') {
      const targetEl = e.target as HTMLElement | null;
      if (targetEl && targetEl.tagName === 'BUTTON') return;
      e.preventDefault();
      current.onActivate();
    }
  };

  if (!open) return null;

  return (
    <>
      <div
        className="lg-tree-backdrop"
        aria-hidden="true"
        onClick={e => {
          e.stopPropagation();
          onClose();
        }}
      />

      <aside
        className={`lg-tree-panel ${pinned ? 'is-pinned' : ''}`}
        aria-label={t.projectTreeTitle}
        onClick={e => e.stopPropagation()}
      >
        <div className="lg-tree-head">
          <div className="lg-tree-head-title">
            <TreeHeaderSvg />
            <strong>{t.projectTreeTitle}</strong>
            <span className="lg-tree-head-count">{resolvedProjects.length}</span>
          </div>

          <div className="lg-tree-head-actions">
            <button
              type="button"
              className={`lg-icon-btn lg-tree-pin-btn ${pinned ? 'is-pinned' : ''}`}
              title={pinned ? t.projectTreeUnpin : t.projectTreePin}
              aria-label={pinned ? t.projectTreeUnpin : t.projectTreePin}
              aria-pressed={pinned}
              onClick={onTogglePin}
            >
              <TackSvg pinned={pinned} />
            </button>
            <button
              type="button"
              className="lg-icon-btn lg-tree-close-btn"
              title={t.closeBtn}
              aria-label={t.closeBtn}
              onClick={onClose}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        </div>

        <div
          ref={treeRef}
          className="lg-tree-body"
          role="tree"
          aria-label={t.projectTreeAria}
          onKeyDown={handleTreeKeyDown}
        >
          {resolvedProjects.length === 0 ? (
            <div className="lg-tree-empty">{t.projectTreeEmpty}</div>
          ) : (
            resolvedProjects.map(proj => {
              const pKey = projectKey(proj.summary.id);
              const isExpanded = expandedProjects.has(proj.summary.id);
              const hasMultiReq = proj.requirements.length >= 2;

              return (
                <div className="lg-tree-branch" key={proj.summary.id} role="none">
                  {/* Level 1: Project */}
                  <div
                    role="treeitem"
                    aria-level={1}
                    aria-expanded={isExpanded}
                    aria-selected={proj.isCurrent}
                    tabIndex={activeFocusedKey === pKey ? 0 : -1}
                    data-tree-key={pKey}
                    className={`lg-tree-row lg-tree-l1 ${proj.isCurrent ? 'is-current' : ''}`}
                    onFocus={() => setFocusedKey(pKey)}
                    onClick={() => {
                      setFocusedKey(pKey);
                      if (proj.isCurrent) {
                        toggleProjectExpand(proj);
                      } else {
                        onSelectProject(proj.summary.id);
                        setExpandedProjects(prev => {
                          const next = new Set(prev);
                          next.add(proj.summary.id);
                          return next;
                        });
                      }
                    }}
                  >
                    <button
                      type="button"
                      className={`lg-tree-chevron ${isExpanded ? 'is-open' : ''}`}
                      tabIndex={-1}
                      aria-label={isExpanded ? t.projectTreeCollapse : t.projectTreeExpand}
                      onClick={e => {
                        e.stopPropagation();
                        setFocusedKey(pKey);
                        toggleProjectExpand(proj);
                      }}
                    >
                      <Icon name="chevronRight" size={12} />
                    </button>

                    <span className="lg-tree-l1-icon">
                      {proj.isCurrent ? (
                        <span className="lg-dot-live" />
                      ) : (
                        <FolderSvg open={isExpanded} />
                      )}
                    </span>

                    <span className="lg-tree-label" title={proj.summary.name}>
                      {proj.summary.name}
                    </span>

                    <span className="lg-tree-meta-right">
                      {proj.summary.unreadPins > 0 && (
                        <span
                          className="lg-tree-unread-dot"
                          title={`${proj.summary.unreadPins} ${t.projectTreeUnreadTip}`}
                        >
                          {proj.summary.unreadPins > 99 ? '99+' : proj.summary.unreadPins}
                        </span>
                      )}
                      <span className="lg-tree-ver">v{proj.summary.currentVersion}</span>
                      <button
                        type="button"
                        className="lg-tree-row-action"
                        tabIndex={-1}
                        title={t.projectTreeVersionsTip}
                        aria-label={`${proj.summary.name} — ${t.projectTreeVersionsTip}`}
                        onClick={e => {
                          e.stopPropagation();
                          onOpenVersions(proj.summary.id);
                        }}
                      >
                        <Icon name="history" size={13} />
                      </button>
                    </span>
                  </div>

                  {/* Expanded Children */}
                  {isExpanded && (
                    <div className="lg-tree-group" role="group">
                      {hasMultiReq ? (
                        /* Level 2: Requirements (when >= 2 requirements) */
                        proj.requirements.map(req => {
                          const rKey = reqKey(proj.summary.id, req.id);
                          const isReqExpanded = expandedReqs.has(rKey);
                          const isReqSelected =
                            proj.isCurrent &&
                            navTab === 'canvas' &&
                            canvasMode === 'panorama' &&
                            selectedRequirementId === req.id;

                          return (
                            <div className="lg-tree-branch" key={req.id} role="none">
                              <div
                                role="treeitem"
                                aria-level={2}
                                aria-expanded={isReqExpanded}
                                aria-selected={isReqSelected}
                                tabIndex={activeFocusedKey === rKey ? 0 : -1}
                                data-tree-key={rKey}
                                className={`lg-tree-row lg-tree-l2 ${
                                  isReqSelected ? 'is-selected' : ''
                                }`}
                                onFocus={() => setFocusedKey(rKey)}
                                onClick={() => {
                                  setFocusedKey(rKey);
                                  onSelectRequirement(proj.summary.id, req.id);
                                  maybeCloseAfterNav();
                                }}
                              >
                                <button
                                  type="button"
                                  className={`lg-tree-chevron ${isReqExpanded ? 'is-open' : ''}`}
                                  tabIndex={-1}
                                  aria-label={
                                    isReqExpanded ? t.projectTreeCollapse : t.projectTreeExpand
                                  }
                                  onClick={e => {
                                    e.stopPropagation();
                                    setFocusedKey(rKey);
                                    toggleRequirementExpand(proj, req.id);
                                  }}
                                >
                                  <Icon name="chevronRight" size={11} />
                                </button>

                                <LayersSvg />

                                <span className="lg-tree-label" title={req.name}>
                                  {req.name}
                                </span>

                                <span className="lg-tree-meta-right">
                                  <span className="lg-tree-count-pill">
                                    {req.pageCount} {t.projectTreePagesCount}
                                  </span>
                                  <button
                                    type="button"
                                    className="lg-tree-enter-btn"
                                    tabIndex={-1}
                                    title={t.flowEnterProto}
                                    onClick={e => {
                                      e.stopPropagation();
                                      onOpenRequirementEntry(proj.summary.id, req.entryPath);
                                      maybeCloseAfterNav();
                                    }}
                                  >
                                    {t.projectTreeEnter}
                                  </button>
                                </span>
                              </div>

                              {/* Level 3: Pages inside Requirement */}
                              {isReqExpanded && (
                                <div className="lg-tree-group" role="group">
                                  {!proj.loaded && proj.error ? (
                                    <div className="lg-tree-status is-error lg-tree-l3-indent">
                                      <span>{t.projectTreeLoadError}</span>
                                      <button
                                        type="button"
                                        className="lg-tree-retry-btn"
                                        onClick={() => onRequestLoadTree(proj.summary.id, true)}
                                      >
                                        {t.projectTreeRetry}
                                      </button>
                                    </div>
                                  ) : !proj.loaded ? (
                                    <div className="lg-tree-status lg-tree-l3-indent">
                                      <span className="lg-tree-skeleton-bar" />
                                      <span className="lg-tree-skeleton-bar short" />
                                    </div>
                                  ) : req.pages.length === 0 ? (
                                    <div className="lg-tree-status lg-tree-l3-indent">
                                      {t.projectTreeNoPages}
                                    </div>
                                  ) : (
                                    req.pages.map(page => {
                                      const pgKey = pageKey(proj.summary.id, req.id, page.path);
                                      const isCurrentPage =
                                        proj.isCurrent &&
                                        navTab === 'canvas' &&
                                        canvasMode === 'live' &&
                                        visiblePagePath === page.path;
                                      const showSubPath =
                                        page.path && page.path !== page.title;

                                      return (
                                        <div
                                          key={page.path}
                                          role="treeitem"
                                          aria-level={3}
                                          aria-selected={isCurrentPage}
                                          tabIndex={activeFocusedKey === pgKey ? 0 : -1}
                                          data-tree-key={pgKey}
                                          className={`lg-tree-row lg-tree-l3 ${
                                            isCurrentPage ? 'is-current-page' : ''
                                          }`}
                                          onFocus={() => setFocusedKey(pgKey)}
                                          onClick={() => {
                                            setFocusedKey(pgKey);
                                            onSelectPage(proj.summary.id, page.path);
                                            maybeCloseAfterNav();
                                          }}
                                        >
                                          <PageSvg />
                                          <div className="lg-tree-page-text">
                                            <span className="lg-tree-page-title" title={page.title}>
                                              {page.title}
                                            </span>
                                            {showSubPath && (
                                              <span className="lg-tree-page-path" title={page.path}>
                                                {page.path}
                                              </span>
                                            )}
                                          </div>
                                          <span className="lg-tree-meta-right">
                                            {page.totalPins > 0 && (
                                              <span
                                                className={`lg-tree-pin-badge ${
                                                  page.openPins > 0 ? 'has-open' : ''
                                                }`}
                                              >
                                                <Icon name="pin" size={10} />
                                                {page.totalPins}
                                              </span>
                                            )}
                                            {isCurrentPage && (
                                              <span className="lg-tree-now-pill">
                                                ● {t.projectTreeCurrentPage}
                                              </span>
                                            )}
                                          </span>
                                        </div>
                                      );
                                    })
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })
                      ) : (
                        /* Single-Requirement Project: fold Level 2, show Panorama shortcut + pages directly */
                        <>
                          <div
                            role="treeitem"
                            aria-level={2}
                            aria-selected={
                              proj.isCurrent && navTab === 'canvas' && canvasMode === 'panorama'
                            }
                            tabIndex={activeFocusedKey === panoramaKey(proj.summary.id) ? 0 : -1}
                            data-tree-key={panoramaKey(proj.summary.id)}
                            className={`lg-tree-row lg-tree-l2 lg-tree-pano-shortcut ${
                              proj.isCurrent && navTab === 'canvas' && canvasMode === 'panorama'
                                ? 'is-selected'
                                : ''
                            }`}
                            onFocus={() => setFocusedKey(panoramaKey(proj.summary.id))}
                            onClick={() => {
                              setFocusedKey(panoramaKey(proj.summary.id));
                              onSelectProjectPanorama(proj.summary.id);
                              maybeCloseAfterNav();
                            }}
                          >
                            <MapSvg />
                            <span className="lg-tree-label">{t.projectTreePanorama}</span>
                            {proj.totalPageCount > 0 && (
                              <span className="lg-tree-count-pill">
                                {proj.totalPageCount} {t.projectTreePagesCount}
                              </span>
                            )}
                          </div>

                          {!proj.loaded && proj.error ? (
                            <div className="lg-tree-status is-error lg-tree-l2-indent">
                              <span>{t.projectTreeLoadError}</span>
                              <button
                                type="button"
                                className="lg-tree-retry-btn"
                                onClick={() => onRequestLoadTree(proj.summary.id, true)}
                              >
                                {t.projectTreeRetry}
                              </button>
                            </div>
                          ) : !proj.loaded ? (
                            <div className="lg-tree-status lg-tree-l2-indent">
                              <span className="lg-tree-skeleton-bar" />
                              <span className="lg-tree-skeleton-bar short" />
                            </div>
                          ) : proj.flatPages.length === 0 ? (
                            <div className="lg-tree-status lg-tree-l2-indent">
                              {t.projectTreeNoPages}
                            </div>
                          ) : (
                            proj.flatPages.map(page => {
                              const pgKey = pageKey(proj.summary.id, 'single', page.path);
                              const isCurrentPage =
                                proj.isCurrent &&
                                navTab === 'canvas' &&
                                canvasMode === 'live' &&
                                visiblePagePath === page.path;
                              const showSubPath = page.path && page.path !== page.title;

                              return (
                                <div
                                  key={page.path}
                                  role="treeitem"
                                  aria-level={2}
                                  aria-selected={isCurrentPage}
                                  tabIndex={activeFocusedKey === pgKey ? 0 : -1}
                                  data-tree-key={pgKey}
                                  className={`lg-tree-row lg-tree-l2-page ${
                                    isCurrentPage ? 'is-current-page' : ''
                                  }`}
                                  onFocus={() => setFocusedKey(pgKey)}
                                  onClick={() => {
                                    setFocusedKey(pgKey);
                                    onSelectPage(proj.summary.id, page.path);
                                    maybeCloseAfterNav();
                                  }}
                                >
                                  <PageSvg />
                                  <div className="lg-tree-page-text">
                                    <span className="lg-tree-page-title" title={page.title}>
                                      {page.title}
                                    </span>
                                    {showSubPath && (
                                      <span className="lg-tree-page-path" title={page.path}>
                                        {page.path}
                                      </span>
                                    )}
                                  </div>
                                  <span className="lg-tree-meta-right">
                                    {page.totalPins > 0 && (
                                      <span
                                        className={`lg-tree-pin-badge ${
                                          page.openPins > 0 ? 'has-open' : ''
                                        }`}
                                      >
                                        <Icon name="pin" size={10} />
                                        {page.totalPins}
                                      </span>
                                    )}
                                    {isCurrentPage && (
                                      <span className="lg-tree-now-pill">
                                        ● {t.projectTreeCurrentPage}
                                      </span>
                                    )}
                                  </span>
                                </div>
                              );
                            })
                          )}
                        </>
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Fixed Bottom Quick Action Bar */}
        <div className="lg-tree-footer">
          <button
            type="button"
            className="lg-tree-foot-btn is-primary"
            onClick={() => {
              onUploadNewProject();
              maybeCloseAfterNav();
            }}
          >
            <Icon name="plus" size={12} />
            <span>{t.projectTreeUploadNew}</span>
          </button>

          {activeProject && (
            <>
              <button
                type="button"
                className="lg-tree-foot-btn"
                disabled={uploading}
                onClick={() => {
                  onUploadNewVersion();
                  maybeCloseAfterNav();
                }}
              >
                <Icon name="upload" size={12} />
                <span>{t.updateVersion}</span>
              </button>
              <button
                type="button"
                className="lg-tree-foot-btn"
                onClick={() => onOpenVersions(activeProject.id)}
              >
                <Icon name="history" size={12} />
                <span>{t.versionHistory}</span>
              </button>
            </>
          )}
        </div>
      </aside>
    </>
  );
}
