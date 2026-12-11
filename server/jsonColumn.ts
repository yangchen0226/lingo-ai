import zlib from 'zlib';

const GZ_PREFIX = 'gz:';
const MAX_UNPACK_BYTES = 32 * 1024 * 1024;

/**
 * Transparently compresses large JSON payloads (> thresholdBytes) with gzip + base64
 * while keeping smaller payloads as plain JSON strings. Backward compatible with
 * existing plain JSON columns across SQLite and PostgreSQL.
 */
export function packJson(value: unknown, thresholdBytes = 4096): string {
  const raw = typeof value === 'string' ? value : JSON.stringify(value);
  if (!raw) return raw ?? '';
  if (raw.startsWith(GZ_PREFIX)) return raw;
  const rawBytes = Buffer.byteLength(raw, 'utf8');
  if (rawBytes <= thresholdBytes) return raw;
  const gz = zlib.gzipSync(Buffer.from(raw, 'utf8'), { level: 6 });
  const encoded = GZ_PREFIX + gz.toString('base64');
  return encoded.length < rawBytes ? encoded : raw;
}

/**
 * Unpacks a JSON column that may be plain JSON, a `gz:` compressed payload,
 * or an already-parsed object. Returns the raw JSON string (or null on failure).
 */
export function unpackJsonText(raw: unknown): string | null {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'string') {
    try { return JSON.stringify(raw); } catch { return null; }
  }
  if (!raw.startsWith(GZ_PREFIX)) return raw;
  try {
    const compressed = Buffer.from(raw.slice(GZ_PREFIX.length), 'base64');
    return zlib.gunzipSync(compressed, { maxOutputLength: MAX_UNPACK_BYTES }).toString('utf8');
  } catch {
    return null;
  }
}

/**
 * Parses a JSON column (plain or `gz:`-compressed) with safe fallback.
 */
export function unpackJson<T>(raw: unknown, fallback: T): T {
  if (raw == null || raw === '') return fallback;
  if (typeof raw !== 'string') return raw as T;
  const text = unpackJsonText(raw);
  if (!text) return fallback;
  try {
    const parsed = JSON.parse(text);
    return parsed === null || parsed === undefined ? fallback : (parsed as T);
  } catch {
    return fallback;
  }
}
