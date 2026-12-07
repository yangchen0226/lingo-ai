import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { BlockList, isIP } from 'net';
import type { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { hashPasswordAsync } from './auth';
import { writeAuditLog } from './auditService';
import { CONFIG, normalizeHost } from './config';
import { getDb, type DbSession } from './db';
import { computePermHash, hasPermission, ROLE_PERMISSIONS, type AdminRole, type Permission } from './rbac';

export interface AdminSessionUser {
  id: string;
  username: string;
  role: AdminRole;
  token_version: number;
  totp_enabled: boolean;
  ip_allowlist: string | null;
  sid: string;
}

export interface AdminAuthedRequest extends Request {
  admin?: AdminSessionUser;
  adminRequestId?: string;
  stepUpVerified?: boolean;
}

const absoluteMs = 8 * 3600_000;
const idleMs = 120 * 60_000;
const stepMs = 5 * 60_000;
const sessionAction = '__admin_session__';
const cookiePath = '/api/admin/v1';
const issuer = 'lingo-admin';
const audience = 'lingo-admin-api';
const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const production = () => process.env.NODE_ENV === 'production';
const strictProd = () => production() && process.env.STRICT_PROD_GUARD === 'true';
let localSigningSecret: string | undefined;

export function getAdminSigningSecret() {
  const secret = process.env.ADMIN_SESSION_SECRET;
  if (secret && secret !== CONFIG.JWT_SECRET) return secret;
  if (strictProd()) throw new Error('A distinct ADMIN_SESSION_SECRET is required');
  if (localSigningSecret) return localSigningSecret;
  const filename = path.join(CONFIG.DATA_DIR,'.admin-session-key');
  fs.mkdirSync(CONFIG.DATA_DIR,{recursive:true});
  if (!fs.existsSync(filename)) {
    const temporary = `${filename}.${crypto.randomUUID()}`;
    fs.writeFileSync(temporary,crypto.randomBytes(48).toString('base64url'),{mode:0o600,flag:'wx'});
    try { fs.linkSync(temporary,filename); }
    catch (error) { if ((error as NodeJS.ErrnoException).code!=='EEXIST') throw error; }
    finally { fs.unlinkSync(temporary); }
  }
  const stored = fs.readFileSync(filename,'utf8');
  if (!/^[\w-]{64}$/.test(stored)) throw new Error('Invalid local admin signing key');
  return localSigningSecret = stored;
}

export function computeAdminCsrfToken(sid: string) {
  return crypto.createHmac('sha256', getAdminSigningSecret()).update(`lingo-admin-csrf:v1:${sid}`).digest('base64url');
}

function masterKey(encoded = CONFIG.CONFIG_MASTER_KEY) {
  if (!encoded && !strictProd()) {
    const fallback = CONFIG.CONFIG_MASTER_KEY;
    const fbBytes = fallback ? Buffer.from(fallback, 'base64') : Buffer.alloc(0);
    if (fbBytes.length === 32 && fbBytes.toString('base64') === fallback) return fbBytes;
    return crypto.createHash('sha256').update(`admin-totp:${CONFIG.JWT_SECRET}`).digest();
  }
  const key = Buffer.from(encoded || '', 'base64');
  if (key.length !== 32 || key.toString('base64') !== encoded) throw new Error('CONFIG_MASTER_KEY must encode 32 bytes in base64');
  return key;
}

function keyId(key: Buffer) { return crypto.createHash('sha256').update(key).digest('hex').slice(0, 8); }

export function encryptTotpSecret(plain: string, adminId?: string): string {
  const key = masterKey();
  const nonce = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(adminId ? `lingo-admin-totp:v1:${adminId}` : 'lingo-admin-totp:v1'));
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['enc', 'v1', keyId(key), nonce.toString('base64'), cipher.getAuthTag().toString('base64'), ciphertext.toString('base64')].join(':');
}

export function decryptTotpSecret(enc: string, adminId?: string): string {
  const [prefix, version, fingerprint, iv, tag, ciphertext, extra] = enc.split(':');
  if (prefix !== 'enc' || version !== 'v1' || !iv || !tag || !ciphertext || extra !== undefined) throw new Error('Invalid TOTP envelope');
  let key = masterKey();
  if (keyId(key) !== fingerprint && CONFIG.CONFIG_MASTER_KEY_PREV) key = masterKey(CONFIG.CONFIG_MASTER_KEY_PREV);
  const nonce = Buffer.from(iv, 'base64'), authTag = Buffer.from(tag, 'base64');
  if (keyId(key) !== fingerprint || nonce.length !== 12 || authTag.length !== 16) throw new Error('Invalid TOTP key or envelope');
  const open = (aad: string) => {
    const cipher = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(aad));
    cipher.setAuthTag(authTag);
    return Buffer.concat([cipher.update(Buffer.from(ciphertext, 'base64')), cipher.final()]).toString('utf8');
  };
  if (adminId) try { return open(`lingo-admin-totp:v1:${adminId}`); } catch {}
  return open('lingo-admin-totp:v1');
}

export async function bootstrapSuperAdmin(): Promise<void> {
  const db = await getDb();
  const created = await db.transaction(async session => {
    if (db.engine === 'postgres') await session.run('SELECT pg_advisory_xact_lock(60311493)');
    if (await session.get("SELECT id FROM admin_users WHERE role = 'super_admin' LIMIT 1")) return false;
    const password = process.env.ADMIN_BOOTSTRAP_PASSWORD || (!strictProd() && 'LingoAdmin2026!');
    if (!password || (strictProd() && password === 'LingoAdmin2026!')) throw new Error('Set ADMIN_BOOTSTRAP_PASSWORD for initial provisioning');
    await session.run(`INSERT INTO admin_users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'super_admin', ?)`,
      [crypto.randomUUID(), process.env.ADMIN_BOOTSTRAP_USERNAME || 'admin', await hashPasswordAsync(password), Date.now()]);
    return true;
  });
  if (created) console.info('[admin] 首位超级管理员已创建。首次登录请绑定 TOTP。' +
    (!process.env.ADMIN_BOOTSTRAP_PASSWORD ? ' 本地开发密码为 LingoAdmin2026!，请及时修改。' : ' 请妥善保管恢复码。'));
}

function parseList(value: readonly string[] | string | null | undefined): readonly string[] {
  if (value == null) return [];
  if (typeof value !== 'string') return value;
  const text = value.trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    try {
      const items: unknown = JSON.parse(text);
      if (Array.isArray(items) && items.every(item => typeof item === 'string')) return items;
    } catch {}
    return ['invalid'];
  }
  return text.split(/[\s,]+/).filter(Boolean);
}

export function isIpAllowedByCidrList(ip: string, cidrs: readonly string[] | string | null): boolean {
  const list = parseList(cidrs);
  if (!list.length) return true;
  const addr = ip.split('%')[0];
  const family = isIP(addr);
  if (!family) return false;
  const block = new BlockList();
  for (const entry of list) {
    const [network, prefix, extra] = entry.trim().split('/');
    const version = isIP(network);
    if (!version || extra !== undefined) continue;
    const kind = version === 4 ? 'ipv4' : 'ipv6';
    if (prefix === undefined) block.addAddress(network, kind);
    else if (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (version === 4 ? 32 : 128)) block.addSubnet(network, Number(prefix), kind);
  }
  return block.check(addr, family === 4 ? 'ipv4' : 'ipv6');
}

function requestId(req: AdminAuthedRequest) { return req.adminRequestId ??= crypto.randomUUID(); }

function deny(req: AdminAuthedRequest, res: Response, status: number, code: string) {
  res.status(status).json({ code, message: code, data: null, request_id: requestId(req) });
}

function remoteAddress(req: Request) { return req.ip || req.socket.remoteAddress || ''; }

export async function checkAdminIpAllowlist(req: AdminAuthedRequest, res: Response, next: NextFunction) {
  try {
    const global = await (await getDb()).get<{ value_text: string | null }>('SELECT value_text FROM system_configs WHERE config_key = ?', ['admin.ip_allowlist']);
    const ip = remoteAddress(req);
    if (!isIpAllowedByCidrList(ip, global?.value_text ?? process.env.ADMIN_IP_ALLOWLIST ?? '') ||
        !isIpAllowedByCidrList(ip, req.admin?.ip_allowlist ?? null)) return void res.sendStatus(404);
    requestId(req);
    next();
  } catch (error) { next(error); }
}

function usesSharedOrigin() {
  const admin = process.env.ADMIN_ORIGIN;
  if (!admin) return true;
  const host = new URL(admin).origin;
  const origins = [process.env.APP_ORIGIN || process.env.PUBLIC_BASE_URL, process.env.PREVIEW_ORIGIN].filter(Boolean);
  return !origins.length || origins.some(origin => new URL(origin!).origin === host);
}

function isRead(req: Request) { return ['GET', 'HEAD', 'OPTIONS'].includes(req.method); }

export function enforceAdminOrigin(req: AdminAuthedRequest, res: Response, next: NextFunction) {
  let origin: URL;
  try {
    const host = req.get('host');
    if (!host || (!process.env.ADMIN_ORIGIN && strictProd())) return void res.sendStatus(404);
    origin = new URL(process.env.ADMIN_ORIGIN || `${req.protocol}://${host}`);
    if (!process.env.ADMIN_ORIGIN && !['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) return void res.sendStatus(404);
    if (normalizeHost(host) !== normalizeHost(origin.host)) return void res.sendStatus(404);
  } catch { return void res.sendStatus(404); }
  const source = req.get('origin'), site = req.get('sec-fetch-site');
  if ((source !== undefined && source !== origin.origin) || (site !== undefined && site !== 'same-origin' && site !== 'none') ||
      (!isRead(req) && !source)) return deny(req, res, 403, 'ADMIN_ORIGIN_DENIED');
  const mediaType = req.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (!isRead(req) && mediaType !== 'application/json') {
    return deny(req, res, 415, 'ADMIN_CONTENT_TYPE_REQUIRED');
  }
  next();
}

export async function mintAdminToken(admin: Pick<AdminSessionUser, 'id' | 'role' | 'token_version'>, sid = crypto.randomUUID()): Promise<string> {
  const now = Date.now();
  const token = jwt.sign({ sub: admin.id, role: admin.role, perm_hash: computePermHash(admin.role), tv: admin.token_version, sid },
    getAdminSigningSecret(), { expiresIn: '8h', algorithm: 'HS256', issuer, audience });
  const db = await getDb();
  await db.transaction(async session => {
    await session.run('DELETE FROM admin_stepup_tokens WHERE expires_at <= ?', [now]);
    await session.run('INSERT INTO admin_stepup_tokens (id, admin_id, action, expires_at) VALUES (?, ?, ?, ?)',
      [`session:${sid}`, admin.id, sessionAction, now + idleMs]);
  });
  return token;
}

function cookieOptions(req?: Request) {
  return { httpOnly: true, sameSite: 'strict' as const, path: cookiePath,
    secure: strictProd() || !!req?.secure || req?.headers['x-forwarded-proto'] === 'https' };
}
export function setAdminCookie(res: Response, token: string, req: Request = res.req) {
  res.cookie('admin_session', token, { ...cookieOptions(req), maxAge: absoluteMs });
}
export function clearAdminCookie(res: Response, req: Request = res.req) {
  res.clearCookie('admin_session', cookieOptions(req));
}

export async function revokeAdminSession(admin: Pick<AdminSessionUser, 'id' | 'sid'>): Promise<void> {
  await (await getDb()).run('DELETE FROM admin_stepup_tokens WHERE id = ? AND admin_id = ? AND action = ?',
    [`session:${admin.sid}`, admin.id, sessionAction]);
}

export async function attachAdminAuth(req: AdminAuthedRequest, res: Response, next: NextFunction) {
  delete req.admin;
  req.stepUpVerified = false;
  requestId(req);
  const bearer = req.get('authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
  const header = req.get('x-admin-token');
  const cookie = req.cookies?.admin_session;
  const token = cookie ?? bearer;
  if (!token) return next();
  let claims: jwt.JwtPayload;
  try {
    claims = jwt.verify(token, getAdminSigningSecret(), { algorithms: ['HS256'], issuer, audience, maxAge: '8h' }) as jwt.JwtPayload;
  } catch { return next(); }
  if (typeof claims.sub !== 'string' || typeof claims.sid !== 'string' || !Number.isSafeInteger(claims.tv) ||
      !Object.hasOwn(ROLE_PERMISSIONS, claims.role) || claims.perm_hash !== computePermHash(claims.role)) return next();
  if (cookie && (header !== undefined || usesSharedOrigin() || !isRead(req))) {
    const supplied = Buffer.from(header || '');
    const expected = Buffer.from(computeAdminCsrfToken(claims.sid));
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return next();
  }
  try {
    const db = await getDb();
    const admin = await db.get<Omit<AdminSessionUser, 'sid'> & {status: string}>(`SELECT id, username, role, token_version, totp_enabled, ip_allowlist, status
      FROM admin_users WHERE id = ?`, [claims.sub]);
    if (!admin || admin.status !== 'active' || !admin.totp_enabled || admin.role !== claims.role || admin.token_version !== claims.tv) return next();
    if (!isIpAllowedByCidrList(remoteAddress(req), admin.ip_allowlist)) return void res.sendStatus(404);
    const now = Date.now(), expiresAt = Math.min(now + idleMs, claims.exp! * 1000);
    const active = await db.transaction(session => session.get(`UPDATE admin_stepup_tokens SET expires_at = ?
      WHERE id = ? AND admin_id = ? AND action = ? AND expires_at > ? RETURNING id`,
      [expiresAt, `session:${claims.sid}`, admin.id, sessionAction, now]));
    if (active) req.admin = { ...admin, sid: claims.sid };
    next();
  } catch (error) { next(error); }
}

export function requireAdminAuth(req: AdminAuthedRequest, res: Response, next: NextFunction) {
  if (!req.admin) return deny(req, res, 401, 'ADMIN_AUTH_REQUIRED');
  next();
}

export function requireAdminPermission(perm: Permission) {
  return async (req: AdminAuthedRequest, res: Response, next: NextFunction) => {
    if (!req.admin) return deny(req, res, 401, 'ADMIN_AUTH_REQUIRED');
    if (hasPermission(req.admin.role, perm)) return next();
    try {
      await writeAuditLog({ actorAdminId: req.admin.id, actorRole: req.admin.role, action: perm, resourceType: perm.split(':')[0],
        resourceId: req.params.id, requestId: requestId(req), ip: remoteAddress(req), userAgent: req.get('user-agent'), result: 'denied' });
      deny(req, res, 403, 'ADMIN_PERMISSION_DENIED');
    } catch (error) { next(error); }
  };
}

export async function mintStepUpToken(adminId: string, action: string, resourceId: string | null = null, session?: DbSession): Promise<string> {
  if (!action || action === sessionAction) throw new Error('Invalid step-up action');
  const token = crypto.randomBytes(32).toString('base64url');
  await (session ?? await getDb()).run('INSERT INTO admin_stepup_tokens (id, admin_id, action, resource_id, expires_at) VALUES (?, ?, ?, ?, ?)',
    [digest(token), adminId, action, resourceId, Date.now() + stepMs]);
  return token;
}

export async function consumeStepUpToken(token: string, adminId: string, action: string, resourceId: string | null = null): Promise<boolean> {
  if (!/^[a-zA-Z0-9_-]{43}$/.test(token) || !action || action === sessionAction) return false;
  const now = Date.now();
  const record = await (await getDb()).transaction(session => session.get(`UPDATE admin_stepup_tokens SET used_at = ? WHERE id = ? AND admin_id = ?
    AND action = ? AND ${resourceId === null ? 'resource_id IS NULL' : 'resource_id = ?'} AND expires_at > ? AND used_at IS NULL RETURNING id`,
    [now, digest(token), adminId, action, ...(resourceId === null ? [] : [resourceId]), now]));
  return !!record;
}

function targetResource(req: AdminAuthedRequest): string | null {
  return req.params.id ?? req.params.key ?? req.params.version ?? req.params.code ?? req.params.rule ?? req.body?.resource_id ?? req.body?.resourceId ?? null;
}

export function requireAdminStepUp(action: string, resolveResource: (req: AdminAuthedRequest) => string | null = targetResource) {
  return async (req: AdminAuthedRequest, res: Response, next: NextFunction) => {
    if (!req.admin) return deny(req, res, 401, 'ADMIN_AUTH_REQUIRED');
    const reason = req.body?.operation_reason ?? req.body?.operationReason ?? req.body?.reason;
    if (typeof reason !== 'string' || [...reason.trim()].length < 10) return deny(req, res, 400, 'ADMIN_OPERATION_REASON_REQUIRED');
    try {
      const verified = await consumeStepUpToken(req.get('x-stepup-token') || '', req.admin.id, action, resolveResource(req));
      if (!verified) return deny(req, res, 403, 'ADMIN_STEPUP_REQUIRED');
      req.stepUpVerified = true;
      next();
    } catch (error) { next(error); }
  };
}
