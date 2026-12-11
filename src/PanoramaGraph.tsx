import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  PanoramaCardOffset,
  PanoramaCardOffsets,
  PanoramaEdge,
  PanoramaNode,
  PanoramaRequirement,
  PanoramaViewport,
  resolvePanoramaRequirements,
  ReviewPin
} from './api';
import { I18N, Lang } from './i18n';
import { Icon } from './Icons';

const NODE_W = 248;
const NODE_H = 142;
const REQ_H = 136;
const GAP_X = 96;
const GAP_Y = 34;
const PAD_X = 32;
const PAD_TOP = 26;
const BAND_GAP = 56;
const PAD_BOTTOM_BASE = 32;

const MIN_SCALE = 0.15;
const MAX_SCALE = 2.5;
const DRAG_THRESHOLD = 6;
const MAX_OFFSET = 2000;
const VIEWPORT_STORAGE_PREFIX = 'lingo_panorama_vp:';
const VIEWPORT_DEBOUNCE_MS = 280;
const WHEEL_SETTLE_MS = 160;

function sanitizeViewport(raw: unknown): PanoramaViewport | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { x?: unknown; y?: unknown; scale?: unknown };
  if (
    typeof obj.x !== 'number' ||
    typeof obj.y !== 'number' ||
    typeof obj.scale !== 'number' ||
    !Number.isFinite(obj.x) ||
    !Number.isFinite(obj.y) ||
    !Number.isFinite(obj.scale)
  ) {
    return null;
  }
  if (obj.scale < MIN_SCALE || obj.scale > MAX_SCALE) return null;
  return {
    x: Math.round(obj.x * 100) / 100,
    y: Math.round(obj.y * 100) / 100,
    scale: Math.round(obj.scale * 10000) / 10000
  };
}

function readCachedViewport(layoutKey: string): PanoramaViewport | null {
  if (!layoutKey || typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(`${VIEWPORT_STORAGE_PREFIX}${layoutKey}`);
    if (!raw) return null;
    return sanitizeViewport(JSON.parse(raw));
  } catch {
    return null;
  }
}

function writeCachedViewport(layoutKey: string, viewport: PanoramaViewport | null): void {
  if (!layoutKey || typeof window === 'undefined') return;
  try {
    const storageKey = `${VIEWPORT_STORAGE_PREFIX}${layoutKey}`;
    if (viewport === null) {
      window.localStorage.removeItem(storageKey);
    } else {
      const clean = sanitizeViewport(viewport);
      if (clean) {
        window.localStorage.setItem(storageKey, JSON.stringify(clean));
      }
    }
  } catch {
    // Ignore storage quota or privacy-mode restrictions
  }
}

function resolveSavedViewport(
  serverViewport: PanoramaViewport | null | undefined,
  layoutKey: string
): { viewport: PanoramaViewport | null; source: 'server' | 'reset' | 'cache' | 'none' } {
  if (serverViewport === null) {
    writeCachedViewport(layoutKey, null);
    return { viewport: null, source: 'reset' };
  }
  const fromServer = sanitizeViewport(serverViewport);
  if (fromServer) return { viewport: fromServer, source: 'server' };
  const cached = readCachedViewport(layoutKey);
  return cached ? { viewport: cached, source: 'cache' } : { viewport: null, source: 'none' };
}

type DragKey = `page:${string}` | `req:${string}`;

type CardOffset = PanoramaCardOffset;

interface FrozenEdgeRoute {
  key: string;
  pair: EdgePair;
  ownerReqId: string | null;
  forward: boolean;
  laneIndex: number;
  laneY: number;
}

const CARD_DRAG_EXCLUDE_SELECTOR =
  '.lg-flow-pin-btn, .lg-req-open, .lg-flow-hud-btn, .lg-flow-zoom-bar';

function clampOffset(x: number, y: number): CardOffset {
  return {
    x: Math.round(clamp(x, -MAX_OFFSET, MAX_OFFSET)),
    y: Math.round(clamp(y, -MAX_OFFSET, MAX_OFFSET))
  };
}

function sanitizeIncomingOffsets(
  raw: PanoramaCardOffsets | null | undefined,
  validPageIds: { has(id: string): boolean },
  validReqIds: { has(id: string): boolean }
): Record<DragKey, CardOffset> {
  const result = {} as Record<DragKey, CardOffset>;
  if (!raw || typeof raw !== 'object') return result;
  for (const [key, val] of Object.entries(raw)) {
    if (!val || typeof val !== 'object') continue;
    const rx = (val as { x?: unknown }).x;
    const ry = (val as { y?: unknown }).y;
    if (
      typeof rx !== 'number' ||
      typeof ry !== 'number' ||
      !Number.isFinite(rx) ||
      !Number.isFinite(ry)
    ) {
      continue;
    }
    if (key.startsWith('page:')) {
      if (!validPageIds.has(key.slice(5))) continue;
    } else if (key.startsWith('req:')) {
      if (!validReqIds.has(key.slice(4))) continue;
    } else {
      continue;
    }
    const clamped = clampOffset(rx, ry);
    if (clamped.x === 0 && clamped.y === 0) continue;
    result[key as DragKey] = clamped;
  }
  return result;
}

function areOffsetsEqual(
  a: Record<string, CardOffset>,
  b: Record<string, CardOffset>
): boolean {
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (const key of aKeys) {
    const av = a[key];
    const bv = b[key];
    if (!bv || av.x !== bv.x || av.y !== bv.y) return false;
  }
  return true;
}

function snapshotCleanOffsets(raw: Record<string, CardOffset>): PanoramaCardOffsets {
  const out: PanoramaCardOffsets = {};
  for (const [key, off] of Object.entries(raw)) {
    if (!off) continue;
    const clamped = clampOffset(off.x, off.y);
    if (clamped.x === 0 && clamped.y === 0) continue;
    out[key] = clamped;
  }
  return out;
}

function computeViewBounds(
  currentLayout: {
    width: number;
    height: number;
    bands: BandLayout[];
    positions: Map<string, Positioned>;
  },
  offsets: Record<DragKey, CardOffset>
) {
  let minX = 0;
  let minY = 0;
  let maxX = currentLayout.width;
  let maxY = currentLayout.height;

  for (const band of currentLayout.bands) {
    const off = offsets[`req:${band.requirement.id}`] as CardOffset | undefined;
    if (!off || (off.x === 0 && off.y === 0)) continue;
    const x = band.reqX + off.x;
    const y = band.reqY + off.y;
    minX = Math.min(minX, x - PAD_X);
    minY = Math.min(minY, y - PAD_TOP);
    maxX = Math.max(maxX, x + NODE_W + PAD_X);
    maxY = Math.max(maxY, y + REQ_H + PAD_BOTTOM_BASE);
  }

  for (const [nodeId, pos] of currentLayout.positions) {
    const off = offsets[`page:${nodeId}`] as CardOffset | undefined;
    if (!off || (off.x === 0 && off.y === 0)) continue;
    const x = pos.x + off.x;
    const y = pos.y + off.y;
    minX = Math.min(minX, x - PAD_X);
    minY = Math.min(minY, y - PAD_TOP);
    maxX = Math.max(maxX, x + NODE_W + PAD_X);
    maxY = Math.max(maxY, y + NODE_H + PAD_BOTTOM_BASE);
  }

  return {
    minX,
    minY,
    maxX,
    maxY,
    width: Math.max(1, maxX - minX),
    height: Math.max(1, maxY - minY)
  };
}

function isInsideScrollableDescendant(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node: Element | null =
    target instanceof Element
      ? target
      : target instanceof Node
        ? target.parentElement
        : null;
  while (node && node !== boundary) {
    const overflowY = window.getComputedStyle(node).overflowY;
    if (
      (overflowY === 'auto' || overflowY === 'scroll') &&
      node.scrollHeight > node.clientHeight + 1
    ) {
      return true;
    }
    node = node.parentElement;
  }
  return false;
}

interface PanoramaGraphProps {
  projectKey?: string;
  layoutKey?: string;
  nodes: PanoramaNode[];
  edges: PanoramaEdge[];
  entryFile: string;
  pins: ReviewPin[];
  lang: Lang;
  requirements?: PanoramaRequirement[];
  selectedRequirementId?: string | null;
  focusRequest?: { projectKey: string; requirementId: string; seq: number } | null;
  initialCardOffsets?: PanoramaCardOffsets;
  initialViewport?: PanoramaViewport | null;
  onSaveCardOffsets?: (offsets: PanoramaCardOffsets) => void;
  onSaveViewport?: (viewport: PanoramaViewport | null) => void;
  onConsumeFocusRequest?: (seq: number) => void;
  registerFlushViewport?: (fn: (() => void) | null) => void;
  onSelectRequirement?: (id: string | null) => void;
  onOpenPage: (path: string) => void;
  onOpenPagePins?: (path: string) => void;
}

interface Positioned {
  node: PanoramaNode;
  x: number;
  y: number;
  requirementId: string | null;
  isReqEntry: boolean;
}

interface EdgePair {
  from: string;
  to: string;
  labels: string[];
  kind: 'flow' | 'edge_case';
}

interface BandLayout {
  requirement: PanoramaRequirement;
  index: number;
  reqX: number;
  reqY: number;
  entryNodeId: string | null;
  nodeIds: Set<string>;
  pagePaths: Set<string>;
  bandTopY: number;
  bandContentH: number;
  bandBottomY: number;
  minX: number;
  maxX: number;
  flowEdgeCount: number;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function FolderBadgeIcon() {
  return (
    <svg
      className="lg-icon"
      width={12}
      height={12}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M3 7a2 2 0 0 1 2-2h4.2l2 2.4H19a2 2 0 0 1 2 2v7.6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
    </svg>
  );
}

export function PanoramaGraph({
  projectKey,
  layoutKey,
  nodes,
  edges,
  entryFile,
  pins,
  lang,
  requirements,
  selectedRequirementId,
  focusRequest,
  initialCardOffsets,
  initialViewport,
  onSaveCardOffsets,
  onSaveViewport,
  onConsumeFocusRequest,
  registerFlushViewport,
  onSelectRequirement,
  onOpenPage,
  onOpenPagePins
}: PanoramaGraphProps) {
  const t = I18N[lang];
  const effectiveLayoutKey = layoutKey || projectKey || '';
  const initialResolved = useMemo(
    () => resolveSavedViewport(initialViewport, effectiveLayoutKey),
    // Only used for zero-flicker initial mount state; subsequent project/version changes are handled in effects
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const initialRestoredViewport = initialResolved.viewport;

  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
  const [hoveredReqId, setHoveredReqId] = useState<string | null>(null);
  const [internalSelectedReqId, setInternalSelectedReqId] = useState<string | null>(null);
  const [scale, setScale] = useState(() => initialRestoredViewport?.scale ?? 1);
  const [pan, setPan] = useState(() =>
    initialRestoredViewport ? { x: initialRestoredViewport.x, y: initialRestoredViewport.y } : { x: 0, y: 0 }
  );
  const [hasSavedViewport, setHasSavedViewport] = useState(() => Boolean(initialRestoredViewport));
  const [isDragging, setIsDragging] = useState(false);
  const [isAnimating, setIsAnimating] = useState(false);
  const [draggingKey, setDraggingKey] = useState<DragKey | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const hudRef = useRef<HTMLDivElement | null>(null);
  const zoomLabelRef = useRef<HTMLSpanElement | null>(null);
  const zoomOutBtnRef = useRef<HTMLButtonElement | null>(null);
  const zoomInBtnRef = useRef<HTMLButtonElement | null>(null);
  const transformRafRef = useRef<number | null>(null);
  const wheelSettleTimerRef = useRef<number | null>(null);
  const gestureActiveRef = useRef(false);
  const transformRef = useRef(
    initialRestoredViewport
      ? { scale: initialRestoredViewport.scale, x: initialRestoredViewport.x, y: initialRestoredViewport.y }
      : { scale: 1, x: 0, y: 0 }
  );
  const effectiveLayoutKeyRef = useRef<string>(effectiveLayoutKey);
  effectiveLayoutKeyRef.current = effectiveLayoutKey;
  const initialCardOffsetsRef = useRef<PanoramaCardOffsets | undefined>(initialCardOffsets);
  initialCardOffsetsRef.current = initialCardOffsets;
  const lastInitialCardOffsetsRef = useRef<PanoramaCardOffsets | undefined>(initialCardOffsets);
  const initialViewportRef = useRef<PanoramaViewport | null | undefined>(initialViewport);
  initialViewportRef.current = initialViewport;
  const lastInitialViewportRef = useRef<PanoramaViewport | null | undefined>(initialViewport);
  const onSaveCardOffsetsRef = useRef<((offsets: PanoramaCardOffsets) => void) | undefined>(
    onSaveCardOffsets
  );
  onSaveCardOffsetsRef.current = onSaveCardOffsets;
  const onSaveViewportRef = useRef<((viewport: PanoramaViewport | null) => void) | undefined>(
    onSaveViewport
  );
  onSaveViewportRef.current = onSaveViewport;
  const onConsumeFocusRequestRef = useRef<((seq: number) => void) | undefined>(
    onConsumeFocusRequest
  );
  onConsumeFocusRequestRef.current = onConsumeFocusRequest;
  const viewportSaveTimerRef = useRef<number | null>(null);
  const pendingViewportSaveRef = useRef<{
    layoutKey: string;
    viewport: PanoramaViewport | null;
    saveFn: ((viewport: PanoramaViewport | null) => void) | undefined;
  } | null>(null);
  const touchDragRef = useRef<boolean>(false);
  // Tracks whether the user has actively gestured in this mount (distinct from cache/server hydration)
  const userGesturedRef = useRef(false);
  const userInteractedRef = useRef(Boolean(initialRestoredViewport));
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef<number | null>(null);
  const animTimerRef = useRef<number | null>(null);
  const fitRafRef = useRef<number | null>(null);
  const lastProjectKeyRef = useRef<string | undefined>(projectKey);
  const lastLayoutKeyRef = useRef<string>(effectiveLayoutKey);
  const lastGraphKeyRef = useRef<string>('');
  const lastFocusSeqRef = useRef<number>(-1);

  const pointerDragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
    moved: boolean;
  } | null>(null);

  const cardDragRef = useRef<{
    key: DragKey;
    pointerId: number;
    startX: number;
    startY: number;
    startOffset: CardOffset;
    moved: boolean;
    pendingOffset: CardOffset | null;
    rafId: number | null;
    targetEl: HTMLElement | null;
  } | null>(null);

  const cancelTouchGestureRef = useRef<((restoreOffset: boolean) => boolean) | null>(null);

  const effectiveSelectedReqId =
    selectedRequirementId !== undefined ? selectedRequirementId : internalSelectedReqId;
  const effectiveSelectedReqIdRef = useRef<string | null>(effectiveSelectedReqId);
  effectiveSelectedReqIdRef.current = effectiveSelectedReqId;

  const setSelectedReq = useCallback(
    (nextId: string | null) => {
      setInternalSelectedReqId(nextId);
      onSelectRequirement?.(nextId);
    },
    [onSelectRequirement]
  );

  const layout = useMemo(() => {
    const realNodes = (Array.isArray(nodes) ? nodes : []).filter(
      (node): node is PanoramaNode =>
        Boolean(node) &&
        typeof node === 'object' &&
        typeof node.id === 'string' &&
        node.id.trim().length > 0 &&
        typeof node.path === 'string' &&
        node.path.trim().length > 0 &&
        !node.id.startsWith('__') &&
        node.kind !== 'ai_edge'
    );
    const byId = new Map(realNodes.map(node => [node.id, node]));
    const byPath = new Map(realNodes.map(node => [node.path, node]));

    const pairMap = new Map<string, EdgePair>();
    for (const edge of Array.isArray(edges) ? edges : []) {
      if (
        !edge ||
        typeof edge !== 'object' ||
        typeof edge.from !== 'string' ||
        typeof edge.to !== 'string'
      ) {
        continue;
      }
      if (!byId.has(edge.from) || !byId.has(edge.to) || edge.from === edge.to) continue;
      const key = `${edge.from}\u0000${edge.to}`;
      const existing = pairMap.get(key);
      if (existing) {
        if (typeof edge.label === 'string' && edge.label) existing.labels.push(edge.label);
      } else {
        pairMap.set(key, {
          from: edge.from,
          to: edge.to,
          labels: typeof edge.label === 'string' && edge.label ? [edge.label] : [],
          kind: edge.kind
        });
      }
    }
    const allPairs = [...pairMap.values()];

    const effectiveRequirements = resolvePanoramaRequirements(
      realNodes,
      edges,
      entryFile,
      requirements
    );

    const positions = new Map<string, Positioned>();
    const bands: BandLayout[] = [];
    const bandById = new Map<string, BandLayout>();
    const separatorYs: number[] = [];
    const assignedNodeIds = new Set<string>();

    let cursorY = PAD_TOP;
    let maxRightX = PAD_X + NODE_W;

    for (let reqIdx = 0; reqIdx < effectiveRequirements.length; reqIdx++) {
      const req = effectiveRequirements[reqIdx];
      const bandNodes: PanoramaNode[] = [];
      const seenPaths = new Set<string>();

      const rawPaths =
        req.pagePaths.length > 0 ? req.pagePaths : req.pages.map(page => page.path);
      for (const p of rawPaths) {
        if (!p || seenPaths.has(p)) continue;
        const matched = byPath.get(p) || byId.get(p);
        if (!matched || assignedNodeIds.has(matched.id)) continue;
        seenPaths.add(matched.path);
        assignedNodeIds.add(matched.id);
        bandNodes.push(matched);
      }

      const entryCandidate = byPath.get(req.entryPath) || byId.get(req.entryPath);
      if (entryCandidate && !assignedNodeIds.has(entryCandidate.id)) {
        assignedNodeIds.add(entryCandidate.id);
        bandNodes.unshift(entryCandidate);
      }

      if (bandNodes.length === 0) continue;

      const bandNodeIds = new Set(bandNodes.map(node => node.id));
      const reqEntryNode =
        bandNodes.find(node => node.path === req.entryPath) ||
        bandNodes.find(node => node.kind === 'entry') ||
        bandNodes[0];

      // Build intra-band flow adjacency for BFS column assignment (Column 1..K)
      const bandAdjacency = new Map<string, string[]>();
      let bandFlowEdgeCount = 0;
      for (const pair of allPairs) {
        if (pair.kind !== 'flow') continue;
        if (!bandNodeIds.has(pair.from) || !bandNodeIds.has(pair.to)) continue;
        bandFlowEdgeCount += 1;
        const list = bandAdjacency.get(pair.from) || [];
        list.push(pair.to);
        bandAdjacency.set(pair.from, list);
      }

      const levelOf = new Map<string, number>();
      if (reqEntryNode) {
        levelOf.set(reqEntryNode.id, 1);
        const queue = [reqEntryNode.id];
        while (queue.length > 0) {
          const current = queue.shift() as string;
          const currentLevel = levelOf.get(current) || 1;
          for (const next of bandAdjacency.get(current) || []) {
            if (levelOf.has(next)) continue;
            levelOf.set(next, currentLevel + 1);
            queue.push(next);
          }
        }
      }

      const maxReachedCol = Math.max(1, ...levelOf.values());
      const unreachedInBand: PanoramaNode[] = [];
      const columnsMap = new Map<number, PanoramaNode[]>();

      for (const node of bandNodes) {
        const level = levelOf.get(node.id);
        if (level === undefined) {
          unreachedInBand.push(node);
        } else {
          const bucket = columnsMap.get(level) || [];
          bucket.push(node);
          columnsMap.set(level, bucket);
        }
      }

      // Pages within this requirement not reached from entry sit in the swimlane's last column
      if (unreachedInBand.length > 0) {
        const lastCol = maxReachedCol + 1;
        columnsMap.set(lastCol, unreachedInBand);
      }

      const colNumbers = [...columnsMap.keys()].sort((a, b) => a - b);
      const maxColCount = Math.max(
        1,
        ...colNumbers.map(col => columnsMap.get(col)?.length || 0)
      );
      const bandContentH = Math.max(
        REQ_H,
        maxColCount * NODE_H + Math.max(0, maxColCount - 1) * GAP_Y
      );

      const bandTopY = cursorY;
      let bandMaxX = PAD_X + NODE_W;

      for (const col of colNumbers) {
        const colNodes = columnsMap.get(col) || [];
        const colHeight = colNodes.length * NODE_H + Math.max(0, colNodes.length - 1) * GAP_Y;
        const colOffsetY = Math.round((bandContentH - colHeight) / 2);
        const x = PAD_X + col * (NODE_W + GAP_X);
        bandMaxX = Math.max(bandMaxX, x + NODE_W);
        colNodes.forEach((node, index) => {
          const y = bandTopY + colOffsetY + index * (NODE_H + GAP_Y);
          positions.set(node.id, {
            node,
            x,
            y,
            requirementId: req.id,
            isReqEntry: Boolean(reqEntryNode && node.id === reqEntryNode.id)
          });
        });
      }

      // Count back-edges strictly within this swimlane to reserve local bottom lane height
      let bandBackEdges = 0;
      for (const pair of allPairs) {
        if (!bandNodeIds.has(pair.from) || !bandNodeIds.has(pair.to)) continue;
        const src = positions.get(pair.from);
        const dst = positions.get(pair.to);
        if (src && dst && dst.x <= src.x) {
          bandBackEdges += 1;
        }
      }
      const bandBackLaneH = bandBackEdges > 0 ? 28 + bandBackEdges * 22 : 0;
      const bandBottomY = bandTopY + bandContentH + bandBackLaneH;

      const reqX = PAD_X;
      const reqY = bandTopY + Math.round((bandContentH - REQ_H) / 2);

      const band: BandLayout = {
        requirement: req,
        index: bands.length,
        reqX,
        reqY,
        entryNodeId: reqEntryNode?.id || null,
        nodeIds: bandNodeIds,
        pagePaths: new Set(bandNodes.map(node => node.path)),
        bandTopY,
        bandContentH,
        bandBottomY,
        minX: PAD_X,
        maxX: bandMaxX,
        flowEdgeCount: bandFlowEdgeCount
      };

      if (bands.length > 0) {
        separatorYs.push(bandTopY - Math.round(BAND_GAP / 2));
      }
      bands.push(band);
      bandById.set(req.id, band);
      maxRightX = Math.max(maxRightX, bandMaxX);
      cursorY = bandBottomY + BAND_GAP;
    }

    // Defensive orphan branch: only populated if dirty data left a node outside every requirement
    const orphans: PanoramaNode[] = [];
    for (const node of realNodes) {
      if (!assignedNodeIds.has(node.id)) {
        orphans.push(node);
      }
    }

    const lastBandBottom =
      bands.length > 0 ? bands[bands.length - 1].bandBottomY : PAD_TOP + REQ_H;
    const orphanY = lastBandBottom + (orphans.length > 0 ? BAND_GAP : 0);
    orphans.forEach((node, index) => {
      const x = PAD_X + index * (NODE_W + GAP_X);
      maxRightX = Math.max(maxRightX, x + NODE_W);
      positions.set(node.id, {
        node,
        x,
        y: orphanY,
        requirementId: null,
        isReqEntry: false
      });
    });

    // Strictly keep intra-swimlane (or intra-orphan) edges so cross-band dirty edges never cut across swimlanes
    const pairs = allPairs.filter(pair => {
      const src = positions.get(pair.from);
      const dst = positions.get(pair.to);
      if (!src || !dst) return false;
      return src.requirementId === dst.requirementId;
    });
    const flowEdgeCount = pairs.filter(pair => pair.kind === 'flow').length;

    let orphanBackEdges = 0;
    for (const pair of pairs) {
      const src = positions.get(pair.from);
      const dst = positions.get(pair.to);
      if (
        src &&
        dst &&
        src.requirementId === null &&
        dst.requirementId === null &&
        dst.x <= src.x
      ) {
        orphanBackEdges += 1;
      }
    }
    const orphanBackLaneH = orphanBackEdges > 0 ? 28 + orphanBackEdges * 22 : 0;

    const width = Math.max(PAD_X * 2 + NODE_W, maxRightX + PAD_X);
    const height =
      (orphans.length > 0 ? orphanY + NODE_H + orphanBackLaneH : lastBandBottom) +
      PAD_BOTTOM_BASE;

    return {
      positions,
      bands,
      bandById,
      separatorYs,
      pairs,
      orphans,
      width,
      height,
      lastBandBottom,
      orphanY,
      nodeCount: realNodes.length,
      flowEdgeCount
    };
  }, [nodes, edges, entryFile, requirements]);

  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const [cardOffsets, setCardOffsets] = useState<Record<DragKey, CardOffset>>(() =>
    sanitizeIncomingOffsets(initialCardOffsets, layout.positions, layout.bandById)
  );
  const cardOffsetsRef = useRef<Record<DragKey, CardOffset>>(cardOffsets);
  cardOffsetsRef.current = cardOffsets;

  // Freeze per-edge routing (forward vs back-edge, laneIndex, laneY) strictly from base layout.
  // Never depends on cardOffsets so dragging any card never shifts unrelated edges or back-edge lanes.
  const edgeRoutes = useMemo<FrozenEdgeRoute[]>(() => {
    const bandBackLaneCounter = new Map<string, number>();
    let orphanBackLane = 0;
    const routes: FrozenEdgeRoute[] = [];

    for (const pair of layout.pairs) {
      const source = layout.positions.get(pair.from);
      const target = layout.positions.get(pair.to);
      if (!source || !target) continue;
      if (source.requirementId !== target.requirementId) continue;

      const ownerReqId = source.requirementId;
      const forward = target.x > source.x;
      let laneIndex = 0;
      let laneY = 0;

      if (!forward) {
        const srcBand = ownerReqId ? layout.bandById.get(ownerReqId) : undefined;
        if (srcBand) {
          const key = srcBand.requirement.id;
          laneIndex = (bandBackLaneCounter.get(key) || 0) + 1;
          bandBackLaneCounter.set(key, laneIndex);
          laneY = srcBand.bandTopY + srcBand.bandContentH + 18 + (laneIndex - 1) * 22;
        } else {
          orphanBackLane += 1;
          laneIndex = orphanBackLane;
          laneY = layout.orphanY + NODE_H + 18 + (laneIndex - 1) * 22;
        }
      }

      routes.push({
        key: `${pair.from}\u0000${pair.to}`,
        pair,
        ownerReqId,
        forward,
        laneIndex,
        laneY
      });
    }

    return routes;
  }, [layout]);

  // Dynamic viewport bounds merging base layout with dragged card offsets
  const viewBounds = useMemo(
    () => computeViewBounds(layout, cardOffsets),
    [layout, cardOffsets]
  );

  const viewBoundsRef = useRef(viewBounds);
  viewBoundsRef.current = viewBounds;

  const hasCardOffsets = useMemo(
    () => Object.values(cardOffsets).some(off => off.x !== 0 || off.y !== 0),
    [cardOffsets]
  );

  const setCardOffsetImmediate = useCallback((key: DragKey, next: CardOffset) => {
    const prev = cardOffsetsRef.current;
    const cur = prev[key] as CardOffset | undefined;
    if (next.x === 0 && next.y === 0) {
      if (!cur) return;
      const updated = { ...prev };
      delete updated[key];
      cardOffsetsRef.current = updated;
      setCardOffsets(updated);
      return;
    }
    if (cur && cur.x === next.x && cur.y === next.y) return;
    const updated = { ...prev, [key]: next } as Record<DragKey, CardOffset>;
    cardOffsetsRef.current = updated;
    setCardOffsets(updated);
  }, []);

  const clearSuppressClickImmediate = useCallback(() => {
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current);
      suppressTimerRef.current = null;
    }
    suppressClickRef.current = false;
  }, []);

  const scheduleClearSuppressClick = useCallback(() => {
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current);
    }
    suppressTimerRef.current = window.setTimeout(() => {
      suppressClickRef.current = false;
      suppressTimerRef.current = null;
    }, 140);
  }, []);

  const cancelActiveCardDrag = useCallback(
    (restoreOffset: boolean) => {
      const drag = cardDragRef.current;
      if (drag) {
        if (drag.rafId !== null) {
          window.cancelAnimationFrame(drag.rafId);
          drag.rafId = null;
        }
        drag.pendingOffset = null;
        if (restoreOffset && drag.moved) {
          setCardOffsetImmediate(drag.key, drag.startOffset);
        }
        if (drag.targetEl) {
          try {
            if (drag.targetEl.hasPointerCapture(drag.pointerId)) {
              drag.targetEl.releasePointerCapture(drag.pointerId);
            }
          } catch {
            // Ignore
          }
        }
        cardDragRef.current = null;
      }

      if (pointerDragRef.current) {
        const hadMoved = pointerDragRef.current.moved;
        pointerDragRef.current = null;
        if (hadMoved) {
          if (transformRafRef.current !== null) {
            window.cancelAnimationFrame(transformRafRef.current);
            transformRafRef.current = null;
          }
          gestureActiveRef.current = false;
          const cur = transformRef.current;
          setScale(prev => (Math.abs(prev - cur.scale) < 1e-6 ? prev : cur.scale));
          setPan(prev =>
            Math.abs(prev.x - cur.x) < 0.01 && Math.abs(prev.y - cur.y) < 0.01
              ? prev
              : { x: cur.x, y: cur.y }
          );
        }
        setIsDragging(false);
      }

      cancelTouchGestureRef.current?.(restoreOffset);
      clearSuppressClickImmediate();
      setDraggingKey(null);
    },
    [clearSuppressClickImmediate, setCardOffsetImmediate]
  );

  const hydrateCardOffsets = useCallback(
    (rawOffsets: PanoramaCardOffsets | null | undefined) => {
      cancelActiveCardDrag(false);
      const currentLayout = layoutRef.current;
      const nextOffsets = sanitizeIncomingOffsets(
        rawOffsets,
        currentLayout.positions,
        currentLayout.bandById
      );
      cardOffsetsRef.current = nextOffsets;
      viewBoundsRef.current = computeViewBounds(currentLayout, nextOffsets);
      setCardOffsets(prev => (areOffsetsEqual(prev, nextOffsets) ? prev : nextOffsets));
    },
    [cancelActiveCardDrag]
  );

  const resetCardOffsets = useCallback(() => {
    hydrateCardOffsets(undefined);
  }, [hydrateCardOffsets]);

  const triggerAnimate = useCallback((animate: boolean) => {
    if (animTimerRef.current !== null) {
      window.clearTimeout(animTimerRef.current);
      animTimerRef.current = null;
    }
    if (!animate) {
      stageRef.current?.classList.remove('is-animating');
      setIsAnimating(false);
      return;
    }
    stageRef.current?.classList.add('is-animating');
    setIsAnimating(true);
    animTimerRef.current = window.setTimeout(() => {
      stageRef.current?.classList.remove('is-animating');
      setIsAnimating(false);
      animTimerRef.current = null;
    }, 360);
  }, []);

  const clearPendingViewportSave = useCallback(() => {
    if (wheelSettleTimerRef.current !== null) {
      window.clearTimeout(wheelSettleTimerRef.current);
      wheelSettleTimerRef.current = null;
    }
    if (viewportSaveTimerRef.current !== null) {
      window.clearTimeout(viewportSaveTimerRef.current);
      viewportSaveTimerRef.current = null;
    }
    pendingViewportSaveRef.current = null;
  }, []);

  const commitViewportSave = useCallback(
    (viewport: PanoramaViewport | null) => {
      clearPendingViewportSave();
      const key = effectiveLayoutKeyRef.current;
      const sanitized = viewport === null ? null : sanitizeViewport(viewport);
      if (viewport !== null && !sanitized) return;
      writeCachedViewport(key, sanitized);
      setHasSavedViewport(sanitized !== null);
      if (sanitized !== null) {
        userGesturedRef.current = true;
        userInteractedRef.current = true;
      } else {
        userGesturedRef.current = false;
      }
      onSaveViewportRef.current?.(sanitized);
    },
    [clearPendingViewportSave]
  );

  const flushPendingViewportSave = useCallback(() => {
    let hadPendingWheel = false;
    if (wheelSettleTimerRef.current !== null) {
      window.clearTimeout(wheelSettleTimerRef.current);
      wheelSettleTimerRef.current = null;
      hadPendingWheel = true;
    }
    if (viewportSaveTimerRef.current !== null) {
      window.clearTimeout(viewportSaveTimerRef.current);
      viewportSaveTimerRef.current = null;
    }
    const pending = pendingViewportSaveRef.current;
    pendingViewportSaveRef.current = null;
    const activeLayoutKey = effectiveLayoutKeyRef.current;
    // If a newer wheel or pointer gesture is active for the current layout, prefer its live transform
    // over an older queued debounce snapshot so a stale save can never overwrite a newer gesture.
    if (hadPendingWheel || gestureActiveRef.current) {
      const liveCur = sanitizeViewport(transformRef.current);
      if (pending && pending.layoutKey !== activeLayoutKey) {
        writeCachedViewport(pending.layoutKey, pending.viewport);
        pending.saveFn?.(pending.viewport);
      }
      if (liveCur) {
        writeCachedViewport(activeLayoutKey, liveCur);
        onSaveViewportRef.current?.(liveCur);
      }
      return;
    }
    if (pending) {
      writeCachedViewport(pending.layoutKey, pending.viewport);
      pending.saveFn?.(pending.viewport);
    }
  }, []);

  const scheduleViewportSave = useCallback(
    (viewport: PanoramaViewport) => {
      const clean = sanitizeViewport(viewport);
      if (!clean) return;
      const key = effectiveLayoutKeyRef.current;
      writeCachedViewport(key, clean);
      setHasSavedViewport(true);
      userGesturedRef.current = true;
      pendingViewportSaveRef.current = {
        layoutKey: key,
        viewport: clean,
        saveFn: onSaveViewportRef.current
      };
      if (viewportSaveTimerRef.current !== null) {
        window.clearTimeout(viewportSaveTimerRef.current);
      }
      viewportSaveTimerRef.current = window.setTimeout(() => {
        flushPendingViewportSave();
      }, VIEWPORT_DEBOUNCE_MS);
    },
    [flushPendingViewportSave]
  );

  const cancelTransformRaf = useCallback(() => {
    if (transformRafRef.current !== null) {
      window.cancelAnimationFrame(transformRafRef.current);
      transformRafRef.current = null;
    }
  }, []);

  const cancelWheelSettle = useCallback(() => {
    if (wheelSettleTimerRef.current !== null) {
      window.clearTimeout(wheelSettleTimerRef.current);
      wheelSettleTimerRef.current = null;
    }
  }, []);

  const writeTransformToDom = useCallback((sc: number, x: number, y: number) => {
    const stageEl = stageRef.current;
    if (stageEl) {
      stageEl.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${sc})`;
      const lowZoom = sc < 0.48;
      stageEl.classList.toggle('is-low-zoom', lowZoom);
      viewportRef.current?.classList.toggle('is-low-zoom', lowZoom);
    }
    if (zoomLabelRef.current) {
      zoomLabelRef.current.textContent = `${Math.round(sc * 100)}%`;
    }
    if (zoomOutBtnRef.current) {
      zoomOutBtnRef.current.disabled = sc <= MIN_SCALE + 0.001;
    }
    if (zoomInBtnRef.current) {
      zoomInBtnRef.current.disabled = sc >= MAX_SCALE - 0.001;
    }
  }, []);

  const scheduleTransformDomWrite = useCallback(
    (nextScale: number, nextX: number, nextY: number) => {
      const clampedScale = clamp(nextScale, MIN_SCALE, MAX_SCALE);
      transformRef.current = { scale: clampedScale, x: nextX, y: nextY };
      gestureActiveRef.current = true;
      if (transformRafRef.current === null) {
        transformRafRef.current = window.requestAnimationFrame(() => {
          transformRafRef.current = null;
          const cur = transformRef.current;
          writeTransformToDom(cur.scale, cur.x, cur.y);
        });
      }
    },
    [writeTransformToDom]
  );

  const commitTransformState = useCallback(() => {
    cancelTransformRaf();
    gestureActiveRef.current = false;
    const { scale: curScale, x: curX, y: curY } = transformRef.current;
    writeTransformToDom(curScale, curX, curY);
    setScale(prev => (Math.abs(prev - curScale) < 1e-6 ? prev : curScale));
    setPan(prev =>
      Math.abs(prev.x - curX) < 0.01 && Math.abs(prev.y - curY) < 0.01
        ? prev
        : { x: curX, y: curY }
    );
  }, [cancelTransformRaf, writeTransformToDom]);

  useEffect(() => {
    registerFlushViewport?.(flushPendingViewportSave);
    return () => {
      registerFlushViewport?.(null);
      flushPendingViewportSave();
      cancelTransformRaf();
      cancelWheelSettle();
      cancelActiveCardDrag(false);
      if (animTimerRef.current !== null) {
        window.clearTimeout(animTimerRef.current);
      }
      if (fitRafRef.current !== null) {
        window.cancelAnimationFrame(fitRafRef.current);
      }
    };
  }, [
    cancelActiveCardDrag,
    cancelTransformRaf,
    cancelWheelSettle,
    flushPendingViewportSave,
    registerFlushViewport
  ]);

  // Escape rolls back an active mouse/pen/touch card drag to its starting offset
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      cancelActiveCardDrag(true);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [cancelActiveCardDrag]);

  const cancelScheduledFit = useCallback(() => {
    if (fitRafRef.current !== null) {
      window.cancelAnimationFrame(fitRafRef.current);
      fitRafRef.current = null;
    }
  }, []);

  const scheduleFit = useCallback((fn: () => void) => {
    if (fitRafRef.current !== null) {
      window.cancelAnimationFrame(fitRafRef.current);
    }
    fitRafRef.current = window.requestAnimationFrame(() => {
      fitRafRef.current = null;
      fn();
    });
  }, []);

  const applyTransform = useCallback(
    (nextScale: number, nextX: number, nextY: number, animate = false) => {
      cancelTransformRaf();
      cancelWheelSettle();
      gestureActiveRef.current = false;
      triggerAnimate(animate);
      const clampedScale = clamp(nextScale, MIN_SCALE, MAX_SCALE);
      transformRef.current = { scale: clampedScale, x: nextX, y: nextY };
      writeTransformToDom(clampedScale, nextX, nextY);
      setScale(clampedScale);
      setPan({ x: nextX, y: nextY });
    },
    [cancelTransformRaf, cancelWheelSettle, triggerAnimate, writeTransformToDom]
  );

  const clampPan = useCallback((px: number, py: number, sc: number, vw: number, vh: number) => {
    const { minX: bMinX, minY: bMinY, maxX: bMaxX, maxY: bMaxY, width: bw, height: bh } =
      viewBoundsRef.current;
    const margin = Math.min(72, Math.floor(Math.min(vw, vh) * 0.25));
    const minPanX = margin - bMaxX * sc;
    const maxPanX = vw - margin - bMinX * sc;
    const minPanY = margin - bMaxY * sc;
    const maxPanY = vh - margin - bMinY * sc;

    const x =
      minPanX <= maxPanX
        ? clamp(px, minPanX, maxPanX)
        : Math.round((vw - bw * sc) / 2 - bMinX * sc);
    const y =
      minPanY <= maxPanY
        ? clamp(py, minPanY, maxPanY)
        : Math.round((vh - bh * sc) / 2 - bMinY * sc);
    return { x, y };
  }, []);

  const fitToView = useCallback(
    (resetInteraction = false, animate = false): boolean => {
      const el = viewportRef.current;
      if (!el) return false;
      const vw = el.clientWidth;
      const vh = el.clientHeight;
      if (vw <= 0 || vh <= 0) return false;

      const { minX: bMinX, minY: bMinY, width: bw, height: bh } = viewBoundsRef.current;
      const isCompact = vw < 640;
      const pad = isCompact ? 14 : 24;
      const bottomPad = Math.max(56, (hudRef.current?.offsetHeight ?? 40) + 24);
      const usableW = Math.max(120, vw - pad * 2);
      const usableH = Math.max(120, vh - pad - bottomPad);

      const fitX = usableW / Math.max(bw, 1);
      const fitY = usableH / Math.max(bh, 1);
      const rawFit = Math.min(1, fitX, fitY);
      const nextScale = rawFit >= 1 ? 1 : clamp(rawFit, MIN_SCALE, 1);

      const scaledW = bw * nextScale;
      const scaledH = bh * nextScale;
      const nextX =
        (scaledW <= vw ? Math.round((vw - scaledW) / 2) : pad) - Math.round(bMinX * nextScale);
      const nextY =
        (scaledH <= vh - bottomPad - pad
          ? Math.round(pad + (vh - bottomPad - pad - scaledH) / 2)
          : pad) - Math.round(bMinY * nextScale);

      if (resetInteraction) {
        userInteractedRef.current = false;
      }
      applyTransform(nextScale, nextX, nextY, animate);
      return true;
    },
    [applyTransform]
  );

  const fitBand = useCallback(
    (requirementId: string, animate = true) => {
      const el = viewportRef.current;
      if (!el) return;
      const vw = el.clientWidth;
      const vh = el.clientHeight;
      if (vw <= 0 || vh <= 0) return;

      const band = layoutRef.current.bandById.get(requirementId);
      if (!band) {
        fitToView(false, animate);
        return;
      }

      const offsets = cardOffsetsRef.current;
      let bMinX = band.minX;
      let bMaxX = band.maxX;
      let bMinY = band.bandTopY;
      let bMaxY = band.bandBottomY;

      const reqOff = offsets[`req:${band.requirement.id}`] as CardOffset | undefined;
      if (reqOff && (reqOff.x !== 0 || reqOff.y !== 0)) {
        const rx = band.reqX + reqOff.x;
        const ry = band.reqY + reqOff.y;
        bMinX = Math.min(bMinX, rx);
        bMaxX = Math.max(bMaxX, rx + NODE_W);
        bMinY = Math.min(bMinY, ry);
        bMaxY = Math.max(bMaxY, ry + REQ_H);
      }

      for (const nodeId of band.nodeIds) {
        const pos = layoutRef.current.positions.get(nodeId);
        const pageOff = offsets[`page:${nodeId}`] as CardOffset | undefined;
        if (!pos || !pageOff || (pageOff.x === 0 && pageOff.y === 0)) continue;
        const px = pos.x + pageOff.x;
        const py = pos.y + pageOff.y;
        bMinX = Math.min(bMinX, px);
        bMaxX = Math.max(bMaxX, px + NODE_W);
        bMinY = Math.min(bMinY, py);
        bMaxY = Math.max(bMaxY, py + NODE_H);
      }

      const isCompact = vw < 640;
      const pad = isCompact ? 14 : 26;
      const bottomPad = Math.max(56, (hudRef.current?.offsetHeight ?? 40) + 24);
      const boxMargin = 20;

      const boxX = bMinX < PAD_X ? bMinX - boxMargin : Math.max(0, bMinX - boxMargin);
      const boxY = bMinY < PAD_TOP ? bMinY - boxMargin : Math.max(0, bMinY - boxMargin);
      const boxW = bMaxX - bMinX + boxMargin * 2;
      const boxH = bMaxY - bMinY + boxMargin * 2;

      const usableW = Math.max(120, vw - pad * 2);
      const usableH = Math.max(120, vh - pad - bottomPad);
      const rawFit = Math.min(1, usableW / Math.max(boxW, 1), usableH / Math.max(boxH, 1));
      const nextScale = clamp(rawFit, MIN_SCALE, 1);

      const nextX = Math.round((vw - boxW * nextScale) / 2 - boxX * nextScale);
      const nextY = Math.round(
        pad + (vh - pad - bottomPad - boxH * nextScale) / 2 - boxY * nextScale
      );

      userInteractedRef.current = true;
      applyTransform(nextScale, nextX, nextY, animate);
    },
    [applyTransform, fitToView]
  );

  const zoomAt = useCallback(
    (targetScale: number, focalX: number, focalY: number, interactive = false) => {
      const el = viewportRef.current;
      if (!el) return;
      const vw = el.clientWidth;
      const vh = el.clientHeight;
      if (vw <= 0 || vh <= 0) return;

      const { scale: curScale, x: curX, y: curY } = transformRef.current;
      const nextScale = clamp(targetScale, MIN_SCALE, MAX_SCALE);
      if (Math.abs(nextScale - curScale) < 1e-6) {
        triggerAnimate(false);
        return;
      }
      const gx = (focalX - curX) / curScale;
      const gy = (focalY - curY) / curScale;
      const rawX = focalX - gx * nextScale;
      const rawY = focalY - gy * nextScale;
      const clamped = clampPan(rawX, rawY, nextScale, vw, vh);

      cancelScheduledFit();
      userGesturedRef.current = true;
      userInteractedRef.current = true;

      if (interactive) {
        triggerAnimate(false);
        if (viewportSaveTimerRef.current !== null) {
          window.clearTimeout(viewportSaveTimerRef.current);
          viewportSaveTimerRef.current = null;
        }
        scheduleTransformDomWrite(nextScale, clamped.x, clamped.y);
        cancelWheelSettle();
        wheelSettleTimerRef.current = window.setTimeout(() => {
          wheelSettleTimerRef.current = null;
          commitTransformState();
          const cur = transformRef.current;
          scheduleViewportSave({ x: cur.x, y: cur.y, scale: cur.scale });
        }, WHEEL_SETTLE_MS);
      } else {
        applyTransform(nextScale, clamped.x, clamped.y, false);
        scheduleViewportSave({ x: clamped.x, y: clamped.y, scale: nextScale });
      }
    },
    [
      applyTransform,
      cancelScheduledFit,
      cancelWheelSettle,
      clampPan,
      commitTransformState,
      scheduleTransformDomWrite,
      scheduleViewportSave,
      triggerAnimate
    ]
  );

  const stepZoom = useCallback(
    (delta: number) => {
      const el = viewportRef.current;
      if (!el) return;
      const nextScale = clamp(
        Math.round((transformRef.current.scale + delta) * 20) / 20,
        MIN_SCALE,
        MAX_SCALE
      );
      zoomAt(nextScale, el.clientWidth / 2, el.clientHeight / 2);
    },
    [zoomAt]
  );

  // Coordinated auto-fit & external focusRequest handling (prevents project-switch race)
  const graphKey = useMemo(() => {
    const reqSig = layout.bands
      .map(b => `${b.requirement.id}:[${[...b.pagePaths].join(',')}]`)
      .join(';');
    const orphanSig = layout.orphans.map(node => node.path).join(',');
    const edgeSig = layout.pairs
      .map(pair => `${pair.from}->${pair.to}`)
      .sort()
      .join(',');
    return [
      projectKey || '',
      entryFile,
      `${layout.width}x${layout.height}`,
      reqSig,
      orphanSig,
      edgeSig
    ].join('|');
  }, [
    projectKey,
    entryFile,
    layout.width,
    layout.height,
    layout.bands,
    layout.orphans,
    layout.pairs
  ]);

  useEffect(() => {
    const projectChanged =
      projectKey !== lastProjectKeyRef.current || effectiveLayoutKey !== lastLayoutKeyRef.current;
    const structureChanged = projectChanged || graphKey !== lastGraphKeyRef.current;
    const hasPendingFocus =
      Boolean(focusRequest) &&
      focusRequest!.projectKey === projectKey &&
      focusRequest!.seq !== lastFocusSeqRef.current &&
      layout.bandById.has(focusRequest!.requirementId);

    if (projectChanged) {
      flushPendingViewportSave();
      lastLayoutKeyRef.current = effectiveLayoutKey;
    }

    if (hasPendingFocus && focusRequest) {
      if (structureChanged) {
        lastInitialCardOffsetsRef.current = initialCardOffsetsRef.current;
        hydrateCardOffsets(initialCardOffsetsRef.current);
      }
      lastProjectKeyRef.current = projectKey;
      lastFocusSeqRef.current = focusRequest.seq;
      lastGraphKeyRef.current = graphKey;
      setInternalSelectedReqId(focusRequest.requirementId);
      onSelectRequirement?.(focusRequest.requirementId);
      onConsumeFocusRequestRef.current?.(focusRequest.seq);
      const targetReqId = focusRequest.requirementId;
      scheduleFit(() => fitBand(targetReqId, true));
      return;
    }

    if (structureChanged) {
      lastInitialCardOffsetsRef.current = initialCardOffsetsRef.current;
      lastInitialViewportRef.current = initialViewportRef.current;
      hydrateCardOffsets(initialCardOffsetsRef.current);
      lastProjectKeyRef.current = projectKey;
      lastLayoutKeyRef.current = effectiveLayoutKey;
      lastGraphKeyRef.current = graphKey;
      if (projectChanged) {
        setInternalSelectedReqId(null);
      }
      const curSelected = effectiveSelectedReqIdRef.current;
      if (curSelected && !layout.bandById.has(curSelected)) {
        setSelectedReq(null);
      }
      userGesturedRef.current = false;
      const resolved = resolveSavedViewport(initialViewportRef.current, effectiveLayoutKey);
      if (resolved.viewport) {
        cancelScheduledFit();
        userInteractedRef.current = true;
        setHasSavedViewport(true);
        if (resolved.source === 'server') {
          writeCachedViewport(effectiveLayoutKey, resolved.viewport);
        }
        applyTransform(resolved.viewport.scale, resolved.viewport.x, resolved.viewport.y, false);
      } else {
        userInteractedRef.current = false;
        setHasSavedViewport(false);
        scheduleFit(() => fitToView(true, false));
      }
    }
  }, [
    projectKey,
    effectiveLayoutKey,
    graphKey,
    focusRequest,
    layout.bandById,
    applyTransform,
    cancelScheduledFit,
    fitBand,
    fitToView,
    flushPendingViewportSave,
    hydrateCardOffsets,
    scheduleFit,
    onSelectRequirement,
    setSelectedReq
  ]);

  // If server viewport arrives asynchronously before user gestures on the same layoutKey, apply it
  useEffect(() => {
    if (initialViewport === lastInitialViewportRef.current) return;
    lastInitialViewportRef.current = initialViewport;
    if (userGesturedRef.current) return;
    if (initialViewport === null) {
      cancelScheduledFit();
      writeCachedViewport(effectiveLayoutKeyRef.current, null);
      userInteractedRef.current = false;
      setHasSavedViewport(false);
      scheduleFit(() => fitToView(true, false));
      return;
    }
    const valid = sanitizeViewport(initialViewport);
    if (!valid) return;
    cancelScheduledFit();
    userInteractedRef.current = true;
    setHasSavedViewport(true);
    writeCachedViewport(effectiveLayoutKeyRef.current, valid);
    applyTransform(valid.scale, valid.x, valid.y, false);
  }, [initialViewport, applyTransform, cancelScheduledFit, fitToView, scheduleFit]);

  const reconcilePendingInitialOffsets = useCallback(() => {
    const incoming = initialCardOffsetsRef.current;
    if (incoming === lastInitialCardOffsetsRef.current) return;
    if (cardDragRef.current || touchDragRef.current) return;
    lastInitialCardOffsetsRef.current = incoming;
    const currentLayout = layoutRef.current;
    const sanitized = sanitizeIncomingOffsets(
      incoming,
      currentLayout.positions,
      currentLayout.bandById
    );
    if (areOffsetsEqual(sanitized, cardOffsetsRef.current)) return;
    cardOffsetsRef.current = sanitized;
    viewBoundsRef.current = computeViewBounds(currentLayout, sanitized);
    setCardOffsets(sanitized);
  }, []);

  const commitDraggedCardOffset = useCallback((dragKey: DragKey, finalOffset: CardOffset) => {
    const incoming = initialCardOffsetsRef.current;
    let baseOffsets = cardOffsetsRef.current;
    if (incoming !== lastInitialCardOffsetsRef.current) {
      lastInitialCardOffsetsRef.current = incoming;
      const currentLayout = layoutRef.current;
      baseOffsets = sanitizeIncomingOffsets(
        incoming,
        currentLayout.positions,
        currentLayout.bandById
      );
    }
    const merged = { ...baseOffsets } as Record<DragKey, CardOffset>;
    if (finalOffset.x === 0 && finalOffset.y === 0) {
      delete merged[dragKey];
    } else {
      merged[dragKey] = finalOffset;
    }
    cardOffsetsRef.current = merged;
    viewBoundsRef.current = computeViewBounds(layoutRef.current, merged);
    setCardOffsets(merged);
    onSaveCardOffsetsRef.current?.(snapshotCleanOffsets(merged));
  }, []);

  // Sync updated initialCardOffsets on the same project (e.g. parent refetch or rollback)
  // without disrupting an active card drag or dropping deferred updates if drag cancels.
  useEffect(() => {
    reconcilePendingInitialOffsets();
  }, [initialCardOffsets, reconcilePendingInitialOffsets]);

  // Prune stale card offsets on hot updates if any node/requirement no longer exists
  useEffect(() => {
    const prev = cardOffsetsRef.current;
    const keys = Object.keys(prev) as DragKey[];
    if (keys.length === 0) return;

    let changed = false;
    const cleaned = { ...prev } as Record<DragKey, CardOffset>;
    for (const key of keys) {
      if (key.startsWith('req:')) {
        const reqId = key.slice(4);
        if (!layout.bandById.has(reqId)) {
          delete cleaned[key];
          changed = true;
        }
      } else if (key.startsWith('page:')) {
        const nodeId = key.slice(5);
        if (!layout.positions.has(nodeId)) {
          delete cleaned[key];
          changed = true;
        }
      }
    }
    if (changed) {
      cardOffsetsRef.current = cleaned;
      viewBoundsRef.current = computeViewBounds(layout, cleaned);
      setCardOffsets(cleaned);
    }
  }, [layout]);

  // Re-fit on container resize (width or height > 1px) if the user hasn't manually zoomed/panned yet
  useEffect(() => {
    const el = viewportRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let lastW = el.clientWidth;
    let lastH = el.clientHeight;
    const observer = new ResizeObserver(entries => {
      const entry = entries[0];
      if (!entry) return;
      const nextW = entry.contentRect.width;
      const nextH = entry.contentRect.height;
      if (nextW <= 0 || nextH <= 0) return;
      if (Math.abs(nextW - lastW) <= 1 && Math.abs(nextH - lastH) <= 1) return;
      const hadPrevDimensions = lastW > 0 && lastH > 0;
      lastW = nextW;
      lastH = nextH;
      if (!userInteractedRef.current) {
        fitToView(false, false);
      } else if (hadPrevDimensions) {
        const { scale: curScale, x: curX, y: curY } = transformRef.current;
        const clamped = clampPan(curX, curY, curScale, el.clientWidth, el.clientHeight);
        applyTransform(curScale, clamped.x, clamped.y, false);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fitToView, clampPan, applyTransform]);

  // Touch card-drag, canvas pan & two-finger pinch zoom + smooth wheel zoom (non-passive listeners)
  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;

    type TouchCardState = {
      mode: 'card';
      key: DragKey;
      startX: number;
      startY: number;
      startOffset: CardOffset;
      moved: boolean;
      pendingOffset: CardOffset | null;
      rafId: number | null;
    };

    let touchState:
      | { mode: 'idle' }
      | {
          mode: 'pan';
          startX: number;
          startY: number;
          startPanX: number;
          startPanY: number;
          moved: boolean;
        }
      | TouchCardState
      | {
          mode: 'pinch';
          startDist: number;
          startScale: number;
          startMidX: number;
          startMidY: number;
          startPanX: number;
          startPanY: number;
        } = { mode: 'idle' };

    const rollbackTouchCard = (cardState: TouchCardState) => {
      touchDragRef.current = false;
      if (cardState.rafId !== null) {
        window.cancelAnimationFrame(cardState.rafId);
        cardState.rafId = null;
      }
      cardState.pendingOffset = null;
      if (cardState.moved) {
        setCardOffsetImmediate(cardState.key, cardState.startOffset);
      }
      setDraggingKey(null);
    };

    cancelTouchGestureRef.current = (restoreOffset: boolean) => {
      touchDragRef.current = false;
      if (touchState.mode === 'card') {
        const activeCard = touchState;
        touchState = { mode: 'idle' };
        if (activeCard.rafId !== null) {
          window.cancelAnimationFrame(activeCard.rafId);
          activeCard.rafId = null;
        }
        activeCard.pendingOffset = null;
        const hadMoved = activeCard.moved;
        if (restoreOffset && hadMoved) {
          setCardOffsetImmediate(activeCard.key, activeCard.startOffset);
        }
        setDraggingKey(null);
        return hadMoved;
      }
      if (touchState.mode !== 'idle') {
        const hadMoved =
          touchState.mode === 'pinch' || (touchState.mode === 'pan' && touchState.moved);
        touchState = { mode: 'idle' };
        if (hadMoved) {
          commitTransformState();
        }
        setIsDragging(false);
        return hadMoved;
      }
      return false;
    };

    const getTouchDistance = (t0: Touch, t1: Touch) =>
      Math.max(1, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));

    const getTouchMidpoint = (t0: Touch, t1: Touch) => {
      const rect = el.getBoundingClientRect();
      return {
        x: (t0.clientX + t1.clientX) / 2 - rect.left,
        y: (t0.clientY + t1.clientY) / 2 - rect.top
      };
    };

    const onTouchStart = (e: TouchEvent) => {
      const target = e.target as HTMLElement | null;
      if (e.touches.length === 1 && target?.closest(CARD_DRAG_EXCLUDE_SELECTOR)) {
        touchDragRef.current = false;
        touchState = { mode: 'idle' };
        return;
      }

      if (e.touches.length === 1) {
        const t0 = e.touches[0];
        const cardEl = target?.closest<HTMLElement>('.lg-flow-node');
        const dragKey = cardEl?.dataset.dragKey as DragKey | undefined;
        if (dragKey) {
          const curOff = (cardOffsetsRef.current[dragKey] as CardOffset | undefined) ?? {
            x: 0,
            y: 0
          };
          touchDragRef.current = true;
          touchState = {
            mode: 'card',
            key: dragKey,
            startX: t0.clientX,
            startY: t0.clientY,
            startOffset: { x: curOff.x, y: curOff.y },
            moved: false,
            pendingOffset: null,
            rafId: null
          };
        } else {
          touchDragRef.current = false;
          touchState = {
            mode: 'pan',
            startX: t0.clientX,
            startY: t0.clientY,
            startPanX: transformRef.current.x,
            startPanY: transformRef.current.y,
            moved: false
          };
        }
      } else if (e.touches.length >= 2) {
        e.preventDefault();
        if (touchState.mode === 'card') {
          rollbackTouchCard(touchState);
        }
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const mid = getTouchMidpoint(t0, t1);
        suppressClickRef.current = true;
        cancelScheduledFit();
        userGesturedRef.current = true;
        userInteractedRef.current = true;
        setIsDragging(true);
        touchState = {
          mode: 'pinch',
          startDist: getTouchDistance(t0, t1),
          startScale: transformRef.current.scale,
          startMidX: mid.x,
          startMidY: mid.y,
          startPanX: transformRef.current.x,
          startPanY: transformRef.current.y
        };
      }
    };

    const onTouchMove = (e: TouchEvent) => {
      if (touchState.mode === 'card' && e.touches.length === 1) {
        const t0 = e.touches[0];
        const dx = t0.clientX - touchState.startX;
        const dy = t0.clientY - touchState.startY;
        if (!touchState.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
          touchState.moved = true;
          suppressClickRef.current = true;
          userInteractedRef.current = true;
          setDraggingKey(touchState.key);
        }
        if (touchState.moved) {
          e.preventDefault();
          const sc = Math.max(0.01, transformRef.current.scale);
          touchState.pendingOffset = clampOffset(
            touchState.startOffset.x + dx / sc,
            touchState.startOffset.y + dy / sc
          );
          if (touchState.rafId === null) {
            const activeCard = touchState;
            activeCard.rafId = window.requestAnimationFrame(() => {
              activeCard.rafId = null;
              if (touchState !== activeCard || !activeCard.pendingOffset) return;
              const applied = activeCard.pendingOffset;
              activeCard.pendingOffset = null;
              setCardOffsetImmediate(activeCard.key, applied);
            });
          }
        }
      } else if (touchState.mode === 'pan' && e.touches.length === 1) {
        const t0 = e.touches[0];
        const dx = t0.clientX - touchState.startX;
        const dy = t0.clientY - touchState.startY;
        if (!touchState.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
          touchState.moved = true;
          suppressClickRef.current = true;
          userInteractedRef.current = true;
          cancelWheelSettle();
          triggerAnimate(false);
          setIsDragging(true);
        }
        if (touchState.moved) {
          e.preventDefault();
          const curScale = transformRef.current.scale;
          const clamped = clampPan(
            touchState.startPanX + dx,
            touchState.startPanY + dy,
            curScale,
            el.clientWidth,
            el.clientHeight
          );
          scheduleTransformDomWrite(curScale, clamped.x, clamped.y);
        }
      } else if (e.touches.length >= 2) {
        e.preventDefault();
        const t0 = e.touches[0];
        const t1 = e.touches[1];
        const mid = getTouchMidpoint(t0, t1);
        if (touchState.mode !== 'pinch') {
          if (touchState.mode === 'card') {
            rollbackTouchCard(touchState);
          }
          suppressClickRef.current = true;
          userInteractedRef.current = true;
          cancelWheelSettle();
          triggerAnimate(false);
          setIsDragging(true);
          touchState = {
            mode: 'pinch',
            startDist: getTouchDistance(t0, t1),
            startScale: transformRef.current.scale,
            startMidX: mid.x,
            startMidY: mid.y,
            startPanX: transformRef.current.x,
            startPanY: transformRef.current.y
          };
          return;
        }
        const dist = getTouchDistance(t0, t1);
        const nextScale = clamp(
          touchState.startScale * (dist / touchState.startDist),
          MIN_SCALE,
          MAX_SCALE
        );
        const gx = (touchState.startMidX - touchState.startPanX) / touchState.startScale;
        const gy = (touchState.startMidY - touchState.startPanY) / touchState.startScale;
        const rawX = mid.x - gx * nextScale;
        const rawY = mid.y - gy * nextScale;
        const clamped = clampPan(rawX, rawY, nextScale, el.clientWidth, el.clientHeight);
        scheduleTransformDomWrite(nextScale, clamped.x, clamped.y);
      }
    };

    const onTouchEnd = (e: TouchEvent) => {
      if (touchState.mode === 'card') {
        if (e.touches.length === 0) {
          if (touchState.rafId !== null) {
            window.cancelAnimationFrame(touchState.rafId);
            touchState.rafId = null;
          }
          if (touchState.moved && touchState.pendingOffset) {
            setCardOffsetImmediate(touchState.key, touchState.pendingOffset);
          }
          const hadGesture = touchState.moved;
          const finalOffset = (cardOffsetsRef.current[touchState.key] as CardOffset | undefined) ?? {
            x: 0,
            y: 0
          };
          const offsetChanged =
            hadGesture &&
            (finalOffset.x !== touchState.startOffset.x ||
              finalOffset.y !== touchState.startOffset.y);
          const dragKey = touchState.key;
          touchState = { mode: 'idle' };
          touchDragRef.current = false;
          setDraggingKey(null);
          if (hadGesture) {
            scheduleClearSuppressClick();
          }
          if (offsetChanged) {
            commitDraggedCardOffset(dragKey, finalOffset);
          } else {
            reconcilePendingInitialOffsets();
          }
        }
        return;
      }

      if (e.touches.length === 1 && touchState.mode === 'pinch') {
        const t0 = e.touches[0];
        touchState = {
          mode: 'pan',
          startX: t0.clientX,
          startY: t0.clientY,
          startPanX: transformRef.current.x,
          startPanY: transformRef.current.y,
          moved: true
        };
        return;
      }

      if (e.touches.length === 0) {
        const hadGesture =
          touchState.mode === 'pinch' || (touchState.mode === 'pan' && touchState.moved);
        touchState = { mode: 'idle' };
        setIsDragging(false);
        if (hadGesture) {
          commitTransformState();
          scheduleClearSuppressClick();
          const cur = transformRef.current;
          commitViewportSave({ x: cur.x, y: cur.y, scale: cur.scale });
        }
      }
    };

    const onTouchCancel = () => {
      if (touchState.mode === 'card') {
        const hadGesture = touchState.moved;
        rollbackTouchCard(touchState);
        touchState = { mode: 'idle' };
        if (hadGesture) {
          scheduleClearSuppressClick();
        }
        reconcilePendingInitialOffsets();
        return;
      }
      const hadGesture =
        touchState.mode === 'pinch' || (touchState.mode === 'pan' && touchState.moved);
      touchState = { mode: 'idle' };
      setIsDragging(false);
      if (hadGesture) {
        commitTransformState();
        scheduleClearSuppressClick();
      }
    };

    const onWheel = (e: WheelEvent) => {
      if (isInsideScrollableDescendant(e.target, el)) return;
      let dy = e.deltaY;
      if (e.deltaMode === 1) dy *= 32; // DOM_DELTA_LINE (Firefox / discrete wheel)
      else if (e.deltaMode === 2) dy *= el.clientHeight || 600; // DOM_DELTA_PAGE
      if (!Number.isFinite(dy) || dy === 0) return;
      e.preventDefault();
      dy = Math.max(-180, Math.min(180, dy));
      const sensitivity = e.ctrlKey || e.metaKey ? 0.0055 : 0.0018;
      const factor = Math.exp(-dy * sensitivity);
      const rect = el.getBoundingClientRect();
      zoomAt(
        transformRef.current.scale * factor,
        e.clientX - rect.left,
        e.clientY - rect.top,
        true
      );
    };

    el.addEventListener('touchstart', onTouchStart, { passive: false });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchCancel, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: false });

    return () => {
      cancelTouchGestureRef.current?.(false);
      cancelTouchGestureRef.current = null;
      touchDragRef.current = false;
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchCancel);
      el.removeEventListener('wheel', onWheel);
    };
  }, [
    cancelScheduledFit,
    cancelWheelSettle,
    clampPan,
    commitDraggedCardOffset,
    commitTransformState,
    commitViewportSave,
    reconcilePendingInitialOffsets,
    scheduleClearSuppressClick,
    scheduleTransformDomWrite,
    setCardOffsetImmediate,
    triggerAnimate,
    zoomAt
  ]);

  // Mouse / pen individual card drag (independent of parent/sibling cards & unrelated edges)
  const handleCardPointerDown = (dragKey: DragKey, e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' || e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest(CARD_DRAG_EXCLUDE_SELECTOR)) {
      return;
    }

    e.stopPropagation();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore if pointer capture is unsupported
    }

    const curOff = (cardOffsetsRef.current[dragKey] as CardOffset | undefined) ?? { x: 0, y: 0 };
    cardDragRef.current = {
      key: dragKey,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startOffset: { x: curOff.x, y: curOff.y },
      moved: false,
      pendingOffset: null,
      rafId: null,
      targetEl: e.currentTarget
    };
  };

  const handleCardPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = cardDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();

    const dxScreen = e.clientX - drag.startX;
    const dyScreen = e.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dxScreen, dyScreen) <= DRAG_THRESHOLD) return;
      drag.moved = true;
      suppressClickRef.current = true;
      userInteractedRef.current = true;
      setDraggingKey(drag.key);
    }

    const sc = Math.max(0.01, transformRef.current.scale);
    drag.pendingOffset = clampOffset(
      drag.startOffset.x + dxScreen / sc,
      drag.startOffset.y + dyScreen / sc
    );

    if (drag.rafId === null) {
      drag.rafId = window.requestAnimationFrame(() => {
        const active = cardDragRef.current;
        if (!active) return;
        active.rafId = null;
        if (!active.pendingOffset) return;
        const applied = active.pendingOffset;
        active.pendingOffset = null;
        setCardOffsetImmediate(active.key, applied);
      });
    }
  };

  const handleCardPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = cardDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();

    if (drag.rafId !== null) {
      window.cancelAnimationFrame(drag.rafId);
      drag.rafId = null;
    }
    if (drag.moved && drag.pendingOffset) {
      setCardOffsetImmediate(drag.key, drag.pendingOffset);
    }
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }

    const moved = drag.moved;
    const finalOffset = (cardOffsetsRef.current[drag.key] as CardOffset | undefined) ?? {
      x: 0,
      y: 0
    };
    const offsetChanged =
      moved && (finalOffset.x !== drag.startOffset.x || finalOffset.y !== drag.startOffset.y);
    const dragKey = drag.key;
    cardDragRef.current = null;
    if (moved) {
      setDraggingKey(null);
      scheduleClearSuppressClick();
    }
    if (offsetChanged) {
      commitDraggedCardOffset(dragKey, finalOffset);
    } else {
      reconcilePendingInitialOffsets();
    }
  };

  const handleCardPointerCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = cardDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();

    if (drag.rafId !== null) {
      window.cancelAnimationFrame(drag.rafId);
      drag.rafId = null;
    }
    if (drag.moved) {
      setCardOffsetImmediate(drag.key, drag.startOffset);
      scheduleClearSuppressClick();
    }
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }

    cardDragRef.current = null;
    setDraggingKey(null);
    reconcilePendingInitialOffsets();
  };

  // Mouse / pen drag-to-pan (touch handled by native multi-touch listeners above)
  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'touch' || e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (
      target?.closest('.lg-flow-pin-btn, .lg-flow-zoom-bar, .lg-req-open, .lg-flow-hud-btn')
    ) {
      return;
    }

    pointerDragRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      startPanX: transformRef.current.x,
      startPanY: transformRef.current.y,
      moved: false
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = pointerDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.startX;
    const dy = e.clientY - drag.startY;
    if (!drag.moved && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
      drag.moved = true;
      suppressClickRef.current = true;
      cancelScheduledFit();
      cancelWheelSettle();
      triggerAnimate(false);
      userGesturedRef.current = true;
      userInteractedRef.current = true;
      setIsDragging(true);
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if capture is unsupported
      }
    }
    if (drag.moved) {
      const el = viewportRef.current;
      if (!el) return;
      const curScale = transformRef.current.scale;
      const clamped = clampPan(
        drag.startPanX + dx,
        drag.startPanY + dy,
        curScale,
        el.clientWidth,
        el.clientHeight
      );
      scheduleTransformDomWrite(curScale, clamped.x, clamped.y);
    }
  };

  const handlePointerUpOrCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = pointerDragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const moved = drag.moved;
    const cur = transformRef.current;
    const panDelta = Math.hypot(cur.x - drag.startPanX, cur.y - drag.startPanY);
    pointerDragRef.current = null;
    setIsDragging(false);
    if (moved) {
      commitTransformState();
      try {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // Ignore
      }
      scheduleClearSuppressClick();
      if (panDelta > 1) {
        commitViewportSave({ x: cur.x, y: cur.y, scale: cur.scale });
      }
    }
  };

  const pinCounts = useMemo(() => {
    const counts = new Map<string, { total: number; open: number }>();
    for (const pin of pins) {
      const cur = counts.get(pin.pagePath) || { total: 0, open: 0 };
      cur.total += 1;
      if (pin.status === 'open') cur.open += 1;
      counts.set(pin.pagePath, cur);
    }
    return counts;
  }, [pins]);

  const bandPinCounts = useMemo(() => {
    const map = new Map<string, { total: number; open: number }>();
    for (const band of layout.bands) {
      let total = 0;
      let open = 0;
      for (const pagePath of band.pagePaths) {
        const stat = pinCounts.get(pagePath);
        if (stat) {
          total += stat.total;
          open += stat.open;
        }
      }
      map.set(band.requirement.id, { total, open });
    }
    return map;
  }, [layout.bands, pinCounts]);

  const connectedToHoveredNode = useMemo(() => {
    if (!hoveredNodeId) return null;
    const set = new Set<string>([hoveredNodeId]);
    for (const pair of layout.pairs) {
      if (pair.from === hoveredNodeId) set.add(pair.to);
      if (pair.to === hoveredNodeId) set.add(pair.from);
    }
    return set;
  }, [hoveredNodeId, layout.pairs]);

  const isMultiReq = layout.bands.length > 1;
  const activeFilterReqId =
    isMultiReq && effectiveSelectedReqId && layout.bandById.has(effectiveSelectedReqId)
      ? effectiveSelectedReqId
      : null;

  const handleToggleRequirementCard = (reqId: string) => {
    if (suppressClickRef.current) return;
    if (effectiveSelectedReqId === reqId) {
      setSelectedReq(null);
      scheduleFit(() => fitToView(true, true));
    } else {
      setSelectedReq(reqId);
      scheduleFit(() => fitBand(reqId, true));
    }
  };

  const handleShowAll = () => {
    setSelectedReq(null);
    scheduleFit(() => fitToView(true, true));
  };

  const handleFitToViewClick = useCallback(() => {
    if (fitToView(true, true)) {
      const cur = transformRef.current;
      userInteractedRef.current = true;
      commitViewportSave({ x: cur.x, y: cur.y, scale: cur.scale });
    }
  }, [commitViewportSave, fitToView]);

  const handleResetLayout = useCallback(() => {
    clearPendingViewportSave();
    resetCardOffsets();
    onSaveCardOffsetsRef.current?.({});
    commitViewportSave(null);
    scheduleFit(() => fitToView(true, true));
  }, [clearPendingViewportSave, commitViewportSave, fitToView, resetCardOffsets, scheduleFit]);

  // Effective endpoint helpers (each endpoint reads only its own card offset)
  const getPageEffectivePos = (nodeId: string, base: Positioned) => {
    const off = cardOffsets[`page:${nodeId}`] as CardOffset | undefined;
    return off ? { x: base.x + off.x, y: base.y + off.y } : { x: base.x, y: base.y };
  };

  const getReqEffectivePos = (band: BandLayout) => {
    const off = cardOffsets[`req:${band.requirement.id}`] as CardOffset | undefined;
    return off ? { x: band.reqX + off.x, y: band.reqY + off.y } : { x: band.reqX, y: band.reqY };
  };

  // Requirement -> Entry connector curves
  const reqLinkElements = layout.bands.map(band => {
    if (!band.entryNodeId) return null;
    const entryPos = layout.positions.get(band.entryNodeId);
    if (!entryPos) return null;

    const reqId = band.requirement.id;
    const reqEff = getReqEffectivePos(band);
    const entryEff = getPageEffectivePos(band.entryNodeId, entryPos);
    const sx = reqEff.x + NODE_W;
    const sy = reqEff.y + REQ_H / 2;
    const tx = entryEff.x;
    const ty = entryEff.y + NODE_H / 2;
    const bend = Math.max(40, Math.abs(tx - sx) * 0.5);
    const d = `M ${sx} ${sy} C ${sx + bend} ${sy}, ${tx - bend} ${ty}, ${tx} ${ty}`;

    const isHot =
      hoveredReqId === reqId ||
      (hoveredNodeId !== null && hoveredNodeId === band.entryNodeId) ||
      (hoveredReqId === null && hoveredNodeId === null && activeFilterReqId === reqId);

    const isDim =
      (hoveredReqId !== null && hoveredReqId !== reqId) ||
      (hoveredReqId === null &&
        hoveredNodeId !== null &&
        hoveredNodeId !== band.entryNodeId) ||
      (hoveredReqId === null &&
        hoveredNodeId === null &&
        activeFilterReqId !== null &&
        activeFilterReqId !== reqId);

    return (
      <g
        key={`req-link:${reqId}`}
        className={`lg-flow-edge-group ${isHot ? 'is-hot' : ''} ${isDim ? 'is-dim' : ''}`}
      >
        <path
          d={d}
          className="lg-flow-edge req-link"
          markerEnd={isHot ? 'url(#lgFlowArrowHot)' : 'url(#lgFlowArrow)'}
        />
      </g>
    );
  });

  // Page -> Page edges using frozen edgeRoutes (only directly attached endpoints follow a dragged card)
  const edgeElements = edgeRoutes.map(route => {
    const { pair, ownerReqId, forward, laneIndex, laneY } = route;
    const source = layout.positions.get(pair.from);
    const target = layout.positions.get(pair.to);
    if (!source || !target) return null;

    const srcEff = getPageEffectivePos(pair.from, source);
    const dstEff = getPageEffectivePos(pair.to, target);
    let d: string;
    let labelX: number;
    let labelY: number;

    if (forward) {
      const sx = srcEff.x + NODE_W;
      const sy = srcEff.y + NODE_H / 2;
      const tx = dstEff.x;
      const ty = dstEff.y + NODE_H / 2;
      const bend = Math.max(48, Math.abs(tx - sx) * 0.52);
      d = `M ${sx} ${sy} C ${sx + bend} ${sy}, ${tx - bend} ${ty}, ${tx} ${ty}`;
      labelX = (sx + tx) / 2;
      labelY = (sy + ty) / 2 - 9;
    } else {
      const sx = srcEff.x + NODE_W / 2 + (laneIndex % 2 === 0 ? 12 : -12);
      const sy = srcEff.y + NODE_H;
      const tx = dstEff.x + NODE_W / 2 + (laneIndex % 2 === 0 ? 10 : -10);
      const ty = dstEff.y + NODE_H;
      d = `M ${sx} ${sy} C ${sx} ${laneY}, ${tx} ${laneY}, ${tx} ${ty}`;
      labelX = (sx + tx) / 2;
      labelY = laneY - 3;
    }

    let isHighlighted = false;
    let isDimmed = false;

    if (hoveredReqId !== null) {
      const inHoveredBand = ownerReqId === hoveredReqId;
      isHighlighted = inHoveredBand;
      isDimmed = !inHoveredBand;
    } else if (hoveredNodeId !== null) {
      isHighlighted = pair.from === hoveredNodeId || pair.to === hoveredNodeId;
      isDimmed = !isHighlighted;
    } else if (activeFilterReqId !== null) {
      const inSelectedBand = ownerReqId === activeFilterReqId;
      isDimmed = !inSelectedBand;
    }

    const label = [...new Set(pair.labels)].slice(0, 2).join(' / ');

    return (
      <g
        key={route.key}
        className={`lg-flow-edge-group ${isHighlighted ? 'is-hot' : ''} ${isDimmed ? 'is-dim' : ''}`}
      >
        <path
          d={d}
          className={`lg-flow-edge ${pair.kind === 'edge_case' ? 'edge-case' : ''} ${!forward ? 'back-edge' : ''}`}
          markerEnd={isHighlighted ? 'url(#lgFlowArrowHot)' : 'url(#lgFlowArrow)'}
        />
        {label && (
          <text x={labelX} y={labelY} className="lg-flow-edge-label" textAnchor="middle">
            {label.length > 18 ? `${label.slice(0, 18)}…` : label}
          </text>
        )}
      </g>
    );
  });

  const renderScale = gestureActiveRef.current ? transformRef.current.scale : scale;
  const renderPanX = gestureActiveRef.current ? transformRef.current.x : pan.x;
  const renderPanY = gestureActiveRef.current ? transformRef.current.y : pan.y;
  const isLowZoom = renderScale < 0.48;

  return (
    <div className="lg-flow-wrap">
      <div
        ref={viewportRef}
        className={`lg-flow-scroll lg-flow-viewport ${isDragging ? 'is-dragging' : ''} ${
          isLowZoom ? 'is-low-zoom' : ''
        }`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUpOrCancel}
        onPointerCancel={handlePointerUpOrCancel}
      >
        <div ref={hudRef} className="lg-flow-hud">
          {layout.orphans.length > 0 && (
            <span className="lg-flow-orphan-pill" title={t.flowOrphanTitle}>
              {layout.orphans.length} {t.flowOrphan}
            </span>
          )}
          {activeFilterReqId && (
            <button
              type="button"
              className="lg-flow-hud-btn"
              onPointerDown={ev => ev.stopPropagation()}
              onClick={handleShowAll}
            >
              {t.flowViewAll}
            </button>
          )}
          <div
            className="lg-flow-zoom-bar lg-flow-hud-right"
            role="group"
            aria-label={t.flowZoomAria}
          >
            {(hasCardOffsets || hasSavedViewport) && (
              <>
                <button
                  type="button"
                  className="lg-flow-zoom-fit lg-flow-reset-inline"
                  onPointerDown={ev => ev.stopPropagation()}
                  onClick={handleResetLayout}
                >
                  {t.flowResetLayout}
                </button>
                <span className="lg-flow-zoom-sep" aria-hidden="true" />
              </>
            )}
            <button
              ref={zoomOutBtnRef}
              type="button"
              className="lg-flow-zoom-btn"
              aria-label={t.flowZoomOut}
              disabled={renderScale <= MIN_SCALE + 0.001}
              onClick={() => stepZoom(-0.15)}
            >
              −
            </button>
            <span ref={zoomLabelRef} className="lg-flow-zoom-pct">
              {Math.round(renderScale * 100)}%
            </span>
            <button
              ref={zoomInBtnRef}
              type="button"
              className="lg-flow-zoom-btn"
              aria-label={t.flowZoomIn}
              disabled={renderScale >= MAX_SCALE - 0.001}
              onClick={() => stepZoom(0.15)}
            >
              +
            </button>
            <span className="lg-flow-zoom-sep" aria-hidden="true" />
            <button
              type="button"
              className="lg-flow-zoom-fit"
              onClick={handleFitToViewClick}
            >
              {t.flowZoomFit}
            </button>
          </div>
        </div>

        <div
          ref={stageRef}
          className={`lg-flow-stage ${isAnimating ? 'is-animating' : ''} ${
            isLowZoom ? 'is-low-zoom' : ''
          }`}
          style={{
            width: layout.width,
            height: layout.height,
            transform: `translate3d(${renderPanX}px, ${renderPanY}px, 0) scale(${renderScale})`
          }}
        >
          <svg
            className="lg-flow-svg"
            width={layout.width}
            height={layout.height}
            aria-hidden="true"
          >
            <defs>
              <marker
                id="lgFlowArrow"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="6"
                markerHeight="6"
                orient="auto-start-reverse"
              >
                <path d="M 0 0 L 10 5 L 0 10 z" fill="rgba(16, 185, 129, 0.72)" />
              </marker>
              <marker
                id="lgFlowArrowHot"
                viewBox="0 0 10 10"
                refX="8.5"
                refY="5"
                markerWidth="6.5"
                markerHeight="6.5"
                orient="auto-start-reverse"
              >
                <path d="M 0 0 L 10 5 L 0 10 z" fill="#059669" />
              </marker>
            </defs>

            {/* Subtle swimlane backdrop highlight & dashed separators when multiple requirements */}
            {isMultiReq &&
              layout.bands.map(band => {
                const reqId = band.requirement.id;
                const isLaneActive = hoveredReqId === reqId || activeFilterReqId === reqId;
                if (!isLaneActive) return null;
                return (
                  <rect
                    key={`lane-bg:${reqId}`}
                    x={Math.max(8, band.minX - 16)}
                    y={Math.max(8, band.bandTopY - 14)}
                    width={band.maxX - band.minX + 32}
                    height={band.bandBottomY - band.bandTopY + 28}
                    rx={22}
                    className="lg-flow-lane-bg"
                  />
                );
              })}

            {isMultiReq &&
              layout.separatorYs.map((sepY, idx) => (
                <line
                  key={`sep:${idx}`}
                  x1={PAD_X}
                  y1={sepY}
                  x2={layout.width - PAD_X}
                  y2={sepY}
                  className="lg-flow-band-sep"
                />
              ))}

            {reqLinkElements}
            {edgeElements}

            {layout.orphans.length > 0 && (
              <text x={PAD_X} y={layout.orphanY - 14} className="lg-flow-orphan-title">
                {t.flowOrphanTitle}
              </text>
            )}
          </svg>

          {/* Tier-1 Requirement Cards (Column 0) */}
          {layout.bands.map(band => {
            const req = band.requirement;
            const reqPinStat = bandPinCounts.get(req.id) || { total: 0, open: 0 };
            const isSelected = activeFilterReqId === req.id;
            const isHovered = hoveredReqId === req.id;

            let isDimmed = false;
            if (hoveredReqId !== null) {
              isDimmed = hoveredReqId !== req.id;
            } else if (hoveredNodeId !== null) {
              isDimmed = !band.nodeIds.has(hoveredNodeId);
            } else if (activeFilterReqId !== null) {
              isDimmed = activeFilterReqId !== req.id;
            }

            const reqIndexLabel = `${t.flowReqBadge} ${String(band.index + 1).padStart(2, '0')}`;
            const subPath = req.folderPrefix || req.entryPath;
            const dragKey: DragKey = `req:${req.id}`;
            const off = cardOffsets[dragKey] as CardOffset | undefined;
            const isCardDragging = draggingKey === dragKey;

            return (
              <div
                key={`req-card:${req.id}`}
                data-drag-key={dragKey}
                className={`lg-flow-node req ${isSelected ? 'is-selected' : ''} ${
                  isHovered ? 'is-hot' : ''
                } ${isDimmed ? 'is-dim' : ''} ${isCardDragging ? 'is-card-dragging' : ''}`}
                style={{
                  left: band.reqX,
                  top: band.reqY,
                  width: NODE_W,
                  height: REQ_H,
                  translate: off && (off.x !== 0 || off.y !== 0) ? `${off.x}px ${off.y}px` : undefined
                }}
                role="button"
                tabIndex={0}
                aria-pressed={isSelected}
                aria-label={`${req.name} — ${t.flowReqFocusAria}`}
                onPointerDown={ev => handleCardPointerDown(dragKey, ev)}
                onPointerMove={handleCardPointerMove}
                onPointerUp={handleCardPointerUp}
                onPointerCancel={handleCardPointerCancel}
                onMouseEnter={() => setHoveredReqId(req.id)}
                onMouseLeave={() => setHoveredReqId(prev => (prev === req.id ? null : prev))}
                onClick={() => handleToggleRequirementCard(req.id)}
                onKeyDown={event => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    handleToggleRequirementCard(req.id);
                  }
                }}
              >
                <div className="lg-flow-node-top">
                  <span className="lg-flow-tag req">
                    <FolderBadgeIcon />
                    <span>{reqIndexLabel}</span>
                  </span>
                  <span className="lg-req-stat">
                    {band.nodeIds.size} {t.flowPageShort} · {band.flowEdgeCount} {t.flowEdgeShort}
                  </span>
                </div>

                <div className="lg-flow-title" title={req.name}>
                  {req.name}
                </div>

                <div className="lg-req-path" title={subPath}>
                  {subPath}
                </div>

                <div className="lg-flow-foot lg-req-foot">
                  {reqPinStat.total > 0 ? (
                    <button
                      type="button"
                      className={`lg-flow-pin-btn ${reqPinStat.open > 0 ? 'has-open' : ''}`}
                      onPointerDown={ev => ev.stopPropagation()}
                      onClick={ev => {
                        ev.stopPropagation();
                        if (suppressClickRef.current) return;
                        if (onOpenPagePins) onOpenPagePins(req.entryPath);
                        else onOpenPage(req.entryPath);
                      }}
                    >
                      <Icon name="pin" size={11} />
                      <span>{reqPinStat.total}</span>
                    </button>
                  ) : (
                    <span className="lg-req-pin-empty">
                      <Icon name="pin" size={11} />
                      <span>0</span>
                    </span>
                  )}

                  <button
                    type="button"
                    className="lg-req-open"
                    onPointerDown={ev => ev.stopPropagation()}
                    onClick={ev => {
                      ev.stopPropagation();
                      if (suppressClickRef.current) return;
                      onOpenPage(req.entryPath);
                    }}
                  >
                    <span>{t.flowEnterProto}</span>
                    <span aria-hidden="true">▸</span>
                  </button>
                </div>
              </div>
            );
          })}

          {/* Tier-2+ Page Nodes (Columns 1..K) */}
          {[...layout.positions.values()].map(({ node, x, y, requirementId, isReqEntry }) => {
            const pinStat = pinCounts.get(node.path) || { total: 0, open: 0 };

            let isDimmed = false;
            if (hoveredReqId !== null) {
              isDimmed = requirementId !== hoveredReqId;
            } else if (connectedToHoveredNode !== null) {
              isDimmed = !connectedToHoveredNode.has(node.id);
            } else if (activeFilterReqId !== null) {
              isDimmed = requirementId !== activeFilterReqId;
            }

            const isEntryStyle = isReqEntry || node.kind === 'entry';
            const dragKey: DragKey = `page:${node.id}`;
            const off = cardOffsets[dragKey] as CardOffset | undefined;
            const isCardDragging = draggingKey === dragKey;

            return (
              <div
                key={node.id}
                data-drag-key={dragKey}
                className={`lg-flow-node ${isEntryStyle ? 'entry' : ''} ${
                  node.kind === 'modal' ? 'modal' : ''
                } ${isDimmed ? 'is-dim' : ''} ${isCardDragging ? 'is-card-dragging' : ''}`}
                style={{
                  left: x,
                  top: y,
                  width: NODE_W,
                  height: NODE_H,
                  translate: off && (off.x !== 0 || off.y !== 0) ? `${off.x}px ${off.y}px` : undefined
                }}
                role="button"
                tabIndex={0}
                onPointerDown={ev => handleCardPointerDown(dragKey, ev)}
                onPointerMove={handleCardPointerMove}
                onPointerUp={handleCardPointerUp}
                onPointerCancel={handleCardPointerCancel}
                onMouseEnter={() => setHoveredNodeId(node.id)}
                onMouseLeave={() => setHoveredNodeId(prev => (prev === node.id ? null : prev))}
                onClick={() => {
                  if (suppressClickRef.current) return;
                  onOpenPage(node.path);
                }}
                onKeyDown={event => {
                  if (event.target !== event.currentTarget) return;
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    onOpenPage(node.path);
                  }
                }}
              >
                <div className="lg-flow-node-top">
                  <span
                    className={`lg-flow-tag ${
                      isEntryStyle ? 'entry' : node.kind === 'modal' ? 'modal' : 'page'
                    }`}
                  >
                    {isEntryStyle
                      ? t.entryBadge
                      : node.kind === 'modal'
                        ? t.modalBadge
                        : t.pageBadge}
                  </span>
                  <span className="lg-flow-path" title={node.path}>
                    {node.path}
                  </span>
                </div>
                <div className="lg-flow-title" title={node.title}>
                  {node.title}
                </div>
                {Array.isArray(node.buttons) && node.buttons.length > 0 && (
                  <div className="lg-flow-meta">
                    {node.buttons.slice(0, 2).map((button, index) => (
                      <span className="lg-flow-chip" key={index}>
                        {button}
                      </span>
                    ))}
                  </div>
                )}
                <div className="lg-flow-foot">
                  <span>{t.clickToPreview}</span>
                  {pinStat.total > 0 && (
                    <button
                      type="button"
                      className={`lg-flow-pin-btn ${pinStat.open > 0 ? 'has-open' : ''}`}
                      onPointerDown={ev => ev.stopPropagation()}
                      onClick={ev => {
                        ev.stopPropagation();
                        if (suppressClickRef.current) return;
                        if (onOpenPagePins) onOpenPagePins(node.path);
                        else onOpenPage(node.path);
                      }}
                    >
                      <Icon name="pin" size={11} />
                      <span>{pinStat.total}</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
