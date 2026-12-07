import crypto from 'crypto';

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0, buffer = 0, result = '';
  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      result += alphabet[(buffer >>> bits) & 31];
    }
  }
  if (bits) result += alphabet[(buffer << (5 - bits)) & 31];
  return result.padEnd(Math.ceil(result.length / 8) * 8, '=');
}

export function base32Decode(encoded: string): Buffer {
  const text = encoded.toUpperCase().replace(/=+$/, '');
  if (!/^[A-Z2-7]*$/.test(text) || ![0, 2, 4, 5, 7].includes(text.length % 8) ||
      (encoded.includes('=') && encoded.length !== Math.ceil(text.length / 8) * 8)) {
    throw new Error('Invalid Base32 encoding');
  }
  let bits = 0, buffer = 0;
  const bytes: number[] = [];
  for (const char of text) {
    buffer = (buffer << 5) | alphabet.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >>> bits) & 255);
    }
  }
  if (buffer & ((1 << bits) - 1)) throw new Error('Invalid Base32 trailing bits');
  return Buffer.from(bytes);
}

export function generateTotpSecret(bytes = 20): string {
  if (!Number.isSafeInteger(bytes) || bytes < 1) throw new RangeError('Invalid secret size');
  return base32Encode(crypto.randomBytes(bytes)).replace(/=+$/, '');
}

export function buildOtpAuthUri(username: string, secret: string, issuer = 'Lingo AI Admin'): string {
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(username)}`;
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

export function generateTotpCode(secret: string, timestampMs = Date.now(), stepSec = 30, digits = 6): string {
  if (!secret || !Number.isSafeInteger(timestampMs) || timestampMs < 0 || !Number.isSafeInteger(stepSec) || stepSec < 1 ||
      !Number.isInteger(digits) || digits < 6 || digits > 8) throw new RangeError('Invalid TOTP parameters');
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(timestampMs / 1000 / stepSec)));
  const digest = crypto.createHmac('sha1', base32Decode(secret)).update(counter).digest();
  const truncated = digest.readUInt32BE(digest[digest.length - 1] & 15) & 0x7fffffff;
  return String(truncated % 10 ** digits).padStart(digits, '0');
}

export function verifyTotpStep(secret: string, code: string, window = 1, timestampMs = Date.now()): number | null {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || !Number.isSafeInteger(window) || window < 0 || window > 10) return null;
  const candidate = Buffer.from(code);
  let step: number | null = null;
  try {
    for (let offset = -window; offset <= window; offset++) {
      const time = timestampMs + offset * 30_000;
      if (time >= 0 && crypto.timingSafeEqual(Buffer.from(generateTotpCode(secret, time)), candidate)) step = Math.floor(time / 30000);
    }
  } catch { return null; }
  return step;
}

export function verifyTotpCode(secret: string, code: string, window = 1, timestampMs = Date.now()): boolean {
  return verifyTotpStep(secret, code, window, timestampMs) !== null;
}

export function generateRecoveryCodes(count = 10): string[] {
  if (!Number.isSafeInteger(count) || count < 0 || count > 1000) throw new RangeError('Invalid recovery code count');
  const codes = new Set<string>();
  while (codes.size < count) {
    const code = base32Encode(crypto.randomBytes(5));
    codes.add(`${code.slice(0, 4)}-${code.slice(4)}`);
  }
  return [...codes];
}

export function hashRecoveryCode(code: string): string {
  return crypto.scryptSync(code.trim().toUpperCase(), 'lingo-admin-recovery-v1', 32).toString('hex');
}

export function verifyRecoveryCode(code: string, hashes: string[]): boolean {
  if (typeof code !== 'string' || !/^[A-Z2-7]{4}-[A-Z2-7]{4}$/i.test(code.trim())) return false;
  const candidate = Buffer.from(hashRecoveryCode(code), 'hex');
  return hashes.some(hash => /^[\da-f]{64}$/i.test(hash) && crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex')));
}
