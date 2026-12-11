import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { AuthUser, maskEmail, maskPhone } from './auth';
import { CONFIG } from './config';
import { getConfigValue } from './configService';
import { DbAdapter, DbSession, getDb } from './db';
import { checkDiskFreeze, getUserEffectiveQuota, EffectiveQuota } from './quotaService';
import { ensurePanorama, sanitizeCardOffsets, toRequirementBriefs } from './requirements';
import { packJson, unpackJson } from './jsonColumn';
import { computeOwnerPhysicalBytes, computeProjectPhysicalBytes, deduplicateDirectory, materializeFromObject, recordVersionFiles } from './storage/cas';
import { invalidateProject } from './cache/projectCache';
import { regeneratePrdPreservingManual,savePrd } from './prdStore';
import { extractAndAnalyzeFile, extractAndAnalyzeUpload, skipReport, SkipReport } from './zipEngine';
import { buildFileManifest, checkedStorageDir, completeEntries, computeVersionDiff, FileManifestEntry, indexedVersionFiles, serializeManifest, snapshot, SourceChannel, walkVersionFiles } from './versionDiff';

export interface PublishInput {
  user?: AuthUser | null;
  buffer: Buffer;
  originalFilename: string;
  targetProjectId?: string;
  shareToolbarEnabled?: boolean;
  shareAiChatEnabled?: boolean;
  changelog?: string;
  commitTitle?: string;
  sourceChannel?: SourceChannel;
  preferredName?: string;
}
export type PublishOutcome = {requiresAuth: true; stagingToken: string; summary: Record<string, unknown>} |
  ({requiresAuth: false; project: Record<string, any>; version: number; versionMeta: VersionMeta; finalizePrd: () => Promise<number>} & SkipReport);
export class PublishError extends Error {
  constructor(code: string, readonly detail: string) { super(code); }
}

type VersionMeta = Awaited<ReturnType<typeof recordCommit>>;
type CommitManifest = {allEntries:FileManifestEntry[]; manifestSha256:string};
async function recordCommit(session: DbSession, projectId: string, versionNum: number, parent: number | null, manifest:CommitManifest, input: Pick<PublishInput,'sourceChannel'|'changelog'|'commitTitle'>) {
  const row = (await session.get('SELECT * FROM project_versions WHERE project_id=? AND version_num=?',[projectId,versionNum]))!;
  const baseline = parent === null ? null : await session.get('SELECT version_num,entry_file,panorama_json,dom_digest_json,file_manifest_json FROM project_versions WHERE project_id=? AND version_num=?',[projectId,parent]);
  if (parent !== null && baseline && !completeEntries(baseline.file_manifest_json)) {
    const files = await indexedVersionFiles(session,projectId,parent);
    if (files.length) baseline.file_manifest_json = files;
  }
  const diff = computeVersionDiff({...snapshot(row),parentVersionNum:parent,fileManifestJson:manifest.allEntries,manifestSha256:manifest.manifestSha256},baseline ? snapshot(baseline) : undefined);
  const body = input.changelog?.replace(/\r\n?/g,'\n').trim().slice(0,500);
  const {pagesAdded,pagesModified,pagesRemoved,filesAdded,filesModified,filesRemoved} = diff.summary;
  const descriptions = (values:number[],units:string[]) => values.map((count,index) => count ? `${['+','~','-'][index]}${count} ${units[index]}` : '').filter(Boolean).join(' · ');
  const changes = descriptions([pagesAdded,pagesModified,pagesRemoved],['新增页','修改页','移除页']) || descriptions([filesAdded,filesModified,filesRemoved],['新增文件','修改文件','移除文件']);
  const commitTitle = input.commitTitle?.trim().slice(0,200) || body?.split(/\r?\n/)[0].trim().slice(0,120) || (versionNum === 1 ? '首次发布' : changes ? `更新原型：${changes}` : `热更新 v${versionNum} (${row.original_filename})`.slice(0,200));
  const changelog = body || (versionNum === 1 ? 'Initial prototype release (v1)' : `Hot update v${versionNum} (${row.original_filename})`);
  const sourceChannel = input.sourceChannel ?? 'web';
  const skipPersistDiff = Boolean(diff.purged || diff.baselineUnavailable);
  await recordVersionFiles(session,projectId,versionNum,manifest.allEntries);
  const panorama = ensurePanorama(row.panorama_json,row.entry_file);
  const summaries: Record<string,string|number|null> = {
    page_count:unpackJson<unknown[]>(row.dom_digest_json,[]).length,
    requirement_count:panorama.requirements.length,
    requirements_brief_json:JSON.stringify(toRequirementBriefs(panorama.requirements)),
    diff_summary_json:skipPersistDiff ? null : JSON.stringify(diff.summary)
  };
  const columns = Object.keys(summaries).filter(column => Object.hasOwn(row,column));
  await session.run(`UPDATE project_versions SET commit_title=?,changelog=?,source_channel=?,parent_version_num=?,file_manifest_json=?,manifest_sha256=?,diff_json=?,panorama_json=?${columns.map(column => `,${column}=?`).join('')} WHERE id=?`,[commitTitle,changelog,sourceChannel,parent,packJson(serializeManifest(manifest.allEntries)),manifest.manifestSha256,parent === null || skipPersistDiff ? null : packJson(diff),packJson(row.panorama_json),...columns.map(column => summaries[column]),row.id]);
  await session.run('DELETE FROM project_wiki_pages WHERE project_id=? AND version_num<>?',[projectId,versionNum]);
  return {versionNum,parentVersionNum:parent,shortSha:diff.shortSha,commitTitle,changelog,sourceChannel,diffSummary:skipPersistDiff ? null : diff.summary};
}

function deriveProjectName(filename: string, fallbackTitle?: string): string {
  const cleanBase = path
    .basename(filename, path.extname(filename))
    .replace(/[-_]+/g, ' ')
    .trim();
  if (fallbackTitle && fallbackTitle.length >= 2 && fallbackTitle.toLowerCase() !== 'index') {
    return fallbackTitle.slice(0, 60);
  }
  return (cleanBase || 'Untitled Prototype').slice(0, 60);
}

async function generateUniqueSlug(db: DbSession, hintName: string): Promise<string> {
  const alpha = hintName
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 4);
  for (let i = 0; i < 12; i++) {
    const rand = crypto.randomBytes(3).toString('hex').slice(0, 4);
    const candidate = alpha.length >= 2 ? `${alpha}-${rand}` : `lg-${ crypto.randomBytes(3).toString('hex').slice(0, 5) }`;
    const exists = await db.get<{ id: string }>(`SELECT id FROM projects WHERE slug = ?`, [candidate]);
    if (!exists) return candidate;
  }
  return `lg-${Date.now().toString(36)}`;
}

async function checkStorage(session:DbSession, userId:string, quota:EffectiveQuota, entries:FileManifestEntry[], allowNoGrowth = false) {
  const projected = await computeOwnerPhysicalBytes(session,userId,entries);
  if (projected > quota.maxStorageBytes && (!allowNoGrowth || projected > await computeOwnerPhysicalBytes(session,userId))) throw new Error('STORAGE_QUOTA_EXCEEDED');
}

async function saveScan(session:DbSession, projectId:string, version:number, hash:string|null, status:string, detail:string[], score:number) {
  await session.run('UPDATE project_versions SET archive_sha256=?,scan_status=?,scan_detail=? WHERE project_id=? AND version_num=?',[hash,status,JSON.stringify(detail),projectId,version]);
  await session.run('UPDATE projects SET total_storage_bytes=? WHERE id=?',[await computeProjectPhysicalBytes(session,projectId),projectId]);
  if (status !== 'flagged') return;
  await session.run('UPDATE projects SET risk_level=CASE WHEN risk_level>? THEN risk_level ELSE ? END WHERE id=?',[score,score,projectId]);
  await session.run(`INSERT INTO content_reports(id,target_type,target_id,project_id,reason_code,detail,risk_score,created_at) SELECT ?, 'version', id, project_id, 'upload_scan', ?, ?, ? FROM project_versions WHERE project_id=? AND version_num=?`,[crypto.randomUUID(),JSON.stringify(detail),score,Date.now(),projectId,version]);
}

export async function claimStagingIntoProject(
  db: DbAdapter,
  user: AuthUser,
  stagingToken: string,
  preferredName?: string,
  changelog?: string
): Promise<any | null> {
  const claimed = await prepareStagingClaim(db,user,stagingToken,preferredName,changelog);
  if (!claimed) return null;
  await claimed.finalizePrd();
  return db.get('SELECT * FROM projects WHERE id=?',[claimed.project.id]);
}

async function prepareStagingClaim(
  db: DbAdapter,
  user: AuthUser,
  stagingToken: string,
  preferredName?: string,
  changelog?: string
) {
  if ((await checkDiskFreeze()).frozen) throw new Error('DISK_FROZEN');
  const quota = await getUserEffectiveQuota(user.id);
  const projectId = crypto.randomUUID();
  const finalDir = path.join(CONFIG.STORAGE_DIR, projectId, 'v1');
  let movedFrom = '';
  let versionMeta!: VersionMeta;
  const promptVersion=await getConfigValue<string>('ai.prompt_version');
  const candidate = await db.get('SELECT storage_dir,expires_at FROM upload_stagings WHERE id=? AND claimed_by IS NULL',[stagingToken]);
  if (!candidate || candidate.expires_at < Date.now()) return null;
  let manifest: CommitManifest;
  try {
    manifest = await buildFileManifest(candidate.storage_dir);
    await deduplicateDirectory(candidate.storage_dir,manifest.allEntries);
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  try {
  await db.transaction(async session => {
  if (db.engine === 'postgres') await session.get('SELECT id FROM users WHERE id=? FOR UPDATE',[user.id]);
  const staging = await session.get<any>(
    `SELECT * FROM upload_stagings WHERE id = ? AND claimed_by IS NULL`,
    [stagingToken]
  );
  if (!staging || staging.storage_dir !== candidate.storage_dir) return null;
  if (staging.expires_at < Date.now() || !fs.existsSync(staging.storage_dir)) {
    return null;
  }

  const count = await session.get('SELECT COUNT(*) AS quota_used FROM projects WHERE owner_id=? AND deleted_at IS NULL AND status<>?',[user.id,'deleted']);
  if (Number(count?.quota_used) >= quota.maxProjects || quota.maxVersionsPerProject < 1) {
    throw new Error('PROJECT_QUOTA_EXCEEDED');
  }

  const now = Date.now();
  if (Number(staging.bytes_received ?? staging.size_bytes) > quota.maxUploadBytes) throw new Error('PACKAGE_TOO_LARGE');
  await checkStorage(session,user.id,quota,manifest.allEntries);
  const domDigest = unpackJson<Array<{title:string}>>(staging.dom_digest_json,[]);
  const metadataSource = unpackJson<any>(staging.panorama_json,{});
  const metadata = ensurePanorama(metadataSource?.panorama ?? metadataSource, staging.entry_file || 'index.html');
  const storedPreferredName = typeof metadataSource?.preferredName === 'string' ? metadataSource.preferredName.trim().slice(0,60) : '';
  const projectName = preferredName?.trim().slice(0,60) || storedPreferredName || deriveProjectName(staging.original_filename, domDigest[0]?.title);
  const slug = await generateUniqueSlug(session, staging.original_filename);
  const passcode = String(crypto.randomInt(1000,10000));
  const identityTag = user.email ? maskEmail(user.email) : maskPhone(user.phone);
  const watermarkText = (identityTag ? `${user.nickname} · ${identityTag}` : user.nickname).slice(0, 120);
  const expiryDays = 7;
  const expiresAt = now + expiryDays * 24 * 3600 * 1000;

  fs.mkdirSync(path.dirname(finalDir), { recursive: true });
  fs.renameSync(staging.storage_dir, finalDir);
  movedFrom = staging.storage_dir;

  await session.run(
    `INSERT INTO projects (
      id, owner_id, slug, name, current_version, passcode_enabled, passcode,
      watermark_enabled, watermark_text, expiry_days, expires_at, status, total_views, created_at, updated_at, share_toolbar_enabled, share_ai_chat_enabled
    ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, ?)`,
    [
      projectId,
      user.id,
      slug,
      projectName,
      false,
      passcode,
      true,
      watermarkText,
      expiryDays,
      expiresAt,
      now,
      now,
      metadataSource?.shareToolbarEnabled !== false,
      metadataSource?.shareAiChatEnabled !== false
    ]
  );

  await session.run(
    `INSERT INTO project_versions (
      id, project_id, version_num, original_filename, storage_dir, entry_file,
      file_count, size_bytes, panorama_json, dom_digest_json, changelog, created_at
    ) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      crypto.randomUUID(),
      projectId,
      staging.original_filename,
      finalDir,
      staging.entry_file,
      staging.file_count,
      staging.size_bytes,
      JSON.stringify(metadata),
      staging.dom_digest_json,
      changelog || 'Initial prototype release (v1)',
      now
    ]
  );

  const scanDetail = Array.isArray(metadataSource?.scanDetail)
    ? metadataSource.scanDetail.filter((item: unknown) => item !== 'requirements_truncated')
    : [];
  versionMeta = await recordCommit(session,projectId,1,null,manifest,{...metadataSource?.commit,changelog:changelog ?? metadataSource?.commit?.changelog});
  await session.run('UPDATE project_versions SET skipped_json=? WHERE project_id=? AND version_num=1',[JSON.stringify(skipReport(metadataSource)),projectId]);
  await saveScan(session,projectId,1,staging.content_sha256,staging.scan_status || 'unknown',scanDetail, metadataSource?.riskScore ?? 0);
  await savePrd(session,projectId,1,`${projectName} · PRD`,{rules:[],markdownZh:'',markdownEn:'',generatedBy:'pending',tokenCost:0},promptVersion);

  await session.run(`UPDATE upload_stagings SET claimed_by = ? WHERE id = ?`, [user.id, stagingToken]);
  });
  } catch (error) {
    if (movedFrom) fs.renameSync(finalDir,movedFrom);
    await fs.promises.rmdir(path.dirname(finalDir)).catch(() => {});
    throw error;
  }
  if (!movedFrom) return null;
  invalidateProject(projectId);
  const project = await db.get('SELECT * FROM projects WHERE id=?',[projectId]);
  const finalizePrd = () => regeneratePrdPreservingManual(db,project!,1);
  return {project:project!,finalizePrd,versionMeta};
}

export async function publishPrototypeBuffer(input: PublishInput): Promise<PublishOutcome> {
  return publish(input,input.buffer.length,dir=>extractAndAnalyzeUpload(input.buffer,input.originalFilename,dir));
}
type FileInput=Omit<PublishInput,'buffer'> & {filePath:string};
export async function publishPrototypeFile(input:FileInput):Promise<PublishOutcome> {
  return publish(input,(await fs.promises.stat(input.filePath)).size,dir=>extractAndAnalyzeFile(input.filePath,input.originalFilename,dir));
}
async function publish(input:Omit<PublishInput,'buffer'>, bytes:number, extract:(dir:string)=>ReturnType<typeof extractAndAnalyzeFile>):Promise<PublishOutcome> {
  const {user, originalFilename, targetProjectId, changelog, preferredName} = input;
  if ((await checkDiskFreeze()).frozen) throw new Error('DISK_FROZEN');
  const db = await getDb();
  const quota = user ? await getUserEffectiveQuota(user.id) : null;
  const maxBytes = quota?.maxUploadBytes ?? await getConfigValue<number>('upload.max_upload_mb_free') * 2**20;

  if (bytes > maxBytes) {
    throw new PublishError('PACKAGE_TOO_LARGE', `上传包超过当前套餐上限 (${Math.round(maxBytes / (1024 * 1024))}MB)`);
  }

  if (!user || !targetProjectId) {
    const stagingId = crypto.randomUUID();
    const stagingDir = path.join(CONFIG.STORAGE_DIR, '_staging', stagingId);
    const info = await extract(stagingDir);
    const now = Date.now();
    await db.run(
      `INSERT INTO upload_stagings (
        id, original_filename, storage_dir, entry_file, file_count, size_bytes,
        panorama_json, dom_digest_json, claimed_by, expires_at, created_at, bytes_received,content_sha256,scan_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      [
        stagingId,
        originalFilename,
        stagingDir,
        info.entryFile,
        info.fileCount,
        info.totalBytes,
        JSON.stringify({...skipReport(info),commit:{commitTitle:input.commitTitle,changelog,sourceChannel:input.sourceChannel},...(preferredName?.trim() ? {preferredName:preferredName.trim().slice(0,60)} : {}),panorama:info.panorama,scanDetail:info.scanDetail,riskScore:info.riskScore,shareToolbarEnabled:input.shareToolbarEnabled,shareAiChatEnabled:input.shareAiChatEnabled}),
        JSON.stringify(info.domDigest),
        now + CONFIG.STAGING_TTL_MS,
        now,bytes,info.archiveSha256,info.scanStatus
      ]
    ).catch(async error => {
      await fs.promises.rm(stagingDir,{recursive:true,force:true});
      throw error;
    });

    if (user) {
      try {
        const claimed = await prepareStagingClaim(db,user,stagingId,preferredName,changelog);
        if (!claimed) throw new Error('STAGING_EXPIRED');
        return {requiresAuth:false,...claimed,...skipReport(info),version:1};
      } catch (error) {
        fs.rmSync(stagingDir,{recursive:true,force:true});
        await db.run('DELETE FROM upload_stagings WHERE id=? AND claimed_by IS NULL',[stagingId]);
        throw error;
      }
    }
    return {
      requiresAuth: true,
      stagingToken: stagingId,
      summary: {
        ...skipReport(info),
        filename: originalFilename,
        title: preferredName?.trim().slice(0,60) || deriveProjectName(originalFilename, info.domDigest[0]?.title),
        entryFile: info.entryFile,
        fileCount: info.fileCount,
        sizeBytes: info.totalBytes,
        pageCount: info.domDigest.length
      }
    };
  }

  const now = Date.now();

  {
    const existing = await db.get<any>(
      `SELECT * FROM projects WHERE id = ? AND owner_id = ? AND status = 'active' AND deleted_at IS NULL`,
      [targetProjectId, user.id]
    );
    if (!existing) {
      throw new PublishError('PROJECT_NOT_FOUND','未找到目标项目');
    }
    let nextVer = 0;
    let versionMeta!: VersionMeta;
    const verDir = path.join(CONFIG.STORAGE_DIR, existing.id, `version-${crypto.randomUUID()}`);
    const info = await extract(verDir);
    try {
    const manifest = await buildFileManifest(verDir);
    await deduplicateDirectory(verDir,manifest.allEntries);
    await db.transaction(async session => {
    if (db.engine === 'postgres') await session.get('SELECT id FROM users WHERE id=? FOR UPDATE',[user!.id]);
    const active = await session.get(`SELECT id,current_version FROM projects WHERE id=? AND status='active' AND deleted_at IS NULL${db.engine === 'postgres' ? ' FOR UPDATE' : ''}`,[existing.id]);
    if (!active) throw new Error('PROJECT_NOT_FOUND');
    await checkStorage(session,user!.id,quota!,manifest.allEntries);
    const count = await session.get('SELECT COUNT(CASE WHEN is_purged=FALSE THEN 1 END) AS quota_used, MAX(version_num) AS latest FROM project_versions WHERE project_id=?',[existing.id]);
    nextVer = Number(count?.latest ?? 0) + 1;
    if (Number(count?.quota_used) >= quota!.maxVersionsPerProject) throw new Error('VERSION_QUOTA_EXCEEDED');

    const previous = await session.get('SELECT entry_file, panorama_json FROM project_versions WHERE project_id = ? AND version_num = ? AND is_purged = FALSE', [active.id, active.current_version]);
    const previousLayout = previous && ensurePanorama(previous.panorama_json, previous.entry_file || 'index.html');
    let panorama:ReturnType<typeof ensurePanorama> = info.panorama;
    if (previousLayout) {
      const next = ensurePanorama(info.panorama, info.entryFile);
      const carried = sanitizeCardOffsets(previousLayout.cardOffsets, new Set(next.nodes.map(node => node.id)), new Set(next.requirements.map(requirement => requirement.id)));
      panorama = { ...next, viewport:previousLayout.viewport, ...(carried ? { cardOffsets: carried } : {}) };
    }

    await session.run(
      `INSERT INTO project_versions (
        id, project_id, version_num, original_filename, storage_dir, entry_file,
        file_count, size_bytes, panorama_json, dom_digest_json, changelog, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(),
        existing.id,
        nextVer,
        originalFilename,
        verDir,
        info.entryFile,
        info.fileCount,
        info.totalBytes,
        JSON.stringify(panorama),
        JSON.stringify(info.domDigest),
        changelog || `Hot update v${nextVer} (${originalFilename})`,
        now
      ]
    );

    await session.run('UPDATE project_versions SET skipped_json=? WHERE project_id=? AND version_num=?',[JSON.stringify(skipReport(info)),existing.id,nextVer]);
    versionMeta = await recordCommit(session,existing.id,nextVer,active.current_version,manifest,input);
    await saveScan(session,existing.id,nextVer,info.archiveSha256,info.scanStatus,info.scanDetail,info.riskScore);
    await session.run(`UPDATE projects SET current_version = ?, updated_at = ?, share_toolbar_enabled = COALESCE(?, share_toolbar_enabled), share_ai_chat_enabled = COALESCE(?, share_ai_chat_enabled) WHERE id = ?`, [
      nextVer,
      now,
      typeof input.shareToolbarEnabled === 'boolean' ? input.shareToolbarEnabled : null,
      typeof input.shareAiChatEnabled === 'boolean' ? input.shareAiChatEnabled : null,
      existing.id
    ]);
    });
    } catch(error) { fs.rmSync(verDir,{recursive:true,force:true}); throw error; }
    invalidateProject(existing.id);

    const finalizePrd = () => regeneratePrdPreservingManual(db,existing,nextVer);

    const updatedRow = await db.get<any>(`SELECT * FROM projects WHERE id = ?`, [existing.id]);
    return { requiresAuth:false, project:updatedRow, version:nextVer, versionMeta, finalizePrd,...skipReport(info) };
  }

}

export async function revertVersion(db: DbAdapter, userId: string, projectId: string, targetVersion: number, commitTitle?: string, changelog?: string) {
  if ((await checkDiskFreeze()).frozen) throw new Error('DISK_FROZEN');
  const quota = await getUserEffectiveQuota(userId);
  const projectQuery = `SELECT id,current_version FROM projects WHERE id=? AND owner_id=? AND status='active' AND deleted_at IS NULL`;
  const targetQuery = 'SELECT * FROM project_versions WHERE project_id=? AND version_num=? AND is_purged=FALSE';
  const initial = await db.get(projectQuery,[projectId,userId]);
  if (!initial) throw new Error('PROJECT_NOT_FOUND');
  if (initial.current_version === targetVersion) throw new Error('ALREADY_CURRENT_VERSION');
  const source = await db.get(targetQuery,[projectId,targetVersion]);
  if (!source) throw new Error('VERSION_NOT_FOUND');
  const projectDir = await checkedStorageDir(path.join(CONFIG.STORAGE_DIR,projectId));
  const sourceDir = await checkedStorageDir(source.storage_dir).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || error.message === 'INVALID_STORAGE_DIR') throw new Error('VERSION_NOT_FOUND');
    throw error;
  });
  if (!sourceDir.startsWith(projectDir + path.sep)) throw new Error('VERSION_NOT_FOUND');
  const entries = completeEntries(source.file_manifest_json) ?? await indexedVersionFiles(db,projectId,targetVersion);
  const targetManifest = entries.length && source.manifest_sha256 ? {allEntries:entries,manifestSha256:source.manifest_sha256} : await buildFileManifest(sourceDir);
  await deduplicateDirectory(sourceDir,targetManifest.allEntries);
  const hashes = new Map(targetManifest.allEntries.map(entry => [entry.path,entry.sha256]));
  const dir = path.join(projectDir,`version-${crypto.randomUUID()}`);
  let createdDir: string | undefined;
  try {
    await fs.promises.mkdir(dir);
    createdDir = dir;
    await walkVersionFiles(sourceDir,async (name,original) => {
      const destination = path.join(dir,name);
      const sha = hashes.get(name);
      if (!sha) throw new Error('VERSION_MANIFEST_MISMATCH');
      if (CONFIG.CAS_DEDUP_ENABLED) await materializeFromObject(sha,destination,original);
      else {
        await fs.promises.mkdir(path.dirname(destination),{recursive:true});
        await fs.promises.copyFile(original,destination,fs.constants.COPYFILE_EXCL);
      }
    });
    const versionNum = await db.transaction(async session => {
      const lock = db.engine === 'postgres' ? ' FOR UPDATE' : '';
      if (lock) await session.get('SELECT id FROM users WHERE id=? FOR UPDATE',[userId]);
      const project = await session.get(projectQuery + lock,[projectId,userId]);
      if (!project) throw new Error('PROJECT_NOT_FOUND');
      if (targetVersion === project.current_version) throw new Error('ALREADY_CURRENT_VERSION');
      const target = await session.get(targetQuery + lock,[projectId,targetVersion]);
      if (!target || target.id !== source.id || target.storage_dir !== source.storage_dir) throw new Error('VERSION_NOT_FOUND');
      const count = await session.get('SELECT MAX(version_num) AS latest,COUNT(CASE WHEN is_purged=FALSE THEN 1 END) AS kept FROM project_versions WHERE project_id=?',[projectId]);
      if (Number(count?.kept) >= quota.maxVersionsPerProject) throw new Error('VERSION_QUOTA_EXCEEDED');
      await recordVersionFiles(session,projectId,targetVersion,targetManifest.allEntries);
      await checkStorage(session,userId,quota,targetManifest.allEntries,true);
      const versionNum = Number(count?.latest) + 1, now = Date.now();
      await session.run(`INSERT INTO project_versions(id,project_id,version_num,storage_dir,created_at,rollback_target_version,
        entry_file,original_filename,file_count,size_bytes,panorama_json,dom_digest_json,file_manifest_json,manifest_sha256,archive_sha256,scan_status,scan_detail,skipped_json)
        SELECT ?,project_id,?,?,?, ?,entry_file,original_filename,file_count,size_bytes,panorama_json,dom_digest_json,file_manifest_json,manifest_sha256,archive_sha256,scan_status,scan_detail,skipped_json
        FROM project_versions WHERE id=?`,[crypto.randomUUID(),versionNum,dir,now,targetVersion,target.id]);
      await recordCommit(session,projectId,versionNum,project.current_version,targetManifest,{sourceChannel:'rollback',commitTitle:commitTitle?.trim() || `回滚至 v${targetVersion}`,
        changelog:changelog?.trim() || `恢复 v${targetVersion} 的原型内容（原提交：${target.commit_title || target.changelog || target.original_filename}）`});
      await session.run('UPDATE projects SET current_version=?,updated_at=?,total_storage_bytes=? WHERE id=?',[versionNum,now,await computeProjectPhysicalBytes(session,projectId),projectId]);
      return versionNum;
    });
    invalidateProject(projectId);
    return versionNum;
  } catch (error) {
    if (createdDir) await fs.promises.rm(createdDir,{recursive:true,force:true}).catch(() => {});
    throw error;
  }
}
