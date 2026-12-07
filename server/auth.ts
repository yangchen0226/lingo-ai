import crypto from 'crypto';
import { promisify } from 'util';
import jwt from 'jsonwebtoken';
import { Request, Response, NextFunction } from 'express';
import { CONFIG } from './config';
import { getDb } from './db';

export interface AuthUser {
  id: string;
  phone: string | null;
  email: string | null;
  nickname: string;
  plan: 'free' | 'pro' | 'team';
  is_verified: boolean;
  preferred_lang: 'zh' | 'en';
  has_password?: boolean;
}

export interface AuthedRequest extends Request {
  user?: AuthUser | null;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPassword(password: string, storedHash: string): boolean {
  const [salt, key] = storedHash.split(':');
  if (!salt || !/^[a-f\d]{128}$/i.test(key)) return false;
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(key, 'hex'), Buffer.from(derived, 'hex'));
}

const scryptAsync = promisify(crypto.scrypt);

export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scryptAsync(password, salt, 64) as Buffer;
  return `${salt}:${derived.toString('hex')}`;
}

export async function verifyPasswordAsync(password: string, storedHash: string): Promise<boolean> {
  const [salt, key] = storedHash.split(':');
  if (!salt || !/^[a-f\d]{128}$/i.test(key)) return false;
  const derived = await scryptAsync(password, salt, 64) as Buffer;
  return crypto.timingSafeEqual(Buffer.from(key, 'hex'), derived);
}

export function normalizeEmail(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export function isValidEmail(email: string): boolean {
  if (email.length < 5 || email.length > 120 || /\s/.test(email)) return false;
  const [local, domain, ...extra] = email.split('@');
  return !extra.length && /^[a-z\d!#$%&'*+\/=?^_`{|}~-]+(?:\.[a-z\d!#$%&'*+\/=?^_`{|}~-]+)*$/i.test(local)
    && local.length <= 64 && /^(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+[a-z]{2,63}$/i.test(domain ?? '');
}

export function maskEmail(email?: string | null): string {
  const normalized = normalizeEmail(email);
  const separator = normalized.indexOf('@');
  return separator > 0 ? `${normalized.slice(0, Math.min(2, separator))}***${normalized.slice(separator)}` : '';
}

export function maskPhone(phone?: string | null): string {
  const clean = (phone ?? '').replace(/\s+/g, '');
  if (clean.length >= 7) {
    return `${clean.slice(0, 3)}****${clean.slice(-4)}`;
  }
  return clean;
}

export function signAuthToken(userId: string, tokenVersion = 0): string {
  return jwt.sign({ sub: userId, tv: tokenVersion }, CONFIG.JWT_SECRET, { expiresIn: '30d' });
}

export function setAuthCookie(res: Response, token: string, req: Request = res.req) {
  // Scoped strictly to /api so hosted prototype JS under /s/:slug cannot read session cookies
  res.cookie('lingo_session', token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: !!req?.secure || req?.headers['x-forwarded-proto'] === 'https' || process.env.COOKIE_SECURE === 'true',
    path: '/api',
    maxAge: 30 * 24 * 3600 * 1000
  });
}

export function clearAuthCookie(res: Response) {
  res.clearCookie('lingo_session', { path: '/api' });
}

export async function attachOptionalUser(req: AuthedRequest, _res: Response, next: NextFunction) {
  try {
    const bearer = req.headers.authorization?.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null;
    const token = bearer || req.cookies?.lingo_session;
    if (!token) {
      req.user = null;
      return next();
    }
    const payload = jwt.verify(token, CONFIG.JWT_SECRET, { algorithms: ['HS256'] }) as { sub: string; tv?: number };
    const db = await getDb();
    const user = await db.get<AuthUser & { status?: string; token_version?: number; deleted_at?:number }>(
      `SELECT * FROM users WHERE id = ?`,
      [payload.sub]
    );
    req.user = null;
    if (user && !user.deleted_at && (user.status === undefined || user.status === 'active') &&
        (payload.tv ?? 0) === (user.token_version ?? 0)) {
      const { id, phone, email, nickname, plan, is_verified, preferred_lang } = user;
      req.user = { id, phone, email, nickname, plan, is_verified, preferred_lang };
    }
  } catch {
    req.user = null;
  }
  next();
}

export function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.user) {
    return res.status(401).json({ error: 'AUTH_REQUIRED', message: '请先登录 Lingo AI' });
  }
  next();
}

export function signVisitorPasscodeCookie(projectId: string, passcode: string): string {
  return crypto
    .createHmac('sha256', CONFIG.PASSCODE_SIGN_SECRET)
    .update(`${projectId}:${passcode}`)
    .digest('hex')
    .slice(0, 32);
}

const VISITOR_CAPABILITY_TTL_MS = 4 * 3600 * 1000;
const VISITOR_CAPABILITY_CLOCK_SKEW_MS = 60 * 1000;

function visitorCapabilityMac(projectId: string, passcode: string, expiresAt: number) {
  return crypto.createHmac('sha256', CONFIG.PASSCODE_SIGN_SECRET)
    .update(`visitor-cap:v1:${projectId}:${passcode}:${expiresAt}`).digest();
}

export function signVisitorCapabilityToken(projectId: string, passcode: string, ttlMs = VISITOR_CAPABILITY_TTL_MS): string {
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > VISITOR_CAPABILITY_TTL_MS) throw new RangeError('Invalid visitor capability TTL');
  const expiresAt = Date.now() + ttlMs;
  return `v1.${expiresAt}.${visitorCapabilityMac(projectId, passcode, expiresAt).toString('hex')}`;
}

export function verifyVisitorCapabilityToken(token: string | undefined, projectId: string, passcode: string): boolean {
  const match = /^v1\.([1-9]\d{0,14})\.([0-9a-f]{64})$/.exec(token || '');
  if (!match) return false;
  const expiresAt = Number(match[1]);
  const now = Date.now();
  if (expiresAt <= now || expiresAt > now + VISITOR_CAPABILITY_TTL_MS + VISITOR_CAPABILITY_CLOCK_SKEW_MS) return false;
  return crypto.timingSafeEqual(Buffer.from(match[2], 'hex'), visitorCapabilityMac(projectId, passcode, expiresAt));
}

export function httpOrigin(value: string): string {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : '';
  } catch { return ''; }
}

export function visitorCors(req: Request, res: Response, next: NextFunction) {
  const origin = req.get('origin');
  if (req.path.endsWith('/public-manifest')) res.setHeader('Cache-Control', 'no-store');
  res.vary('Origin');
  if (origin && (origin === 'null' || origin === httpOrigin(CONFIG.PREVIEW_ORIGIN) || origin === httpOrigin(CONFIG.APP_ORIGIN))) {
    res.set({
      'Access-Control-Allow-Origin': origin === 'null' ? '*' : origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Lingo-Visitor-Token',
      'Access-Control-Max-Age': '600'
    });
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}
