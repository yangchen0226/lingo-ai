import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { CONFIG } from '../config';
import type { DbSession } from '../db';

const SHA256_RE = /^[a-f0-9]{64}$/i;
const BUCKET_RE = /^[a-f0-9]{2}$/;
const DEFAULT_GC_GRACE_MS = 7 * 24 * 3600 * 1000;
const TMP_STALE_MS = 3600 * 1000;

export interface CasFileEntry {
  path: string;
  sha256: string;
  bytes: number;
}

export function objectsRoot(): string {
  return path.join(CONFIG.DATA_DIR, 'objects');
}

export function objectTmpDir(): string {
  return path.join(objectsRoot(), '.tmp');
}

export function objectPath(sha256: string): string {
  const normalized = sha256.toLowerCase();
  if (!SHA256_RE.test(normalized)) throw new Error('INVALID_OBJECT_HASH');
  return path.join(objectsRoot(), normalized.slice(0, 2), normalized);
}

export async function ensureObjectsDir(): Promise<void> {
  await fs.promises.mkdir(objectTmpDir(), { recursive: true, mode: 0o700 });
}

/**
 * Stores a file into the global read-only (0o444) content-addressed object pool
 * using an atomic temp copy + hardlink commit. Idempotent and safe under concurrency.
 */
export async function putObject(sourceFile: string, sha256: string): Promise<string> {
  const final = objectPath(sha256);
  const srcStat = await fs.promises.lstat(sourceFile);
  if (!srcStat.isFile() || srcStat.isSymbolicLink()) throw new Error('INVALID_CAS_SOURCE');

  try {
    const existing = await fs.promises.lstat(final);
    if (existing.isFile() && !existing.isSymbolicLink() && existing.size === srcStat.size) {
      await fs.promises.utimes(final, new Date(), new Date());
      return final;
    }
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw err;
  }

  await ensureObjectsDir();
  await fs.promises.mkdir(path.dirname(final), { recursive: true });
  const tmp = path.join(objectTmpDir(), `${Date.now().toString(36)}-${crypto.randomUUID()}`);
  try {
    await fs.promises.copyFile(sourceFile, tmp, fs.constants.COPYFILE_EXCL);
    await fs.promises.chmod(tmp, 0o444);
    try {
      await fs.promises.link(tmp, final);
    } catch (err: any) {
      if (err?.code !== 'EEXIST') throw err;
      // Verify existing object matches expected size; if corrupt, atomically replace
      const existing = await fs.promises.lstat(final).catch(() => null);
      if (!existing || !existing.isFile() || existing.size !== srcStat.size) {
        await fs.promises.rename(tmp, final);
        return final;
      }
    }
  } finally {
    await fs.promises.rm(tmp, { force: true }).catch(() => {});
  }
  return final;
}

/**
 * Replaces `targetFile` atomically with a hardlink to its CAS object (0o444).
 * Falls back gracefully to copyFile on EXDEV / EMLINK without leaving a missing file.
 */
export async function materialize(
  targetFile: string,
  sha256: string
): Promise<{ linked: boolean; alreadyLinked: boolean; savedBytes: number; objectFile: string }> {
  const srcStat = await fs.promises.lstat(targetFile);
  if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
    throw new Error('INVALID_CAS_TARGET');
  }

  for (let attempt = 0; ; attempt++) {
    const objectFile = await putObject(targetFile, sha256);
    let stagingLink = path.join(objectTmpDir(), crypto.randomUUID());
    try {
      const objStat = await fs.promises.lstat(objectFile);
      if (srcStat.ino === objStat.ino && srcStat.dev === objStat.dev) {
        return { linked: true, alreadyLinked: true, savedBytes: 0, objectFile };
      }
      let linked = true;
      try {
        await fs.promises.link(objectFile, stagingLink);
      } catch (err: any) {
        if (err?.code !== 'EMLINK') throw err;
        await fs.promises.copyFile(objectFile, stagingLink, fs.constants.COPYFILE_EXCL);
        linked = false;
      }
      try {
        await fs.promises.rename(stagingLink, targetFile);
      } catch (err: any) {
        if (err?.code !== 'EXDEV') throw err;
        await fs.promises.unlink(stagingLink);
        stagingLink = `${targetFile}.cas-${crypto.randomBytes(6).toString('hex')}`;
        await fs.promises.copyFile(objectFile, stagingLink, fs.constants.COPYFILE_EXCL);
        await fs.promises.rename(stagingLink, targetFile);
        linked = false;
      }
      return { linked, alreadyLinked: false, savedBytes: linked ? srcStat.size : 0, objectFile };
    } catch (err: any) {
      if (err?.code !== 'ENOENT' || attempt !== 0) throw err;
    } finally {
      await fs.promises.rm(stagingLink, { force: true });
    }
  }
}

/**
 * Links directly from CAS (or seeds CAS from `fallbackSourceFile` first) into `destinationFile`.
 * Used for zero-copy rollbacks and fast version cloning.
 */
export async function materializeFromObject(
  sha256: string,
  destinationFile: string,
  fallbackSourceFile?: string
): Promise<boolean> {
  const obj = objectPath(sha256);
  await fs.promises.mkdir(path.dirname(destinationFile), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      if (!(await fs.promises.lstat(obj)).isFile()) throw new Error('INVALID_CAS_OBJECT');
      try {
        await fs.promises.link(obj, destinationFile);
        return true;
      } catch (err: any) {
        if (err?.code !== 'EXDEV' && err?.code !== 'EMLINK') throw err;
        await fs.promises.copyFile(obj, destinationFile, fs.constants.COPYFILE_EXCL);
        return false;
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT' || attempt !== 0) throw err;
      if (!fallbackSourceFile) return false;
      await putObject(fallbackSourceFile, sha256);
    }
  }
}

/**
 * Deduplicates all listed files in an extracted version directory against the CAS pool.
 * Controlled concurrency keeps event loop responsive while saturating local disk I/O.
 */
export async function deduplicateDirectory(
  storageDir: string,
  entries: Array<{ path: string; sha256: string }>
): Promise<{ filesProcessed: number; linkedCount: number; alreadyLinkedCount: number; savedBytes: number }> {
  if (!CONFIG.CAS_DEDUP_ENABLED || entries.length === 0) {
    return { filesProcessed: 0, linkedCount: 0, alreadyLinkedCount: 0, savedBytes: 0 };
  }
  const root = path.resolve(storageDir);
  let filesProcessed = 0;
  let linkedCount = 0;
  let alreadyLinkedCount = 0;
  let savedBytes = 0;
  let cursor = 0;
  const concurrency = Math.min(8, entries.length);

  const workers = Array.from({ length: concurrency }, async () => {
    while (cursor < entries.length) {
      const entry = entries[cursor++];
      if (!entry?.path || !SHA256_RE.test(entry.sha256)) continue;
      const target = path.resolve(root, entry.path);
      if (!target.startsWith(root + path.sep)) continue;
      try {
        const res = await materialize(target, entry.sha256);
        filesProcessed++;
        if (res.alreadyLinked) alreadyLinkedCount++;
        else if (res.linked) linkedCount++;
        savedBytes += res.savedBytes;
      } catch (err: any) {
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
    }
  });
  await Promise.all(workers);
  return { filesProcessed, linkedCount, alreadyLinkedCount, savedBytes };
}

/**
 * Sweeps unreferenced CAS blobs (`nlink === 1` and older than `graceMs`) and stale `.tmp` files.
 * The grace window ensures in-flight uploads that called `putObject` before `materialize` are safe.
 */
export async function sweepUnreferencedObjects(
  graceMs = DEFAULT_GC_GRACE_MS
): Promise<{ scanned: number; removed: number; freedBytes: number; staleTmpRemoved: number }> {
  const root = objectsRoot();
  const now = Date.now();
  let scanned = 0;
  let removed = 0;
  let freedBytes = 0;
  let staleTmpRemoved = 0;

  let topEntries: fs.Dirent[];
  try {
    topEntries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { scanned: 0, removed: 0, freedBytes: 0, staleTmpRemoved: 0 };
    throw err;
  }

  for (const bucket of topEntries) {
    if (bucket.name === '.tmp' && bucket.isDirectory()) {
      const tmpDir = path.join(root, '.tmp');
      for (const tmpEntry of await fs.promises.readdir(tmpDir, { withFileTypes: true }).catch(() => [])) {
        if (!tmpEntry.isFile()) continue;
        const full = path.join(tmpDir, tmpEntry.name);
        const st = await fs.promises.lstat(full).catch(() => null);
        if (st && now - st.mtimeMs > TMP_STALE_MS) {
          await fs.promises.rm(full, { force: true }).catch(() => {});
          staleTmpRemoved++;
        }
      }
      continue;
    }

    if (!bucket.isDirectory() || !BUCKET_RE.test(bucket.name)) continue;
    const bucketDir = path.join(root, bucket.name);
    const files = await fs.promises.readdir(bucketDir, { withFileTypes: true }).catch(() => []);
    for (const file of files) {
      if (!file.isFile() || !SHA256_RE.test(file.name)) continue;
      scanned++;
      const full = path.join(bucketDir, file.name);
      const st = await fs.promises.lstat(full).catch(() => null);
      if (!st || !st.isFile()) continue;
      if (st.nlink === 1 && now - Math.max(st.mtimeMs, st.ctimeMs) > graceMs) {
        try {
          // Re-check nlink immediately before unlinking to narrow any race
          const check = await fs.promises.lstat(full);
          if (check.nlink === 1 && now - Math.max(check.mtimeMs, check.ctimeMs) > graceMs) {
            await fs.promises.unlink(full);
            removed++;
            freedBytes += check.size;
          }
        } catch (err: any) {
          if (err?.code !== 'ENOENT') throw err;
        }
      }
    }
  }

  return { scanned, removed, freedBytes, staleTmpRemoved };
}

// ==================== version_files Table & Unique Physical Quota Helpers ====================

let versionFilesReady = false;
export function markVersionFilesReady() { versionFilesReady = true; }
export function resetVersionFilesReady() { versionFilesReady = false; }

export async function ensureVersionFilesTable(session: DbSession): Promise<void> {
  if (!versionFilesReady) await createVersionFilesTable(session);
}

export async function createVersionFilesTable(session: DbSession): Promise<void> {
  await session.run(`
    CREATE TABLE IF NOT EXISTS version_files (
      project_id TEXT NOT NULL,
      version_num INTEGER NOT NULL,
      file_path TEXT NOT NULL,
      sha256 TEXT NOT NULL,
      bytes BIGINT NOT NULL,
      PRIMARY KEY (project_id, version_num, file_path)
    )
  `);
  await session.run(`CREATE INDEX IF NOT EXISTS idx_version_files_sha ON version_files(sha256)`);
  await session.run(`CREATE INDEX IF NOT EXISTS idx_version_files_proj_ver ON version_files(project_id, version_num)`);
}

export async function recordVersionFiles(
  session: DbSession,
  projectId: string,
  versionNum: number,
  entries: CasFileEntry[]
): Promise<void> {
  await ensureVersionFilesTable(session);
  await session.run('DELETE FROM version_files WHERE project_id = ? AND version_num = ?', [
    projectId,
    versionNum
  ]);
  for (const entry of entries) {
    await session.run(
      `INSERT INTO version_files (project_id, version_num, file_path, sha256, bytes)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(project_id, version_num, file_path) DO UPDATE SET sha256 = excluded.sha256, bytes = excluded.bytes`,
      [projectId, versionNum, entry.path, entry.sha256.toLowerCase(), entry.bytes]
    );
  }
}

export async function deleteVersionFiles(
  session: DbSession,
  projectId: string,
  versionNum?: number
): Promise<void> {
  await ensureVersionFilesTable(session);
  if (versionNum === undefined) {
    await session.run('DELETE FROM version_files WHERE project_id = ?', [projectId]);
  } else {
    await session.run('DELETE FROM version_files WHERE project_id = ? AND version_num = ?', [
      projectId,
      versionNum
    ]);
  }
}

/**
 * Computes deduplicated physical bytes for a single project across all its non-purged versions.
 * Legacy versions lacking `version_files` rows gracefully fall back to `size_bytes`.
 */
export async function computeProjectPhysicalBytes(
  session: DbSession,
  projectId: string
): Promise<number> {
  await ensureVersionFilesTable(session);
  const deduped = await session.get<{ total: number | string | null }>(
    `SELECT COALESCE(SUM(bytes), 0) AS total FROM (
       SELECT DISTINCT vf.sha256, vf.bytes
       FROM version_files vf
       JOIN project_versions v ON v.project_id = vf.project_id AND v.version_num = vf.version_num
       WHERE vf.project_id = ? AND v.is_purged = FALSE
     ) uniq`,
    [projectId]
  );
  const legacy = await session.get<{ total: number | string | null }>(
    `SELECT COALESCE(SUM(v.size_bytes), 0) AS total
     FROM project_versions v
     WHERE v.project_id = ? AND v.is_purged = FALSE
       AND NOT EXISTS (
         SELECT 1 FROM version_files vf
         WHERE vf.project_id = v.project_id AND vf.version_num = v.version_num
       )`,
    [projectId]
  );
  return Number(deduped?.total || 0) + Number(legacy?.total || 0);
}

/**
 * Computes deduplicated physical bytes across all active (non-deleted) projects owned by `ownerId`,
 * optionally projecting additional unique bytes from a pending candidate file list.
 */
export async function computeOwnerPhysicalBytes(
  session: DbSession,
  ownerId: string,
  candidateEntries?: CasFileEntry[]
): Promise<number> {
  await ensureVersionFilesTable(session);
  const existingRows = await session.query<{ sha256: string; bytes: number | string }>(
    `SELECT DISTINCT vf.sha256, vf.bytes
     FROM version_files vf
     JOIN project_versions v ON v.project_id = vf.project_id AND v.version_num = vf.version_num
     JOIN projects p ON p.id = vf.project_id
     WHERE p.owner_id = ? AND p.status <> 'deleted' AND p.deleted_at IS NULL AND v.is_purged = FALSE`,
    [ownerId]
  );
  const uniqueMap = new Map<string, number>();
  for (const row of existingRows) {
    uniqueMap.set(row.sha256, Number(row.bytes || 0));
  }
  if (candidateEntries) {
    for (const entry of candidateEntries) {
      const key = entry.sha256.toLowerCase();
      if (!uniqueMap.has(key)) uniqueMap.set(key, entry.bytes);
    }
  }
  let total = 0;
  for (const bytes of uniqueMap.values()) total += bytes;

  const legacy = await session.get<{ total: number | string | null }>(
    `SELECT COALESCE(SUM(v.size_bytes), 0) AS total
     FROM project_versions v
     JOIN projects p ON p.id = v.project_id
     WHERE p.owner_id = ? AND p.status <> 'deleted' AND p.deleted_at IS NULL AND v.is_purged = FALSE
       AND NOT EXISTS (
         SELECT 1 FROM version_files vf
         WHERE vf.project_id = v.project_id AND vf.version_num = v.version_num
       )`,
    [ownerId]
  );
  return total + Number(legacy?.total || 0);
}
