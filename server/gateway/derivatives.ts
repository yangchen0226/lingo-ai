import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { CONFIG } from '../config';

type Result = { file: string; etag: string } | null;
const jobs = new Map<string, Promise<Result>>();
const largerThanOriginal = new Set<string>();
const loadSharp = () => import('sharp').then(module => module.default).catch(() => null);
let sharpModule: ReturnType<typeof loadSharp> | undefined;
const directory = () => path.join(CONFIG.DATA_DIR, 'derivatives');

async function isStaticPng(source: string, size: number): Promise<boolean> {
  const handle = await fs.open(source, 'r');
  const header = Buffer.alloc(8);
  try {
    if ((await handle.read(header, 0, 8, 0)).bytesRead !== 8 || header.toString('hex') !== '89504e470d0a1a0a') return false;
    let offset = 8;
    for (let count = 0; offset + 12 <= size && count < 4096; count++) {
      if ((await handle.read(header, 0, 8, offset)).bytesRead !== 8) return false;
      offset += 12 + header.readUInt32BE(0);
      if (offset > size) return false;
      const chunk = header.toString('latin1', 4);
      if (chunk === 'acTL' || chunk === 'IEND') return false;
      if (chunk === 'IDAT') return true;
    }
    return false;
  } finally { await handle.close(); }
}

export async function webpDerivative(source: string, stat: Stats): Promise<Result> {
  if (!CONFIG.DERIVATIVES_ENABLED || stat.size <= 65536 || !/\.jpe?g$|\.png$/i.test(source)) return null;
  const hash = createHash('sha256').update(`static-v2\0${source}\0${stat.mtimeMs}\0${stat.size}`).digest('hex');
  const file = path.join(directory(), `${hash}-q82.webp`);
  if (largerThanOriginal.has(hash)) return null;
  const result = { file, etag: `"${hash}-webp"` };
  const disk = await fs.lstat(file).catch(() => null);
  if (disk) return disk.isFile() && disk.size > 0 && disk.size < stat.size ? result : null;
  const pending = jobs.get(hash);
  if (pending) return pending;
  if (jobs.size >= 2) return null;
  const job = (async () => {
    const sharp = await (sharpModule ??= loadSharp());
    if (!sharp) return null;
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      if (/\.png$/i.test(source) && !await isStaticPng(source, stat.size)) return null;
      const image = sharp(source, { animated: false, limitInputPixels: 32_000_000 });
      const meta = await image.metadata();
      if ((meta.format !== 'png' && meta.format !== 'jpeg') || (meta.pages ?? 1) !== 1) return null;
      if (meta.format === 'png' && !/\.png$/i.test(source) && !await isStaticPng(source, stat.size)) return null;
      await fs.mkdir(directory(), { recursive: true });
      const info = await image.rotate().webp({ quality: 82, alphaQuality: 100 }).toFile(temp);
      if (info.size >= stat.size) {
        if (largerThanOriginal.size >= 1024) largerThanOriginal.delete(largerThanOriginal.values().next().value!);
        largerThanOriginal.add(hash);
        return null;
      }
      await fs.rename(temp, file);
      return result;
    } catch { return null; } finally { await fs.rm(temp, { force: true }).catch(() => {}); }
  })();
  jobs.set(hash, job);
  try { return await job; } finally { jobs.delete(hash); }
}

export async function sweepDerivativeCache(maxBytes = 256 * 1024 ** 2) {
  const files = [];
  let bytes = 0;
  let removed = 0;
  const staleBefore = Date.now() - 60 * 60 * 1000;
  for (const name of await fs.readdir(directory()).catch(() => [] as string[])) {
    const temporary = name.endsWith('.tmp');
    if (!temporary && !/^[a-f0-9]{64}-q82\.webp$/.test(name)) continue;
    const file = path.join(directory(), name);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat?.isFile()) continue;
    if (temporary) {
      if (stat.mtimeMs < staleBefore && await fs.unlink(file).then(() => true, () => false)) removed++;
      continue;
    }
    files.push({ file, stat }); bytes += stat.size;
  }
  for (const { file, stat } of files.sort((left, right) => left.stat.mtimeMs - right.stat.mtimeMs)) {
    if (bytes <= maxBytes) break;
    if (await fs.unlink(file).then(() => true, () => false)) { bytes -= stat.size; removed++; }
  }
  return { removed, bytes };
}
