export type Edition = 'community' | 'cloud';

export type Capabilities = Record<string, boolean>;

export interface CloudMountContext {
  edition: Edition;
  hasCapability: (key: string) => boolean;
}

export interface CloudFrontendExtension {
  id: string;
  requires?: string[];
  mount?: (ctx: CloudMountContext) => void | (() => void);
}

/**
 * Canonical 21-key capability baseline aligned with server/edition.ts.
 * Community baseline (`true`) keys are permanently enabled and cannot be downgraded.
 */
export const COMMUNITY_CAPABILITIES: Readonly<Capabilities> = Object.freeze({
  // Community baseline (10)
  hosting: true,
  panorama: true,
  prd: true,
  wikiAgent: true,
  mcp: true,
  adminConsole: true,
  previewDomains: true,
  passcode: true,
  watermark: true,
  quotaTiers: true,

  // Cloud incremental (11)
  hostedAiCompute: false,
  aiFailoverCluster: false,
  aiQuotaMetering: false,
  costLedgerV2: false,
  auditChainRemoteAnchor: false,
  takedownWorkflowV2: false,
  previewDomainFleet: false,
  whiteLabelBranding: false,
  teamWorkspaces: false,
  sso: false,
  billing: false
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let currentEdition: Edition = 'community';
let currentCapabilities: Capabilities = { ...COMMUNITY_CAPABILITIES };

export function setEditionInfo(next?: {
  edition?: Edition;
  capabilities?: Capabilities;
}): void {
  currentEdition = next?.edition === 'cloud' ? 'cloud' : 'community';
  const merged: Capabilities = { ...COMMUNITY_CAPABILITIES };

  if (currentEdition === 'cloud' && next?.capabilities && typeof next.capabilities === 'object') {
    for (const key of Object.keys(COMMUNITY_CAPABILITIES)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (COMMUNITY_CAPABILITIES[key] === true) {
        merged[key] = true;
        continue;
      }
      const value = next.capabilities[key];
      if (typeof value === 'boolean') {
        merged[key] = value;
      }
    }
  }

  currentCapabilities = merged;
}

export function editionInfo(): { edition: Edition; capabilities: Capabilities } {
  return {
    edition: currentEdition,
    capabilities: { ...currentCapabilities }
  };
}

export function hasCapability(key: string): boolean {
  if (FORBIDDEN_KEYS.has(key)) return false;
  return currentCapabilities[key] === true;
}

interface CloudExtensionModule {
  extensions?: unknown;
  default?: unknown;
}

const cloudExtensionLoaders = import.meta.glob<CloudExtensionModule>('./cloud/**/*.{ts,tsx}');

function isValidExtension(candidate: unknown): candidate is CloudFrontendExtension {
  if (!candidate || typeof candidate !== 'object') return false;
  const record = candidate as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id.trim().length === 0) return false;
  if (record.requires !== undefined) {
    if (!Array.isArray(record.requires) || !record.requires.every(item => typeof item === 'string')) {
      return false;
    }
  }
  if (record.mount !== undefined && typeof record.mount !== 'function') {
    return false;
  }
  return true;
}

export async function loadCloudExtensions(): Promise<CloudFrontendExtension[]> {
  if (currentEdition !== 'cloud') return [];

  const paths = Object.keys(cloudExtensionLoaders).sort();
  if (paths.length === 0) return [];

  const collected: CloudFrontendExtension[] = [];
  const seenIds = new Set<string>();

  for (const path of paths) {
    const loader = cloudExtensionLoaders[path];
    if (!loader) continue;
    try {
      const mod = await loader();
      const raw = mod?.extensions ?? mod?.default ?? [];
      const candidates = Array.isArray(raw) ? raw : raw ? [raw] : [];
      for (const item of candidates) {
        try {
          if (!isValidExtension(item)) continue;
          if (seenIds.has(item.id)) continue;
          if (item.requires && !item.requires.every(key => hasCapability(key))) {
            continue;
          }
          seenIds.add(item.id);
          collected.push(item);
        } catch (itemErr) {
          console.warn('[lingo:edition] Skipped invalid cloud extension candidate in:', path, itemErr);
        }
      }
    } catch (err) {
      console.warn('[lingo:edition] Failed to load cloud extension module:', path, err);
    }
  }

  return collected;
}
