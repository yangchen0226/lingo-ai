import path from 'path';
import { createHash } from 'crypto';

const devOnlyMasterKey = createHash('sha256').update('lingo-ai:dev-only:local-config').digest('base64');
export const startupWarnings: string[] = [];

export const CONFIG = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  IS_PROD: process.env.NODE_ENV === 'production',
  APP_ORIGIN: process.env.APP_ORIGIN || process.env.PUBLIC_BASE_URL || '',
  PREVIEW_ORIGIN: process.env.PREVIEW_ORIGIN || '',
  ADMIN_ORIGIN: process.env.ADMIN_ORIGIN || '',
  CONFIG_MASTER_KEY: process.env.CONFIG_MASTER_KEY || (process.env.STRICT_PROD_GUARD === 'true' ? '' : devOnlyMasterKey),
  CONFIG_MASTER_KEY_PREV: process.env.CONFIG_MASTER_KEY_PREV || '',
  ADMIN_SESSION_SECRET: process.env.ADMIN_SESSION_SECRET || '',
  ADMIN_BOOTSTRAP_USERNAME: process.env.ADMIN_BOOTSTRAP_USERNAME || 'admin',
  ADMIN_BOOTSTRAP_PASSWORD: process.env.ADMIN_BOOTSTRAP_PASSWORD || '',
  PG_POOL_MAX: Number(process.env.PG_POOL_MAX || 20),
  PG_POOL_IDLE_TIMEOUT_MS: Number(process.env.PG_POOL_IDLE_TIMEOUT_MS || 30000),
  PG_POOL_CONNECT_TIMEOUT_MS: Number(process.env.PG_POOL_CONNECT_TIMEOUT_MS || 5000),
  startupWarnings,
  PORT: Number(process.env.PORT || 3100),
  PUBLIC_BASE_URL: process.env.PUBLIC_BASE_URL || '',
  JWT_SECRET: process.env.JWT_SECRET || 'lingo-ai-prod-change-me-secret-2026',
  PASSCODE_SIGN_SECRET: process.env.PASSCODE_SIGN_SECRET || 'lingo-ai-visitor-gate-secret-2026',
  DATABASE_URL: process.env.DATABASE_URL || '',
  DATA_DIR: path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data')),
  get STORAGE_DIR() {
    return path.join(this.DATA_DIR, 'storage');
  },
  MAX_UPLOAD_BYTES_FREE: Number(process.env.MAX_UPLOAD_MB_FREE || 50) * 1024 * 1024,
  MAX_UPLOAD_BYTES_PRO: Number(process.env.MAX_UPLOAD_MB_PRO || 200) * 1024 * 1024,
  MAX_UNZIPPED_BYTES: 200 * 1024 * 1024,
  MAX_ZIP_FILES: 2000,
  STAGING_TTL_MS: 30 * 60 * 1000, // 30 minutes for unauthenticated staging packages
  FREE_PROJECT_QUOTA: Number(process.env.FREE_PROJECT_QUOTA || 5),
  PRO_PROJECT_QUOTA: 9999,
  // Abuse protection switches (disable only in local debugging / automated suites)
  RATE_LIMIT_ENABLED: process.env.RATE_LIMIT_ENABLED !== 'false',
  // Optional OpenAI-compatible LLM endpoint (DeepSeek / Qwen / OpenAI / NewAPI)
  LLM_API_KEY: process.env.LLM_API_KEY || '',
  LLM_BASE_URL: (process.env.LLM_BASE_URL || 'https://api.deepseek.com/v1').replace(/\/$/, ''),
  LLM_MODEL: process.env.LLM_MODEL || 'deepseek-v4.1-flash',
  // Performance & Storage feature flags (all opt-in / graceful-fallback)
  NGINX_ACCEL_PREFIX: (process.env.NGINX_ACCEL_PREFIX || '').replace(/\/+$/, ''),
  SQLITE_ENGINE: process.env.SQLITE_ENGINE || 'auto',
  DERIVATIVES_ENABLED: process.env.DERIVATIVES_ENABLED !== 'false',
  CAS_DEDUP_ENABLED: process.env.CAS_DEDUP_ENABLED !== 'false'
};

export function isStrongSigningSecret(value: string): boolean {
  const bytes = Buffer.from(value);
  const counts = new Map<number, number>();
  for (const byte of bytes) counts.set(byte, (counts.get(byte) || 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) entropy -= count * Math.log2(count / bytes.length);
  return bytes.length >= 32 && bytes.length <= 128 && entropy >= 128 &&
    !['lingo-ai-prod-change-me-secret-2026', 'lingo-ai-visitor-gate-secret-2026', 'lingo-ai-change-this-jwt-secret-2026', 'lingo-ai-change-this-gate-secret-2026'].includes(value);
}

function httpsOrigin(raw: string): URL | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && url.origin === raw.replace(/\/$/, '')) return url;
  } catch { return undefined; }
}

export function normalizeHost(host: string | undefined): string {
  if (!host) return '';
  return host.trim().toLowerCase().replace(/\.+(?=:|$)/, '').replace(/:443$/, '');
}

let cachedOriginKey = '';
let cachedIsolated = false;
let cachedPreviewHost = '';

function refreshOriginCache() {
  const key = `${CONFIG.IS_PROD ? 1 : 0}\0${CONFIG.APP_ORIGIN}\0${CONFIG.PREVIEW_ORIGIN}\0${CONFIG.ADMIN_ORIGIN}`;
  if (key === cachedOriginKey) return;
  cachedOriginKey = key;
  if (!CONFIG.IS_PROD) {
    cachedIsolated = false;
    cachedPreviewHost = '';
    return;
  }
  const app = httpsOrigin(CONFIG.APP_ORIGIN);
  const preview = httpsOrigin(CONFIG.PREVIEW_ORIGIN);
  const admin = httpsOrigin(CONFIG.ADMIN_ORIGIN);
  const previewHost = preview ? normalizeHost(preview.host) : '';
  cachedIsolated = !!(
    app &&
    preview &&
    previewHost !== normalizeHost(app.host) &&
    (!CONFIG.ADMIN_ORIGIN || (admin && previewHost !== normalizeHost(admin.host)))
  );
  cachedPreviewHost = cachedIsolated ? previewHost : '';
}

export function isIsolatedPreviewOrigin(): boolean {
  refreshOriginCache();
  return cachedIsolated;
}

export function isPreviewHost(host: string | undefined): boolean {
  refreshOriginCache();
  return cachedIsolated && normalizeHost(host) === cachedPreviewHost;
}

export function validateProductionStartupConfig() {
  const warnings: string[] = [];
  if (CONFIG.IS_PROD) {
    const secrets = ['JWT_SECRET', 'PASSCODE_SIGN_SECRET', 'ADMIN_SESSION_SECRET'] as const;
    for (const key of secrets) if (!isStrongSigningSecret(CONFIG[key])) warnings.push(`${key} 需要独立的高强度密钥`);
    if (new Set(secrets.map(key => CONFIG[key])).size !== secrets.length) warnings.push('会话和口令签名密钥不得共用');
    for (const [key, val] of [['CONFIG_MASTER_KEY', CONFIG.CONFIG_MASTER_KEY], ['CONFIG_MASTER_KEY_PREV', CONFIG.CONFIG_MASTER_KEY_PREV]]) {
      if (!val && key.endsWith('_PREV')) continue;
      const bytes = Buffer.from(val, 'base64');
      if (bytes.length !== 32 || bytes.toString('base64') !== val || val === devOnlyMasterKey) warnings.push(`${key} 需要生产专用的 32 字节 Base64 密钥`);
    }
    const hosts: Record<string, string> = {};
    for (const key of ['APP_ORIGIN', 'PREVIEW_ORIGIN', 'ADMIN_ORIGIN'] as const) {
      const url = httpsOrigin(CONFIG[key]);
      if (url) hosts[key] = normalizeHost(url.host);
      else warnings.push(`${key} 需要有效的 HTTPS Origin`);
    }
    if (hosts.PREVIEW_ORIGIN && [hosts.APP_ORIGIN,hosts.ADMIN_ORIGIN].includes(hosts.PREVIEW_ORIGIN)) warnings.push('原型预览域必须独立于主站和后台');
    if (hosts.APP_ORIGIN && hosts.APP_ORIGIN === hosts.ADMIN_ORIGIN) console.info('[INFO] 主站与后台共用 Origin，后台已启用双提交 CSRF 防护');
  }
  if (warnings.join() !== startupWarnings.join()) for (const warning of warnings) console.warn(`[HIGH] ${warning}`);
  startupWarnings.splice(0, startupWarnings.length, ...warnings);
  if (warnings.length && process.env.STRICT_PROD_GUARD === 'true') throw new Error(warnings.join('；'));
  return { ok: !warnings.length, startupWarnings: [...warnings] };
}

validateProductionStartupConfig();
