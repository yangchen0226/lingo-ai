import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PrdRule } from './api';
import { I18N, Lang } from './i18n';
import { Icon } from './Icons';
import { extractMarkdownH2Headings, SafeMarkdown } from './SafeMarkdown';
import './prd-workspace.css';

export interface PrdWorkspaceProps {
  projectName: string;
  basedOnVersion: number;
  rules: PrdRule[];
  markdownZh?: string;
  markdownEn?: string;
  skillName?: string;
  skillVersion?: string;
  generatedBy?: string;
  pageOptions: Array<{ path: string; title: string }>;
  lang: Lang;
  editingRuleId: string | null;
  ruleDraftTitle: string;
  ruleDraftDesc: string;
  prdSaving: boolean;
  onChangeDraftTitle: (val: string) => void;
  onChangeDraftDesc: (val: string) => void;
  onStartEditRule: (rule: PrdRule) => void;
  onStartAddRule: () => void;
  onCancelEdit: () => void;
  onSaveRuleEdit: () => void;
  onSaveMarkdown?: (markdown: string, lang: Lang) => Promise<boolean> | void;
  onRequestDeleteRule: (ruleId: string) => void;
  onRequestRegenerate: () => void;
  onExportMd: () => void;
  onJumpSourcePage: (pagePath: string) => void;
}

const FILTER_ALL = 'all';
const FILTER_REVIEW_SYNC = '__review_sync__';
const FILTER_MANUAL = '__manual__';
const PAGE_FILTER_PREFIX = 'page:';
const OUTLINE_SCROLL_LOCK_MS = 500;

type TagTone = 'core' | 'risk' | 'edge' | 'sync';

function SearchIcon() {
  return (
    <svg
      className="lg-icon lg-doc-search-icon"
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.6-3.6" />
    </svg>
  );
}

function formatRuleCode(code: string): string {
  const trimmed = (code || '').trim();
  if (!trimmed) return 'PRD';
  return /^prd[-_\s]/i.test(trimmed) ? trimmed.toUpperCase() : `PRD-${trimmed}`;
}

function getTagMeta(
  tag: PrdRule['tag'] | string,
  t: (typeof I18N)[Lang]
): { label: string; tone: TagTone } {
  switch (tag) {
    case 'risk':
    case 'risk_control':
      return { label: t.tagRisk, tone: 'risk' };
    case 'edge':
    case 'edge_case':
      return { label: t.tagEdge, tone: 'edge' };
    case 'review_sync':
      return { label: t.tagSync, tone: 'sync' };
    case 'core':
    case 'core_logic':
    default:
      return { label: t.tagCore, tone: 'core' };
  }
}

export function PrdWorkspace({
  projectName,
  basedOnVersion,
  rules,
  markdownZh,
  markdownEn,
  skillName,
  skillVersion,
  generatedBy,
  pageOptions,
  lang,
  editingRuleId,
  ruleDraftTitle,
  ruleDraftDesc,
  prdSaving,
  onChangeDraftTitle,
  onChangeDraftDesc,
  onStartEditRule,
  onStartAddRule,
  onCancelEdit,
  onSaveRuleEdit,
  onSaveMarkdown,
  onRequestDeleteRule,
  onRequestRegenerate,
  onExportMd,
  onJumpSourcePage
}: PrdWorkspaceProps) {
  const t = I18N[lang];
  const isZh = lang === 'zh';

  const displayedMarkdownLang: Lang = useMemo(() => {
    if (isZh) return markdownZh?.trim() ? 'zh' : 'en';
    return markdownEn?.trim() ? 'en' : 'zh';
  }, [isZh, markdownZh, markdownEn]);

  const activeMarkdown = useMemo(() => {
    const raw = isZh ? markdownZh || markdownEn || '' : markdownEn || markdownZh || '';
    return raw.trim();
  }, [isZh, markdownZh, markdownEn]);
  const hasFullDoc = activeMarkdown.length > 0;

  const [viewMode, setViewMode] = useState<'document' | 'rules'>(() =>
    hasFullDoc ? 'document' : 'rules'
  );
  const [editingMarkdown, setEditingMarkdown] = useState(false);
  const [editingMarkdownLang, setEditingMarkdownLang] = useState<Lang>(displayedMarkdownLang);
  const [editingBaseMarkdown, setEditingBaseMarkdown] = useState('');
  const [editingBaseVersion, setEditingBaseVersion] = useState<number>(basedOnVersion);
  const [markdownDraft, setMarkdownDraft] = useState('');
  const [markdownStaleConflict, setMarkdownStaleConflict] = useState(false);
  const [markdownPreviewTab, setMarkdownPreviewTab] = useState<'write' | 'preview'>('write');
  const [activeTocId, setActiveTocId] = useState<string | null>(null);
  const prevHasFullDocRef = useRef(hasFullDoc);

  const persistedForEditingLang = useMemo(() => {
    const raw = editingMarkdownLang === 'zh' ? markdownZh || '' : markdownEn || '';
    return raw.trim();
  }, [editingMarkdownLang, markdownZh, markdownEn]);

  const [query, setQuery] = useState('');
  const [activeFilter, setActiveFilter] = useState<string>(FILTER_ALL);
  const [activeOutlineId, setActiveOutlineId] = useState<string | null>(null);
  const [pulseRuleId, setPulseRuleId] = useState<string | null>(null);

  const bodyRef = useRef<HTMLDivElement | null>(null);
  const composerRef = useRef<HTMLDivElement | null>(null);
  const ruleNodeMapRef = useRef<Map<string, HTMLElement>>(new Map());
  const pulseTimerRef = useRef<number | null>(null);
  const pulseRafRef = useRef<number | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const outlineLockIdRef = useRef<string | null>(null);
  const outlineLockUntilRef = useRef<number>(0);

  const docTocItems = useMemo(
    () => extractMarkdownH2Headings(activeMarkdown, 'prd-doc-h2'),
    [activeMarkdown]
  );

  useEffect(() => {
    const prevHad = prevHasFullDocRef.current;
    prevHasFullDocRef.current = hasFullDoc;
    if (!hasFullDoc) {
      setViewMode('rules');
      setEditingMarkdown(false);
      setMarkdownStaleConflict(false);
    } else if (!prevHad && !editingRuleId) {
      setViewMode('document');
    }
  }, [hasFullDoc, editingRuleId]);

  useEffect(() => {
    if (!editingMarkdown) return;
    const revChanged =
      persistedForEditingLang !== editingBaseMarkdown || basedOnVersion !== editingBaseVersion;
    if (!revChanged) {
      setMarkdownStaleConflict(false);
      return;
    }
    if (markdownDraft.trim() === editingBaseMarkdown.trim()) {
      setMarkdownDraft(persistedForEditingLang);
      setEditingBaseMarkdown(persistedForEditingLang);
      setEditingBaseVersion(basedOnVersion);
      setMarkdownStaleConflict(false);
    } else {
      setMarkdownStaleConflict(true);
    }
  }, [
    editingMarkdown,
    persistedForEditingLang,
    editingBaseMarkdown,
    basedOnVersion,
    editingBaseVersion,
    markdownDraft
  ]);

  useEffect(() => {
    if (editingRuleId) {
      setViewMode('rules');
      setEditingMarkdown(false);
    }
  }, [editingRuleId]);

  useEffect(() => {
    if (docTocItems.length === 0) {
      setActiveTocId(null);
      return;
    }
    setActiveTocId(prev =>
      prev && docTocItems.some(item => item.id === prev) ? prev : docTocItems[0].id
    );
  }, [docTocItems]);

  const effectiveViewMode: 'document' | 'rules' = hasFullDoc ? viewMode : 'rules';

  const pageTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const option of pageOptions) {
      map.set(option.path, option.title || option.path);
    }
    return map;
  }, [pageOptions]);

  const counts = useMemo(() => {
    let reviewSync = 0;
    let manual = 0;
    const byPage = new Map<string, number>();

    for (const rule of rules) {
      if (rule.tag === 'review_sync') reviewSync += 1;
      if (rule.manual) manual += 1;
      const pageKey = rule.sourcePage || '';
      if (pageKey) {
        byPage.set(pageKey, (byPage.get(pageKey) || 0) + 1);
      }
    }

    return { reviewSync, manual, byPage };
  }, [rules]);

  const pageFilterItems = useMemo(() => {
    const seen = new Set<string>();
    const items: Array<{ path: string; title: string; count: number }> = [];

    for (const option of pageOptions) {
      if (seen.has(option.path)) continue;
      seen.add(option.path);
      items.push({
        path: option.path,
        title: option.title || option.path,
        count: counts.byPage.get(option.path) || 0
      });
    }

    for (const [path, count] of counts.byPage.entries()) {
      if (seen.has(path)) continue;
      seen.add(path);
      items.push({ path, title: path, count });
    }

    return items;
  }, [pageOptions, counts.byPage]);

  // Recover gracefully if an active filter category disappears after edits/project switch
  useEffect(() => {
    if (activeFilter === FILTER_REVIEW_SYNC && counts.reviewSync === 0) {
      setActiveFilter(FILTER_ALL);
      return;
    }
    if (activeFilter === FILTER_MANUAL && counts.manual === 0) {
      setActiveFilter(FILTER_ALL);
      return;
    }
    if (activeFilter.startsWith(PAGE_FILTER_PREFIX)) {
      const targetPath = activeFilter.slice(PAGE_FILTER_PREFIX.length);
      if (!pageFilterItems.some(item => item.path === targetPath)) {
        setActiveFilter(FILTER_ALL);
      }
    }
  }, [activeFilter, counts.reviewSync, counts.manual, pageFilterItems]);

  const filteredRules = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return rules.filter(rule => {
      // Never hide a rule whose inline editor is currently active
      if (editingRuleId && editingRuleId !== '__new__' && rule.id === editingRuleId) {
        return true;
      }
      if (activeFilter === FILTER_REVIEW_SYNC && rule.tag !== 'review_sync') {
        return false;
      }
      if (activeFilter === FILTER_MANUAL && !rule.manual) {
        return false;
      }
      if (activeFilter.startsWith(PAGE_FILTER_PREFIX)) {
        const targetPath = activeFilter.slice(PAGE_FILTER_PREFIX.length);
        if (rule.sourcePage !== targetPath) return false;
      }

      if (!normalizedQuery) return true;

      const pageTitle = pageTitleMap.get(rule.sourcePage) || '';
      const formattedCode = formatRuleCode(rule.code);
      const haystack = [
        rule.code,
        formattedCode,
        rule.titleZh,
        rule.titleEn,
        rule.descZh,
        rule.descEn,
        rule.sourcePage,
        pageTitle
      ]
        .join(' ')
        .toLowerCase();

      return haystack.includes(normalizedQuery);
    });
  }, [rules, activeFilter, query, pageTitleMap, editingRuleId]);

  // Keep outline active marker synced when filter changes
  useEffect(() => {
    if (
      outlineLockIdRef.current &&
      !filteredRules.some(rule => rule.id === outlineLockIdRef.current)
    ) {
      outlineLockIdRef.current = null;
      outlineLockUntilRef.current = 0;
    }
    if (filteredRules.length === 0) {
      setActiveOutlineId(null);
      return;
    }
    setActiveOutlineId(prev =>
      prev && filteredRules.some(rule => rule.id === prev) ? prev : filteredRules[0].id
    );
  }, [filteredRules]);

  // Scroll body to top when opening the top new-rule composer
  useEffect(() => {
    if (editingRuleId !== '__new__') return;
    const container = bodyRef.current;
    if (container && container.scrollHeight > container.clientHeight + 2) {
      container.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      composerRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [editingRuleId]);

  // Clean up timers and animation frames on unmount
  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
      if (pulseRafRef.current !== null) window.cancelAnimationFrame(pulseRafRef.current);
      if (scrollRafRef.current !== null) window.cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  const setRuleRef = useCallback(
    (ruleId: string) => (el: HTMLElement | null) => {
      if (el) {
        ruleNodeMapRef.current.set(ruleId, el);
      } else {
        ruleNodeMapRef.current.delete(ruleId);
      }
    },
    []
  );

  const triggerPulse = useCallback((ruleId: string) => {
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    if (pulseRafRef.current !== null) window.cancelAnimationFrame(pulseRafRef.current);
    setPulseRuleId(null);
    pulseRafRef.current = window.requestAnimationFrame(() => {
      setPulseRuleId(ruleId);
      pulseTimerRef.current = window.setTimeout(() => {
        setPulseRuleId(prev => (prev === ruleId ? null : prev));
      }, 1500);
    });
  }, []);

  // After saving a newly added rule under a restrictive filter, reveal & focus it
  const prevAddCheckRef = useRef<{ editingRuleId: string | null; ids: Set<string> }>({
    editingRuleId: null,
    ids: new Set()
  });
  const pendingRevealRuleIdRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevAddCheckRef.current;
    if (prev.editingRuleId === '__new__' && editingRuleId === null) {
      const addedRule = rules.find(rule => !prev.ids.has(rule.id));
      if (addedRule) {
        pendingRevealRuleIdRef.current = addedRule.id;
        if (!filteredRules.some(rule => rule.id === addedRule.id)) {
          setActiveFilter(FILTER_ALL);
          setQuery('');
        }
      }
    }
    prevAddCheckRef.current = { editingRuleId, ids: new Set(rules.map(r => r.id)) };
  }, [editingRuleId, rules, filteredRules]);

  useEffect(() => {
    const targetId = pendingRevealRuleIdRef.current;
    if (!targetId) return;
    if (!filteredRules.some(rule => rule.id === targetId)) return;
    pendingRevealRuleIdRef.current = null;
    const frame = window.requestAnimationFrame(() => {
      const node = ruleNodeMapRef.current.get(targetId);
      const container = bodyRef.current;
      outlineLockIdRef.current = targetId;
      outlineLockUntilRef.current = Date.now() + OUTLINE_SCROLL_LOCK_MS;
      if (node && container && container.scrollHeight > container.clientHeight + 2) {
        const containerRect = container.getBoundingClientRect();
        const nodeRect = node.getBoundingClientRect();
        const nextTop = container.scrollTop + (nodeRect.top - containerRect.top) - 12;
        container.scrollTo({ top: Math.max(0, nextTop), behavior: 'smooth' });
      } else if (node) {
        node.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      setActiveOutlineId(targetId);
      triggerPulse(targetId);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [filteredRules, triggerPulse]);

  const handleJumpOutline = useCallback(
    (ruleId: string) => {
      outlineLockIdRef.current = ruleId;
      outlineLockUntilRef.current = Date.now() + OUTLINE_SCROLL_LOCK_MS;
      setActiveOutlineId(ruleId);
      const targetEl = ruleNodeMapRef.current.get(ruleId);
      const container = bodyRef.current;

      if (targetEl) {
        if (container && container.scrollHeight > container.clientHeight + 2) {
          const containerRect = container.getBoundingClientRect();
          const targetRect = targetEl.getBoundingClientRect();
          const nextTop = Math.max(0, container.scrollTop + (targetRect.top - containerRect.top) - 10);
          container.scrollTo({ top: nextTop, behavior: 'smooth' });
        } else {
          targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      }

      triggerPulse(ruleId);
    },
    [triggerPulse]
  );

  const handleJumpTocHeading = useCallback((headingId: string) => {
    outlineLockIdRef.current = headingId;
    outlineLockUntilRef.current = Date.now() + OUTLINE_SCROLL_LOCK_MS;
    setActiveTocId(headingId);
    const targetEl = typeof document !== 'undefined' ? document.getElementById(headingId) : null;
    const container = bodyRef.current;
    if (targetEl) {
      if (container && container.scrollHeight > container.clientHeight + 2) {
        const containerRect = container.getBoundingClientRect();
        const targetRect = targetEl.getBoundingClientRect();
        const nextTop = Math.max(0, container.scrollTop + (targetRect.top - containerRect.top) - 16);
        container.scrollTo({ top: nextTop, behavior: 'smooth' });
      } else {
        targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  }, []);

  const handleStartEditMarkdown = useCallback(() => {
    if (prdSaving) return;
    setEditingMarkdownLang(displayedMarkdownLang);
    setEditingBaseMarkdown(activeMarkdown);
    setEditingBaseVersion(basedOnVersion);
    setMarkdownDraft(activeMarkdown);
    setMarkdownStaleConflict(false);
    setMarkdownPreviewTab('write');
    setEditingMarkdown(true);
    bodyRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [activeMarkdown, basedOnVersion, displayedMarkdownLang, prdSaving]);

  const handleReloadLatestMarkdown = useCallback(() => {
    setMarkdownDraft(persistedForEditingLang);
    setEditingBaseMarkdown(persistedForEditingLang);
    setEditingBaseVersion(basedOnVersion);
    setMarkdownStaleConflict(false);
  }, [basedOnVersion, persistedForEditingLang]);

  const handleCancelEditMarkdown = useCallback(() => {
    if (prdSaving) return;
    setEditingMarkdown(false);
    setMarkdownStaleConflict(false);
    setMarkdownPreviewTab('write');
  }, [prdSaving]);

  const handleSaveMarkdownDoc = useCallback(async () => {
    if (prdSaving || !onSaveMarkdown) return;
    const trimmed = markdownDraft.trim();
    if (!trimmed) return;
    const ok = await onSaveMarkdown(trimmed, editingMarkdownLang);
    if (ok !== false) {
      setEditingBaseMarkdown(trimmed);
      setEditingBaseVersion(basedOnVersion);
      setMarkdownStaleConflict(false);
      setEditingMarkdown(false);
      setMarkdownPreviewTab('write');
    }
  }, [basedOnVersion, editingMarkdownLang, markdownDraft, onSaveMarkdown, prdSaving]);

  const handleMarkdownKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSaveMarkdownDoc();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      handleCancelEditMarkdown();
    }
  };

  const handleBodyScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const container = bodyRef.current;
      if (!container) return;

      if (effectiveViewMode === 'document') {
        if (editingMarkdown || docTocItems.length === 0) return;
        if (outlineLockIdRef.current && Date.now() < outlineLockUntilRef.current) {
          const lockedId = outlineLockIdRef.current;
          if (docTocItems.some(item => item.id === lockedId)) {
            setActiveTocId(prev => (prev === lockedId ? prev : lockedId));
            return;
          }
        } else {
          outlineLockIdRef.current = null;
        }

        let candidateId = docTocItems[0].id;
        const isAtBottom =
          container.scrollTop > 0 &&
          container.scrollTop + container.clientHeight >= container.scrollHeight - 8;
        if (isAtBottom) {
          candidateId = docTocItems[docTocItems.length - 1].id;
        } else {
          const topAnchor = container.getBoundingClientRect().top + 72;
          for (const item of docTocItems) {
            const node = document.getElementById(item.id);
            if (!node) continue;
            if (node.getBoundingClientRect().top <= topAnchor) {
              candidateId = item.id;
            } else {
              break;
            }
          }
        }
        setActiveTocId(prev => (prev === candidateId ? prev : candidateId));
        return;
      }

      if (filteredRules.length === 0) return;

      if (outlineLockIdRef.current && Date.now() < outlineLockUntilRef.current) {
        const lockedId = outlineLockIdRef.current;
        if (filteredRules.some(rule => rule.id === lockedId)) {
          setActiveOutlineId(prev => (prev === lockedId ? prev : lockedId));
          return;
        }
      } else {
        outlineLockIdRef.current = null;
      }

      let candidateId = filteredRules[0].id;
      const isAtBottom =
        container.scrollTop > 0 &&
        container.scrollTop + container.clientHeight >= container.scrollHeight - 8;

      if (isAtBottom) {
        candidateId = filteredRules[filteredRules.length - 1].id;
      } else {
        const topAnchor = container.getBoundingClientRect().top + 64;
        for (const rule of filteredRules) {
          const node = ruleNodeMapRef.current.get(rule.id);
          if (!node) continue;
          if (node.getBoundingClientRect().top <= topAnchor) {
            candidateId = rule.id;
          } else {
            break;
          }
        }
      }
      setActiveOutlineId(prev => (prev === candidateId ? prev : candidateId));
    });
  }, [docTocItems, editingMarkdown, effectiveViewMode, filteredRules]);

  const handleEditorKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (!prdSaving) onSaveRuleEdit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (!prdSaving) onCancelEdit();
    }
  };

  const resetFilters = () => {
    setQuery('');
    setActiveFilter(FILTER_ALL);
  };

  const isFiltered = activeFilter !== FILTER_ALL || query.trim().length > 0;

  const activeFilterLabel = useMemo(() => {
    if (activeFilter === FILTER_REVIEW_SYNC) return t.tagSync;
    if (activeFilter === FILTER_MANUAL) return t.manualBadge;
    if (activeFilter.startsWith(PAGE_FILTER_PREFIX)) {
      const path = activeFilter.slice(PAGE_FILTER_PREFIX.length);
      return pageTitleMap.get(path) || path;
    }
    return isZh ? '全部规范' : 'All rules';
  }, [activeFilter, t.tagSync, t.manualBadge, pageTitleMap, isZh]);

  const nextRuleCode = useMemo(
    () => formatRuleCode(String(rules.length + 1).padStart(2, '0')),
    [rules.length]
  );

  const rulesCountText = isZh
    ? `${rules.length} 条规范`
    : `${rules.length} ${rules.length === 1 ? 'rule' : 'rules'}`;

  const chaptersCountText = isZh
    ? `${docTocItems.length} 章节`
    : `${docTocItems.length} ${docTocItems.length === 1 ? 'section' : 'sections'}`;

  const skillBadgeLabel = skillName
    ? `PRD Skill · ${skillName}${skillVersion ? ` v${skillVersion}` : ''}`
    : hasFullDoc
      ? 'PRD Skill · prd-writer'
      : null;

  return (
    <section
      className="lg-doc-shell"
      aria-label={isZh ? 'PRD 规范工作台' : 'PRD Specification Workspace'}
    >
      {/* ==================== Top Floating Document Toolbar ==================== */}
      <header className="lg-doc-toolbar">
        <div className="lg-doc-identity">
          <h2 className="lg-doc-project-name" title={projectName}>
            {projectName}
          </h2>
          <span className="lg-doc-ver-badge">v{basedOnVersion}</span>
          <span className="lg-doc-stat-pill">
            {effectiveViewMode === 'document' && docTocItems.length > 0
              ? chaptersCountText
              : rulesCountText}
          </span>
          {hasFullDoc && (
            <div
              className="lg-doc-view-switch"
              role="tablist"
              aria-label={isZh ? 'PRD 视图模式' : 'PRD view mode'}
            >
              <button
                type="button"
                role="tab"
                aria-selected={effectiveViewMode === 'document'}
                className={`lg-doc-view-tab ${effectiveViewMode === 'document' ? 'active' : ''}`}
                onClick={() => {
                  setViewMode('document');
                }}
              >
                {t.prdViewFull}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveViewMode === 'rules'}
                className={`lg-doc-view-tab ${effectiveViewMode === 'rules' ? 'active' : ''}`}
                onClick={() => {
                  setViewMode('rules');
                }}
              >
                {t.prdViewRules}
              </button>
            </div>
          )}
        </div>

        {effectiveViewMode === 'rules' && (
          <div className="lg-doc-search">
            <SearchIcon />
            <input
              type="search"
              className="lg-doc-search-input"
              value={query}
              placeholder={
                isZh
                  ? '搜索编号、标题、描述或页面…'
                  : 'Search code, title, spec, or page…'
              }
              aria-label={isZh ? '搜索 PRD 规范' : 'Search PRD rules'}
              onChange={e => setQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Escape' && query) {
                  e.stopPropagation();
                  setQuery('');
                }
              }}
            />
            {query && (
              <button
                type="button"
                className="lg-doc-search-clear"
                aria-label={isZh ? '清空搜索' : 'Clear search'}
                onClick={() => setQuery('')}
              >
                <Icon name="close" size={12} />
              </button>
            )}
          </div>
        )}

        <div className="lg-doc-toolbar-actions">
          {effectiveViewMode === 'document' ? (
            onSaveMarkdown && (
              <button
                type="button"
                className="lg-doc-btn primary"
                disabled={prdSaving || editingMarkdown}
                onClick={handleStartEditMarkdown}
              >
                <Icon name="edit" size={13} />
                <span>{t.prdEditMarkdown}</span>
              </button>
            )
          ) : (
            <button
              type="button"
              className="lg-doc-btn primary"
              disabled={prdSaving || editingRuleId === '__new__'}
              onClick={onStartAddRule}
            >
              <Icon name="plus" size={13} />
              <span>{t.addRule}</span>
            </button>
          )}
          <button
            type="button"
            className="lg-doc-btn glass"
            disabled={prdSaving}
            onClick={onRequestRegenerate}
          >
            <Icon name="refresh" size={13} />
            <span>{effectiveViewMode === 'document' ? t.prdRegenerateFull : t.regeneratePrd}</span>
          </button>
          <button
            type="button"
            className="lg-doc-btn glass"
            onClick={onExportMd}
          >
            <Icon name="download" size={13} />
            <span>{effectiveViewMode === 'document' ? t.prdExportMarkdown : t.exportMd}</span>
          </button>
        </div>
      </header>

      {/* ==================== Tablet / Mobile Horizontal Filter / Chapter Strip ==================== */}
      {effectiveViewMode === 'document' ? (
        docTocItems.length > 0 && !editingMarkdown && (
          <div
            className="lg-doc-mobile-filters"
            role="region"
            aria-label={t.prdTocHeading}
          >
            {docTocItems.map(item => (
              <button
                key={item.id}
                type="button"
                className={`lg-doc-chip ${activeTocId === item.id ? 'active' : ''}`}
                onClick={() => handleJumpTocHeading(item.id)}
              >
                <span>{item.text}</span>
              </button>
            ))}
          </div>
        )
      ) : (
        <div
          className="lg-doc-mobile-filters"
          role="region"
          aria-label={isZh ? '按来源筛选' : 'Filter by source'}
        >
          <button
            type="button"
            className={`lg-doc-chip ${activeFilter === FILTER_ALL ? 'active' : ''}`}
            aria-pressed={activeFilter === FILTER_ALL}
            onClick={() => setActiveFilter(FILTER_ALL)}
          >
            <span>{isZh ? '全部规范' : 'All rules'}</span>
            <span className="lg-doc-chip-count">{rules.length}</span>
          </button>

          {counts.reviewSync > 0 && (
            <button
              type="button"
              className={`lg-doc-chip ${activeFilter === FILTER_REVIEW_SYNC ? 'active' : ''}`}
              aria-pressed={activeFilter === FILTER_REVIEW_SYNC}
              onClick={() => setActiveFilter(FILTER_REVIEW_SYNC)}
            >
              <span>{t.tagSync}</span>
              <span className="lg-doc-chip-count">{counts.reviewSync}</span>
            </button>
          )}

          {counts.manual > 0 && (
            <button
              type="button"
              className={`lg-doc-chip ${activeFilter === FILTER_MANUAL ? 'active' : ''}`}
              aria-pressed={activeFilter === FILTER_MANUAL}
              onClick={() => setActiveFilter(FILTER_MANUAL)}
            >
              <span>{t.manualBadge}</span>
              <span className="lg-doc-chip-count">{counts.manual}</span>
            </button>
          )}

          {pageFilterItems.map(page => {
            const key = `${PAGE_FILTER_PREFIX}${page.path}`;
            const isActive = activeFilter === key;
            return (
              <button
                key={page.path}
                type="button"
                className={`lg-doc-chip ${isActive ? 'active' : ''}`}
                aria-pressed={isActive}
                title={page.path}
                onClick={() => setActiveFilter(key)}
              >
                <span>{page.title}</span>
                <span className="lg-doc-chip-count">{page.count}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* ==================== Two-Column Split Workspace ==================== */}
      <div className="lg-doc-split">
        {/* Left Column: Independent Light Frosted Glass Rail */}
        <aside
          className="lg-doc-rail"
          aria-label={
            effectiveViewMode === 'document'
              ? t.prdTocHeading
              : isZh
                ? '规范筛选与大纲'
                : 'Spec filters and outline'
          }
        >
          {effectiveViewMode === 'document' ? (
            <>
              <div className="lg-doc-rail-section">
                <div className="lg-doc-rail-heading">
                  <span>{t.prdTocHeading}</span>
                  <span className="lg-doc-rail-heading-count">{docTocItems.length}</span>
                </div>

                {docTocItems.length === 0 ? (
                  <p className="lg-doc-outline-empty">{t.prdTocEmpty}</p>
                ) : (
                  <nav className="lg-doc-outline-list" aria-label={t.prdTocHeading}>
                    {docTocItems.map((item, idx) => {
                      const isActive = activeTocId === item.id;
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={`lg-doc-outline-item lg-doc-toc-item ${isActive ? 'active' : ''}`}
                          title={item.text}
                          onClick={() => {
                            if (editingMarkdown) setEditingMarkdown(false);
                            handleJumpTocHeading(item.id);
                          }}
                        >
                          <span className="lg-doc-outline-code">
                            {String(idx + 1).padStart(2, '0')}
                          </span>
                          <span className="lg-doc-outline-title">{item.text}</span>
                        </button>
                      );
                    })}
                  </nav>
                )}
              </div>

              {pageFilterItems.length > 0 && (
                <div className="lg-doc-rail-section">
                  <div className="lg-doc-rail-heading">
                    <span>{isZh ? '关联原型页面' : 'Prototype Pages'}</span>
                    <span className="lg-doc-rail-heading-count">{pageFilterItems.length}</span>
                  </div>
                  {pageFilterItems.map(page => (
                    <button
                      key={page.path}
                      type="button"
                      className="lg-doc-nav-item"
                      title={`${page.title} (${page.path})`}
                      onClick={() => onJumpSourcePage(page.path)}
                    >
                      <span className="lg-doc-nav-label">
                        <span className="lg-doc-dot page" aria-hidden="true" />
                        <span className="lg-doc-nav-text">{page.title}</span>
                      </span>
                      <Icon name="external" size={11} />
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <>
              <div className="lg-doc-rail-section">
                <div className="lg-doc-rail-heading">
                  <span>{isZh ? '按来源筛选' : 'Filter'}</span>
                </div>

                <button
                  type="button"
                  className={`lg-doc-nav-item ${activeFilter === FILTER_ALL ? 'active' : ''}`}
                  aria-pressed={activeFilter === FILTER_ALL}
                  onClick={() => setActiveFilter(FILTER_ALL)}
                >
                  <span className="lg-doc-nav-label">
                    <span className="lg-doc-nav-text">{isZh ? '全部规范' : 'All rules'}</span>
                  </span>
                  <span className="lg-doc-nav-count">{rules.length}</span>
                </button>

                {counts.reviewSync > 0 && (
                  <button
                    type="button"
                    className={`lg-doc-nav-item ${activeFilter === FILTER_REVIEW_SYNC ? 'active' : ''}`}
                    aria-pressed={activeFilter === FILTER_REVIEW_SYNC}
                    onClick={() => setActiveFilter(FILTER_REVIEW_SYNC)}
                  >
                    <span className="lg-doc-nav-label">
                      <span className="lg-doc-dot sync" aria-hidden="true" />
                      <span className="lg-doc-nav-text">{t.tagSync}</span>
                    </span>
                    <span className="lg-doc-nav-count">{counts.reviewSync}</span>
                  </button>
                )}

                {counts.manual > 0 && (
                  <button
                    type="button"
                    className={`lg-doc-nav-item ${activeFilter === FILTER_MANUAL ? 'active' : ''}`}
                    aria-pressed={activeFilter === FILTER_MANUAL}
                    onClick={() => setActiveFilter(FILTER_MANUAL)}
                  >
                    <span className="lg-doc-nav-label">
                      <span className="lg-doc-dot manual" aria-hidden="true" />
                      <span className="lg-doc-nav-text">{t.manualBadge}</span>
                    </span>
                    <span className="lg-doc-nav-count">{counts.manual}</span>
                  </button>
                )}

                {pageFilterItems.length > 0 && (
                  <>
                    <div className="lg-doc-rail-sublabel">
                      {isZh ? '原型页面' : 'Prototype Pages'}
                    </div>
                    {pageFilterItems.map(page => {
                      const key = `${PAGE_FILTER_PREFIX}${page.path}`;
                      const isActive = activeFilter === key;
                      return (
                        <button
                          key={page.path}
                          type="button"
                          className={`lg-doc-nav-item ${isActive ? 'active' : ''}`}
                          aria-pressed={isActive}
                          title={`${page.title} (${page.path})`}
                          onClick={() => setActiveFilter(key)}
                        >
                          <span className="lg-doc-nav-label">
                            <span className="lg-doc-dot page" aria-hidden="true" />
                            <span className="lg-doc-nav-text">{page.title}</span>
                          </span>
                          <span className={`lg-doc-nav-count ${page.count === 0 ? 'zero' : ''}`}>
                            {page.count}
                          </span>
                        </button>
                      );
                    })}
                  </>
                )}
              </div>

              <div className="lg-doc-rail-section">
                <div className="lg-doc-rail-heading">
                  <span>{isZh ? '规范大纲' : 'Outline'}</span>
                  <span className="lg-doc-rail-heading-count">{filteredRules.length}</span>
                </div>

                {filteredRules.length === 0 ? (
                  <p className="lg-doc-outline-empty">
                    {isZh ? '暂无匹配条目' : 'No matching items'}
                  </p>
                ) : (
                  <nav
                    className="lg-doc-outline-list"
                    aria-label={isZh ? '规范大纲目录' : 'Specification outline'}
                  >
                    {filteredRules.map(rule => {
                      const title = isZh
                        ? rule.titleZh || rule.titleEn
                        : rule.titleEn || rule.titleZh;
                      const codeLabel = formatRuleCode(rule.code);
                      const isActive = activeOutlineId === rule.id;
                      return (
                        <button
                          key={rule.id}
                          type="button"
                          className={`lg-doc-outline-item ${isActive ? 'active' : ''}`}
                          title={`${codeLabel} · ${title}`}
                          onClick={() => handleJumpOutline(rule.id)}
                        >
                          <span className="lg-doc-outline-code">{codeLabel}</span>
                          <span className="lg-doc-outline-sep" aria-hidden="true">
                            ·
                          </span>
                          <span className="lg-doc-outline-title">{title}</span>
                        </button>
                      );
                    })}
                  </nav>
                )}
              </div>
            </>
          )}
        </aside>

        {/* Right Column: Full Engineering PRD Document OR Structured Rule Card Feed */}
        <div
          className="lg-doc-body"
          ref={bodyRef}
          onScroll={handleBodyScroll}
        >
          {effectiveViewMode === 'document' ? (
            <div className="lg-doc-feed lg-doc-feed-full">
              {editingMarkdown ? (
                <div className="lg-doc-md-editor" onKeyDown={handleMarkdownKeyDown}>
                  <div className="lg-doc-md-editor-head">
                    <div className="lg-doc-editor-meta">
                      <span className="lg-doc-skill-badge">
                        <Icon name="sparkles" size={11} />
                        <span>{t.prdEditMarkdown}</span>
                      </span>
                      <div className="lg-doc-view-switch is-compact" role="tablist">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={markdownPreviewTab === 'write'}
                          className={`lg-doc-view-tab ${markdownPreviewTab === 'write' ? 'active' : ''}`}
                          onClick={() => setMarkdownPreviewTab('write')}
                        >
                          {t.prdWriteMarkdown}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={markdownPreviewTab === 'preview'}
                          className={`lg-doc-view-tab ${markdownPreviewTab === 'preview' ? 'active' : ''}`}
                          onClick={() => setMarkdownPreviewTab('preview')}
                        >
                          {t.prdPreviewMarkdown}
                        </button>
                      </div>
                    </div>
                    <span className="lg-doc-editor-hint">
                      {isZh
                        ? 'Cmd/Ctrl + Enter 保存 · Esc 取消'
                        : 'Cmd/Ctrl + Enter to save · Esc to cancel'}
                    </span>
                  </div>

                  {markdownStaleConflict && (
                    <div
                      className="lg-doc-stale-banner"
                      role="alert"
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        padding: '8px 12px',
                        marginBottom: 10,
                        borderRadius: 8,
                        background: 'rgba(245, 158, 11, 0.12)',
                        border: '1px solid rgba(245, 158, 11, 0.35)',
                        fontSize: 12
                      }}
                    >
                      <span>
                        {isZh
                          ? '文档已重新生成或发生变更，当前草稿基于旧版本；请载入最新文档后再编辑，或点击保存以覆盖。'
                          : 'The PRD changed in the background while you were editing. Reload the latest version or save to overwrite.'}
                      </span>
                      <button
                        type="button"
                        className="lg-doc-btn glass"
                        onClick={handleReloadLatestMarkdown}
                      >
                        {isZh ? '载入最新文档' : 'Load Latest'}
                      </button>
                    </div>
                  )}

                  {markdownPreviewTab === 'write' ? (
                    <textarea
                      className="lg-doc-textarea lg-doc-md-textarea"
                      placeholder={t.prdMarkdownPlaceholder}
                      rows={24}
                      value={markdownDraft}
                      maxLength={100000}
                      autoFocus
                      readOnly={prdSaving}
                      aria-busy={prdSaving || undefined}
                      onChange={e => {
                        if (!prdSaving) setMarkdownDraft(e.target.value);
                      }}
                    />
                  ) : (
                    <div className="lg-doc-md-preview-box">
                      <SafeMarkdown
                        text={markdownDraft}
                        lang={lang}
                        className="lg-doc-md"
                      />
                    </div>
                  )}

                  <div className="lg-doc-editor-actions">
                    <span className="lg-doc-md-char-count">
                      {markdownDraft.length.toLocaleString()} {isZh ? '字符' : 'chars'}
                    </span>
                    <span className="lg-doc-editor-spacer" />
                    <button
                      type="button"
                      className="lg-doc-btn glass"
                      disabled={prdSaving}
                      onClick={handleCancelEditMarkdown}
                    >
                      {t.cancelBtn}
                    </button>
                    <button
                      type="button"
                      className="lg-doc-btn primary"
                      disabled={prdSaving || !markdownDraft.trim()}
                      onClick={() => void handleSaveMarkdownDoc()}
                    >
                      <Icon name="check" size={13} />
                      <span>{prdSaving ? (isZh ? '保存中…' : 'Saving…') : t.saveBtn}</span>
                    </button>
                  </div>
                </div>
              ) : (
                <article className="lg-doc-paper">
                  {(skillBadgeLabel || generatedBy) && (
                    <div className="lg-doc-paper-meta">
                      {skillBadgeLabel && (
                        <span className="lg-doc-skill-badge">
                          <Icon name="sparkles" size={11} />
                          <span>{skillBadgeLabel}</span>
                        </span>
                      )}
                      {generatedBy && (
                        <span className="lg-doc-model-pill" title={generatedBy}>
                          {generatedBy}
                        </span>
                      )}
                      <span className="lg-doc-paper-meta-spacer" />
                      {rules.length > 0 && (
                        <button
                          type="button"
                          className="lg-doc-meta-link"
                          onClick={() => setViewMode('rules')}
                        >
                          {rulesCountText} →
                        </button>
                      )}
                    </div>
                  )}
                  <SafeMarkdown
                    text={activeMarkdown}
                    lang={lang}
                    className="lg-doc-md"
                    headingIdPrefix="prd-doc-h2"
                  />
                </article>
              )}
            </div>
          ) : (
          <div className="lg-doc-feed">
            {isFiltered && (
              <div className="lg-doc-filter-bar">
                <span>
                  {isZh ? (
                    <>
                      筛选：<strong>{activeFilterLabel}</strong>
                      {query.trim() ? <> · 关键词「<strong>{query.trim()}</strong>」</> : null}
                      {' · '}显示 {filteredRules.length} / {rules.length} 条
                    </>
                  ) : (
                    <>
                      Filter: <strong>{activeFilterLabel}</strong>
                      {query.trim() ? <> · Query &ldquo;<strong>{query.trim()}</strong>&rdquo;</> : null}
                      {' · '}Showing {filteredRules.length} of {rules.length}
                    </>
                  )}
                </span>
                <button
                  type="button"
                  className="lg-doc-filter-reset"
                  onClick={resetFilters}
                >
                  {t.clearFilters}
                </button>
              </div>
            )}

            {/* Top New Rule Composer (Floating White Card) */}
            {editingRuleId === '__new__' && (
              <div className="lg-doc-composer" ref={composerRef}>
                <div className="lg-doc-editor" onKeyDown={handleEditorKeyDown}>
                  <div className="lg-doc-editor-head">
                    <div className="lg-doc-editor-meta">
                      <span className="lg-doc-code-badge">{nextRuleCode}</span>
                      <span>{t.addRule}</span>
                    </div>
                    <span className="lg-doc-editor-hint">
                      {isZh
                        ? 'Cmd/Ctrl + Enter 保存 · Esc 取消'
                        : 'Cmd/Ctrl + Enter to save · Esc to cancel'}
                    </span>
                  </div>

                  <input
                    type="text"
                    className="lg-doc-input"
                    placeholder={t.ruleTitlePlaceholder}
                    value={ruleDraftTitle}
                    maxLength={160}
                    autoFocus
                    readOnly={prdSaving}
                    aria-busy={prdSaving || undefined}
                    onChange={e => {
                      if (!prdSaving) onChangeDraftTitle(e.target.value);
                    }}
                  />

                  <textarea
                    className="lg-doc-textarea"
                    placeholder={t.ruleDescPlaceholder}
                    rows={5}
                    value={ruleDraftDesc}
                    maxLength={8000}
                    readOnly={prdSaving}
                    aria-busy={prdSaving || undefined}
                    onChange={e => {
                      if (!prdSaving) onChangeDraftDesc(e.target.value);
                    }}
                  />

                  <div className="lg-doc-editor-actions">
                    <span className="lg-doc-editor-spacer" />
                    <button
                      type="button"
                      className="lg-doc-btn glass"
                      disabled={prdSaving}
                      onClick={onCancelEdit}
                    >
                      {t.cancelBtn}
                    </button>
                    <button
                      type="button"
                      className="lg-doc-btn primary"
                      disabled={prdSaving}
                      onClick={onSaveRuleEdit}
                    >
                      <Icon name="check" size={13} />
                      <span>{prdSaving ? (isZh ? '保存中…' : 'Saving…') : t.saveBtn}</span>
                    </button>
                  </div>
                </div>
              </div>
            )}

            {/* Rules Feed or Empty States */}
            {filteredRules.length === 0 ? (
              editingRuleId === '__new__' && rules.length === 0 ? null : (
                <div className="lg-doc-empty">
                  <div className="lg-doc-empty-icon">
                    <Icon name="sparkles" size={20} />
                  </div>
                  <p className="lg-doc-empty-title">
                    {rules.length === 0
                      ? isZh
                        ? '暂无 PRD 规范条目'
                        : 'No PRD rules yet'
                      : isZh
                        ? '未找到匹配的规范条目'
                        : 'No matching spec rules'}
                  </p>
                  <p className="lg-doc-empty-desc">
                    {rules.length === 0
                      ? isZh
                        ? '可以新增自定义规范条目，或点击重新提炼由 AI 自动生成。'
                        : 'Add a spec rule manually or regenerate rules from your prototype.'
                      : isZh
                        ? '当前搜索词或来源筛选条件下没有符合的规范，可清空条件查看全部。'
                        : 'No rules match the current search keyword or source filter.'}
                  </p>
                  <div className="lg-doc-empty-actions">
                    {rules.length > 0 ? (
                      <button
                        type="button"
                        className="lg-doc-btn glass"
                        onClick={resetFilters}
                      >
                        <Icon name="refresh" size={13} />
                        <span>{t.clearFilters}</span>
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          className="lg-doc-btn primary"
                          disabled={prdSaving}
                          onClick={onStartAddRule}
                        >
                          <Icon name="plus" size={13} />
                          <span>{t.addRule}</span>
                        </button>
                        <button
                          type="button"
                          className="lg-doc-btn glass"
                          disabled={prdSaving}
                          onClick={onRequestRegenerate}
                        >
                          <Icon name="refresh" size={13} />
                          <span>{t.regeneratePrd}</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )
            ) : (
              <div className="lg-doc-rules">
                {filteredRules.map(rule => {
                  const isEditing = editingRuleId === rule.id;
                  const isPulsed = pulseRuleId === rule.id;
                  const codeLabel = formatRuleCode(rule.code);
                  const tagMeta = getTagMeta(rule.tag, t);
                  const title = isZh
                    ? rule.titleZh || rule.titleEn
                    : rule.titleEn || rule.titleZh;
                  const desc = isZh
                    ? rule.descZh || rule.descEn
                    : rule.descEn || rule.descZh;

                  return (
                    <article
                      key={rule.id}
                      ref={setRuleRef(rule.id)}
                      className={`lg-doc-rule${isEditing ? ' is-editing' : ''}${
                        isPulsed ? ' is-pulsed' : ''
                      }`}
                    >
                      {isEditing ? (
                        <div className="lg-doc-editor" onKeyDown={handleEditorKeyDown}>
                          <div className="lg-doc-editor-head">
                            <div className="lg-doc-editor-meta">
                              <span className="lg-doc-code-badge">{codeLabel}</span>
                              <span className={`lg-doc-tag ${tagMeta.tone}`}>{tagMeta.label}</span>
                              <span>{t.editRule}</span>
                            </div>
                            <span className="lg-doc-editor-hint">
                              {isZh
                                ? 'Cmd/Ctrl + Enter 保存 · Esc 取消'
                                : 'Cmd/Ctrl + Enter to save · Esc to cancel'}
                            </span>
                          </div>

                          <input
                            type="text"
                            className="lg-doc-input"
                            placeholder={t.ruleTitlePlaceholder}
                            value={ruleDraftTitle}
                            maxLength={160}
                            autoFocus
                            readOnly={prdSaving}
                            aria-busy={prdSaving || undefined}
                            onChange={e => {
                              if (!prdSaving) onChangeDraftTitle(e.target.value);
                            }}
                          />

                          <textarea
                            className="lg-doc-textarea"
                            placeholder={t.ruleDescPlaceholder}
                            rows={5}
                            value={ruleDraftDesc}
                            maxLength={8000}
                            readOnly={prdSaving}
                            aria-busy={prdSaving || undefined}
                            onChange={e => {
                              if (!prdSaving) onChangeDraftDesc(e.target.value);
                            }}
                          />

                          <div className="lg-doc-editor-actions">
                            <button
                              type="button"
                              className="lg-doc-btn danger"
                              disabled={prdSaving}
                              onClick={() => onRequestDeleteRule(rule.id)}
                            >
                              <Icon name="trash" size={13} />
                              <span>{t.deleteRule}</span>
                            </button>
                            <span className="lg-doc-editor-spacer" />
                            <button
                              type="button"
                              className="lg-doc-btn glass"
                              disabled={prdSaving}
                              onClick={onCancelEdit}
                            >
                              {t.cancelBtn}
                            </button>
                            <button
                              type="button"
                              className="lg-doc-btn primary"
                              disabled={prdSaving}
                              onClick={onSaveRuleEdit}
                            >
                              <Icon name="check" size={13} />
                              <span>{prdSaving ? (isZh ? '保存中…' : 'Saving…') : t.saveBtn}</span>
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="lg-doc-rule-head">
                            <div className="lg-doc-rule-head-left">
                              <span className="lg-doc-code-badge">{codeLabel}</span>
                              <span className={`lg-doc-tag ${tagMeta.tone}`}>{tagMeta.label}</span>
                              <h3 className="lg-doc-rule-title">{title}</h3>
                              {rule.manual && (
                                <span className="lg-doc-manual-badge">{t.manualBadge}</span>
                              )}
                            </div>

                            <div className="lg-doc-rule-head-right">
                              {rule.sourcePage && (
                                <button
                                  type="button"
                                  className="lg-doc-source-btn"
                                  title={`${rule.sourcePage} · ${t.jumpSource}`}
                                  onClick={() => onJumpSourcePage(rule.sourcePage)}
                                >
                                  <Icon name="external" size={11} />
                                  <span className="lg-doc-source-path">{rule.sourcePage}</span>
                                  <span className="lg-doc-source-sep" aria-hidden="true">
                                    ·
                                  </span>
                                  <span className="lg-doc-source-cta">{t.jumpSource}</span>
                                </button>
                              )}

                              <div className="lg-doc-card-actions">
                                <button
                                  type="button"
                                  className="lg-doc-icon-btn"
                                  title={t.editRule}
                                  aria-label={t.editRule}
                                  disabled={prdSaving}
                                  onClick={() => onStartEditRule(rule)}
                                >
                                  <Icon name="edit" size={13} />
                                </button>
                                <button
                                  type="button"
                                  className="lg-doc-icon-btn danger"
                                  title={t.deleteRule}
                                  aria-label={t.deleteRule}
                                  disabled={prdSaving}
                                  onClick={() => onRequestDeleteRule(rule.id)}
                                >
                                  <Icon name="trash" size={13} />
                                </button>
                              </div>
                            </div>
                          </div>

                          <div className="lg-doc-rule-desc-md">
                            <SafeMarkdown text={desc} lang={lang} className="lg-doc-rule-md" />
                          </div>
                        </>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </div>
          )}
        </div>
      </div>
    </section>
  );
}
