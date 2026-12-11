import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import type { DbSession } from './db';
import { CONFIG } from './config';
import { ensurePanorama } from './requirements';
import { packJson, unpackJson } from './jsonColumn';
import { ensureVersionFilesTable } from './storage/cas';
import type { PageDomDigest } from './zipEngine';

export type SourceChannel = 'web' | 'mcp' | 'sample' | 'rollback' | 'import';
type Change = 'added' | 'modified' | 'removed';
export interface FileManifestEntry { path: string; sha256: string; bytes: number }
export interface PageDiffItem { path: string; title: string; status: Change; requirementId?: string; requirementTitle?: string }
export interface FileDiffItem { path: string; status: Change; bytes: number; prevBytes?: number; deltaBytes: number }
export interface VersionDiffSummary {
  pagesAdded: number; pagesModified: number; pagesRemoved: number;
  filesAdded: number; filesModified: number; filesRemoved: number; bytesDelta: number; totalFiles: number;
}
export interface VersionDiffPayload {
  versionNum: number; parentVersionNum: number | null; shortSha: string; summary: VersionDiffSummary;
  pages: PageDiffItem[]; files: FileDiffItem[]; filesTruncated: boolean; purged: boolean; baselineUnavailable?: boolean;
}
interface Snapshot {
  versionNum: number; parentVersionNum?: number | null; storageDir: string; panoramaJson: unknown; domDigestJson: unknown;
  entryFile?: string; fileManifestJson?: unknown; manifestSha256?: string; archiveSha256?: string; isPurged?: boolean;
}
type Row = Record<string, any>;
const limit = 2000;
const ignored = new Set(['.DS_Store','Thumbs.db','__MACOSX']);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;

export async function checkedStorageDir(storageDir: string) {
  const storageRoot = await fs.promises.realpath(CONFIG.STORAGE_DIR);
  const normalized = path.resolve(storageDir);
  const inside = (relative: string) => relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  if (!inside(path.relative(storageRoot,normalized)) && !inside(path.relative(path.resolve(CONFIG.STORAGE_DIR),normalized))) throw new Error('INVALID_STORAGE_DIR');
  if (!(await fs.promises.lstat(normalized)).isDirectory()) throw new Error('INVALID_STORAGE_DIR');
  const root = await fs.promises.realpath(normalized);
  if (!root.startsWith(storageRoot + path.sep)) throw new Error('INVALID_STORAGE_DIR');
  return root;
}

export async function walkVersionFiles(storageDir: string, visit: (relative: string, absolute: string) => Promise<void>) {
  const root = await checkedStorageDir(storageDir);
  async function walk(relative: string) {
    for (const entry of await fs.promises.readdir(path.join(root,relative),{withFileTypes:true})) {
      if (entry.isSymbolicLink() || ignored.has(entry.name) || /\.cas-[0-9a-f]{12}$/.test(entry.name)) continue;
      const name = path.posix.join(relative,entry.name);
      const absolute = path.join(root,name);
      if (await fs.promises.realpath(absolute) !== absolute) throw new Error('INVALID_STORAGE_DIR');
      if (entry.isDirectory()) await walk(name);
      else if (entry.isFile()) await visit(name,absolute);
    }
  }
  await walk('');
}

export async function buildFileManifest(storageDir: string) {
  const allEntries: FileManifestEntry[] = [];
  await walkVersionFiles(storageDir,async (name,absolute) => {
    const digest = createHash('sha256');
    let bytes = 0;
    const handle = await fs.promises.open(absolute,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      for await (const chunk of handle.createReadStream({autoClose:false})) { digest.update(chunk); bytes += chunk.length; }
    } finally { await handle.close(); }
    allEntries.push({path:name,sha256:digest.digest('hex'),bytes});
  });
  allEntries.sort((left,right) => compare(left.path,right.path));
  return {entries:allEntries.slice(0,limit),allEntries,totalCount:allEntries.length,truncated:allEntries.length > limit,manifestSha256:hash(JSON.stringify(allEntries))};
}

type StoredManifest = FileManifestEntry[] | {entries: FileManifestEntry[]; totalCount: number; truncated: boolean};
export function completeEntries(raw: unknown) {
  const stored = unpackJson<StoredManifest | null>(raw,null);
  return Array.isArray(stored) ? stored : stored && !stored.truncated ? stored.entries : null;
}

export function serializeManifest(entries: FileManifestEntry[]) {
  return JSON.stringify(entries.length > limit ? {entries:entries.slice(0,limit),totalCount:entries.length,truncated:true} : entries);
}

export async function indexedVersionFiles(db: DbSession, projectId: string, versionNum: number) {
  await ensureVersionFilesTable(db);
  const rows = await db.query<FileManifestEntry>('SELECT file_path AS path,sha256,bytes FROM version_files WHERE project_id=? AND version_num=?',[projectId,versionNum]);
  return rows.map(row => ({...row,bytes:Number(row.bytes)})).sort((left,right) => compare(left.path,right.path));
}

function pageMap(snapshot: Snapshot | undefined, files: Map<string,FileManifestEntry>, digestOnly: boolean) {
  const pages = new Map<string,{fingerprint:string; title:string; requirementId?:string; requirementTitle?:string}>();
  if (!snapshot) return pages;
  const panorama = ensurePanorama(snapshot.panoramaJson,snapshot.entryFile || 'index.html');
  const requirements = new Map((panorama.requirements ?? []).flatMap(req => (req.pagePaths ?? []).map(name => [name,req] as const)));
  const digest = unpackJson<PageDomDigest[]>(snapshot.domDigestJson,[]);
  const items = digestOnly || digest.length ? digest : panorama.nodes.filter(node => node.path && (!node.id || node.id === node.path));
  for (const item of items) {
    const page: Partial<PageDomDigest> = item;
    const title = page.title || item.path;
    const fingerprint = hash(JSON.stringify([title,page.headings,page.buttons,page.inputs,page.tableHeaders,page.linksTo,page.textSnippet,files.get(item.path)?.sha256]));
    const req = requirements.get(item.path);
    pages.set(item.path,{title,fingerprint,...(req && {requirementId:req.id,requirementTitle:req.name})});
  }
  return pages;
}

export function computeVersionDiff(current: Snapshot, parent?: Snapshot): VersionDiffPayload {
  const pages: PageDiffItem[] = [], files: FileDiffItem[] = [];
  const summary: VersionDiffSummary = {pagesAdded:0,pagesModified:0,pagesRemoved:0,filesAdded:0,filesModified:0,filesRemoved:0,bytesDelta:0,totalFiles:0};
  const parentEntries = completeEntries(parent?.fileManifestJson);
  const unavailable = (current.parentVersionNum ?? parent?.versionNum) != null && !parentEntries;
  const purged = Boolean(current.isPurged);
  const result: VersionDiffPayload = {versionNum:current.versionNum,parentVersionNum:current.parentVersionNum ?? parent?.versionNum ?? null,shortSha:(current.manifestSha256 || current.archiveSha256 || '').slice(0,7),summary,pages,files,filesTruncated:false,purged,...(unavailable ? {baselineUnavailable:true} : {})};
  if (current.isPurged) return result;
  const now = new Map((completeEntries(current.fileManifestJson) ?? []).map(entry => [entry.path,entry]));
  const before = new Map((parentEntries ?? []).map(entry => [entry.path,entry]));
  if (!result.shortSha) result.shortSha = hash(JSON.stringify([...now.values()])).slice(0,7);
  summary.totalFiles = now.size;
  const order = {added:0,modified:1,removed:2};
  for (const name of unavailable ? [] : new Set([...now.keys(),...before.keys()])) {
    const next = now.get(name), prev = before.get(name);
    if (next?.sha256 === prev?.sha256) continue;
    const status = !next ? 'removed' : !prev ? 'added' : 'modified';
    const bytes = next?.bytes ?? 0, deltaBytes = bytes - (prev?.bytes ?? 0);
    files.push({path:name,status,bytes,...(prev && {prevBytes:prev.bytes}),deltaBytes});
    summary.bytesDelta += deltaBytes;
    summary[({added:'filesAdded',modified:'filesModified',removed:'filesRemoved'} as const)[status]]++;
  }
  files.sort((left,right) => order[left.status]-order[right.status] || compare(left.path,right.path));
  result.filesTruncated = files.length > limit;
  if (result.filesTruncated) files.length = limit;
  if (unavailable && (!unpackJson<PageDomDigest[]>(parent?.domDigestJson,[]).length || !unpackJson<PageDomDigest[]>(current.domDigestJson,[]).length)) return result;
  const nextPages = pageMap(current,unavailable ? new Map() : now,unavailable), prevPages = pageMap(parent,before,unavailable);
  for (const name of [...new Set([...nextPages.keys(),...prevPages.keys()])].sort()) {
    const next = nextPages.get(name), prev = prevPages.get(name);
    if (next?.fingerprint === prev?.fingerprint) continue;
    const status = !next ? 'removed' : !prev ? 'added' : 'modified';
    const {fingerprint,...info} = (next || prev)!;
    pages.push({path:name,status,...info});
    summary[({added:'pagesAdded',modified:'pagesModified',removed:'pagesRemoved'} as const)[status]]++;
  }
  return result;
}

export function snapshot(row: Row): Snapshot {
  return {versionNum:row.version_num,parentVersionNum:row.parent_version_num ?? (row.version_num > 1 ? row.version_num-1 : null),storageDir:row.storage_dir,
    entryFile:row.entry_file,panoramaJson:row.panorama_json,domDigestJson:row.dom_digest_json,fileManifestJson:row.file_manifest_json,manifestSha256:row.manifest_sha256,archiveSha256:row.archive_sha256,isPurged:Boolean(row.is_purged)};
}

export async function ensureVersionManifestAndDiff(db: DbSession, projectId: string, row: Row, {persist = true} = {}): Promise<VersionDiffPayload> {
  const current = snapshot(row);
  const cached = unpackJson<VersionDiffPayload | null>(row.diff_json,null);
  if (current.isPurged || !current.storageDir || !fs.existsSync(current.storageDir)) {
    return cached ? {...cached,purged:true} : computeVersionDiff({...current,isPurged:true});
  }
  if (cached && current.parentVersionNum !== null && current.fileManifestJson && current.manifestSha256 && (!Object.hasOwn(row,'diff_summary_json') || row.diff_summary_json)) return cached;
  let stored = row.file_manifest_json;
  if (!completeEntries(stored) || !current.manifestSha256) {
    const indexed = await indexedVersionFiles(db,projectId,current.versionNum);
    const {allEntries,manifestSha256} = indexed.length ? {allEntries:indexed,manifestSha256:current.manifestSha256 || hash(JSON.stringify(indexed))} : await buildFileManifest(current.storageDir);
    current.manifestSha256 = manifestSha256;
    current.fileManifestJson = allEntries;
    stored = serializeManifest(allEntries);
  }
  stored = packJson(stored);
  const parentRow = current.parentVersionNum && await db.get('SELECT * FROM project_versions WHERE project_id=? AND version_num=?',[projectId,current.parentVersionNum]);
  const parent = parentRow ? snapshot(parentRow) : undefined;
  if (parent && !completeEntries(parent.fileManifestJson) && !parent.isPurged && parent.storageDir && fs.existsSync(parent.storageDir)) {
    try {
      const indexed = await indexedVersionFiles(db,projectId,parent.versionNum);
      parent.fileManifestJson = indexed.length ? indexed : (await buildFileManifest(parent.storageDir)).allEntries;
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  const diff = computeVersionDiff(current,parent);
  if (!persist) return diff;
  if (diff.purged || diff.baselineUnavailable) {
    if (row.file_manifest_json !== stored || row.manifest_sha256 !== current.manifestSha256) await db.run('UPDATE project_versions SET file_manifest_json=?,manifest_sha256=? WHERE project_id=? AND version_num=?',[stored,current.manifestSha256,projectId,current.versionNum]);
    return diff;
  }
  const packedDiff = current.parentVersionNum === null ? null : packJson(diff);
  const hasSummary = Object.hasOwn(row,'diff_summary_json');
  const summary = JSON.stringify(diff.summary);
  if (row.file_manifest_json !== stored || row.manifest_sha256 !== current.manifestSha256 || row.diff_json !== packedDiff || (hasSummary && row.diff_summary_json !== summary)) {
    await db.run(`UPDATE project_versions SET file_manifest_json=?,manifest_sha256=?,diff_json=?,parent_version_num=?${hasSummary ? ',diff_summary_json=?' : ''} WHERE project_id=? AND version_num=?`,
      [stored,current.manifestSha256,packedDiff,current.parentVersionNum,...(hasSummary ? [summary] : []),projectId,current.versionNum]);
  }
  return diff;
}

export const timelineColumns = 'version_num, original_filename, entry_file, file_count, size_bytes, created_at, commit_title, changelog, source_channel, parent_version_num, rollback_target_version, manifest_sha256, archive_sha256, diff_summary_json, CASE WHEN diff_summary_json IS NULL THEN diff_json END AS diff_json, is_purged';
export const fallbackTitle = (row: Row) => row.commit_title || row.changelog?.trim().split(/\r?\n/)[0]?.slice(0,120) || ((row.version_num ?? row.current_version) === 1 ? '首次发布' : `热更新 v${row.version_num ?? row.current_version ?? '?'}`);
export function versionDetails(row: Row) {
  const summary = unpackJson<VersionDiffSummary | null>(row.diff_summary_json,null) ?? unpackJson<VersionDiffPayload | null>(row.diff_json,null)?.summary ?? null;
  return {versionNum:row.version_num,originalFilename:row.original_filename,entryFile:row.entry_file,fileCount:row.file_count,sizeBytes:row.size_bytes,createdAt:row.created_at,
    commitTitle:fallbackTitle(row),changelog:row.changelog || '',sourceChannel:(row.source_channel || 'web') as SourceChannel,parentVersionNum:row.parent_version_num ?? (row.version_num > 1 ? row.version_num-1 : null),
    rollbackTargetVersion:row.rollback_target_version ?? null,shortSha:(row.manifest_sha256 || row.archive_sha256 || '').slice(0,7),diffSummary:summary,isPurged:Boolean(row.is_purged)};
}
