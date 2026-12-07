import { isIP } from 'net';
import { getDb } from './db';

type Kind = 'ip' | 'phone' | 'email';
let cache: Promise<Map<string, number>> | undefined;
let refreshAt = 0;

export function invalidateRiskBlacklist() {
  cache = undefined;
  refreshAt = 0;
}

function lookupKey(kind: Kind, raw?: string | null) {
  const value = raw?.trim();
  if (!value) return '';
  if (kind === 'email') return `email:${value.toLowerCase()}`;
  if (kind === 'phone') return `phone:${value.replace(/\s+/g, '')}`;
  const address = value.replace(/^::ffff:(?=\d+\.)/i, '').split('%')[0];
  return `ip:${isIP(address) === 6 ? new URL(`http://[${address}]`).hostname : address}`;
}

async function load() {
  const rows = await (await getDb()).query<{kind:Kind; value:string; expires_at:number|null}>(
    "SELECT kind,value,expires_at FROM risk_blacklists WHERE kind IN ('ip','phone','email') AND (expires_at IS NULL OR expires_at>?)", [Date.now()]);
  const entries = new Map<string,number>();
  for (const row of rows) {
    const key = lookupKey(row.kind,row.value);
    if (!key) continue;
    entries.set(key, Math.max(entries.get(key) ?? 0, row.expires_at ?? Infinity));
  }
  return entries;
}

export async function isRiskBlacklisted(kind:Kind,value?:string|null) {
  const key = lookupKey(kind,value);
  if (!key) return false;
  if (!cache || refreshAt <= Date.now()) {
    refreshAt = Date.now() + 5000;
    cache = load();
  }
  return ((await cache).get(key) ?? 0) > Date.now();
}
