import crypto from 'crypto';
import type { Request } from 'express';
import type { AuthUser } from './auth';
import { getDb } from './db';

export const defaultScopes = ['mcp:read', 'mcp:write'];
export type Account = AuthUser & { status: string; token_version: number; deleted_at: number | null; banned_until: number | null };
export function accountBlockedFields(status: string | null | undefined, bannedUntil: number | null | undefined, deletedAt: number | null | undefined) {
  return deletedAt != null || status === 'banned_permanent' ||
    (status === 'banned_temp' && (!bannedUntil || bannedUntil > Date.now()));
}
export function accountBlocked(user: Account) {
  return accountBlockedFields(user.status, user.banned_until, user.deleted_at);
}
export class BlockedAccount extends Error {}
export function headerToken(req: Request) {
  return req.get('authorization')?.match(/^Bearer (\S+)$/i)?.[1] || req.get('x-lingo-token');
}
export function patFailureKey(req: Request) {
  return `pat:fail:ip:${req.ip || req.socket.remoteAddress || 'unknown'}`;
}
export function hashToken(token: string) {
  return crypto.createHash('sha256').update(token).digest('hex');
}
export async function verifyPat(rawToken: string) {
  if (!/^lgp_[A-Za-z0-9_-]{48}$/.test(rawToken)) return null;
  const db = await getDb();
  const hash = hashToken(rawToken);
  const token = await db.get('SELECT * FROM user_api_tokens WHERE token_hash=?', [hash]);
  if (!token || token.revoked_at !== null || (token.expires_at !== null && token.expires_at <= Date.now())) return null;
  const digest = Buffer.from(hash, 'hex');
  const storedDigest = typeof token.token_hash === 'string' ? Buffer.from(token.token_hash, 'hex') : Buffer.alloc(0);
  if (storedDigest.length !== digest.length || !crypto.timingSafeEqual(digest, storedDigest)) return null;
  const user = await db.get<Account>('SELECT id,phone,email,nickname,plan,is_verified,preferred_lang,status,token_version,deleted_at,banned_until FROM users WHERE id=?', [token.user_id]);
  if (!user) return null;
  if (accountBlocked(user)) throw new BlockedAccount();
  if (!['active', 'banned_temp'].includes(user.status ?? 'active')) return null;
  return { user, tokenId: String(token.id), scopes: String(token.scopes).split(',').filter(Boolean), expiresAt: token.expires_at };
}

const recentlyUsed = new Map<string, number>();
export function touchPatLastUsed(tokenId: string) {
  const now = Date.now();
  if (now - (recentlyUsed.get(tokenId) ?? 0) < 60_000) return;
  if (recentlyUsed.size >= 10_000) recentlyUsed.delete(recentlyUsed.keys().next().value!);
  recentlyUsed.set(tokenId, now);
  void getDb().then(db => db.run('UPDATE user_api_tokens SET last_used_at=? WHERE id=? AND (last_used_at IS NULL OR last_used_at < ?)',
    [now, tokenId, now - 60_000])).catch(() => {});
}
