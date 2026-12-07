import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { isIP } from 'net';
import { CONFIG } from './config';
import { getDb } from './db';
import type { AdminRole } from './rbac';

export interface AuditLogInput {
  actorAdminId?: string | null;
  actorRole?: AdminRole | 'system' | null;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  before?: unknown;
  after?: unknown;
  operationReason?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  requestId?: string;
  stepupVerified?: boolean;
  result: string;
}

export interface AuditLogFilters {
  actorAdminId?: string;
  action?: string;
  resourceType?: string;
  resourceId?: string;
  result?: string;
  from?: number | string;
  to?: number | string;
  page?: number;
  pageSize?: number;
}

const safeCounts = new Set(['max_tokens', 'token_version', 'prompt_tokens', 'completion_tokens', 'total_tokens', 'token_count']);
const keyLists = new Set(['changedkeys','pendingapplykeys','updatedkeys','importedkeys','resetkeys']);

export function maskSensitiveObject(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(maskSensitiveObject);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const sensitive = /(secret|key|password|token|dsn|webhook|pass)/i.test(key);
    const name = key.toLowerCase();
    const metadata = (safeCounts.has(name) && typeof item === 'number') || (['configkey','scenekey'].includes(name) && typeof item === 'string') ||
      (['keychanged','single_admin_bypass_2p'].includes(name) && typeof item==='boolean') ||
      (keyLists.has(name) && Array.isArray(item) && item.every(value => typeof value === 'string')) ||
      (['passcode_enabled','passcodeenabled'].includes(name) && typeof item === 'boolean');
    return [key, sensitive && !metadata ? '***' : maskSensitiveObject(item)];
  }));
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  });
}

function maskedIp(ip?: string | null): string | null {
  if (!ip) return null;
  const address = ip.replace(/^::ffff:(?=\d+\.)/i, '');
  if (isIP(address) === 4) return address.replace(/\.\d+$/, '.0/24');
  if (isIP(address) === 6) {
    const prefix = new URL(`http://[${address.split('%')[0]}]`).hostname.slice(1, -1).split('::')[0].split(':');
    return `${[0, 1, 2].map(index => prefix[index] || '0').join(':')}::/48`;
  }
  return null;
}

const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const snapshot = (value: unknown) => value == null ? null : canonicalJson(maskSensitiveObject(value));

function auditPayload(entry: AuditLogInput) {
  return {
    id: crypto.randomUUID() as string, actor_admin_id: entry.actorAdminId ?? 'system', actor_role: entry.actorRole ?? 'system',
    action: entry.action, resource_type: entry.resourceType, resource_id: entry.resourceId ?? null,
    before_json: snapshot(entry.before), after_json: snapshot(entry.after), operation_reason: entry.operationReason ?? null,
    ip_masked: maskedIp(entry.ip), ua_hash: entry.userAgent ? digest(entry.userAgent) : null,
    request_id: entry.requestId || crypto.randomUUID(), stepup_verified: entry.stepupVerified ?? false,
    result: entry.result, created_at: Date.now()
  };
}

export type AuditLogRow = ReturnType<typeof auditPayload> & { prev_hash: string; entry_hash: string };
function seal(payload: ReturnType<typeof auditPayload>, previous: string): AuditLogRow {
  return { ...payload, prev_hash: previous, entry_hash: digest(`${previous}|${canonicalJson(payload)}`) };
}

let writes: Promise<void> = Promise.resolve();
let fallbackTip: string | undefined;
async function appendFallback(row: AuditLogRow): Promise<AuditLogRow> {
  const file = path.join(CONFIG.DATA_DIR, 'audit-fallback.jsonl');
  await fs.mkdir(CONFIG.DATA_DIR, { recursive: true });
  if (!fallbackTip) {
    try {
      const lines = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
      if (lines.at(-1)) fallbackTip = JSON.parse(lines.at(-1)!).entry_hash;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const { prev_hash, entry_hash, ...payload } = row;
  const sealed = seal(payload, fallbackTip || prev_hash);
  const handle = await fs.open(file, 'a', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(sealed)}\n`);
    await handle.sync();
    fallbackTip = sealed.entry_hash;
  } finally { await handle.close(); }
  console.error('[audit] Database write failed; audit entry persisted to audit-fallback.jsonl:', row.id);
  return sealed;
}

export function writeAuditLog(entry: AuditLogInput): Promise<AuditLogRow> {
  const payload = auditPayload(entry);
  const pending = writes.then(async () => {
    let previous = 'GENESIS';
    try {
      const db = await getDb();
      const row = await db.transaction(async session => {
        if (db.engine === 'postgres') await session.run('SELECT pg_advisory_xact_lock(60311492)');
        const tip = await session.get<AuditLogRow>('SELECT entry_hash, created_at FROM admin_audit_logs ORDER BY created_at DESC, id DESC LIMIT 1');
        if (tip) {
          previous = tip.entry_hash;
          payload.created_at = Math.max(payload.created_at, tip.created_at + 1);
        }
        const sealed = seal(payload, previous);
        const columns = Object.keys(sealed);
        await session.run(`INSERT INTO admin_audit_logs (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`, Object.values(sealed));
        return sealed;
      });
      return row;
    } catch { return appendFallback(seal(payload, previous)); }
  });
  writes = pending.then(() => {}, () => {});
  return pending;
}

export async function verifyAuditChain(limit?: number): Promise<{ valid: boolean; checked: number; brokenAtId?: string; latestHash: string }> {
  await writes;
  const db = await getDb();
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit >= Number.MAX_SAFE_INTEGER)) throw new RangeError('Invalid verification limit');
  const rows = await db.query<AuditLogRow>(`SELECT * FROM admin_audit_logs ORDER BY created_at DESC, id DESC${limit === undefined ? '' : ' LIMIT ?'}`, limit === undefined ? [] : [limit + 1]);
  rows.reverse();
  let latestHash = limit !== undefined && rows.length > limit ? rows.shift()!.entry_hash : 'GENESIS';
  let checked = 0;
  for (const { prev_hash, entry_hash, ...payload } of rows) {
    checked++;
    if (prev_hash !== latestHash || seal(payload, latestHash).entry_hash !== entry_hash) {
      return { valid: false, checked, brokenAtId: payload.id, latestHash };
    }
    latestHash = entry_hash;
  }
  return { valid: true, checked, latestHash };
}

function auditWhere(filters: AuditLogFilters) {
  const clauses: string[] = [];
  const values: (string | number)[] = [];
  for (const [key, column] of Object.entries({actorAdminId: 'actor_admin_id', action: 'action', resourceType: 'resource_type', resourceId: 'resource_id', result: 'result'})) {
    const value = filters[key as keyof AuditLogFilters];
    if (column === 'result' && value === 'success') clauses.push("result IN ('success', 'ok')");
    else if (value !== undefined) { clauses.push(`${column} = ?`); values.push(value); }
  }
  for (const key of ['from', 'to'] as const) {
    const value = filters[key];
    if (value === undefined) continue;
    const time = typeof value === 'number' || /^\d+$/.test(value) ? Number(value) : Date.parse(value);
    if (!Number.isSafeInteger(time)) throw new RangeError(`Invalid audit ${key}`);
    clauses.push(`created_at ${key === 'from' ? '>=' : '<='} ?`);
    values.push(time);
  }
  return { where: clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '', values };
}

export async function queryAuditLogs(filters: AuditLogFilters = {}) {
  await writes;
  const db = await getDb();
  const { where, values } = auditWhere(filters);
  const page = Math.max(1, filters.page || 1), pageSize = Math.max(1, Math.min(100, filters.pageSize || 50));
  const offset = (page - 1) * pageSize;
  if (![page, pageSize, offset].every(Number.isSafeInteger)) throw new RangeError('Invalid audit pagination');
  const count = await db.get(`SELECT COUNT(*) AS total FROM admin_audit_logs${where}`, values);
  const items = await db.query<AuditLogRow>(`SELECT * FROM admin_audit_logs${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`, [...values, pageSize, offset]);
  return { items, total: Number(count?.total ?? 0), page, pageSize };
}

export async function exportAuditLogs(filters: AuditLogFilters, format: 'json' | 'csv',
  actor: Pick<AuditLogInput, 'actorAdminId' | 'actorRole' | 'requestId' | 'operationReason' | 'stepupVerified' | 'ip' | 'userAgent'> = {}
): Promise<{ content: string; signature: string }> {
  const secret = process.env.AUDIT_EXPORT_SECRET || process.env.ADMIN_SESSION_SECRET || (process.env.NODE_ENV !== 'production' && CONFIG.JWT_SECRET);
  if (!secret) throw new Error('Audit export signing secret required');
  await writes;
  const { where, values } = auditWhere(filters);
  const rows = await (await getDb()).query<AuditLogRow>(`SELECT * FROM admin_audit_logs${where} ORDER BY created_at DESC, id DESC`, values);
  let content: string;
  if (format === 'csv') {
    const columns = ['id','actor_admin_id','actor_role','action','resource_type','resource_id','before_json','after_json','operation_reason','ip_masked','ua_hash','request_id','stepup_verified','result','prev_hash','entry_hash','created_at'] as const;
    const escape = (value: unknown) => {
      const text = String(value ?? '');
      const safe = /^[\s]*[=+@-]|^[\t\r\n]/.test(text) ? `'${text}` : text;
      return `"${safe.replace(/"/g, '""')}"`;
    };
    content = [columns.join(','), ...rows.map(row => columns.map(column => escape(row[column])).join(','))].join('\r\n');
  } else if (format === 'json') content = JSON.stringify(rows);
  else throw new Error('Unsupported audit export format');
  const signingKey = crypto.createHmac('sha256', secret).update('lingo-admin-audit-export-v1').digest();
  const signature = crypto.createHmac('sha256', signingKey).update(content).digest('hex');
  await writeAuditLog({ ...actor, action: 'audit:export', resourceType: 'audit', result: 'success', after: { format, count: rows.length, signature } });
  return { content, signature };
}
