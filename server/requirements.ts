import { createHash } from 'crypto';
import { unpackJson } from './jsonColumn';
import type { PanoramaEdge, PanoramaNode } from './zipEngine';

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

export interface ProjectRequirementBrief {
  id: string;
  name: string;
  entryPath: string;
  pageCount: number;
}

export interface ProjectTreePayload {
  projectId: string;
  version: number;
  entryPath: string;
  requirements: PanoramaRequirement[];
  pages: Array<{ path: string; title: string; requirementId: string; openPins: number; totalPins: number }>;
}

export interface PanoramaCardOffset {
  x: number;
  y: number;
}

export type PanoramaCardOffsets = Record<string, PanoramaCardOffset>;
export interface PanoramaViewport { x: number; y: number; scale: number }

export function sanitizeViewport(raw: unknown): PanoramaViewport | undefined {
  if (!raw || typeof raw !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(raw))) return;
  const { x, y, scale } = raw as PanoramaViewport;
  if (![x, y, scale].every(Number.isFinite)) return;
  const coord = (value: number) => Number(Math.max(-50000, Math.min(50000, value)).toFixed(1));
  return {x: coord(x), y: coord(y), scale: Number(Math.max(0.15, Math.min(2.5, scale)).toFixed(4))};
}

export interface PanoramaGraphWithRequirements {
  nodes: PanoramaNode[];
  edges: PanoramaEdge[];
  requirements: PanoramaRequirement[];
  cardOffsets?: PanoramaCardOffsets;
  viewport?: PanoramaViewport;
}

export function sanitizeCardOffsets(raw: unknown, validNodeIds?: Set<string>, validReqIds?: Set<string>): PanoramaCardOffsets | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const prototype = Object.getPrototypeOf(raw);
  if (prototype !== null && prototype !== Object.prototype) return undefined;
  const out: PanoramaCardOffsets = {};
  let count = 0;
  const clamp = (value: number) => Math.max(-2000, Math.min(2000, Math.round(value))) || 0;
  for (const [key, value] of Object.entries(raw)) {
    if (!/^(?:page|req):.{1,1024}$/.test(key) || /[\x00-\x1f\x7f]/.test(key)) continue;
    if (key.startsWith('page:') && validNodeIds && !validNodeIds.has(key.slice(5))) continue;
    if (key.startsWith('req:') && validReqIds && !validReqIds.has(key.slice(4))) continue;
    if (!value || typeof value !== 'object') continue;
    const { x, y } = value;
    if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) continue;
    const offset = { x: clamp(x), y: clamp(y) };
    if (!offset.x && !offset.y) continue;
    out[key] = offset;
    if (++count === 500) break;
  }
  return count ? out : undefined;
}

export const GENERIC_FOLDER_NAMES = new Set([
  'dist', 'build', 'pages', 'page', 'src', 'public', 'static', 'html', 'site', 'www', 'web', 'app', 'assets', 'prototype',
  '原型', '页面'
]);

const ENTRY_NAMES = new Set(['index.html', 'index.htm', 'start.html', 'home.html', 'main.html']);
const MODAL_RE = /modal|dialog|confirm|drawer|popup|toast/i;

function topFolder(pagePath: string): string | null {
  const first = pagePath.split('/')[0];
  return pagePath.includes('/') && first ? first : null;
}

function pageDepth(pagePath: string): number {
  return Math.max(0, pagePath.split('/').length - 1);
}

function baseName(pagePath: string): string {
  return pagePath.split('/').pop() || pagePath;
}

function titleFor(nodes: Map<string, PanoramaNode>, pagePath: string): string {
  return nodes.get(pagePath)?.title || baseName(pagePath).replace(/\.[^.]+$/, '');
}

function slugify(value: string): string {
  const ascii = value.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (ascii) return ascii;
  return `r-${createHash('sha256').update(value).digest('hex').slice(0, 10)}`;
}

export function deriveRequirements(
  panorama: { nodes: PanoramaNode[]; edges: PanoramaEdge[] },
  entryFile: string
): PanoramaRequirement[] {
  const real = panorama.nodes.filter(node => !node.id.startsWith('__') && node.id === node.path);
  if (!real.length) return [];
  const nodeMap = new Map(real.map(node => [node.path, node]));
  const paths = real.map(node => node.path);
  const parent = new Map(paths.map(pagePath => [pagePath, pagePath]));
  const find = (pagePath: string): string => {
    let root = parent.get(pagePath) || pagePath;
    while (parent.get(root) !== root) root = parent.get(root) || root;
    let cursor = pagePath;
    while (parent.get(cursor) !== cursor) {
      const next = parent.get(cursor) || cursor;
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };
  const union = (a: string, b: string) => {
    const ra = find(a); const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };
  const flowPairs = new Set<string>();
  const flowEdges = panorama.edges.filter(edge => {
    if (edge.kind !== 'flow' || edge.from === edge.to || !nodeMap.has(edge.from) || !nodeMap.has(edge.to)) return false;
    const key = `${edge.from}\u0000${edge.to}`;
    if (flowPairs.has(key)) return false;
    flowPairs.add(key);
    union(edge.from, edge.to);
    return true;
  });

  const groups = new Map<string, Set<string>>();
  for (const pagePath of paths) {
    const root = find(pagePath);
    const group = groups.get(root) || new Set<string>();
    group.add(pagePath); groups.set(root, group);
  }
  const mergeSameFolder = () => {
    const entries = [...groups.entries()];
    for (let i = 0; i < entries.length; i++) {
      const [leftRoot, left] = entries[i];
      if (!groups.has(leftRoot) || left.size === 0) continue;
      const leftFolders = new Set([...left].map(topFolder));
      const leftFolder = leftFolders.size === 1 ? [...leftFolders][0] : null;
      if (!leftFolder || GENERIC_FOLDER_NAMES.has(leftFolder.toLowerCase())) continue;
      for (let j = i + 1; j < entries.length; j++) {
        const [rightRoot, right] = entries[j];
        if (!groups.has(rightRoot) || right.size === 0) continue;
        const rightFolders = new Set([...right].map(topFolder));
        const rightFolder = rightFolders.size === 1 ? [...rightFolders][0] : null;
        if (leftFolder === rightFolder) {
          for (const pagePath of right) left.add(pagePath);
          groups.delete(rightRoot);
        }
      }
    }
  };
  mergeSameFolder();

  const groupInfo = [...groups.values()].map(members => {
    const folderSet = new Set([...members].map(topFolder));
    const folder = folderSet.size === 1 ? [...folderSet][0] : null;
    return { members, folder };
  });
  if (groupInfo.length > 1) {
    const absorptions = groupInfo.filter(group => {
      if (group.members.size !== 1 || group.members.has(entryFile)) return false;
      const pagePath = [...group.members][0];
      const folderHasAnotherGroup = groupInfo.some(other => other !== group && other.folder === group.folder && other.members.size > 0);
      const hasIndependentNonGenericFolder = Boolean(group.folder && !GENERIC_FOLDER_NAMES.has(group.folder.toLowerCase()) && !folderHasAnotherGroup);
      if (hasIndependentNonGenericFolder || ENTRY_NAMES.has(baseName(pagePath).toLowerCase())) return false;
      const node = nodeMap.get(pagePath);
      return node?.kind === 'modal' || MODAL_RE.test(baseName(pagePath)) || MODAL_RE.test(titleFor(nodeMap, pagePath));
    });
    const absorptionSet = new Set(absorptions);
    for (const loose of absorptions) {
      const sameFolderTargets = groupInfo.filter(group => group !== loose && !absorptionSet.has(group) && group.members.size > 0 && group.folder && group.folder === loose.folder);
      const allTargets = groupInfo.filter(group => group !== loose && !absorptionSet.has(group) && group.members.size > 0);
      const target = (sameFolderTargets.length ? sameFolderTargets : allTargets)
        .sort((a, b) => Number(b.members.has(entryFile)) - Number(a.members.has(entryFile)) || b.members.size - a.members.size)[0];
      if (target) {
        for (const pagePath of loose.members) target.members.add(pagePath);
        loose.members.clear();
      }
    }
  }
  const activeGroups = groupInfo.filter(group => group.members.size > 0);
  const outgoing = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();
  for (const edge of flowEdges) {
    const outgoingTargets = outgoing.get(edge.from) || new Set<string>();
    outgoingTargets.add(edge.to);
    outgoing.set(edge.from, outgoingTargets);
    const incomingSources = incoming.get(edge.to) || new Set<string>();
    incomingSources.add(edge.from);
    incoming.set(edge.to, incomingSources);
  }
  const sortedGroups = activeGroups.map(group => {
    const members = [...group.members];
    const entryCandidates = members.filter(pagePath => ENTRY_NAMES.has(baseName(pagePath).toLowerCase()));
    const rootEntry = entryCandidates.find(pagePath => pageDepth(pagePath) === 0);
    let selected = rootEntry || entryCandidates.sort((a, b) => pageDepth(a) - pageDepth(b) || a.localeCompare(b))[0];
    if (!selected) {
      const starts = members.filter(pagePath => !(incoming.get(pagePath) || new Set()).size && (outgoing.get(pagePath) || new Set()).size);
      selected = (starts.length ? starts : members).sort((a, b) => {
        const score = (outgoing.get(b)?.size || 0) + (incoming.get(b)?.size || 0) - (outgoing.get(a)?.size || 0) - (incoming.get(a)?.size || 0);
        return score || pageDepth(a) - pageDepth(b) || a.localeCompare(b);
      })[0];
    }
    if (group.members.has(entryFile)) selected = entryFile;
    return { ...group, entryPath: selected, isPrimary: group.members.has(entryFile) };
  }).sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || b.members.size - a.members.size);
  if (sortedGroups.length > 0 && !sortedGroups.some(group => group.isPrimary)) sortedGroups[0].isPrimary = true;

  const usedNames = new Map<string, number>();
  const usedIds = new Set<string>();
  const result = sortedGroups.map(group => {
    const members = new Set(group.members);
    const folder = group.folder;
    let name = folder && !GENERIC_FOLDER_NAMES.has(folder.toLowerCase()) ? folder.replace(/[-_]+/g, ' ').trim() : '';
    const title = titleFor(nodeMap, group.entryPath).trim();
    if (!name && title && !/^(index|detail|home|page)$/i.test(title)) name = title;
    if (!name) name = baseName(group.entryPath).replace(/\.[^.]+$/, '');
    const nameKey = name;
    const count = (usedNames.get(nameKey) || 0) + 1; usedNames.set(nameKey, count);
    if (count > 1) name = `${name} ${count}`;
    const depthMap = new Map<string, number>([[group.entryPath, 0]]);
    const queue = [group.entryPath];
    while (queue.length) {
      const current = queue.shift()!;
      const next = [...(outgoing.get(current) || []), ...(incoming.get(current) || [])]
        .filter(pagePath => members.has(pagePath) && !depthMap.has(pagePath)).sort();
      next.forEach(pagePath => { depthMap.set(pagePath, depthMap.get(current)! + 1); queue.push(pagePath); });
    }
    const pagePaths = [...members].sort((a, b) => (depthMap.get(a) ?? 999) - (depthMap.get(b) ?? 999) || a.localeCompare(b));
    const pages = pagePaths.map(pagePath => ({ path: pagePath, title: titleFor(nodeMap, pagePath), isEntry: pagePath === group.entryPath, depth: depthMap.get(pagePath) ?? pageDepth(pagePath) }));
    const rawId = `req-${slugify(nameKey || group.entryPath)}`;
    let id = rawId; let suffix = 2;
    while (usedIds.has(id)) id = `${rawId}-${suffix++}`;
    usedIds.add(id);
    return { id, name, entryPath: group.entryPath, ...(folder && !GENERIC_FOLDER_NAMES.has(folder.toLowerCase()) ? { folderPrefix: folder } : {}), pagePaths, pages, pageCount: pagePaths.length,
      edgeCount: flowEdges.filter(edge => members.has(edge.from) && members.has(edge.to)).length, isPrimary: group.isPrimary };
  });
  return result.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || b.pageCount - a.pageCount || a.name.localeCompare(b.name, 'zh-CN') || a.entryPath.localeCompare(b.entryPath));
}

export function ensurePanorama(rawPanorama: unknown, entryFile: string): PanoramaGraphWithRequirements {
  let panorama: unknown = rawPanorama;
  if (typeof panorama === 'string') {
    panorama = unpackJson(panorama, {});
  }
  const source = panorama && typeof panorama === 'object' ? panorama as Record<string, unknown> : {};
  const nodes = (Array.isArray(source.nodes) ? source.nodes : []).filter((node): node is PanoramaNode => {
    if (!node || typeof node !== 'object') return false;
    const candidate = node as Record<string, unknown>;
    return typeof candidate.id === 'string' && typeof candidate.path === 'string' && typeof candidate.title === 'string' &&
      ['entry', 'page', 'modal', 'ai_edge'].includes(String(candidate.kind)) && Array.isArray(candidate.buttons) &&
      candidate.buttons.every(button => typeof button === 'string') && Array.isArray(candidate.inputs) &&
      candidate.inputs.every(input => typeof input === 'string') && typeof candidate.hasModal === 'boolean';
  });
  const edges = (Array.isArray(source.edges) ? source.edges : []).filter((edge): edge is PanoramaEdge => {
    if (!edge || typeof edge !== 'object') return false;
    const candidate = edge as Record<string, unknown>;
    return typeof candidate.from === 'string' && typeof candidate.to === 'string' &&
      ['flow', 'edge_case'].includes(String(candidate.kind)) &&
      (candidate.label === undefined || typeof candidate.label === 'string');
  });
  const validRequirements = Array.isArray(source.requirements) && source.requirements.length > 0 && source.requirements.every(requirement => {
    if (!requirement || typeof requirement !== 'object') return false;
    const candidate = requirement as Record<string, unknown>;
    if (typeof candidate.id !== 'string' || !candidate.id || typeof candidate.name !== 'string' || !candidate.name ||
      typeof candidate.entryPath !== 'string' || !candidate.entryPath || !Array.isArray(candidate.pagePaths) ||
      candidate.pagePaths.length === 0 || !candidate.pagePaths.every(pagePath => typeof pagePath === 'string' && pagePath.length > 0) ||
      !candidate.pagePaths.includes(candidate.entryPath) || !Array.isArray(candidate.pages) || candidate.pages.length === 0) return false;
    return candidate.pages.every(page => page && typeof page === 'object' && typeof (page as Record<string, unknown>).path === 'string' &&
      ((page as Record<string, unknown>).path as string).length > 0);
  });
  const requirements = validRequirements
    ? (source.requirements as PanoramaRequirement[]).map(requirement => ({
        ...requirement,
        pageCount: typeof requirement.pageCount === 'number' ? requirement.pageCount : requirement.pagePaths.length,
        edgeCount: typeof requirement.edgeCount === 'number' ? requirement.edgeCount : 0,
        isPrimary: typeof requirement.isPrimary === 'boolean' ? requirement.isPrimary : false
      }))
    : deriveRequirements({ nodes, edges }, entryFile);
  const cardOffsets = sanitizeCardOffsets(source.cardOffsets, new Set(nodes.map(node => node.id)), new Set(requirements.map(requirement => requirement.id)));
  const viewport = sanitizeViewport(source.viewport);
  return { nodes, edges, requirements, ...(cardOffsets ? { cardOffsets } : {}), ...(viewport ? {viewport} : {}) };
}

export function toRequirementBriefs(requirements: PanoramaRequirement[]): ProjectRequirementBrief[] {
  return requirements.map(requirement => ({ id: requirement.id, name: requirement.name, entryPath: requirement.entryPath, pageCount: requirement.pageCount }));
}
