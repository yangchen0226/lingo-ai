import crypto from 'crypto';
import { CONFIG, normalizeHost } from './config';
import { getDb } from './db';
import { accountBlockedFields, hashToken } from './pat';

export const SHARE_KEY_RE = /^lgs_[A-Za-z0-9_-]{48}$/;
export function generateShareKey(): string {
  return `lgs_${crypto.randomBytes(36).toString('base64url')}`;
}

export function parseShareRef(raw: unknown, fallbackBaseUrl?: string): { slug: string } | null {
  if (typeof raw !== 'string' || /[\x00-\x1f\x7f]/.test(raw)) return null;
  const ref = raw.trim();
  if (!ref || ref.length > 2048) return null;
  if (/^[a-z0-9][a-z0-9-]{0,63}$/i.test(ref)) return { slug: ref.toLowerCase() };
  let pathname = ref.split(/[?#]/, 1)[0];
  if (pathname.includes('\\') || pathname.replace(/%2e/ig,'.').split('/').includes('..')) return null;
  if (/^https?:\/\//i.test(ref)) {
    let url: URL;
    try { url = new URL(ref); } catch { return null; }
    if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) return null;
    const origins = [CONFIG.APP_ORIGIN, CONFIG.PREVIEW_ORIGIN, CONFIG.PUBLIC_BASE_URL, fallbackBaseUrl].flatMap(origin => {
      if (!origin) return [];
      try {
        const allowed = new URL(origin);
        return [{ protocol: allowed.protocol, host: normalizeHost(allowed.host) }];
      } catch { return []; }
    });
    const matches = origins.filter(origin => origin.host === normalizeHost(url.host));
    if (!matches.length || (CONFIG.IS_PROD && matches.some(origin => origin.protocol === 'https:') && url.protocol !== 'https:')) return null;
    pathname = pathname.replace(/^https?:\/\/[^/]+/i, '');
  }
  const match = /^\/p\/([a-z0-9][a-z0-9-]{0,63})\/?$/i.exec(pathname) ?? /^\/s\/([a-z0-9][a-z0-9-]{0,63})(?:\/|$)/i.exec(pathname);
  return match ? { slug: match[1].toLowerCase() } : null;
}

export interface ShareProjectRow {
  id: string; slug: string; name: string; owner_id: string; current_version: number;
  status: string; deleted_at: number | null; expires_at: number | null; source_pull_enabled: boolean;
  source_pull_key_hash: string | null; source_pull_key_prefix: string | null;
  source_pull_key_created_at: number | null; source_pull_key_last_used_at: number | null;
  owner_status?: string | null; owner_banned_until?: number | null; owner_deleted_at?: number | null;
}

const projectSelect = `SELECT p.id,p.slug,p.name,p.owner_id,p.current_version,p.status,p.deleted_at,p.expires_at,
  p.source_pull_enabled,p.source_pull_key_hash,p.source_pull_key_prefix,p.source_pull_key_created_at,p.source_pull_key_last_used_at,
  u.status AS owner_status,u.banned_until AS owner_banned_until,u.deleted_at AS owner_deleted_at
  FROM projects p INNER JOIN users u ON u.id = p.owner_id`;

export async function projectByShareHash(hash: string) {
  return (await getDb()).get<ShareProjectRow>(`${projectSelect} WHERE p.source_pull_key_hash = ?`, [hash]);
}
export function verifyShareKey(project: ShareProjectRow, raw: string): boolean {
  const hash = project.source_pull_key_hash;
  return SHARE_KEY_RE.test(raw) && typeof hash === 'string' && /^[a-f0-9]{64}$/i.test(hash) &&
    crypto.timingSafeEqual(Buffer.from(hashToken(raw), 'hex'), Buffer.from(hash, 'hex'));
}
export async function eligibleShareProject(project: ShareProjectRow | null) {
  if (!project || project.deleted_at != null || project.status !== 'active' ||
      (project.expires_at != null && project.expires_at <= Date.now()) || !project.source_pull_enabled || !project.source_pull_key_hash ||
      !project.owner_status || !['active','banned_temp'].includes(project.owner_status) ||
      accountBlockedFields(project.owner_status, project.owner_banned_until, project.owner_deleted_at)) return null;
  const version = await (await getDb()).get('SELECT * FROM project_versions WHERE project_id = ? AND version_num = ? AND is_purged = FALSE',
    [project.id, project.current_version]);
  return version ? { project, version } : null;
}

export async function authenticateShareProject(token: string, slug?: string) {
  const row = SHARE_KEY_RE.test(token) ? await projectByShareHash(hashToken(token)) : null;
  if (!row || !verifyShareKey(row,token) || (slug !== undefined && row.slug.toLowerCase() !== slug)) return null;
  return eligibleShareProject(row);
}

const recentlyUsed = new Map<string, { keyHash:string; at:number }>();
export function resetShareKeyUsage(projectId?: string) {
  if (projectId === undefined) recentlyUsed.clear();
  else recentlyUsed.delete(projectId);
}
export function touchShareKeyUsed(projectId: string, keyHash: string): void {
  const now = Date.now();
  const previous = recentlyUsed.get(projectId);
  if (previous?.keyHash === keyHash && now - previous.at < 60_000) return;
  if (recentlyUsed.size >= 10_000) recentlyUsed.delete(recentlyUsed.keys().next().value!);
  recentlyUsed.set(projectId, {keyHash, at:now});
  void getDb().then(db => db.run('UPDATE projects SET source_pull_key_last_used_at = ? WHERE id = ? AND source_pull_key_hash = ?',
    [now, projectId, keyHash])).catch(() => {});
}
export function shareFailureKey(ip: string) { return `sharepull:fail:ip:${ip || 'unknown'}`; }
