import type { Lang } from './i18n';

export interface UserProfile {
  id: string;
  email: string | null;
  emailMasked: string;
  phone: string | null;
  phoneMasked: string;
  nickname: string;
  plan: 'free' | 'pro' | 'team' | 'enterprise' | string;
  isVerified: boolean;
  preferredLang: 'zh' | 'en';
  hasPassword?: boolean;
}

const EMAIL_LOCAL_PART_RE =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const EMAIL_DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const EMAIL_TLD_RE = /^[a-z]{2,}$/;

export function isValidEmailAddress(raw: string): boolean {
  const email = raw.trim().toLowerCase();
  if (email.length < 5 || email.length > 120 || /\s/.test(email)) return false;
  const parts = email.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || local.length > 64 || !EMAIL_LOCAL_PART_RE.test(local)) return false;
  if (!domain || domain.length > 253) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  if (!labels.every(label => EMAIL_DOMAIN_LABEL_RE.test(label))) return false;
  const tld = labels[labels.length - 1];
  return EMAIL_TLD_RE.test(tld);
}

export interface AuthResponse {
  ok: boolean;
  token?: string;
  user: UserProfile;
  quota: QuotaInfo;
  claimedProject: ProjectDetail | null;
  claimError?: string | null;
}

export interface QuotaInfo {
  used: number;
  limit: number;
  maxUploadMb: number;
}

export interface StagingSummary {
  filename: string;
  title: string;
  entryFile: string;
  fileCount: number;
  sizeBytes: number;
  pageCount: number;
}

export interface ProjectRequirementBrief {
  id: string;
  name: string;
  entryPath: string;
  pageCount: number;
}

export type VersionSourceChannel = 'web' | 'mcp' | 'sample' | 'rollback' | 'import';

export interface VersionDiffSummary {
  pagesAdded: number;
  pagesModified: number;
  pagesRemoved: number;
  filesAdded: number;
  filesModified: number;
  filesRemoved: number;
  bytesDelta: number;
  totalFiles: number;
}

export interface PageDiffItem {
  path: string;
  title: string;
  status: 'added' | 'modified' | 'removed';
  requirementId?: string;
  requirementTitle?: string;
}

export interface FileDiffItem {
  path: string;
  status: 'added' | 'modified' | 'removed';
  bytes: number;
  prevBytes?: number;
  deltaBytes: number;
}

export interface VersionDiffPayload {
  versionNum: number;
  parentVersionNum: number | null;
  shortSha: string;
  summary: VersionDiffSummary;
  pages: PageDiffItem[];
  files: FileDiffItem[];
  filesTruncated: boolean;
  purged: boolean;
  baselineUnavailable?: boolean;
}

export interface VersionItem {
  versionNum: number;
  originalFilename: string;
  entryFile: string;
  fileCount: number;
  sizeBytes: number;
  changelog: string | null;
  createdAt: number;
  commitTitle?: string;
  sourceChannel?: VersionSourceChannel;
  parentVersionNum?: number | null;
  rollbackTargetVersion?: number | null;
  shortSha?: string;
  diffSummary?: VersionDiffSummary | null;
  isPurged?: boolean;
}

export interface PageDomDigest {
  path: string;
  title: string;
  headings?: string[];
  buttons?: string[];
  inputs?: string[];
  tableHeaders?: string[];
  linksTo?: string[];
  textSnippet?: string;
}

export interface ProjectSummary {
  id: string;
  slug: string;
  name: string;
  currentVersion: number;
  shareUrl: string;
  passcodeEnabled: boolean;
  watermarkEnabled: boolean;
  shareToolbarEnabled?: boolean;
  shareAiChatEnabled?: boolean;
  expiryDays: number;
  totalViews: number;
  unreadPins: number;
  updatedAt: number;
  pageCount?: number;
  requirementCount?: number;
  versionCount?: number;
  latestCommitTitle?: string;
  latestSourceChannel?: VersionSourceChannel;
  latestVersionAt?: number;
  requirements?: ProjectRequirementBrief[];
}

export interface PanoramaNode {
  id: string;
  path: string;
  title: string;
  kind: 'entry' | 'page' | 'modal' | 'ai_edge';
  buttons: string[];
  inputs: string[];
  hasModal: boolean;
}

export interface PanoramaEdge {
  from: string;
  to: string;
  label?: string;
  kind: 'flow' | 'edge_case';
}

export interface PanoramaRequirementPage {
  path: string;
  title: string;
  isEntry: boolean;
  depth: number;
}

export interface PanoramaRequirement {
  id: string;
  name: string;
  entryPath: string;
  folderPrefix?: string;
  pagePaths: string[];
  pages: PanoramaRequirementPage[];
  pageCount: number;
  edgeCount: number;
  isPrimary: boolean;
}

export interface PanoramaCardOffset {
  x: number;
  y: number;
}

export type PanoramaCardOffsets = Record<string, PanoramaCardOffset>;

export interface PanoramaViewport {
  x: number;
  y: number;
  scale: number;
}

export interface ProjectTreePayload {
  projectId: string;
  version: number;
  entryPath: string;
  requirements: PanoramaRequirement[];
  pages: Array<{
    path: string;
    title: string;
    requirementId: string;
    openPins: number;
    totalPins: number;
  }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * Resolves effective first-tier requirements from panorama data.
 * Falls back to a single implicit requirement containing all real (non-`__`) nodes
 * so legacy payloads or minimal prototypes always render cleanly.
 */
export function resolvePanoramaRequirements(
  nodes: PanoramaNode[],
  edges: PanoramaEdge[],
  entryFile: string,
  requirements?: PanoramaRequirement[] | null,
  fallbackName?: string
): PanoramaRequirement[] {
  const safeEntryFile = isNonEmptyString(entryFile) ? entryFile : '';
  const safeFallbackName = isNonEmptyString(fallbackName) ? fallbackName : '';

  const realNodes = (Array.isArray(nodes) ? nodes : []).filter(
    (node): node is PanoramaNode =>
      isRecord(node) &&
      isNonEmptyString(node.id) &&
      isNonEmptyString(node.path) &&
      !node.id.startsWith('__') &&
      node.kind !== 'ai_edge'
  );
  if (realNodes.length === 0) return [];

  const byPath = new Map<string, PanoramaNode>();
  const byId = new Map<string, PanoramaNode>();
  for (const node of realNodes) {
    byPath.set(node.path, node);
    byId.set(node.id, node);
  }

  const flowEdges = (Array.isArray(edges) ? edges : []).filter(
    (edge): edge is PanoramaEdge =>
      isRecord(edge) &&
      edge.kind === 'flow' &&
      isNonEmptyString(edge.from) &&
      isNonEmptyString(edge.to) &&
      edge.from !== edge.to &&
      byId.has(edge.from) &&
      byId.has(edge.to)
  );

  if (Array.isArray(requirements) && requirements.length > 0) {
    const normalized: PanoramaRequirement[] = [];
    for (let idx = 0; idx < requirements.length; idx++) {
      const req = requirements[idx] as unknown;
      if (!isRecord(req)) continue;

      const safePagePaths = Array.isArray(req.pagePaths)
        ? req.pagePaths.filter(isNonEmptyString)
        : [];
      const safePages = Array.isArray(req.pages)
        ? req.pages.filter(
            (p): p is PanoramaRequirementPage => isRecord(p) && isNonEmptyString(p.path)
          )
        : [];
      const rawPaths =
        safePagePaths.length > 0 ? safePagePaths : safePages.map(p => p.path);

      const seen = new Set<string>();
      const validPaths: string[] = [];
      for (const p of rawPaths) {
        if (!isNonEmptyString(p)) continue;
        const matched = byPath.get(p) || byId.get(p);
        if (!matched || seen.has(matched.path)) continue;
        seen.add(matched.path);
        validPaths.push(matched.path);
      }

      const rawEntryPath = isNonEmptyString(req.entryPath) ? req.entryPath : '';
      const entryMatched =
        (rawEntryPath ? byPath.get(rawEntryPath) || byId.get(rawEntryPath) : undefined) ||
        (validPaths[0] ? byPath.get(validPaths[0]) : undefined);
      if (entryMatched && !seen.has(entryMatched.path)) {
        seen.add(entryMatched.path);
        validPaths.unshift(entryMatched.path);
      }
      if (validPaths.length === 0) continue;

      const resolvedEntryPath = entryMatched ? entryMatched.path : validPaths[0];
      const memberIds = new Set(
        validPaths
          .map(p => byPath.get(p)?.id)
          .filter((id): id is string => Boolean(id))
      );

      let computedEdgeCount = 0;
      const edgePairSeen = new Set<string>();
      for (const edge of flowEdges) {
        if (!memberIds.has(edge.from) || !memberIds.has(edge.to)) continue;
        const key = `${edge.from}\u0000${edge.to}`;
        if (edgePairSeen.has(key)) continue;
        edgePairSeen.add(key);
        computedEdgeCount += 1;
      }

      const rawPageMap = new Map<string, PanoramaRequirementPage>();
      for (const p of safePages) {
        const matched = byPath.get(p.path) || byId.get(p.path);
        const key = matched ? matched.path : p.path;
        if (!rawPageMap.has(key)) {
          rawPageMap.set(key, p);
        }
      }

      const pages: PanoramaRequirementPage[] = validPaths.map(p => {
        const node = byPath.get(p);
        const existing = rawPageMap.get(p);
        const existingTitle =
          existing && isNonEmptyString(existing.title) ? existing.title : '';
        const nodeTitle = node && isNonEmptyString(node.title) ? node.title : '';
        const existingDepth =
          existing && typeof existing.depth === 'number' && Number.isFinite(existing.depth)
            ? existing.depth
            : undefined;
        return {
          path: p,
          title: existingTitle || nodeTitle || p,
          isEntry: p === resolvedEntryPath,
          depth: existingDepth !== undefined ? existingDepth : p === resolvedEntryPath ? 0 : 1
        };
      });

      const entryNode = byPath.get(resolvedEntryPath);
      const entryNodeTitle =
        entryNode && isNonEmptyString(entryNode.title) ? entryNode.title : '';
      const reqId = isNonEmptyString(req.id) ? req.id : `req-${idx + 1}`;
      const reqName = isNonEmptyString(req.name) ? req.name : '';
      const reqFolderPrefix = isNonEmptyString(req.folderPrefix) ? req.folderPrefix : undefined;
      const reqEdgeCount =
        typeof req.edgeCount === 'number' && Number.isFinite(req.edgeCount)
          ? req.edgeCount
          : computedEdgeCount;

      normalized.push({
        id: reqId,
        name: reqName || entryNodeTitle || safeFallbackName || resolvedEntryPath,
        entryPath: resolvedEntryPath,
        ...(reqFolderPrefix ? { folderPrefix: reqFolderPrefix } : {}),
        pagePaths: validPaths,
        pages,
        pageCount: validPaths.length,
        edgeCount: reqEdgeCount,
        isPrimary: typeof req.isPrimary === 'boolean' ? req.isPrimary : normalized.length === 0
      });
    }
    if (normalized.length > 0) return normalized;
  }

  // Fallback: synthesize 1 implicit requirement covering all real nodes
  const entry =
    realNodes.find(node => node.kind === 'entry' && node.path === safeEntryFile) ||
    realNodes.find(node => node.path === safeEntryFile) ||
    realNodes.find(node => node.kind === 'entry') ||
    realNodes[0];

  const adjacency = new Map<string, string[]>();
  const uniqueFlowPairs = new Set<string>();
  for (const edge of flowEdges) {
    const key = `${edge.from}\u0000${edge.to}`;
    if (uniqueFlowPairs.has(key)) continue;
    uniqueFlowPairs.add(key);
    const list = adjacency.get(edge.from) || [];
    list.push(edge.to);
    adjacency.set(edge.from, list);
  }

  const depthMap = new Map<string, number>();
  depthMap.set(entry.id, 0);
  const queue = [entry.id];
  while (queue.length > 0) {
    const cur = queue.shift() as string;
    const curDepth = depthMap.get(cur) || 0;
    for (const next of adjacency.get(cur) || []) {
      if (depthMap.has(next)) continue;
      depthMap.set(next, curDepth + 1);
      queue.push(next);
    }
  }

  const maxDepth = Math.max(0, ...depthMap.values());
  const pages: PanoramaRequirementPage[] = realNodes.map(node => ({
    path: node.path,
    title: isNonEmptyString(node.title) ? node.title : node.path,
    isEntry: node.path === entry.path,
    depth: depthMap.has(node.id) ? (depthMap.get(node.id) as number) : maxDepth + 1
  }));

  const entryTitle = isNonEmptyString(entry.title) ? entry.title : '';

  return [
    {
      id: 'req-default',
      name: entryTitle || safeFallbackName || entry.path || safeEntryFile,
      entryPath: entry.path || safeEntryFile,
      pagePaths: realNodes.map(node => node.path),
      pages,
      pageCount: realNodes.length,
      edgeCount: uniqueFlowPairs.size,
      isPrimary: true
    }
  ];
}

export interface ReviewPin {
  id: string;
  versionNum: number;
  pinIndex: number;
  pagePath: string;
  xPercent: number;
  yPercent: number;
  anchorSelector?: string | null;
  anchorOffsetX?: number | null;
  anchorOffsetY?: number | null;
  anchorText?: string | null;
  routeKey?: string | null;
  authorName: string;
  content: string;
  status: 'open' | 'resolved' | 'synced';
  createdAt: number;
  aiVerdict: 'valid' | 'duplicate' | 'unclear' | 'conflict' | null;
  aiReasonZh: string | null;
  aiReasonEn: string | null;
  aiPromptZh: string | null;
  aiPromptEn: string | null;
  aiAnalyzedAt: number | null;
  /** Timestamp the owner acknowledged this pin in the review inbox. */
  seenAt: number | null;
}

export interface WikiRetrievalStep {
  id: string;
  type: 'wiki_index' | 'wiki_search' | 'wiki_read' | 'wiki_links' | 'source_read';
  label: string;
  target?: string;
  summary?: string;
}

export interface AiCitation {
  type?: 'page' | 'rule' | 'pin' | 'wiki' | 'source';
  label: string;
  pagePath?: string;
  ruleCode?: string;
  slug?: string;
}

export interface ReviewFinding {
  zh: string;
  en: string;
}

export interface AiReviewResult {
  answer: string;
  citations: AiCitation[];
  findings: ReviewFinding[];
}

export interface StreamReviewHistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

export interface StreamReviewPayload {
  focus: string;
  lang: Lang;
  pagePath?: string;
  history?: StreamReviewHistoryItem[];
  stream: true;
  checkup?: boolean;
}

export interface StreamReviewMeta {
  source?: 'llm' | 'local_rules';
  model?: string;
  provider?: string;
  degraded?: boolean;
  interrupted?: boolean;
  pagePath?: string;
  citations?: AiCitation[];
}

export interface StreamReviewDone {
  answer: string;
  thinking?: string;
  steps?: WikiRetrievalStep[];
  citations: AiCitation[];
  findings: ReviewFinding[];
  meta?: StreamReviewMeta;
}

export interface StreamReviewError {
  error: string;
  message?: string;
  retryAfterSec?: number;
  status?: number;
}

export interface StreamReviewHandlers {
  onMeta?: (meta: StreamReviewMeta) => void;
  onStep?: (step: WikiRetrievalStep) => void;
  onThinking?: (chunk: string) => void;
  onDelta?: (chunk: string) => void;
  onDone?: (result: StreamReviewDone) => void;
  onError?: (error: StreamReviewError) => void;
}

export interface PrdRule {
  id: string;
  code: string;
  titleZh: string;
  titleEn: string;
  descZh: string;
  descEn: string;
  sourcePage: string;
  tag: 'core' | 'risk' | 'edge' | 'review_sync';
  /** Hand-edited rules survive automatic PRD re-syncs. */
  manual?: boolean;
}

export interface SourcePullInfo {
  enabled: boolean;
  hasKey: boolean;
  keyPrefix: string | null;
  keyCreatedAt: number | null;
  keyLastUsedAt: number | null;
}

export interface SourcePullKeyCreated {
  token: string;
  prefix: string;
  createdAt: number;
  mcpUrl: string;
  project: ProjectDetail;
}

export interface SourcePullKeyRevoked {
  ok: boolean;
  alreadyRevoked?: boolean;
  project: ProjectDetail;
}

export function resolveSourcePull(info?: SourcePullInfo | null): SourcePullInfo {
  if (!info || typeof info !== 'object') {
    return {
      enabled: true,
      hasKey: false,
      keyPrefix: null,
      keyCreatedAt: null,
      keyLastUsedAt: null
    };
  }
  return {
    enabled: typeof info.enabled === 'boolean' ? info.enabled : true,
    hasKey: Boolean(info.hasKey),
    keyPrefix: typeof info.keyPrefix === 'string' && info.keyPrefix ? info.keyPrefix : null,
    keyCreatedAt:
      typeof info.keyCreatedAt === 'number' && Number.isFinite(info.keyCreatedAt)
        ? info.keyCreatedAt
        : null,
    keyLastUsedAt:
      typeof info.keyLastUsedAt === 'number' && Number.isFinite(info.keyLastUsedAt)
        ? info.keyLastUsedAt
        : null
  };
}

export interface ProjectDetail {
  id: string;
  slug: string;
  name: string;
  currentVersion: number;
  shareUrl: string;
  previewEntryUrl: string;
  entryFile: string;
  /** True when the current session owns this project (enables inline editing). */
  isOwner?: boolean;
  passcodeEnabled: boolean;
  passcode: string;
  watermarkEnabled: boolean;
  watermarkText: string;
  shareToolbarEnabled?: boolean;
  shareAiChatEnabled?: boolean;
  expiryDays: number;
  expiresAt: number | null;
  sourcePull?: SourcePullInfo;
  totalViews: number;
  createdAt: number;
  updatedAt: number;
  versions: VersionItem[];
  panorama: {
    nodes: PanoramaNode[];
    edges: PanoramaEdge[];
    requirements?: PanoramaRequirement[];
    cardOffsets?: PanoramaCardOffsets;
    viewport?: PanoramaViewport | null;
  };
  unreadPins: number;
  pins: ReviewPin[];
  prd: {
    basedOnVersion: number;
    title: string;
    rules: PrdRule[];
    markdownZh?: string;
    markdownEn?: string;
    skillName?: string;
    skillVersion?: string;
    generatedBy?: string;
    updatedAt: number;
  };
  domDigest?: PageDomDigest[];
  analytics?: {
    totalViews: number;
    recentSessions: number;
    mobileRatio: number;
    avgDurationSec: number;
  };
}

export interface ApiTokenInfo {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  lastUsedAt: number | null;
  expiresAt: number | null;
  createdAt: number;
}

export interface ApiTokenList {
  limit: number;
  mcpUrl: string;
  tokens: ApiTokenInfo[];
}

export interface ApiTokenCreated {
  token: string;
  mcpUrl: string;
  tokenInfo: ApiTokenInfo;
}

export interface McpKitFileEntry {
  path: string;
  descriptionZh: string;
  descriptionEn: string;
  sizeBytes: number;
}

export interface McpKitToolInfo {
  name: string;
  description: string;
  readOnly: boolean;
  inputSchema: Record<string, unknown>;
}

export interface McpKitManifest {
  mcpUrl: string;
  downloadBaseUrl: string;
  protocolVersions: string[];
  skill: {
    name: string;
    version: string;
    zipFilename: string;
    mdFilename: string;
    downloadZipUrl: string;
    downloadMdUrl: string;
    files: McpKitFileEntry[];
    skillMdContent: string;
  };
  mcpBundle: {
    name: string;
    version: string;
    zipFilename: string;
    downloadZipUrl: string;
    bridgeFilename: string;
    files: McpKitFileEntry[];
  };
  tools: McpKitToolInfo[];
}

export interface SiteMeta {
  appOrigin: string;
  previewOrigin: string;
  isolatedPreview: boolean;
  edition?: 'community' | 'cloud';
  capabilities?: Record<string, boolean>;
  cloud?: { hosted?: boolean };
}

export interface ApiRequestError extends Error {
  status?: number;
  code?: string;
}

type ListProjectsResult = { quota: QuotaInfo; projects: ProjectSummary[] };

let projectsListEtagCache: { etag: string; data: ListProjectsResult } | null = null;
let projectsListCacheGen = 0;

export function clearProjectsListCache(): void {
  projectsListCacheGen += 1;
  projectsListEtagCache = null;
}

async function reqJson<T>(url: string, init?: RequestInit & { signal?: AbortSignal }): Promise<T> {
  const signal = init?.signal;
  const res = await fetch(url, {
    credentials: 'include',
    ...init,
    ...(signal ? { signal } : {}),
    headers: {
      ...(init?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(init?.headers || {})
    }
  });
  const rawText = await res.text();
  if (signal?.aborted) {
    const abortErr = new Error('Aborted');
    abortErr.name = 'AbortError';
    throw abortErr;
  }
  let data: unknown = {};
  let parseError: Error | null = null;
  if (rawText.trim().length > 0) {
    try {
      data = JSON.parse(rawText);
    } catch (err: unknown) {
      parseError = err instanceof Error ? err : new Error('Invalid JSON response');
      data = {};
    }
  }
  if (!res.ok) {
    const record =
      data && typeof data === 'object' ? (data as { message?: string; error?: string }) : {};
    const err = new Error(record.message || record.error || `HTTP ${res.status}`) as ApiRequestError;
    err.status = res.status;
    if (typeof record.error === 'string') {
      err.code = record.error;
    }
    throw err;
  }
  if (parseError) {
    const err = new Error(`Invalid JSON response (HTTP ${res.status})`) as ApiRequestError;
    err.status = res.status;
    err.code = 'INVALID_JSON';
    throw err;
  }
  return data as T;
}

export const api = {
  getSiteMeta: (signal?: AbortSignal) =>
    reqJson<SiteMeta>('/api/meta', signal ? { signal } : undefined),

  getMe: () => reqJson<{ user: UserProfile | null; quota: QuotaInfo | null }>('/api/auth/me'),

  register: (email: string, password: string, nickname?: string, stagingToken?: string) => {
    clearProjectsListCache();
    return reqJson<AuthResponse>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email,
        password,
        ...(nickname ? { nickname } : {}),
        ...(stagingToken ? { stagingToken } : {})
      })
    });
  },

  passwordLogin: (email: string, password: string, stagingToken?: string) => {
    clearProjectsListCache();
    return reqJson<AuthResponse>('/api/auth/password-login', {
      method: 'POST',
      body: JSON.stringify({
        email,
        password,
        ...(stagingToken ? { stagingToken } : {})
      })
    });
  },

  setPassword: (password: string, currentPassword?: string, nickname?: string) =>
    reqJson<{ ok: boolean }>('/api/auth/password/set', {
      method: 'POST',
      body: JSON.stringify({ currentPassword, password, nickname })
    }),

  logout: () => {
    clearProjectsListCache();
    return reqJson<{ ok: boolean }>('/api/auth/logout', { method: 'POST' });
  },

  setLang: (lang: 'zh' | 'en') =>
    reqJson<{ ok: boolean }>('/api/auth/lang', {
      method: 'PATCH',
      body: JSON.stringify({ lang })
    }),

  uploadPackage: (
    file: File,
    projectId?: string,
    meta?: { name?: string; commitTitle?: string; changelog?: string }
  ) => {
    clearProjectsListCache();
    const fd = new FormData();
    fd.append('file', file);
    if (projectId) fd.append('projectId', projectId);
    const name = meta?.name?.trim();
    if (name) fd.append('name', name);
    const commitTitle = meta?.commitTitle?.trim();
    if (commitTitle) fd.append('commitTitle', commitTitle);
    const changelog = meta?.changelog?.trim();
    if (changelog) fd.append('changelog', changelog);
    return reqJson<{
      requiresAuth: boolean;
      stagingToken?: string;
      summary?: StagingSummary;
      project?: ProjectDetail;
    }>('/api/upload', {
      method: 'POST',
      body: fd
    });
  },

  uploadSample: (projectId?: string) => {
    clearProjectsListCache();
    return reqJson<{
      requiresAuth: boolean;
      stagingToken?: string;
      summary?: StagingSummary;
      project?: ProjectDetail;
    }>('/api/upload/sample', {
      method: 'POST',
      body: JSON.stringify({ projectId })
    });
  },

  clearProjectsListCache,

  listProjects: async (signal?: AbortSignal): Promise<ListProjectsResult> => {
    const gen = projectsListCacheGen;
    const cached = projectsListEtagCache;
    const fetchList = async (etag?: string): Promise<Response> =>
      fetch('/api/projects', {
        credentials: 'include',
        ...(signal ? { signal } : {}),
        ...(etag ? { headers: { 'If-None-Match': etag } } : {})
      });

    let attemptGen = gen;
    let res = await fetchList(cached?.etag);
    if (res.status === 304) {
      if (cached && projectsListCacheGen === attemptGen) {
        return cached.data;
      }
      // Cache was invalidated mid-flight by a mutation/logout; re-fetch without ETag
      attemptGen = projectsListCacheGen;
      res = await fetchList();
    } else if (res.ok && projectsListCacheGen !== attemptGen) {
      // A mutation/logout occurred while this list request was in flight; re-fetch once
      // so stale pre-mutation rows cannot overwrite the UI.
      attemptGen = projectsListCacheGen;
      res = await fetchList();
    }

    const rawText = await res.text();
    if (signal?.aborted) {
      const abortErr = new Error('Aborted');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    let data: unknown = {};
    let parseError: Error | null = null;
    if (rawText.trim().length > 0) {
      try {
        data = JSON.parse(rawText);
      } catch (err: unknown) {
        parseError = err instanceof Error ? err : new Error('Invalid JSON response');
        data = {};
      }
    }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) {
        clearProjectsListCache();
      }
      const record =
        data && typeof data === 'object' ? (data as { message?: string; error?: string }) : {};
      const err = new Error(record.message || record.error || `HTTP ${res.status}`) as ApiRequestError;
      err.status = res.status;
      if (typeof record.error === 'string') {
        err.code = record.error;
      }
      throw err;
    }
    if (parseError) {
      const err = new Error(`Invalid JSON response (HTTP ${res.status})`) as ApiRequestError;
      err.status = res.status;
      err.code = 'INVALID_JSON';
      throw err;
    }
    const parsed = data as ListProjectsResult;
    if (projectsListCacheGen === attemptGen) {
      const etag = res.headers.get('etag');
      projectsListEtagCache = etag ? { etag, data: parsed } : null;
    }
    return parsed;
  },

  getProject: (id: string, signal?: AbortSignal) =>
    reqJson<{ project: ProjectDetail }>(`/api/projects/${id}`, signal ? { signal } : undefined),

  getProjectTree: (id: string, signal?: AbortSignal) =>
    reqJson<ProjectTreePayload>(`/api/projects/${id}/tree`, signal ? { signal } : undefined),

  deleteProject: (id: string) => {
    clearProjectsListCache();
    return reqJson<{ ok: boolean; quota: QuotaInfo }>(`/api/projects/${id}`, { method: 'DELETE' });
  },

  updateSettings: (
    id: string,
    patch: Partial<{
      name: string;
      slug: string;
      passcodeEnabled: boolean;
      passcode: string;
      refreshPasscode: boolean;
      watermarkEnabled: boolean;
      watermarkText: string;
      shareToolbarEnabled: boolean;
      shareAiChatEnabled: boolean;
      expiryDays: number;
      sourcePullEnabled: boolean;
    }>,
    signal?: AbortSignal
  ) => {
    clearProjectsListCache();
    return reqJson<{ project: ProjectDetail }>(`/api/projects/${id}/settings`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
      ...(signal ? { signal } : {})
    });
  },

  createSourcePullKey: (projectId: string, signal?: AbortSignal) => {
    clearProjectsListCache();
    return reqJson<SourcePullKeyCreated>(
      `/api/projects/${encodeURIComponent(projectId)}/source-pull-key`,
      { method: 'POST', ...(signal ? { signal } : {}) }
    );
  },

  revokeSourcePullKey: (projectId: string, signal?: AbortSignal) => {
    clearProjectsListCache();
    return reqJson<SourcePullKeyRevoked>(
      `/api/projects/${encodeURIComponent(projectId)}/source-pull-key`,
      { method: 'DELETE', ...(signal ? { signal } : {}) }
    );
  },

  rollback: (
    projectId: string,
    targetVersion: number,
    meta?: { commitTitle?: string; changelog?: string }
  ) => {
    clearProjectsListCache();
    return reqJson<{ project: ProjectDetail; rolledBackTo?: number; newVersion?: number }>(
      `/api/projects/${encodeURIComponent(projectId)}/rollback`,
      {
        method: 'POST',
        body: JSON.stringify({
          targetVersion,
          ...(meta?.commitTitle?.trim() ? { commitTitle: meta.commitTitle.trim() } : {}),
          ...(meta?.changelog?.trim() ? { changelog: meta.changelog.trim() } : {})
        })
      }
    );
  },

  rollbackProject: (
    id: string,
    targetVersion: number,
    meta?: { commitTitle?: string; changelog?: string }
  ) => {
    clearProjectsListCache();
    return reqJson<{ project: ProjectDetail; rolledBackTo?: number; newVersion?: number }>(
      `/api/projects/${encodeURIComponent(id)}/rollback`,
      {
        method: 'POST',
        body: JSON.stringify({
          targetVersion,
          ...(meta?.commitTitle?.trim() ? { commitTitle: meta.commitTitle.trim() } : {}),
          ...(meta?.changelog?.trim() ? { changelog: meta.changelog.trim() } : {})
        })
      }
    );
  },

  getVersionDiff: (projectId: string, versionNum: number, signal?: AbortSignal) =>
    reqJson<{ diff: VersionDiffPayload }>(
      `/api/projects/${encodeURIComponent(projectId)}/versions/${versionNum}/diff`,
      signal ? { signal } : undefined
    ),

  updateVersionMeta: (
    projectId: string,
    versionNum: number,
    patch: { commitTitle?: string; changelog?: string }
  ) => {
    clearProjectsListCache();
    return reqJson<{ version: VersionItem }>(
      `/api/projects/${encodeURIComponent(projectId)}/versions/${versionNum}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch)
      }
    );
  },

  getVersionPanorama: (projectId: string, versionNum: number, signal?: AbortSignal) =>
    reqJson<{
      versionNum: number;
      entryFile: string;
      panorama: ProjectDetail['panorama'];
      domDigest?: PageDomDigest[];
    }>(
      `/api/projects/${encodeURIComponent(projectId)}/versions/${versionNum}/panorama`,
      signal ? { signal } : undefined
    ),

  getVersionDownloadUrl: (projectId: string, versionNum: number) =>
    `/api/projects/${encodeURIComponent(projectId)}/download?version=${versionNum}`,

  updatePinStatus: (projectId: string, pinId: string, status: 'open' | 'resolved' | 'synced') => {
    clearProjectsListCache();
    return reqJson<{ project: ProjectDetail }>(`/api/projects/${projectId}/pins/${pinId}`, {
      method: 'PATCH',
      body: JSON.stringify({ status })
    });
  },

  markPinsSeen: (projectId: string) => {
    clearProjectsListCache();
    return reqJson<{ ok: boolean; marked: number }>(`/api/projects/${projectId}/pins/mark-seen`, {
      method: 'POST'
    });
  },

  analyzePin: (projectId: string, pinId: string) =>
    reqJson<{ ok: boolean; pin: ReviewPin }>(`/api/projects/${projectId}/pins/${pinId}/analyze`, {
      method: 'POST'
    }),

  reviewProject: (
    projectId: string,
    payload: { focus?: string; lang: 'zh' | 'en'; pagePath?: string }
  ) =>
    reqJson<AiReviewResult>(`/api/projects/${projectId}/ai/review`, {
      method: 'POST',
      body: JSON.stringify(payload)
    }),

  streamReview: async (
    projectId: string,
    payload: StreamReviewPayload,
    handlers: StreamReviewHandlers,
    signal?: AbortSignal
  ): Promise<{ aborted: boolean }> => {
    const isAbort = (err: unknown): boolean =>
      Boolean(signal?.aborted) ||
      (typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError');

    const normalizeWikiStep = (raw: unknown, fallbackIdx: number): WikiRetrievalStep | null => {
      if (!isRecord(raw)) return null;
      const type = raw.type;
      if (
        type !== 'wiki_index' &&
        type !== 'wiki_search' &&
        type !== 'wiki_read' &&
        type !== 'wiki_links' &&
        type !== 'source_read'
      ) {
        return null;
      }
      if (typeof raw.label !== 'string' || !raw.label.trim()) return null;
      const id =
        typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `step-${fallbackIdx}`;
      return {
        id,
        type,
        label: raw.label.trim(),
        ...(typeof raw.target === 'string' && raw.target.trim()
          ? { target: raw.target.trim() }
          : {}),
        ...(typeof raw.summary === 'string' && raw.summary.trim()
          ? { summary: raw.summary.trim() }
          : {})
      };
    };

    const normalizeDone = (raw: unknown): StreamReviewDone => {
      const obj = isRecord(raw) ? raw : {};
      const citations = Array.isArray(obj.citations)
        ? (obj.citations.filter(
            item => isRecord(item) && typeof item.label === 'string'
          ) as unknown as AiCitation[])
        : [];
      const findings = Array.isArray(obj.findings)
        ? (obj.findings.filter(
            item => isRecord(item) && typeof item.zh === 'string' && typeof item.en === 'string'
          ) as unknown as ReviewFinding[])
        : [];
      const rawSteps = Array.isArray(obj.steps)
        ? obj.steps
            .map((item, idx) => normalizeWikiStep(item, idx + 1))
            .filter((item): item is WikiRetrievalStep => item !== null)
        : [];
      const steps: WikiRetrievalStep[] = [];
      for (const st of rawSteps) {
        const existingIdx = steps.findIndex(item => item.id === st.id);
        if (existingIdx >= 0) {
          steps[existingIdx] = st;
        } else {
          steps.push(st);
        }
      }
      const meta = isRecord(obj.meta) ? (obj.meta as StreamReviewMeta) : undefined;
      return {
        answer: typeof obj.answer === 'string' ? obj.answer : '',
        ...(typeof obj.thinking === 'string' ? { thinking: obj.thinking } : {}),
        ...(steps.length > 0 ? { steps } : {}),
        citations,
        findings,
        ...(meta ? { meta } : {})
      };
    };

    const extractChunkText = (rawData: string): string => {
      if (!rawData) return '';
      try {
        const parsed = JSON.parse(rawData) as unknown;
        if (typeof parsed === 'string') return parsed;
        if (isRecord(parsed)) {
          const chunk =
            typeof parsed.text === 'string'
              ? parsed.text
              : typeof parsed.delta === 'string'
                ? parsed.delta
                : typeof parsed.content === 'string'
                  ? parsed.content
                  : '';
          return chunk;
        }
        return '';
      } catch {
        return rawData;
      }
    };

    let res: Response;
    try {
      res = await fetch(`/api/projects/${projectId}/ai/review`, {
        method: 'POST',
        credentials: 'include',
        ...(signal ? { signal } : {}),
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream'
        },
        body: JSON.stringify({ ...payload, stream: true })
      });
    } catch (err: unknown) {
      if (isAbort(err)) return { aborted: true };
      const message = err instanceof Error ? err.message : 'Network error';
      handlers.onError?.({ error: 'NETWORK_ERROR', message });
      return { aborted: false };
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();

    if (!res.ok) {
      let data: Record<string, unknown> = {};
      try {
        const parsed = await res.json();
        if (isRecord(parsed)) data = parsed;
      } catch (err: unknown) {
        if (isAbort(err)) return { aborted: true };
      }
      if (signal?.aborted) return { aborted: true };
      handlers.onError?.({
        error: typeof data.error === 'string' ? data.error : `HTTP_${res.status}`,
        message:
          typeof data.message === 'string'
            ? data.message
            : typeof data.error === 'string'
              ? data.error
              : `HTTP ${res.status}`,
        ...(typeof data.retryAfterSec === 'number' ? { retryAfterSec: data.retryAfterSec } : {}),
        status: res.status
      });
      return { aborted: false };
    }

    if (!contentType.includes('text/event-stream') || !res.body) {
      try {
        const parsed = await res.json();
        if (signal?.aborted) return { aborted: true };
        const done = normalizeDone(parsed);
        if (done.meta) {
          handlers.onMeta?.(done.meta);
        }
        handlers.onDone?.(done);
      } catch (err: unknown) {
        if (isAbort(err)) return { aborted: true };
        const message = err instanceof Error ? err.message : 'Invalid JSON response';
        handlers.onError?.({ error: 'PARSE_ERROR', message });
      }
      return { aborted: false };
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let terminated = false;
    let accumulatedAnswer = '';
    let accumulatedThinking = '';
    const accumulatedSteps: WikiRetrievalStep[] = [];
    let lastMeta: StreamReviewMeta | undefined;

    const dispatchFrame = (rawFrame: string) => {
      if (terminated || !rawFrame.trim()) return;
      let eventName = 'message';
      const dataLines: string[] = [];

      for (const rawLine of rawFrame.split('\n')) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (!line || line.startsWith(':')) continue;
        const colonIdx = line.indexOf(':');
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
        let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') {
          eventName = value.trim() || 'message';
        } else if (field === 'data') {
          dataLines.push(value);
        }
      }

      if (dataLines.length === 0) return;
      const rawData = dataLines.join('\n');

      if (eventName === 'meta') {
        try {
          const parsed = JSON.parse(rawData);
          if (isRecord(parsed)) {
            const meta = parsed as StreamReviewMeta;
            lastMeta = meta;
            handlers.onMeta?.(meta);
          }
        } catch {
          // Ignore malformed meta frame
        }
        return;
      }

      if (eventName === 'step') {
        try {
          const parsed = JSON.parse(rawData);
          const step = normalizeWikiStep(parsed, accumulatedSteps.length + 1);
          if (step) {
            const existingIdx = accumulatedSteps.findIndex(item => item.id === step.id);
            if (existingIdx >= 0) {
              accumulatedSteps[existingIdx] = step;
            } else {
              accumulatedSteps.push(step);
            }
            handlers.onStep?.(step);
          }
        } catch {
          // Ignore malformed step frame
        }
        return;
      }

      if (eventName === 'thinking') {
        const chunk = extractChunkText(rawData);
        if (chunk) {
          accumulatedThinking += chunk;
          handlers.onThinking?.(chunk);
        }
        return;
      }

      if (eventName === 'delta') {
        const chunk = extractChunkText(rawData);
        if (chunk) {
          accumulatedAnswer += chunk;
          handlers.onDelta?.(chunk);
        }
        return;
      }

      if (eventName === 'done') {
        terminated = true;
        reader.cancel().catch(() => {});
        try {
          const parsed = JSON.parse(rawData);
          const done = normalizeDone(parsed);
          if (!done.answer && accumulatedAnswer) {
            done.answer = accumulatedAnswer;
          }
          if (!done.thinking && accumulatedThinking) {
            done.thinking = accumulatedThinking;
          }
          if ((!done.steps || done.steps.length === 0) && accumulatedSteps.length > 0) {
            done.steps = [...accumulatedSteps];
          }
          if (!done.meta && lastMeta) {
            done.meta = lastMeta;
          }
          handlers.onDone?.(done);
        } catch {
          handlers.onDone?.({
            answer: accumulatedAnswer,
            ...(accumulatedThinking ? { thinking: accumulatedThinking } : {}),
            ...(accumulatedSteps.length > 0 ? { steps: [...accumulatedSteps] } : {}),
            citations: lastMeta?.citations || [],
            findings: [],
            ...(lastMeta ? { meta: lastMeta } : {})
          });
        }
        return;
      }

      if (eventName === 'error') {
        terminated = true;
        reader.cancel().catch(() => {});
        try {
          const parsed = JSON.parse(rawData);
          if (isRecord(parsed)) {
            handlers.onError?.({
              error: typeof parsed.error === 'string' ? parsed.error : 'STREAM_ERROR',
              message:
                typeof parsed.message === 'string'
                  ? parsed.message
                  : typeof parsed.error === 'string'
                    ? parsed.error
                    : 'Stream error'
            });
            return;
          }
        } catch {
          // Fallback to raw text
        }
        handlers.onError?.({ error: 'STREAM_ERROR', message: rawData || 'Stream error' });
      }
    };

    let pendingCr = false;
    const normalizeSseChunk = (chunk: string, flush: boolean): string => {
      let text = (pendingCr ? '\r' : '') + chunk;
      pendingCr = false;
      if (!flush && text.endsWith('\r')) {
        pendingCr = true;
        text = text.slice(0, -1);
      }
      return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    };

    try {
      while (!terminated) {
        const { done, value } = await reader.read();
        if (done) break;
        if (signal?.aborted) {
          reader.cancel().catch(() => {});
          return { aborted: true };
        }
        buffer += normalizeSseChunk(decoder.decode(value, { stream: true }), false);
        let sepIdx = buffer.indexOf('\n\n');
        while (sepIdx !== -1) {
          const frame = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          dispatchFrame(frame);
          if (terminated) break;
          sepIdx = buffer.indexOf('\n\n');
        }
        if (terminated) break;
      }

      if (!terminated && !signal?.aborted) {
        const trailing = normalizeSseChunk(decoder.decode(), true);
        if (trailing) {
          buffer += trailing;
        }
        if (buffer.trim()) {
          for (const frame of buffer.split('\n\n')) {
            dispatchFrame(frame);
            if (terminated) break;
          }
        }
      }

      if (!terminated && !signal?.aborted) {
        terminated = true;
        if (accumulatedAnswer.trim().length > 0) {
          handlers.onDone?.({
            answer: accumulatedAnswer,
            ...(accumulatedThinking ? { thinking: accumulatedThinking } : {}),
            ...(accumulatedSteps.length > 0 ? { steps: [...accumulatedSteps] } : {}),
            citations: lastMeta?.citations || [],
            findings: [],
            meta: { ...(lastMeta || {}), interrupted: true }
          });
        } else {
          handlers.onError?.({
            error: 'STREAM_INTERRUPTED',
            message: 'Stream connection closed unexpectedly'
          });
        }
      }
      return { aborted: Boolean(signal?.aborted) };
    } catch (err: unknown) {
      reader.cancel().catch(() => {});
      if (isAbort(err)) return { aborted: true };
      if (!terminated) {
        terminated = true;
        const message = err instanceof Error ? err.message : 'Stream interrupted';
        handlers.onError?.({ error: 'STREAM_INTERRUPTED', message });
      }
      return { aborted: false };
    }
  },

  regeneratePrd: (projectId: string) =>
    reqJson<{ project: ProjectDetail }>(`/api/projects/${projectId}/prd/regenerate`, {
      method: 'POST'
    }),

  updatePrd: (
    projectId: string,
    rules?: PrdRule[],
    title?: string,
    extra?: { markdownZh?: string; markdownEn?: string }
  ) =>
    reqJson<{ project: ProjectDetail }>(`/api/projects/${projectId}/prd`, {
      method: 'PATCH',
      body: JSON.stringify({
        ...(rules !== undefined ? { rules } : {}),
        ...(title !== undefined ? { title } : {}),
        ...(extra?.markdownZh !== undefined ? { markdownZh: extra.markdownZh } : {}),
        ...(extra?.markdownEn !== undefined ? { markdownEn: extra.markdownEn } : {})
      })
    }),

  updatePanoramaLayout: (
    projectId: string,
    patch: {
      cardOffsets?: PanoramaCardOffsets;
      viewport?: PanoramaViewport | null;
      version?: number;
    }
  ) => {
    const payload: Record<string, unknown> = {};
    if (patch.cardOffsets !== undefined) payload.cardOffsets = patch.cardOffsets;
    if (patch.viewport !== undefined) payload.viewport = patch.viewport;
    if (patch.version !== undefined) payload.version = patch.version;
    const body = JSON.stringify(payload);
    const bodyBytes =
      typeof TextEncoder !== 'undefined'
        ? new TextEncoder().encode(body).byteLength
        : body.length * 3;
    return reqJson<{
      ok: boolean;
      version: number;
      cardOffsets: PanoramaCardOffsets;
      viewport?: PanoramaViewport | null;
    }>(
      `/api/projects/${encodeURIComponent(projectId)}/panorama-layout`,
      {
        method: 'PATCH',
        body,
        keepalive: bodyBytes < 56000
      }
    );
  },

  listTokens: (signal?: AbortSignal) =>
    reqJson<ApiTokenList>('/api/tokens', signal ? { signal } : undefined),

  createToken: (name: string, expiresInDays: 30 | 90 | 365 | null) =>
    reqJson<ApiTokenCreated>('/api/tokens', {
      method: 'POST',
      body: JSON.stringify({ name, expiresInDays })
    }),

  revokeToken: (id: string) =>
    reqJson<{ ok: boolean; id: string; alreadyRevoked?: boolean }>(
      `/api/tokens/${encodeURIComponent(id)}`,
      {
        method: 'DELETE'
      }
    ),

  getMcpKitManifest: (signal?: AbortSignal) =>
    reqJson<McpKitManifest>('/api/mcp-kit/manifest', signal ? { signal } : undefined)
};
