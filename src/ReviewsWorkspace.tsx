import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { ReviewPin } from './api';
import { I18N, Lang } from './i18n';
import { Icon } from './Icons';
import './reviews-workspace.css';

export interface ReviewsWorkspaceProps {
  pins: ReviewPin[];
  filteredPins: ReviewPin[];
  openPinCount: number;
  unreadPins: number;
  reviewsStatus: 'all' | 'open' | 'resolved' | 'synced';
  reviewsPage: string;
  reviewsUnreadOnly: boolean;
  pageOptions: Array<{ path: string; title: string }>;
  lang: Lang;
  onChangeStatusFilter: (status: 'all' | 'open' | 'resolved' | 'synced') => void;
  onChangePageFilter: (page: string) => void;
  onChangeUnreadOnly: (unreadOnly: boolean) => void;
  onClearFilters: () => void;
  onMarkAllRead: () => void;
  onSetPinStatus: (pinId: string, status: 'open' | 'resolved' | 'synced') => void;
  onLocatePin: (pin: ReviewPin) => void;
  onCopyPrompt: (prompt: string) => void;
  onReanalyzePin: (pinId: string) => void;
  verdictLabel: (verdict: ReviewPin['aiVerdict']) => string;
}

const STATUS_FILTER_KEYS = ['all', 'open', 'resolved', 'synced'] as const;
const PIN_STATUS_KEYS = ['open', 'resolved', 'synced'] as const;

function formatPinTime(createdAt: number, lang: Lang): string {
  if (!Number.isFinite(createdAt) || createdAt <= 0) return '';
  const ms = createdAt < 1e12 ? createdAt * 1000 : createdAt;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';

  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  const sameDay =
    sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();

  const locale = lang === 'zh' ? 'zh-CN' : 'en-US';
  try {
    if (sameDay) {
      const hm = new Intl.DateTimeFormat(locale, {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).format(date);
      return lang === 'zh' ? `今天 ${hm}` : `Today ${hm}`;
    }
    if (sameYear) {
      return new Intl.DateTimeFormat(locale, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false
      }).format(date);
    }
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

function getPinRouteDisplay(pin: ReviewPin): string {
  return pin.routeKey && pin.routeKey !== pin.pagePath ? pin.routeKey : pin.pagePath;
}

function isPinUnread(pin: ReviewPin): boolean {
  return !pin.seenAt && pin.status === 'open';
}

export function ReviewsWorkspace({
  pins,
  filteredPins,
  openPinCount,
  unreadPins,
  reviewsStatus,
  reviewsPage,
  reviewsUnreadOnly,
  pageOptions,
  lang,
  onChangeStatusFilter,
  onChangePageFilter,
  onChangeUnreadOnly,
  onClearFilters,
  onMarkAllRead,
  onSetPinStatus,
  onLocatePin,
  onCopyPrompt,
  onReanalyzePin,
  verdictLabel
}: ReviewsWorkspaceProps) {
  const t = I18N[lang];
  const isZh = lang === 'zh';
  const pageListboxId = useId();

  const [selectedPinId, setSelectedPinId] = useState<string | null>(
    () => filteredPins[0]?.id ?? null
  );
  const [mobileView, setMobileView] = useState<'list' | 'detail'>('list');
  const [copiedPinId, setCopiedPinId] = useState<string | null>(null);
  const [reanalyzing, setReanalyzing] = useState<{
    pinId: string;
    prevAnalyzedAt: number | null;
  } | null>(null);
  const [pageMenuOpen, setPageMenuOpen] = useState(false);
  const [pageHighlightIdx, setPageHighlightIdx] = useState(0);

  const listRef = useRef<HTMLDivElement | null>(null);
  const detailRef = useRef<HTMLElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const savedScrollTopRef = useRef<{ windowY: number; listTop: number }>({
    windowY: 0,
    listTop: 0
  });
  const pendingMobileRestoreRef = useRef(false);
  const restoreListRafRef = useRef<number | null>(null);
  const selectedPinIdRef = useRef<string | null>(selectedPinId);
  const copyTimerRef = useRef<number | null>(null);
  const reanalyzeTimerRef = useRef<number | null>(null);
  const pageDropdownRef = useRef<HTMLDivElement | null>(null);
  const pageTriggerRef = useRef<HTMLButtonElement | null>(null);
  const pageListboxRef = useRef<HTMLDivElement | null>(null);
  const pageOptionRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Count pins per status in a single pass
  const statusCounts = useMemo(() => {
    const counts = { all: pins.length, open: 0, resolved: 0, synced: 0 };
    for (const pin of pins) {
      if (pin.status === 'open') counts.open += 1;
      else if (pin.status === 'resolved') counts.resolved += 1;
      else if (pin.status === 'synced') counts.synced += 1;
    }
    return counts;
  }, [pins]);

  const pageTitleMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const opt of pageOptions) {
      map.set(opt.path, opt.title);
    }
    return map;
  }, [pageOptions]);

  const pageFilterOptions = useMemo(() => {
    const list: Array<{ value: string; label: string; sub?: string }> = [
      { value: 'all', label: t.reviewPageAll }
    ];
    if (reviewsPage !== 'all' && !pageOptions.some(p => p.path === reviewsPage)) {
      list.push({ value: reviewsPage, label: reviewsPage });
    }
    for (const page of pageOptions) {
      const label = page.title || page.path;
      list.push({
        value: page.path,
        label,
        sub: page.title && page.title !== page.path ? page.path : undefined
      });
    }
    return list;
  }, [pageOptions, reviewsPage, t.reviewPageAll]);

  const selectedPageOption = useMemo(
    () => pageFilterOptions.find(opt => opt.value === reviewsPage) ?? pageFilterOptions[0],
    [pageFilterOptions, reviewsPage]
  );

  // Derived selection ensures zero flicker when filters change
  const selectedPin = useMemo(() => {
    if (filteredPins.length === 0) return null;
    if (selectedPinId) {
      const match = filteredPins.find(pin => pin.id === selectedPinId);
      if (match) return match;
    }
    return filteredPins[0];
  }, [filteredPins, selectedPinId]);
  selectedPinIdRef.current = selectedPin?.id ?? selectedPinId;

  const selectedIndex = useMemo(() => {
    if (!selectedPin) return -1;
    return filteredPins.findIndex(pin => pin.id === selectedPin.id);
  }, [filteredPins, selectedPin]);

  // Keep state synchronized when filteredPins changes
  useEffect(() => {
    if (filteredPins.length === 0) {
      if (selectedPinId !== null) setSelectedPinId(null);
      setMobileView('list');
      return;
    }
    if (!selectedPinId || !filteredPins.some(pin => pin.id === selectedPinId)) {
      setSelectedPinId(filteredPins[0].id);
    }
  }, [filteredPins, selectedPinId]);

  // Return to mobile list view whenever the user changes toolbar filters
  useEffect(() => {
    setMobileView('list');
  }, [reviewsStatus, reviewsPage, reviewsUnreadOnly]);

  // Close page dropdown if page options shrink to <= 1
  useEffect(() => {
    if (pageOptions.length <= 1 && pageMenuOpen) {
      setPageMenuOpen(false);
    }
  }, [pageOptions.length, pageMenuOpen]);

  // Focus listbox & handle outside clicks while page dropdown is open
  useEffect(() => {
    if (!pageMenuOpen) return;
    pageListboxRef.current?.focus({ preventScroll: true });

    const handlePointerDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (target && pageDropdownRef.current && !pageDropdownRef.current.contains(target)) {
        setPageMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('touchstart', handlePointerDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('touchstart', handlePointerDown);
    };
  }, [pageMenuOpen]);

  // Keep pageHighlightIdx within bounds if pageFilterOptions shrinks while menu is open
  useEffect(() => {
    if (pageHighlightIdx >= pageFilterOptions.length) {
      setPageHighlightIdx(Math.max(0, pageFilterOptions.length - 1));
    }
  }, [pageHighlightIdx, pageFilterOptions.length]);

  // Keep highlighted option visible inside scrollable dropdown
  useEffect(() => {
    if (!pageMenuOpen) return;
    pageOptionRefs.current.length = pageFilterOptions.length;
    pageOptionRefs.current[pageHighlightIdx]?.scrollIntoView({ block: 'nearest' });
  }, [pageMenuOpen, pageHighlightIdx, pageFilterOptions.length]);

  // Reset detail scroll to top when switching selected pin
  useEffect(() => {
    detailRef.current?.scrollTo({ top: 0 });
  }, [selectedPin?.id]);

  // Stop reanalyze spinner as soon as pin.aiAnalyzedAt updates
  useEffect(() => {
    if (!reanalyzing || !selectedPin || selectedPin.id !== reanalyzing.pinId) return;
    if (selectedPin.aiAnalyzedAt !== reanalyzing.prevAnalyzedAt) {
      setReanalyzing(null);
      if (reanalyzeTimerRef.current !== null) {
        window.clearTimeout(reanalyzeTimerRef.current);
        reanalyzeTimerRef.current = null;
      }
    }
  }, [reanalyzing, selectedPin?.id, selectedPin?.aiAnalyzedAt]);

  // Restore saved scroll position & row focus after returning to mobile list view
  useEffect(() => {
    if (mobileView !== 'list' || !pendingMobileRestoreRef.current) return;
    pendingMobileRestoreRef.current = false;
    const { windowY, listTop } = savedScrollTopRef.current;
    const targetPinId = selectedPinIdRef.current;
    if (restoreListRafRef.current !== null) {
      window.cancelAnimationFrame(restoreListRafRef.current);
    }
    restoreListRafRef.current = window.requestAnimationFrame(() => {
      restoreListRafRef.current = null;
      if (typeof window !== 'undefined') {
        window.scrollTo({ top: windowY, behavior: 'auto' });
      }
      if (listRef.current && listTop > 0) {
        listRef.current.scrollTop = listTop;
      }
      if (targetPinId) {
        const escapedId = targetPinId.replace(/["\\]/g, '\\$&');
        const row =
          rowRefs.current.get(targetPinId) ??
          listRef.current?.querySelector<HTMLElement>(`[data-pin-id="${escapedId}"]`);
        row?.focus({ preventScroll: true });
      }
    });
  }, [mobileView]);

  // Cleanup timers and animation frames on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      if (reanalyzeTimerRef.current !== null) window.clearTimeout(reanalyzeTimerRef.current);
      if (restoreListRafRef.current !== null) window.cancelAnimationFrame(restoreListRafRef.current);
    };
  }, []);

  const hasActiveFilters =
    reviewsStatus !== 'all' || reviewsPage !== 'all' || reviewsUnreadOnly;

  const statusText = (status: 'open' | 'resolved' | 'synced') =>
    status === 'open'
      ? t.pinStatusOpen
      : status === 'resolved'
        ? t.pinStatusResolved
        : t.pinStatusSynced;

  function openPageMenu(initialIdx?: number) {
    const selectedIdx = pageFilterOptions.findIndex(opt => opt.value === reviewsPage);
    const targetIdx =
      typeof initialIdx === 'number'
        ? Math.max(0, Math.min(pageFilterOptions.length - 1, initialIdx))
        : selectedIdx >= 0
          ? selectedIdx
          : 0;
    setPageHighlightIdx(targetIdx);
    setPageMenuOpen(true);
  }

  function closePageMenu(restoreFocus = false) {
    setPageMenuOpen(false);
    if (restoreFocus) {
      pageTriggerRef.current?.focus();
    }
  }

  function handleSelectPageOption(value: string) {
    onChangePageFilter(value);
    closePageMenu(true);
  }

  function handlePageTriggerKeyDown(e: React.KeyboardEvent<HTMLButtonElement>) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!pageMenuOpen) {
        openPageMenu();
      }
      return;
    }
    if (e.key === 'Escape' && pageMenuOpen) {
      e.preventDefault();
      e.stopPropagation();
      closePageMenu(true);
    }
  }

  function handlePageListboxKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const count = pageFilterOptions.length;
    if (count === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setPageHighlightIdx(prev => (prev + 1) % count);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setPageHighlightIdx(prev => (prev - 1 + count) % count);
    } else if (e.key === 'Home') {
      e.preventDefault();
      setPageHighlightIdx(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setPageHighlightIdx(count - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const chosen = pageFilterOptions[pageHighlightIdx];
      if (chosen) handleSelectPageOption(chosen.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePageMenu(true);
    } else if (e.key === 'Tab') {
      closePageMenu(false);
    }
  }

  function handleSelectPin(pin: ReviewPin) {
    if (typeof window !== 'undefined' && window.innerWidth <= 900 && mobileView === 'list') {
      savedScrollTopRef.current = {
        windowY: window.scrollY || document.documentElement.scrollTop || 0,
        listTop: listRef.current?.scrollTop ?? 0
      };
    }
    pendingMobileRestoreRef.current = false;
    setSelectedPinId(pin.id);
    setMobileView('detail');
    if (typeof window !== 'undefined' && window.innerWidth <= 900) {
      window.scrollTo({ top: 0, behavior: 'auto' });
    }
  }

  function handleBackToList() {
    pendingMobileRestoreRef.current = true;
    setMobileView('list');
  }

  function handleListKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (filteredPins.length <= 1) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const focusedPinId = (e.target as HTMLElement | null)
      ?.closest<HTMLElement>('[data-pin-id]')
      ?.getAttribute('data-pin-id');
    const focusedIdx = focusedPinId
      ? filteredPins.findIndex(pin => pin.id === focusedPinId)
      : -1;
    const currentIdx = focusedIdx >= 0 ? focusedIdx : selectedIndex >= 0 ? selectedIndex : 0;
    const nextIdx =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? filteredPins.length - 1
          : e.key === 'ArrowDown'
            ? Math.min(filteredPins.length - 1, currentIdx + 1)
            : Math.max(0, currentIdx - 1);
    const nextPin = filteredPins[nextIdx];
    if (!nextPin) return;
    setSelectedPinId(nextPin.id);
    rowRefs.current.get(nextPin.id)?.focus();
  }

  function handleCopyPromptClick(pinId: string, prompt: string) {
    onCopyPrompt(prompt);
    setCopiedPinId(pinId);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedPinId(prev => (prev === pinId ? null : prev));
      copyTimerRef.current = null;
    }, 1800);
  }

  function handleReanalyzeClick(pin: ReviewPin) {
    setReanalyzing({ pinId: pin.id, prevAnalyzedAt: pin.aiAnalyzedAt });
    if (reanalyzeTimerRef.current !== null) {
      window.clearTimeout(reanalyzeTimerRef.current);
    }
    reanalyzeTimerRef.current = window.setTimeout(() => {
      setReanalyzing(prev => (prev?.pinId === pin.id ? null : prev));
      reanalyzeTimerRef.current = null;
    }, 4500);
    onReanalyzePin(pin.id);
  }

  const selectedReason = selectedPin
    ? (isZh ? selectedPin.aiReasonZh : selectedPin.aiReasonEn) ||
      selectedPin.aiReasonZh ||
      selectedPin.aiReasonEn
    : null;

  const selectedPrompt = selectedPin
    ? (isZh ? selectedPin.aiPromptZh : selectedPin.aiPromptEn) ||
      selectedPin.aiPromptZh ||
      selectedPin.aiPromptEn
    : null;

  const selectedRoute = selectedPin ? getPinRouteDisplay(selectedPin) : '';
  const selectedPageTitle = selectedPin ? pageTitleMap.get(selectedPin.pagePath) : undefined;
  const selectedAnchorLabel = selectedPin
    ? selectedPin.anchorText || selectedPin.anchorSelector || null
    : null;
  const selectedIsUnread = selectedPin ? isPinUnread(selectedPin) : false;
  const selectedTimeText = selectedPin ? formatPinTime(selectedPin.createdAt, lang) : '';
  const isPromptCopied = Boolean(selectedPin && copiedPinId === selectedPin.id);
  const isSelectedReanalyzing = Boolean(selectedPin && reanalyzing?.pinId === selectedPin.id);

  return (
    <section className="lg-rv-shell" aria-label={t.inboxTitle}>
      {/* Floating Top Toolbar inside Frosted Glass Island */}
      <header className="lg-rv-toolbar">
        <div className="lg-rv-toolbar-left">
          <h2 className="lg-rv-title">{t.inboxTitle}</h2>
          <div className="lg-rv-counts">
            <span className="lg-rv-count-pill">
              <strong>{openPinCount}</strong>
              <span>{t.inboxPending}</span>
            </span>
            {unreadPins > 0 && (
              <span className="lg-rv-count-pill is-unread">
                <span className="lg-rv-count-dot" aria-hidden="true" />
                <strong>{unreadPins}</strong>
                <span>{t.inboxUnread}</span>
              </span>
            )}
          </div>
        </div>

        <div className="lg-rv-toolbar-controls">
          <div className="lg-rv-seg-group" role="group" aria-label={t.statusLabel}>
            {STATUS_FILTER_KEYS.map(status => {
              const active = reviewsStatus === status;
              const label = status === 'all' ? t.reviewAll : statusText(status);
              const count = statusCounts[status];
              return (
                <button
                  key={status}
                  type="button"
                  aria-pressed={active}
                  className={`lg-rv-seg-option ${active ? 'is-active' : ''}`}
                  onClick={() => onChangeStatusFilter(status)}
                >
                  <span>{label}</span>
                  <span className="lg-rv-seg-count">{count}</span>
                </button>
              );
            })}
          </div>

          {pageOptions.length > 1 && (
            <div className="lg-rv-page-dropdown" ref={pageDropdownRef}>
              <button
                ref={pageTriggerRef}
                type="button"
                className={`lg-rv-page-trigger ${pageMenuOpen ? 'is-open' : ''} ${
                  reviewsPage !== 'all' ? 'is-filtered' : ''
                }`}
                aria-label={t.pageSwitcherLabel}
                aria-haspopup="listbox"
                aria-expanded={pageMenuOpen}
                aria-controls={pageListboxId}
                title={selectedPageOption?.label}
                onClick={() => (pageMenuOpen ? closePageMenu(false) : openPageMenu())}
                onKeyDown={handlePageTriggerKeyDown}
              >
                <span className="lg-rv-page-trigger-text">
                  {selectedPageOption?.label ?? t.reviewPageAll}
                </span>
                <Icon
                  name="chevronDown"
                  size={13}
                  className={`lg-rv-page-chevron ${pageMenuOpen ? 'is-open' : ''}`}
                />
              </button>

              {pageMenuOpen && (
                <div
                  ref={pageListboxRef}
                  id={pageListboxId}
                  className="lg-rv-page-menu"
                  role="listbox"
                  tabIndex={-1}
                  aria-label={t.pageSwitcherLabel}
                  aria-activedescendant={`${pageListboxId}-opt-${pageHighlightIdx}`}
                  onKeyDown={handlePageListboxKeyDown}
                >
                  {pageFilterOptions.map((opt, idx) => {
                    const isSelected = opt.value === reviewsPage;
                    const isHighlighted = idx === pageHighlightIdx;
                    return (
                      <button
                        key={opt.value}
                        ref={el => {
                          pageOptionRefs.current[idx] = el;
                        }}
                        id={`${pageListboxId}-opt-${idx}`}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={isSelected}
                        className={`lg-rv-page-option ${isSelected ? 'is-selected' : ''} ${
                          isHighlighted ? 'is-highlighted' : ''
                        }`}
                        onMouseEnter={() => setPageHighlightIdx(idx)}
                        onClick={() => handleSelectPageOption(opt.value)}
                      >
                        <span className="lg-rv-page-option-main">
                          <span className="lg-rv-page-option-title">{opt.label}</span>
                          {opt.sub && <span className="lg-rv-page-option-sub">{opt.sub}</span>}
                        </span>
                        {isSelected && (
                          <span className="lg-rv-page-option-check" aria-hidden="true">
                            <Icon name="check" size={13} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {(unreadPins > 0 || reviewsUnreadOnly) && (
            <button
              type="button"
              role="switch"
              aria-checked={reviewsUnreadOnly}
              className={`lg-rv-unread-switch ${reviewsUnreadOnly ? 'is-checked' : ''}`}
              onClick={() => onChangeUnreadOnly(!reviewsUnreadOnly)}
            >
              <span className="lg-rv-switch-track" aria-hidden="true">
                <span className="lg-rv-switch-thumb" />
              </span>
              <span className="lg-rv-switch-label">{t.reviewUnreadOnly}</span>
            </button>
          )}

          {unreadPins > 0 && (
            <button
              type="button"
              className="lg-rv-btn lg-rv-btn-ghost"
              onClick={onMarkAllRead}
            >
              <Icon name="check" size={13} />
              <span>{t.markAllRead}</span>
            </button>
          )}
        </div>
      </header>

      {/* Main Content: Centered Glass Empty State or Master-Detail Split */}
      {filteredPins.length === 0 || !selectedPin ? (
        <div className="lg-rv-empty-stage">
          <div className="lg-rv-empty-card">
            <div className="lg-rv-empty-icon" aria-hidden="true">
              <Icon name="inbox" size={22} />
            </div>
            <h3 className="lg-rv-empty-title">
              {pins.length === 0 ? t.reviewEmptyAll : t.reviewEmptyFilter}
            </h3>
            <p className="lg-rv-empty-desc">
              {pins.length === 0
                ? t.reviewEmptyHint
                : isZh
                  ? '可尝试切换状态、页面筛选，或重置筛选条件以查看全部批注。'
                  : 'Try adjusting status or page filters, or reset filters to view all pins.'}
            </p>
            {(pins.length > 0 || hasActiveFilters) && (
              <button
                type="button"
                className="lg-rv-btn lg-rv-btn-ghost lg-rv-empty-reset"
                onClick={onClearFilters}
              >
                <Icon name="refresh" size={13} />
                <span>{t.clearFilters}</span>
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className={`lg-rv-split ${mobileView === 'detail' ? 'is-mobile-detail' : ''}`}>
          {/* Left Column: Inset Rounded Card Queue */}
          <div
            ref={listRef}
            className="lg-rv-list"
            role="region"
            aria-label={isZh ? '批注队列' : 'Review pin queue'}
            onKeyDown={handleListKeyDown}
          >
            {filteredPins.map(pin => {
              const isSelected = pin.id === selectedPin.id;
              const unread = isPinUnread(pin);
              const routeDisplay = getPinRouteDisplay(pin);
              const anchorPreview = pin.anchorText || pin.anchorSelector || null;

              return (
                <button
                  key={pin.id}
                  data-pin-id={pin.id}
                  ref={el => {
                    if (el) rowRefs.current.set(pin.id, el);
                    else rowRefs.current.delete(pin.id);
                  }}
                  type="button"
                  tabIndex={isSelected ? 0 : -1}
                  aria-current={isSelected ? 'true' : undefined}
                  className={`lg-rv-row ${isSelected ? 'is-selected' : ''} ${
                    unread ? 'is-unread' : ''
                  } is-status-${pin.status}`}
                  onClick={() => handleSelectPin(pin)}
                >
                  <div className="lg-rv-row-top">
                    <div className="lg-rv-row-ident">
                      {unread && (
                        <span
                          className="lg-rv-unread-dot"
                          title={isZh ? '未读' : 'Unread'}
                          aria-label={isZh ? '未读' : 'Unread'}
                        />
                      )}
                      <span className="lg-rv-row-index">#{pin.pinIndex}</span>
                      <span className="lg-rv-row-author">{pin.authorName}</span>
                    </div>

                    <div className="lg-rv-row-top-right">
                      {pin.aiAnalyzedAt && pin.aiVerdict ? (
                        <span className={`lg-verdict lg-rv-verdict-sm ${pin.aiVerdict}`}>
                          {verdictLabel(pin.aiVerdict)}
                        </span>
                      ) : (
                        <span className="lg-verdict lg-rv-verdict-sm pending">
                          {isZh ? '评估中' : 'Analyzing'}
                        </span>
                      )}
                      <span className="lg-rv-row-chevron" aria-hidden="true">
                        <Icon name="chevronRight" size={13} />
                      </span>
                    </div>
                  </div>

                  <p className="lg-rv-row-content">{pin.content}</p>

                  <div className="lg-rv-row-meta">
                    <span className="lg-rv-row-path" title={routeDisplay}>
                      {routeDisplay}
                    </span>
                    {anchorPreview && (
                      <span className="lg-rv-row-anchor" title={anchorPreview}>
                        <Icon name="pin" size={10} />
                        <span>{anchorPreview}</span>
                      </span>
                    )}
                    <span className={`lg-rv-status-tag is-${pin.status}`}>
                      {statusText(pin.status)}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Right Column: Elevated Floating White Detail Card */}
          <article
            ref={detailRef}
            className="lg-rv-detail"
            aria-label={isZh ? '批注详情' : 'Review pin detail'}
          >
            {/* Mobile Back Navigation Bar (<= 900px only) */}
            <div className="lg-rv-mobile-back">
              <button
                type="button"
                className="lg-rv-back-btn"
                onClick={handleBackToList}
              >
                <Icon name="chevronRight" size={14} className="lg-rv-icon-flip" />
                <span>{isZh ? '返回列表' : 'Back to list'}</span>
              </button>
              {selectedIndex >= 0 && (
                <span className="lg-rv-mobile-pos">
                  {selectedIndex + 1} / {filteredPins.length}
                </span>
              )}
            </div>

            <div className="lg-rv-detail-card">
              {/* 1. Header: Identity + Context Chips + 3-State Status Switcher + Re-assess */}
              <div className="lg-rv-detail-header">
                <div className="lg-rv-detail-ident">
                  <div className="lg-rv-detail-title-row">
                    <span className="lg-rv-detail-index">#{selectedPin.pinIndex}</span>
                    <span className="lg-rv-detail-author">{selectedPin.authorName}</span>
                    {selectedTimeText && (
                      <span className="lg-rv-detail-time">
                        <Icon name="clock" size={12} />
                        <span>{selectedTimeText}</span>
                      </span>
                    )}
                    {selectedIsUnread && (
                      <span className="lg-rv-detail-unread">
                        {isZh ? '未读' : 'Unread'}
                      </span>
                    )}
                  </div>

                  <div className="lg-rv-detail-context">
                    <button
                      type="button"
                      className="lg-rv-context-chip is-route"
                      title={
                        selectedPageTitle && selectedPageTitle !== selectedRoute
                          ? `${t.pinLocate} · ${selectedPageTitle} · ${selectedRoute}`
                          : `${t.pinLocate} · ${selectedRoute}`
                      }
                      onClick={() => onLocatePin(selectedPin)}
                    >
                      <Icon name="external" size={11} />
                      <span className="lg-rv-route-cta">{t.pinLocate}</span>
                      {selectedPageTitle && selectedPageTitle !== selectedRoute && (
                        <span className="lg-rv-route-title">{selectedPageTitle}</span>
                      )}
                      <span className="lg-rv-route-path">{selectedRoute}</span>
                    </button>

                    {selectedAnchorLabel && (
                      <button
                        type="button"
                        className="lg-rv-context-chip is-anchor"
                        title={selectedPin.anchorSelector || selectedAnchorLabel}
                        onClick={() => onLocatePin(selectedPin)}
                      >
                        <Icon name="pin" size={12} />
                        <span>{selectedAnchorLabel}</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="lg-rv-detail-header-ops">
                  <div
                    className="lg-rv-status-switcher"
                    role="group"
                    aria-label={t.statusLabel}
                  >
                    {PIN_STATUS_KEYS.map(st => {
                      const active = selectedPin.status === st;
                      return (
                        <button
                          key={st}
                          type="button"
                          aria-pressed={active}
                          className={`lg-rv-status-btn is-${st} ${active ? 'is-active' : ''}`}
                          onClick={() => onSetPinStatus(selectedPin.id, st)}
                        >
                          {statusText(st)}
                        </button>
                      );
                    })}
                  </div>

                  <button
                    type="button"
                    className="lg-rv-btn lg-rv-btn-ghost lg-rv-reanalyze-btn"
                    onClick={() => handleReanalyzeClick(selectedPin)}
                  >
                    <Icon
                      name="refresh"
                      size={13}
                      className={isSelectedReanalyzing ? 'lg-rv-spin' : undefined}
                    />
                    <span>{t.reanalyze}</span>
                  </button>
                </div>
              </div>

              {/* 2. Original Annotation Section */}
              <div className="lg-rv-feedback-section">
                <p className="lg-rv-feedback-text">{selectedPin.content}</p>
              </div>

              {/* 3. AI Diagnosis Soft Card */}
              <div
                className={`lg-rv-ai-bar is-${
                  selectedPin.aiAnalyzedAt && selectedPin.aiVerdict
                    ? selectedPin.aiVerdict
                    : 'pending'
                }`}
              >
                {selectedPin.aiAnalyzedAt && selectedPin.aiVerdict ? (
                  <>
                    <div className="lg-rv-ai-badge-col">
                      <span className={`lg-verdict ${selectedPin.aiVerdict}`}>
                        {verdictLabel(selectedPin.aiVerdict)}
                      </span>
                    </div>
                    <p className="lg-rv-ai-reason">
                      {selectedReason ||
                        (isZh ? 'AI 已完成合理性评估。' : 'AI rationality assessment completed.')}
                    </p>
                  </>
                ) : (
                  <div className="lg-rv-ai-pending">
                    <Icon name="sparkles" size={14} className="lg-rv-ai-pending-icon" />
                    <span className="lg-verdict pending">{t.inboxAiPending}</span>
                  </div>
                )}
              </div>

              {/* 4. Engineering Fix Prompt Card */}
              <section
                className="lg-rv-prompt-section"
                aria-label={isZh ? 'AI 实现提示词' : 'Implementation Prompt'}
              >
                <div className="lg-rv-prompt-head">
                  <div className="lg-rv-prompt-title-group">
                    <span className="lg-rv-prompt-icon" aria-hidden="true">
                      <Icon name="sparkles" size={14} />
                    </span>
                    <div className="lg-rv-prompt-heading">
                      <h3>{isZh ? 'AI 实现提示词' : 'Implementation Prompt'}</h3>
                      <span className="lg-rv-prompt-sub">
                        {isZh
                          ? '可直接复制至 AI 编码工具快速落地修改'
                          : 'Copy and paste directly into your AI coding assistant'}
                      </span>
                    </div>
                  </div>

                  <button
                    type="button"
                    className={`lg-rv-btn lg-rv-btn-emerald ${isPromptCopied ? 'is-copied' : ''}`}
                    disabled={!selectedPrompt}
                    onClick={() =>
                      selectedPrompt && handleCopyPromptClick(selectedPin.id, selectedPrompt)
                    }
                  >
                    <Icon name={isPromptCopied ? 'check' : 'copy'} size={13} />
                    <span>{isPromptCopied ? t.copied : t.copyPrompt}</span>
                  </button>
                </div>

                <div className={`lg-rv-prompt-body ${selectedPrompt ? '' : 'is-empty'}`}>
                  {selectedPrompt ? (
                    <pre className="lg-rv-prompt-text">{selectedPrompt}</pre>
                  ) : (
                    <p className="lg-rv-prompt-placeholder">
                      {selectedPin.aiAnalyzedAt
                        ? isZh
                          ? '当前批注暂无生成的实现提示词，可点击上方「重新评估」尝试生成。'
                          : 'No implementation prompt available yet. Click "Re-assess" above to generate one.'
                        : t.inboxAiPending}
                    </p>
                  )}
                </div>
              </section>
            </div>
          </article>
        </div>
      )}
    </section>
  );
}
