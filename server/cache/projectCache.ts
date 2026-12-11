import { dbEvents, type DbAdapter } from '../db';

export interface CachedVersionRow {
  storage_dir: string;
  entry_file: string;
  is_purged: boolean;
}

export interface CachedProjectEntry {
  project: Record<string, any> | null;
  versions: Map<number, CachedVersionRow | null>;
  expiresAt: number;
}

const MAX_ENTRIES = 512;
const POSITIVE_TTL_MS = 60_000;
const NEGATIVE_TTL_MS = 5_000;

const slugCache = new Map<string, CachedProjectEntry>();
const idToSlug = new Map<string, string>();

let cacheHits = 0;
let cacheMisses = 0;
let cacheEpoch = 0;

function evictOldestIfNeeded(): void {
  if (slugCache.size < MAX_ENTRIES) return;
  const firstKey = slugCache.keys().next().value;
  if (firstKey !== undefined) {
    const entry = slugCache.get(firstKey);
    slugCache.delete(firstKey);
    if (entry?.project?.id) idToSlug.delete(String(entry.project.id));
  }
}

function touch(slug: string, entry: CachedProjectEntry): void {
  slugCache.delete(slug);
  slugCache.set(slug, entry);
}

/**
 * Resolves a project row by slug using a bounded in-memory LRU cache.
 * Immediate revocation is guaranteed by synchronous invalidation on all mutations.
 */
export async function resolveProjectBySlug(
  db: DbAdapter,
  slug: string
): Promise<Record<string, any> | null> {
  const key = slug.trim();
  if (!key) return null;
  const now = Date.now();
  const cached = slugCache.get(key);
  if (cached && cached.expiresAt > now) {
    cacheHits++;
    touch(key, cached);
    return cached.project;
  }

  cacheMisses++;
  const epoch = cacheEpoch;
  const row = await db.get<Record<string, any>>(`SELECT * FROM projects WHERE slug = ?`, [key]);
  const nowAfter = Date.now();
  if (epoch !== cacheEpoch) return row ?? null;
  evictOldestIfNeeded();
  const entry: CachedProjectEntry = {
    project: row ?? null,
    versions: new Map(),
    expiresAt: nowAfter + (row ? POSITIVE_TTL_MS : NEGATIVE_TTL_MS)
  };
  slugCache.set(key, entry);
  if (row?.id) idToSlug.set(String(row.id), key);
  return entry.project;
}

/**
 * Resolves a non-purged version's `{ storage_dir, entry_file }` using the project cache.
 * Warm `/s/:slug/*` asset requests perform ZERO DB queries.
 */
export async function resolveProjectVersion(
  db: DbAdapter,
  project: Record<string, any>,
  versionNum: number
): Promise<{ storage_dir: string; entry_file: string } | null> {
  const slug = String(project.slug || '');
  const projectId = String(project.id || '');
  const now = Date.now();
  let entry = slug ? slugCache.get(slug) : undefined;
  if (entry && entry.expiresAt > now && entry.project?.id === projectId) {
    if (entry.versions.has(versionNum)) {
      cacheHits++;
      const ver = entry.versions.get(versionNum);
      return ver && !ver.is_purged ? { storage_dir: ver.storage_dir, entry_file: ver.entry_file } : null;
    }
  }

  cacheMisses++;
  const epoch = cacheEpoch;
  const row = await db.get<{ storage_dir: string; entry_file: string }>(
    `SELECT storage_dir, entry_file FROM project_versions
     WHERE project_id = ? AND version_num = ? AND is_purged = FALSE`,
    [projectId, versionNum]
  );

  const nowAfter = Date.now();
  if (epoch === cacheEpoch && entry && entry.expiresAt > nowAfter && entry.project?.id === projectId) {
    entry.versions.set(
      versionNum,
      row ? { storage_dir: row.storage_dir, entry_file: row.entry_file, is_purged: false } : null
    );
  }
  return row ?? null;
}

/**
 * Synchronously invalidates a cached project by either `id` or `slug`.
 */
export function invalidateProject(idOrSlug: string | undefined | null): void {
  cacheEpoch++;
  if (!idOrSlug) return;
  const key = String(idOrSlug);
  const mappedSlug = idToSlug.get(key);
  if (mappedSlug) {
    slugCache.delete(mappedSlug);
    idToSlug.delete(key);
  }
  const bySlug = slugCache.get(key);
  if (bySlug) {
    slugCache.delete(key);
    if (bySlug.project?.id) idToSlug.delete(String(bySlug.project.id));
  }
}

export function invalidateAllProjects(): void {
  cacheEpoch++;
  slugCache.clear();
  idToSlug.clear();
}

export function getProjectCacheStats(): { hits: number; misses: number; size: number } {
  return { hits: cacheHits, misses: cacheMisses, size: slugCache.size };
}

export function resetProjectCacheStats(): void {
  cacheHits = 0;
  cacheMisses = 0;
}

// Hook into dbEvents so any direct mutation or cross-process notification invalidates immediately
dbEvents.on('project_mutated', (idOrSlug?: string) => {
  if (idOrSlug) invalidateProject(idOrSlug);
  else invalidateAllProjects();
});
