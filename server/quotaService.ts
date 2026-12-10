import fs from 'fs/promises';
import { getCloud } from './edition';
import { CONFIG } from './config';
import { getConfigValue, listConfigsWithMeta, onConfigChange } from './configService';
import { getDb } from './db';

export interface EffectiveQuota {
  planCode: string;
  maxProjects: number;
  maxUploadBytes: number;
  maxStorageBytes: number;
  maxVersionsPerProject: number;
  versionRetentionDays: number;
  pinsPerVersion: number;
  aiTokensPerDay: number;
  customSlugAllowed: boolean;
  customDomainAllowed: boolean;
  brandBadgeForced: boolean;
  hideBadgeAllowed: boolean;
}

const cache = new Map<string, { until: number; quota: Promise<EffectiveQuota> }>();
export function invalidateQuotaCache(userId?: string): void {
  if (userId === undefined) cache.clear(); else cache.delete(userId);
}
onConfigChange(() => invalidateQuotaCache());

async function loadQuota(userId: string): Promise<EffectiveQuota> {
  const db = await getDb();
  const user = await db.get('SELECT plan_code, quota_overrides_json FROM users WHERE id=?', [userId]);
  const planCode = user?.plan_code || 'free';
  const tier = await db.get('SELECT * FROM plan_tiers WHERE code=?', [planCode]);
  const overrides = user?.quota_overrides_json && await getConfigValue('plan.quota_override_enabled')
    ? JSON.parse(user.quota_overrides_json) || {} : {};
  const tokenTier = ['pro', 'team'].includes(planCode) ? planCode : 'free';
  const uploadMb = overrides.maxUploadMb ?? tier?.max_upload_mb ?? await getConfigValue<number>(`upload.max_upload_mb_${planCode === 'free' ? 'free' : 'pro'}`);
  return {
    planCode, maxUploadBytes: overrides.maxUploadBytes ?? uploadMb * 2 ** 20,
    maxProjects: overrides.maxProjects ?? tier?.max_projects ?? CONFIG.FREE_PROJECT_QUOTA,
    maxStorageBytes: overrides.maxStorageBytes ?? tier?.max_storage_bytes ?? 2 ** 31,
    maxVersionsPerProject: overrides.maxVersionsPerProject ?? tier?.max_versions_per_project ?? 5,
    versionRetentionDays: overrides.versionRetentionDays ?? tier?.version_retention_days ?? 7,
    pinsPerVersion: overrides.pinsPerVersion ?? tier?.pins_per_version ?? await getConfigValue('feature.pins_per_version_limit'),
    aiTokensPerDay: overrides.aiTokensPerDay ?? tier?.ai_tokens_per_day ?? await getConfigValue(`ai.daily_tokens_${tokenTier}`),
    customSlugAllowed: overrides.customSlugAllowed ?? tier?.custom_slug_allowed ?? false,
    customDomainAllowed: overrides.customDomainAllowed ?? tier?.custom_domain_allowed ?? false,
    brandBadgeForced: overrides.brandBadgeForced ?? tier?.brand_badge_forced ?? true,
    hideBadgeAllowed: overrides.hideBadgeAllowed ?? overrides.hideBrandBadge ?? tier?.hide_badge_allowed ?? false
  };
}

export async function getUserEffectiveQuota(userId: string): Promise<EffectiveQuota> {
  let entry = cache.get(userId);
  if (!entry || entry.until <= Date.now()) {
    if (cache.size >= 10000) cache.delete(cache.keys().next().value!);
    entry = { until: Date.now() + 5000, quota: loadQuota(userId) };
    cache.set(userId, entry);
  }
  try {
    const quota = { ...await entry.quota };
    return getCloud()?.quota?.(quota, userId) ?? quota;
  }
  catch (error) { if (cache.get(userId) === entry) cache.delete(userId); throw error; }
}

export async function checkDiskFreeze(): Promise<{ frozen: boolean; usagePercent: number; freezePercent: number }> {
  const threshold = (await listConfigsWithMeta('storage')).find(item => item.key === 'storage.disk_freeze_percent');
  const freezePercent = threshold && threshold.source !== 'default' ? Number(threshold.value) : 95;
  try {
    const stats = await fs.statfs(CONFIG.DATA_DIR);
    const usagePercent = stats.blocks ? (1 - stats.bavail / stats.blocks) * 100 : 0;
    return { frozen: usagePercent >= freezePercent, usagePercent, freezePercent };
  } catch { return { frozen: false, usagePercent: 0, freezePercent }; }
}
