import React, { useEffect, useMemo, useState } from 'react';
import {
  api,
  PanoramaRequirement,
  ProjectDetail,
  ProjectSummary,
  resolveSourcePull,
  VersionItem
} from './api';
import { I18N, Lang } from './i18n';
import { Icon } from './Icons';
import {
  formatRelativeTime,
  getCommitDisplayTitle,
  GitVersionTimeline,
  renderDiffSummaryPills,
  sourceChannelLabel
} from './GitVersionTimeline';

export type ProjectSubTab = 'overview' | 'versions' | 'share' | 'settings';

export interface ProjectsWorkspaceProps {
  projects: ProjectSummary[];
  activeProject: ProjectDetail | null;
  activeRequirements: PanoramaRequirement[];
  lastOpenedMap: Record<string, number>;
  subTab: ProjectSubTab;
  previewVersion: number | null;
  copied: boolean;
  uploading: boolean;
  settingsBusy: boolean;
  settingsSaving: boolean;
  lang: Lang;
  sourcePullManageBtnRef?: React.RefObject<HTMLButtonElement>;
  onChangeSubTab: (tab: ProjectSubTab) => void;
  onSelectProject: (projectId: string) => void;
  onCreateNewProject: () => void;
  onTrySample: () => void;
  onOpenCanvas: (requirementId?: string) => void;
  onOpenReviews: () => void;
  onOpenPrd: () => void;
  onOpenHotUpdate: () => void;
  onOpenQr: () => void;
  onOpenSourcePull: (trigger?: HTMLElement | null) => void;
  onCopyShareUrl: () => void;
  onCopyLinkWithPasscode: () => void;
  onPatchSettings: (patch: Parameters<typeof api.updateSettings>[1]) => void;
  onSaveBasicSettings: (values: {
    name: string;
    slug: string;
    watermarkText: string;
  }) => Promise<void>;
  onRequestDeleteProject: () => void;
  onPreviewVersion: (versionNum: number, pagePath?: string) => void;
  onReturnToHead: () => void;
  onRequestRollback: (versionNum: number) => void;
  onVersionMetaUpdated: (projectId: string, versionNum: number, updated: VersionItem) => void;
  onToast: (msg: string) => void;
}

export function ProjectsWorkspace({
  projects,
  activeProject,
  activeRequirements,
  lastOpenedMap,
  subTab,
  previewVersion,
  copied,
  uploading,
  settingsBusy,
  settingsSaving,
  lang,
  sourcePullManageBtnRef,
  onChangeSubTab,
  onSelectProject,
  onCreateNewProject,
  onTrySample,
  onOpenCanvas,
  onOpenReviews,
  onOpenPrd,
  onOpenHotUpdate,
  onOpenQr,
  onOpenSourcePull,
  onCopyShareUrl,
  onCopyLinkWithPasscode,
  onPatchSettings,
  onSaveBasicSettings,
  onRequestDeleteProject,
  onPreviewVersion,
  onReturnToHead,
  onRequestRollback,
  onVersionMetaUpdated,
  onToast
}: ProjectsWorkspaceProps) {
  const t = I18N[lang];

  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<'all' | 'unread' | 'recent7d'>('all');
  const [sortMode, setSortMode] = useState<'updated' | 'opened' | 'name'>('updated');

  // Inline Settings form state synced to activeProject
  const [nameInput, setNameInput] = useState('');
  const [slugInput, setSlugInput] = useState('');
  const [watermarkInput, setWatermarkInput] = useState('');

  useEffect(() => {
    if (!activeProject) return;
    setNameInput(activeProject.name);
    setSlugInput(activeProject.slug);
    setWatermarkInput(activeProject.watermarkText);
  }, [
    activeProject?.id,
    activeProject?.name,
    activeProject?.slug,
    activeProject?.watermarkText
  ]);

  const filteredProjects = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const sevenDaysAgo = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const list = projects.filter(p => {
      if (q) {
        const hitName = p.name.toLowerCase().includes(q);
        const hitSlug = p.slug.toLowerCase().includes(q);
        if (!hitName && !hitSlug) return false;
      }
      if (filterMode === 'unread' && !(p.unreadPins > 0)) return false;
      if (filterMode === 'recent7d') {
        const ts = p.latestVersionAt || p.updatedAt;
        if (ts < sevenDaysAgo) return false;
      }
      return true;
    });

    return [...list].sort((a, b) => {
      if (sortMode === 'name') {
        return a.name.localeCompare(b.name, lang === 'zh' ? 'zh-CN' : 'en');
      }
      if (sortMode === 'opened') {
        const oa = lastOpenedMap[a.id] || 0;
        const ob = lastOpenedMap[b.id] || 0;
        if (ob !== oa) return ob - oa;
      }
      const ta = a.latestVersionAt || a.updatedAt;
      const tb = b.latestVersionAt || b.updatedAt;
      return tb - ta;
    });
  }, [projects, searchQuery, filterMode, sortMode, lastOpenedMap, lang]);

  const activeStats = useMemo(() => {
    if (!activeProject) {
      return { pageCount: 0, openPins: 0, latestVersion: null as VersionItem | null };
    }
    const seen = new Set<string>();
    for (const node of activeProject.panorama.nodes) {
      if (node.kind === 'ai_edge' || node.id.startsWith('__')) continue;
      seen.add(node.path);
    }
    const openPins = activeProject.pins.filter(p => p.status === 'open').length;
    const sortedVers = [...activeProject.versions].sort((a, b) => b.versionNum - a.versionNum);
    const latestVersion =
      sortedVers.find(v => v.versionNum === activeProject.currentVersion) ||
      sortedVers[0] ||
      null;
    return {
      pageCount: seen.size,
      openPins,
      latestVersion
    };
  }, [activeProject]);

  const recentCommits = useMemo(() => {
    if (!activeProject) return [];
    return [...activeProject.versions]
      .sort((a, b) => b.versionNum - a.versionNum)
      .slice(0, 3);
  }, [activeProject?.versions]);

  // Empty workspace state (0 projects)
  if (projects.length === 0 && !activeProject) {
    return (
      <div className="lg-pj-empty-shell">
        <div className="lg-pj-empty-card">
          <div className="lg-pj-empty-icon">
            <Icon name="folderKanban" size={26} />
          </div>
          <h2>{t.projectsEmptyTitle}</h2>
          <p>{t.projectsEmptyDesc}</p>
          <div className="lg-pj-empty-actions">
            <button
              type="button"
              className="lg-btn-primary lg-pj-cta-emerald"
              onClick={onCreateNewProject}
            >
              <Icon name="upload" size={14} />
              <span>{t.projectsUploadFirstCta}</span>
            </button>
            <button
              type="button"
              className="lg-btn-ghost"
              disabled={uploading}
              onClick={onTrySample}
            >
              {t.trySample}
            </button>
          </div>
        </div>
      </div>
    );
  }

  const handleSettingsFormSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeProject || settingsSaving) return;
    await onSaveBasicSettings({
      name: nameInput.trim(),
      slug: slugInput.trim().toLowerCase(),
      watermarkText: watermarkInput.trim()
    });
  };

  return (
    <div className="lg-pj-shell">
      {/* Left 300px Master Project List */}
      <aside className="lg-pj-master" aria-label={t.navProjects}>
        <div className="lg-pj-master-top">
          <div className="lg-pj-search-box">
            <Icon name="search" size={14} className="lg-pj-search-icon" />
            <input
              type="search"
              className="lg-pj-search-input"
              placeholder={t.projectsSearchPlaceholder}
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
            />
          </div>

          <div className="lg-pj-controls-row">
            <div className="lg-pj-filter-pills" role="tablist">
              {(
                [
                  { id: 'all', label: t.projectsFilterAll },
                  { id: 'unread', label: t.projectsFilterUnread },
                  { id: 'recent7d', label: t.projectsFilterRecent7d }
                ] as const
              ).map(item => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={filterMode === item.id}
                  className={`lg-pj-filter-pill ${filterMode === item.id ? 'active' : ''}`}
                  onClick={() => setFilterMode(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>

            <select
              className="lg-pj-sort-select"
              aria-label={t.projectsSortUpdated}
              value={sortMode}
              onChange={e => setSortMode(e.target.value as 'updated' | 'opened' | 'name')}
            >
              <option value="updated">{t.projectsSortUpdated}</option>
              <option value="opened">{t.projectsSortOpened}</option>
              <option value="name">{t.projectsSortName}</option>
            </select>
          </div>
        </div>

        <div className="lg-pj-list" role="listbox" aria-label={t.navProjects}>
          {filteredProjects.length === 0 ? (
            <div className="lg-pj-list-empty">
              <span>{t.projectsNoMatch}</span>
              {(searchQuery || filterMode !== 'all') && (
                <button
                  type="button"
                  className="lg-pj-clear-filter-btn"
                  onClick={() => {
                    setSearchQuery('');
                    setFilterMode('all');
                  }}
                >
                  {t.clearFilters}
                </button>
              )}
            </div>
          ) : (
            filteredProjects.map(p => {
              const isSelected = activeProject?.id === p.id;
              const pageCnt =
                typeof p.pageCount === 'number'
                  ? p.pageCount
                  : isSelected
                    ? activeStats.pageCount
                    : undefined;
              const relTime = formatRelativeTime(p.latestVersionAt || p.updatedAt, lang);
              return (
                <button
                  key={p.id}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  className={`lg-pj-item ${isSelected ? 'is-selected' : ''}`}
                  onClick={() => onSelectProject(p.id)}
                >
                  <div className="lg-pj-item-icon">
                    <Icon name="folder" size={16} />
                  </div>
                  <div className="lg-pj-item-body">
                    <div className="lg-pj-item-top">
                      <span className="lg-pj-item-name" title={p.name}>
                        {p.name}
                      </span>
                      <span className={`lg-pj-item-ver ${isSelected ? 'is-selected' : ''}`}>
                        v{p.currentVersion}
                      </span>
                    </div>
                    <div className="lg-pj-item-meta">
                      {typeof pageCnt === 'number' && pageCnt > 0 && (
                        <span>
                          {pageCnt} {t.projectTreePagesCount}
                        </span>
                      )}
                      {p.unreadPins > 0 && (
                        <>
                          {typeof pageCnt === 'number' && pageCnt > 0 && <span>·</span>}
                          <span className="lg-pj-item-unread">
                            {p.unreadPins} {t.inboxUnread}
                          </span>
                        </>
                      )}
                      {relTime && (
                        <>
                          {( (typeof pageCnt === 'number' && pageCnt > 0) || p.unreadPins > 0) && (
                            <span>·</span>
                          )}
                          <span>{relTime}</span>
                        </>
                      )}
                    </div>
                  </div>
                </button>
              );
            })
          )}
        </div>

        <div className="lg-pj-master-foot">
          <button
            type="button"
            className="lg-pj-new-btn"
            onClick={onCreateNewProject}
          >
            <Icon name="plus" size={14} />
            <span>{t.projectsNewBtn}</span>
          </button>
        </div>
      </aside>

      {/* Right Fluid Project Workbench */}
      <section className="lg-pj-detail" aria-label={activeProject?.name || t.navProjects}>
        {!activeProject ? (
          <div className="lg-pj-detail-loading">{t.projectTreeLoading}</div>
        ) : (
          <>
            {/* Hero Header Card */}
            <div className="lg-pj-hero">
              <div className="lg-pj-hero-left">
                <div className="lg-pj-hero-title-row">
                  <span className="lg-dot-live" />
                  <h1 className="lg-pj-hero-title" title={activeProject.name}>
                    {activeProject.name}
                  </h1>
                  <span className="lg-pj-head-pill">
                    {t.gitHeadBadge} v{activeProject.currentVersion}
                  </span>
                  {activeStats.latestVersion?.shortSha && (
                    <code className="lg-pj-sha-pill">{activeStats.latestVersion.shortSha}</code>
                  )}
                </div>

                <div className="lg-pj-hero-url-row">
                  <button
                    type="button"
                    className="lg-pj-url-pill"
                    title={activeProject.shareUrl}
                    onClick={onCopyShareUrl}
                  >
                    <Icon name="link" size={12} />
                    <span className="lg-pj-url-text">{activeProject.shareUrl}</span>
                    <Icon name={copied ? 'check' : 'copy'} size={13} className="lg-pj-url-copy" />
                  </button>
                </div>
              </div>

              <div className="lg-pj-hero-actions">
                <button
                  type="button"
                  className="lg-pj-btn-primary"
                  onClick={() => onOpenCanvas()}
                >
                  <Icon name="external" size={14} />
                  <span>{t.projectsOpenCanvas}</span>
                </button>
                <button
                  type="button"
                  className="lg-pj-btn-outline"
                  disabled={uploading}
                  onClick={onOpenHotUpdate}
                >
                  <Icon name="upload" size={14} />
                  <span>{t.updateVersion}</span>
                </button>
                {activeProject.passcodeEnabled && (
                  <button
                    type="button"
                    className="lg-pj-icon-square"
                    title={t.copyLinkPassword}
                    aria-label={t.copyLinkPassword}
                    onClick={onCopyLinkWithPasscode}
                  >
                    <Icon name="key" size={15} />
                  </button>
                )}
                <button
                  type="button"
                  className="lg-pj-icon-square"
                  title={t.qrBtn}
                  aria-label={t.qrBtn}
                  onClick={onOpenQr}
                >
                  <Icon name="qr" size={15} />
                </button>
                <a
                  className="lg-pj-icon-square"
                  href={`/p/${activeProject.slug}`}
                  target="_blank"
                  rel="noreferrer"
                  title={t.openVisitor}
                  aria-label={t.openVisitor}
                >
                  <Icon name="eye" size={15} />
                </a>
              </div>
            </div>

            {/* 4 Clean Underline Sub-Tabs */}
            <div className="lg-pj-subtabs" role="tablist">
              {(
                [
                  { id: 'overview', label: t.projectsSubtabOverview },
                  {
                    id: 'versions',
                    label: `${t.projectsSubtabVersions} (${activeProject.versions.length})`
                  },
                  { id: 'share', label: t.projectsSubtabShare },
                  { id: 'settings', label: t.projectsSubtabSettings }
                ] as const
              ).map(tab => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={subTab === tab.id}
                  className={`lg-pj-subtab ${subTab === tab.id ? 'active' : ''}`}
                  onClick={() => onChangeSubTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {/* Sub-tab Body */}
            <div className="lg-pj-workbench-body">
              {/* 1. OVERVIEW */}
              {subTab === 'overview' && (
                <div className="lg-pj-overview">
                  {/* 4 KPI Cards */}
                  <div className="lg-pj-kpi-grid">
                    <div className="lg-pj-kpi-card">
                      <div className="lg-pj-kpi-head">
                        <Icon name="layers" size={15} className="lg-pj-kpi-icon" />
                        <span>{t.projectsKpiReqs}</span>
                      </div>
                      <strong className="lg-pj-kpi-val">{activeRequirements.length}</strong>
                    </div>

                    <div className="lg-pj-kpi-card">
                      <div className="lg-pj-kpi-head">
                        <Icon name="monitor" size={15} className="lg-pj-kpi-icon" />
                        <span>{t.projectsKpiPages}</span>
                      </div>
                      <strong className="lg-pj-kpi-val">{activeStats.pageCount}</strong>
                    </div>

                    <button
                      type="button"
                      className="lg-pj-kpi-card is-clickable"
                      onClick={onOpenReviews}
                    >
                      <div className="lg-pj-kpi-head">
                        <Icon name="inbox" size={15} className="lg-pj-kpi-icon is-emerald" />
                        <span>{t.projectsKpiOpenPins}</span>
                      </div>
                      <strong className="lg-pj-kpi-val">{activeStats.openPins}</strong>
                    </button>

                    <button
                      type="button"
                      className="lg-pj-kpi-card is-clickable"
                      onClick={() => onChangeSubTab('versions')}
                    >
                      <div className="lg-pj-kpi-head">
                        <Icon name="gitBranch" size={15} className="lg-pj-kpi-icon" />
                        <span>{t.projectsKpiVersions}</span>
                      </div>
                      <strong className="lg-pj-kpi-val">{activeProject.versions.length}</strong>
                    </button>
                  </div>

                  {/* Two Side-by-Side Cards */}
                  <div className="lg-pj-overview-grid">
                    {/* Recent Git Activity */}
                    <div className="lg-pj-panel">
                      <div className="lg-pj-panel-head">
                        <div className="lg-pj-panel-title">
                          <Icon name="gitBranch" size={15} />
                          <h3>{t.projectsRecentGitTitle}</h3>
                        </div>
                        <button
                          type="button"
                          className="lg-pj-text-link"
                          onClick={() => onChangeSubTab('versions')}
                        >
                          <span>{t.projectsViewAllVersions}</span>
                          <Icon name="arrowRight" size={12} />
                        </button>
                      </div>

                      <div className="lg-pj-mini-git">
                        {recentCommits.map((v, idx) => {
                          const isHead = v.versionNum === activeProject.currentVersion;
                          const isLast = idx === recentCommits.length - 1;
                          const source = sourceChannelLabel(v.sourceChannel, lang);
                          return (
                            <div
                              key={v.versionNum}
                              className="lg-pj-mini-git-item"
                              onClick={() => onChangeSubTab('versions')}
                              role="button"
                              tabIndex={0}
                              onKeyDown={e => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault();
                                  onChangeSubTab('versions');
                                }
                              }}
                            >
                              <div className="lg-git-rail" aria-hidden="true">
                                <span
                                  className={`lg-git-node ${isHead ? 'is-head' : ''} ${
                                    v.sourceChannel === 'rollback' ? 'is-rollback' : ''
                                  }`}
                                />
                                {!isLast && <span className="lg-git-line" />}
                              </div>
                              <div className="lg-pj-mini-git-content">
                                <div className="lg-pj-mini-git-meta">
                                  <span className={`lg-git-ver ${isHead ? 'is-head' : ''}`}>
                                    v{v.versionNum}
                                  </span>
                                  {isHead && (
                                    <span className="lg-git-head-badge">{t.gitHeadBadge}</span>
                                  )}
                                  {source && (
                                    <span className={`lg-git-source tone-${source.tone}`}>
                                      {source.label}
                                    </span>
                                  )}
                                  <span className="lg-git-time">
                                    · {formatRelativeTime(v.createdAt, lang)}
                                  </span>
                                </div>
                                <div className="lg-pj-mini-git-line">
                                  <strong className="lg-pj-mini-git-title">
                                    {getCommitDisplayTitle(v, lang)}
                                  </strong>
                                  <span className="lg-pj-mini-git-diff">
                                    {renderDiffSummaryPills(v.diffSummary, v, lang, true)}
                                  </span>
                                </div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* Structure Overview */}
                    <div className="lg-pj-panel">
                      <div className="lg-pj-panel-head">
                        <div className="lg-pj-panel-title">
                          <Icon name="layers" size={15} />
                          <h3>{t.projectsStructureTitle}</h3>
                        </div>
                        <button
                          type="button"
                          className="lg-pj-prd-badge"
                          onClick={onOpenPrd}
                        >
                          <Icon name="check" size={12} />
                          <span>
                            {t.projectsPrdSynced} v{activeProject.prd.basedOnVersion}
                          </span>
                        </button>
                      </div>

                      <div className="lg-pj-struct-list">
                        {activeRequirements.length === 0 ? (
                          <div className="lg-pj-struct-empty">{t.projectTreeNoPages}</div>
                        ) : (
                          activeRequirements.map(req => (
                            <button
                              key={req.id}
                              type="button"
                              className="lg-pj-struct-row"
                              onClick={() => onOpenCanvas(req.id)}
                            >
                              <div className="lg-pj-struct-left">
                                <Icon name="folder" size={15} className="lg-pj-struct-icon" />
                                <span className="lg-pj-struct-name" title={req.name}>
                                  {req.name}
                                </span>
                                <span className="lg-pj-struct-count">
                                  · {req.pageCount} {t.projectTreePagesCount}
                                </span>
                              </div>
                              <span className="lg-pj-struct-cta">
                                {t.projectsEnterCanvas}
                                <Icon name="arrowRight" size={12} />
                              </span>
                            </button>
                          ))
                        )}
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* 2. VERSIONS (GIT TIMELINE) */}
              {subTab === 'versions' && (
                <div className="lg-pj-versions-wrap">
                  <GitVersionTimeline
                    project={activeProject}
                    lang={lang}
                    mode="workbench"
                    previewVersion={previewVersion}
                    uploading={uploading}
                    onOpenHotUpdate={onOpenHotUpdate}
                    onPreviewVersion={onPreviewVersion}
                    onReturnToHead={onReturnToHead}
                    onRequestRollback={onRequestRollback}
                    onVersionMetaUpdated={onVersionMetaUpdated}
                    onToast={onToast}
                  />
                </div>
              )}

              {/* 3. SHARE & SECURITY */}
              {subTab === 'share' && (
                <div className="lg-pj-share-wrap">
                  <div className="lg-pj-panel">
                    <div className="lg-pj-panel-head">
                      <div className="lg-pj-panel-title">
                        <Icon name="link" size={15} />
                        <h3>{t.projectsShareLinkTitle}</h3>
                      </div>
                    </div>

                    <div className="lg-url-bar" style={{ marginBottom: 0 }}>
                      <span className="lg-url-text" title={activeProject.shareUrl}>
                        {activeProject.shareUrl}
                      </span>
                      <div className="lg-url-actions">
                        <button type="button" className="lg-btn-primary" onClick={onCopyShareUrl}>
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
                            onClick={onCopyLinkWithPasscode}
                          >
                            <Icon name="key" size={14} />
                          </button>
                        )}
                        <button
                          type="button"
                          className="lg-icon-btn lg-url-icon-btn"
                          title={t.qrBtn}
                          aria-label={t.qrBtn}
                          onClick={onOpenQr}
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
                  </div>

                  <div className="lg-pj-panel">
                    <div className="lg-pj-panel-head">
                      <div className="lg-pj-panel-title">
                        <Icon name="shield" size={15} />
                        <h3>{t.projectsShareSecurityTitle}</h3>
                      </div>
                    </div>

                    <div className="lg-sec-controls lg-pj-sec-grid">
                      {/* 1. Passcode */}
                      <div className="lg-sec-item">
                        <button
                          type="button"
                          className={`lg-toggle-chip ${activeProject.passcodeEnabled ? 'active' : ''}`}
                          disabled={settingsBusy}
                          onClick={() =>
                            onPatchSettings({ passcodeEnabled: !activeProject.passcodeEnabled })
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
                            onClick={() => onPatchSettings({ refreshPasscode: true })}
                          >
                            <Icon name="refresh" size={13} />
                          </button>
                        )}
                      </div>

                      {/* 2. Dynamic Watermark */}
                      <button
                        type="button"
                        className={`lg-toggle-chip ${activeProject.watermarkEnabled ? 'active' : ''}`}
                        disabled={settingsBusy}
                        onClick={() =>
                          onPatchSettings({ watermarkEnabled: !activeProject.watermarkEnabled })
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

                      {/* 3. Source Pull Auth */}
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
                                  onPatchSettings({ sourcePullEnabled: !sourcePull.enabled });
                                } else {
                                  onOpenSourcePull(e.currentTarget);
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
                              onClick={e => onOpenSourcePull(e.currentTarget)}
                            >
                              <Icon name="key" size={13} />
                            </button>
                          </div>
                        );
                      })()}

                      {/* 4. Floating Toolbar */}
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
                              onPatchSettings({ shareToolbarEnabled: !shareToolbarOn })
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

                      {/* 5. Ask AI Chat Bar */}
                      {(() => {
                        const shareAiChatOn = activeProject.shareAiChatEnabled !== false;
                        return (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={shareAiChatOn}
                            className={`lg-toggle-chip ${shareAiChatOn ? 'active' : ''}`}
                            title={t.shareAiChatHint}
                            aria-label={t.shareAiChatAria}
                            disabled={settingsBusy}
                            onClick={() =>
                              onPatchSettings({ shareAiChatEnabled: !shareAiChatOn })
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

                      {/* 6. Link Expiry */}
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
                          onPatchSettings({ expiryDays: nextDays });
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
                </div>
              )}

              {/* 4. PROJECT SETTINGS */}
              {subTab === 'settings' && (
                <div className="lg-pj-settings-wrap">
                  <form className="lg-pj-panel lg-pj-settings-form" onSubmit={handleSettingsFormSubmit}>
                    <div className="lg-pj-panel-head">
                      <div className="lg-pj-panel-title">
                        <Icon name="settings" size={15} />
                        <h3>{t.projectsSettingsBasicTitle}</h3>
                      </div>
                    </div>

                    <div className="lg-pj-form-fields">
                      <div>
                        <label className="lg-settings-label" htmlFor="lg-pj-settings-name">
                          {t.projectNameLabel}
                        </label>
                        <input
                          id="lg-pj-settings-name"
                          className="lg-settings-input"
                          value={nameInput}
                          maxLength={80}
                          onChange={e => setNameInput(e.target.value)}
                        />
                      </div>

                      <div>
                        <label className="lg-settings-label" htmlFor="lg-pj-settings-slug">
                          {t.customSlugLabel}
                        </label>
                        <div className="lg-settings-slug-row">
                          <span className="lg-settings-slug-prefix">/p/</span>
                          <input
                            id="lg-pj-settings-slug"
                            className="lg-settings-input"
                            value={slugInput}
                            maxLength={32}
                            onChange={e =>
                              setSlugInput(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))
                            }
                          />
                        </div>
                        <div className="lg-settings-hint">{t.slugHint}</div>
                      </div>

                      <div>
                        <label className="lg-settings-label" htmlFor="lg-pj-settings-watermark">
                          {t.watermarkTextLabel}
                        </label>
                        <input
                          id="lg-pj-settings-watermark"
                          className="lg-settings-input"
                          value={watermarkInput}
                          maxLength={100}
                          placeholder={t.watermarkPlaceholder}
                          onChange={e => setWatermarkInput(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="lg-pj-form-actions">
                      <button type="submit" className="lg-btn-primary" disabled={settingsSaving}>
                        {t.saveBtn}
                      </button>
                    </div>
                  </form>

                  <div className="lg-pj-panel lg-pj-danger-card">
                    <div className="lg-pj-panel-head">
                      <div className="lg-pj-panel-title is-danger">
                        <Icon name="trash" size={15} />
                        <h3>{t.dangerZoneTitle}</h3>
                      </div>
                    </div>
                    <p className="lg-pj-danger-desc">{t.dangerZoneDesc}</p>
                    <div>
                      <button
                        type="button"
                        className="lg-btn-danger-outline"
                        onClick={onRequestDeleteProject}
                      >
                        <Icon name="trash" size={13} />
                        <span>{t.deleteProject}</span>
                      </button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
