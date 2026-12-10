import fs from 'node:fs';
import path from 'node:path';
import type { Router } from 'express';

export type Edition = 'community' | 'cloud';
export interface CapabilityMap {
  hosting: boolean; panorama: boolean; prd: boolean; wikiAgent: boolean; mcp: boolean;
  adminConsole: boolean; previewDomains: boolean; passcode: boolean; watermark: boolean; quotaTiers: boolean;
  hostedAiCompute: boolean; aiFailoverCluster: boolean; aiQuotaMetering: boolean; costLedgerV2: boolean;
  auditChainRemoteAnchor: boolean; takedownWorkflowV2: boolean; previewDomainFleet: boolean;
  whiteLabelBranding: boolean; teamWorkspaces: boolean; sso: boolean; billing: boolean;
}

const COMMUNITY: CapabilityMap = {
  hosting: true, panorama: true, prd: true, wikiAgent: true, mcp: true, adminConsole: true, previewDomains: true,
  passcode: true, watermark: true, quotaTiers: true, hostedAiCompute: false, aiFailoverCluster: false,
  aiQuotaMetering: false, costLedgerV2: false, auditChainRemoteAnchor: false, takedownWorkflowV2: false,
  previewDomainFleet: false, whiteLabelBranding: false, teamWorkspaces: false, sso: false, billing: false
};

export interface CloudScenePlanLike {
  candidates: {
    id: string; name: string; modelId: string; baseUrl: string; provider: string; apiKey: string;
    isLocal: boolean; isDefault: boolean; temperature: number; maxTokens: number; timeoutMs: number;
  }[];
  useLegacyConfig: boolean; forceLocalRules: boolean;
}
export interface CloudPrdSkillLike { name: string; version: string; instructions: string; template: string }
export interface CloudQuotaLike {
  planCode: string; maxProjects: number; maxUploadBytes: number; maxStorageBytes: number; maxVersionsPerProject: number;
  versionRetentionDays: number; pinsPerVersion: number; aiTokensPerDay: number; customSlugAllowed: boolean;
  customDomainAllowed: boolean; brandBadgeForced: boolean; hideBadgeAllowed: boolean;
}

export interface CloudModule {
  name: string; version: string; capabilities?: Partial<CapabilityMap>;
  aiPlan?: <T extends CloudScenePlanLike>(sceneKey: string, plan: T) => T | null;
  prdSkill?: <T extends CloudPrdSkillLike>(base: T) => T | null;
  quota?: <T extends CloudQuotaLike>(base: T, userId: string) => T | null;
  registerApi?: (router: Router) => void;
  registerAdmin?: (router: Router) => void;
  decorateMeta?: (base: Record<string, unknown>) => Record<string, unknown>;
}

const CLOUD_SPECIFIER: string = './cloud';
const SENSITIVE_META_KEY = /(?:secret|token|key|password|credential|private)/i;

function cloudEntryExists() {
  return fs.existsSync(path.join(__dirname, 'cloud', 'index.js')) || fs.existsSync(path.join(__dirname, 'cloud', 'index.ts'));
}
function loadCloud(): CloudModule {
  if (!cloudEntryExists()) throw new Error('Cloud entry is absent');
  const loaded = require(CLOUD_SPECIFIER) as { default?: CloudModule } | CloudModule;
  const cloud = (loaded as { default?: CloudModule }).default ?? (loaded as CloudModule);
  if (!cloud || typeof cloud.name !== 'string' || typeof cloud.version !== 'string') throw new Error('Invalid Cloud module');
  return cloud;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeCloudMeta(value: unknown, depth = 0): unknown {
  if (depth > 3) return undefined;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) {
    return value.slice(0, 32).map(item => sanitizeCloudMeta(item, depth + 1)).filter(item => item !== undefined);
  }
  if (!isPlainRecord(value)) return undefined;
  const clean: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || SENSITIVE_META_KEY.test(key)) continue;
    const sanitized = sanitizeCloudMeta(item, depth + 1);
    if (sanitized !== undefined) clean[key] = sanitized;
  }
  return clean;
}

interface EditionState {
  edition: Edition;
  source: 'env' | 'detected' | 'default' | 'fallback';
  cloud: CloudModule | null;
  capabilities: CapabilityMap;
}
let state: Readonly<EditionState> | undefined;

export function initEdition(): Readonly<EditionState> {
  if (state) return state;
  const requested = process.env.LINGO_EDITION?.trim().toLowerCase() ?? '';
  const explicit = requested === 'community' || requested === 'cloud';
  if (requested && !explicit) {
    const msg = `Invalid LINGO_EDITION="${requested}"; expected "community" or "cloud"`;
    console.warn(`[HIGH] ${msg}`);
    if (process.env.STRICT_PROD_GUARD === 'true') throw new Error(msg);
  }
  let edition: Edition = explicit ? (requested as Edition) : cloudEntryExists() ? 'cloud' : 'community';
  let source: EditionState['source'] = explicit ? 'env' : edition === 'cloud' ? 'detected' : 'default';
  let cloud: CloudModule | null = null;
  if (edition === 'cloud') {
    try { cloud = loadCloud(); }
    catch (error) {
      console.warn('[HIGH] Cannot load cloud edition:', error instanceof Error ? error.message : 'unknown error');
      if (process.env.STRICT_PROD_GUARD === 'true') throw error;
      edition = 'community';
      source = 'fallback';
    }
  }
  const capabilities = { ...COMMUNITY };
  for (const key of Object.keys(COMMUNITY) as (keyof CapabilityMap)[]) {
    capabilities[key] = COMMUNITY[key] || (edition === 'cloud' && cloud?.capabilities?.[key] === true);
  }
  return state = Object.freeze({ edition, source, cloud, capabilities: Object.freeze(capabilities) });
}
export const editionState = () => state ?? initEdition();
export const getCloud = () => editionState().cloud;
export const getCapabilities = () => editionState().capabilities;
export function editionMeta(): Record<string, unknown> {
  const current = editionState();
  const freshBase = (): Record<string, unknown> => ({ edition: current.edition, capabilities: { ...current.capabilities } });
  if (current.edition !== 'cloud' || !current.cloud?.decorateMeta) return freshBase();
  try {
    const decorated = current.cloud.decorateMeta(freshBase());
    if (isPlainRecord(decorated) && isPlainRecord(decorated.cloud)) {
      const safeCloud = sanitizeCloudMeta(decorated.cloud);
      if (isPlainRecord(safeCloud)) {
        return { ...freshBase(), cloud: safeCloud };
      }
    }
  } catch (error) {
    console.warn('[edition] decorateMeta failed:', error instanceof Error ? error.message : 'unknown error');
  }
  return freshBase();
}
export function resetEditionForTest() { state = undefined; }
