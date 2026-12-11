import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';

type Encoding = 'br' | 'gzip' | 'identity';
export function negotiateEncoding(header?: string): Encoding | null {
  const weights = new Map<string, number>();
  for (const item of (header || '').toLowerCase().split(',')) {
    const token = item.trim().split(';')[0].trim();
    const match = /^\s*(br|gzip|identity|\*)\s*(?:;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?\s*$/.exec(item);
    weights.set(token, Math.max(weights.get(token) ?? 0, match ? Number(match[2] ?? 1) : 0));
  }
  let chosen: Encoding | null = null;
  let best = 0;
  const wildcard = weights.get('*');
  for (const encoding of ['br', 'gzip'] as const) {
    // Only advertise Brotli when explicitly listed by the client; '*' must not surprise legacy clients with br.
    const quality = encoding === 'br' ? (weights.get('br') ?? 0) : (weights.get(encoding) ?? wildcard ?? 0);
    if (quality > best) { chosen = encoding; best = quality; }
  }
  const identityQ = weights.get('identity') ?? wildcard ?? 0;
  if (identityQ > best) return 'identity';
  if (chosen) return chosen;
  return weights.get('identity') === 0 || wildcard === 0 ? null : 'identity';
}

export function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  const value = (Array.isArray(header) ? header.join(',') : header)?.trim();
  if (!value) return false;
  if (value === '*') return true;
  if (!/^(?:\s*(?:W\/)?"[!#-~\x80-\xff]*"\s*,)*\s*(?:W\/)?"[!#-~\x80-\xff]*"\s*$/.test(value)) return false;
  const target = etag.replace(/^W\//, '');
  return (value.match(/(?:W\/)?"[^"]*"/g) || []).some(token => token.replace(/^W\//, '') === target);
}

const compressGzip = promisify(gzip);
const compressBr = promisify(brotliCompress);
interface Asset { raw: Buffer; gzip: Buffer; br: Buffer; hash: string; bytes: number }
const cache = new Map<string, Asset>();
const inFlight = new Map<string, Promise<Asset>>();
let used = 0;

export async function prepareAsset(key: string, read: () => Promise<Buffer>): Promise<Asset> {
  const hit = cache.get(key);
  if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
  const pending = inFlight.get(key);
  if (pending) return pending;
  const build = (async () => {
    const raw = await read();
    const [gzip, br] = await Promise.all([compressGzip(raw), compressBr(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })]);
    const bytes = raw.length + gzip.length + br.length;
    const asset = { raw, gzip, br, bytes, hash: createHash('sha256').update(raw).digest('hex').slice(0, 16) };
    if (bytes <= 12 * 1024 ** 2) {
      cache.set(key, asset); used += bytes;
      while (used > 64 * 1024 ** 2 || cache.size > 256) {
        const oldest = cache.keys().next().value!;
        used -= cache.get(oldest)!.bytes;
        cache.delete(oldest);
      }
    }
    return asset;
  })();
  inFlight.set(key, build);
  try { return await build; } finally { inFlight.delete(key); }
}
