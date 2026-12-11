import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import initSqlJs from 'sql.js';
import { CONFIG } from './config';
import { flushCache, getConfigValue, validateBackupSecrets } from './configService';
import { refreshRateLimits } from './rateLimit';
import { invalidateRiskBlacklist } from './riskBlacklist';
import { DbSession, getDb } from './db';
import { checkDiskFreeze, invalidateQuotaCache } from './quotaService';
import { verifyAuditChain } from './auditService';
import { flushModelPlans } from './aiModelService';
import { resetAiCircuits } from './aiService';
import { resetShareKeyUsage } from './sharePull';
import { computeProjectPhysicalBytes, ensureVersionFilesTable, sweepUnreferencedObjects } from './storage/cas';
import { invalidateAllProjects } from './cache/projectCache';

const day = 86400000;
const backupDir = () => path.join(CONFIG.DATA_DIR, 'backups');
const sqliteFile = () => path.join(CONFIG.DATA_DIR, 'lingo.sqlite');
const legacyConfigTables = ['system_configs', 'system_config_revisions'];
const modelTables = ['ai_models','ai_scene_bindings'];
const configTables = [...legacyConfigTables,...modelTables];
const appTables = ['users', 'sms_codes', 'upload_stagings', 'projects', 'project_versions', 'review_pins', 'prd_documents', 'visit_logs', 'plan_tiers', 'content_reports', 'risk_blacklists', 'ai_usage_logs', 'system_notices', 'content_appeals', 'user_api_tokens', 'project_wiki_pages', 'version_files'];
export const internalStorageDirs = new Set(['_staging', '.ingest', 'objects', 'derivatives', 'backups']);
export const staleWikiPredicate = `NOT EXISTS (SELECT 1 FROM projects p WHERE p.id=project_wiki_pages.project_id
  AND p.current_version=project_wiki_pages.version_num AND p.status<>'deleted' AND p.deleted_at IS NULL)`;
const digest = (bytes: Buffer) => crypto.createHash('sha256').update(bytes).digest('hex');
const jobs: Record<string, string> = { gc_cleanup: '清理过期数据', storage_reconcile: '核对项目存储用量', orphan_scan: '扫描孤立存储目录', audit_chain_check: '校验审计哈希链' };

async function pruneBackups(db: DbSession, retention: number, dryRun = false, protectedId?: string) {
  const stale = (await db.query("SELECT id,file_path FROM ops_backups WHERE status='ok' ORDER BY created_at DESC, finished_at DESC, id DESC LIMIT ? OFFSET ?",[2147483647,retention])).filter(row => row.id !== protectedId);
  if (!dryRun) for (const row of stale) {
    if (/^[a-f0-9-]{36}$/.test(row.id) && row.file_path === `${row.id}.zip`) await fs.promises.rm(path.join(backupDir(),row.file_path),{force:true});
    await db.run("DELETE FROM ops_backups WHERE id=? AND status='ok'",[row.id]);
  }
  return stale.length;
}

export async function createBackup(actorAdminId: string, protectedId?: string) {
  const db = await getDb(), id = crypto.randomUUID(), createdAt = Date.now();
  const target = db.engine === 'sqlite' ? 'sqlite+config' : 'config';
  const filename = `${id}.zip`, file = path.join(backupDir(), filename);
  await fs.promises.mkdir(backupDir(), { recursive: true, mode: 0o700 });
  const zip = new AdmZip();
  let snapshot: Record<string,Row[]>;
  if (db.engine === 'sqlite') {
    if (!db.snapshotSqliteFile) throw new Error('SQLite snapshots unavailable');
    const image = await db.snapshotSqliteFile();
    zip.addFile('lingo.sqlite', image);
    const copy = new (await initSqlJs()).Database(image);
    try {
      snapshot = Object.fromEntries(configTables.map(table => {
        const stmt = copy.prepare(`SELECT * FROM ${table}`), rows:Row[] = [];
        try { while (stmt.step()) rows.push(stmt.getAsObject()); }
        finally { stmt.free(); }
        return [table, rows];
      }));
    } finally { copy.close(); }
  } else {
    snapshot = await db.transaction(async session => {
      await session.run('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      return Object.fromEntries(await Promise.all(configTables.map(async table => [table, await session.query(`SELECT * FROM ${table}`)])));
    });
  }
  zip.addFile('configs.json', Buffer.from(JSON.stringify(snapshot)));
  const bytes = zip.toBuffer(), sha256 = digest(bytes), sizeBytes = bytes.length;
  await fs.promises.writeFile(file, bytes, { mode: 0o600, flag: 'wx' });
  try {
    await db.run(`INSERT INTO ops_backups(id,status,target,file_path,size_bytes,sha256,created_by,created_at,finished_at) VALUES(?,'ok',?,?,?,?,?,?,?)`, [id,target,filename,sizeBytes,sha256,actorAdminId,createdAt,Date.now()]);
  } catch (error) { await fs.promises.unlink(file); throw error; }
  await pruneBackups(db,await getConfigValue<number>('storage.backup_retention'),false,protectedId);
  return { id, filename, target, sizeBytes, sha256, status: 'ok' as const, createdBy: actorAdminId, createdAt };
}

export async function listBackups() {
  return (await (await getDb()).query('SELECT * FROM ops_backups ORDER BY created_at DESC')).map(row => ({
    id: String(row.id), filename: path.basename(row.file_path || ''), target: String(row.target), sizeBytes: Number(row.size_bytes || 0),
    sha256: row.sha256 as string | undefined, status: row.status as 'ok' | 'running' | 'failed', createdBy: row.created_by as string | undefined, createdAt: Number(row.created_at)
  }));
}

async function replaceRows(session: DbSession, table: string, rows: Record<string, any>[]) {
  await session.run(`DELETE FROM ${table}`);
  for (const row of rows) {
    const columns = Object.keys(row);
    if (!columns.length || !columns.every(key => /^[a-z][a-z_0-9]*$/.test(key))) throw new Error('备份列无效');
    await session.run(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`, Object.values(row));
  }
}

export async function restoreBackup(backupId: string, actorAdminId: string): Promise<{ ok: boolean; restoredFrom: string }> {
  const db = await getDb();
  const backup = await db.get("SELECT * FROM ops_backups WHERE id=? AND status='ok'", [backupId]);
  if (!backup || !/^[a-f0-9-]{36}$/.test(backupId) || backup.file_path !== `${backupId}.zip`) throw new Error('无效备份');
  const bytes = await fs.promises.readFile(path.join(backupDir(), backup.file_path));
  if (digest(bytes) !== backup.sha256) throw new Error('备份摘要校验失败');
  const archive = new AdmZip(bytes), sqlite = archive.getEntry('lingo.sqlite');
  const snapshot = JSON.parse(archive.readAsText('configs.json'));
  const source = sqlite && db.engine === 'sqlite' ? new (await initSqlJs()).Database(sqlite.getData()) : null;
  try {
    if (source && modelTables.every(table=>!Object.hasOwn(snapshot,table))) {
      for (const table of modelTables) {
        const exists=source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",[table]);
        try { if (!exists.step()) continue; } finally { exists.free(); }
        const stmt=source.prepare(`SELECT * FROM ${table}`);
        try { snapshot[table]=[]; while (stmt.step()) snapshot[table].push(stmt.getAsObject()); } finally { stmt.free(); }
      }
    }
    const tables=modelTables.some(table=>Object.hasOwn(snapshot,table)) ? configTables : legacyConfigTables;
    if (!tables.every(table => Array.isArray(snapshot[table]))) throw new Error('配置快照无效');
    await validateBackupSecrets(snapshot.system_configs,snapshot.system_config_revisions,snapshot.ai_models ?? []);
    await createBackup(actorAdminId,backupId);
    await db.transaction(async session => {
      if (db.engine === 'postgres') await session.run('SELECT pg_advisory_xact_lock(60311494)');
      for (const table of tables) await replaceRows(session, table, snapshot[table]);
      if (source) {
        await session.run('DELETE FROM mcp_upload_tickets');
        await ensureVersionFilesTable(session);
      }
      if (source) for (const table of appTables) {
        await session.run(`DELETE FROM ${table}`);
        const exists = source.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", [table]);
        try { if (!exists.step()) continue; } finally { exists.free(); }
        const stmt = source.prepare(`SELECT * FROM ${table}${table === 'project_wiki_pages' ? ' WHERE EXISTS (SELECT 1 FROM project_versions v JOIN projects p ON p.id=v.project_id WHERE v.project_id=project_wiki_pages.project_id AND v.version_num=project_wiki_pages.version_num)' : ''}`);
        try {
          while (stmt.step()) {
            const row = stmt.getAsObject(), cols = Object.keys(row);
            if (!cols.every(key => /^[a-z][a-z_0-9]*$/.test(key))) throw new Error('备份列无效');
            await session.run(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, Object.values(row));
          }
        } finally { stmt.free(); }
      }
      if (db.engine === 'postgres') await session.run("SELECT pg_notify('lingo_configs','0')");
    });
  } finally { source?.close(); }
  invalidateAllProjects();
  resetShareKeyUsage();
  db.flush(); flushCache(); flushModelPlans(); resetAiCircuits(); invalidateQuotaCache(); invalidateRiskBlacklist(); await refreshRateLimits();
  await pruneBackups(db,await getConfigValue<number>('storage.backup_retention'));
  return { ok: true, restoredFrom: backupId };
}

export async function getStorageStats(): Promise<any> {
  const db = await getDb(), freeze = await checkDiskFreeze();
  const stat = await fs.promises.statfs(CONFIG.DATA_DIR).catch(() => null);
  const totalBytes = stat ? stat.blocks * stat.bsize : 0, freeBytes = stat ? stat.bavail * stat.bsize : 0;
  const sum = async (sql: string) => Number((await db.get(sql))?.bytes || 0);
  return { driver: await getConfigValue('storage.driver'), localDir: CONFIG.STORAGE_DIR, totalBytes, freeBytes, usedBytes: totalBytes - freeBytes,
    usagePercent: freeze.usagePercent, warnPercent: await getConfigValue('storage.disk_warn_percent'), freezePercent: freeze.freezePercent,
    uploadsFrozen: freeze.frozen, projectStorageBytes: await sum('SELECT SUM(total_storage_bytes) bytes FROM projects'),
    stagingBytes: await sum('SELECT SUM(size_bytes) bytes FROM upload_stagings WHERE claimed_by IS NULL'), backupBytes: await sum("SELECT SUM(size_bytes) bytes FROM ops_backups WHERE status='ok'"),
    dbSizeBytes: db.engine === 'sqlite' ? (await fs.promises.stat(sqliteFile())).size : await sum('SELECT pg_database_size(current_database()) bytes'), dbDriver: db.engine };
}

type JobParams = { since?: string; until?: string; dryRun?: boolean };
type Row = Record<string, any>;
function interval(params: JobParams, column: string) {
  const values: number[] = [], clauses: string[] = [];
  for (const [value, op] of [[params.since, '>='], [params.until, '<=']] as const) if (value) {
    const time = Date.parse(value);
    if (!Number.isFinite(time)) throw new Error('时间范围无效');
    clauses.push(`${column}${op}?`); values.push(time);
  }
  if (values.length === 2 && values[0] > values[1]) throw new Error('时间范围无效');
  return { sql: clauses.length ? ' AND ' + clauses.join(' AND ') : '', values };
}

async function maintenance(params: JobParams) {
  const db = await getDb(), now = Date.now(), retention = await getConfigValue<number>('preview.visit_log_days');
  const backupRetention = await getConfigValue<number>('storage.backup_retention');
  const counts = await db.transaction(async session => {
    async function clear(table: string, field: string, cutoff: number, timeField = field) {
      const span = interval(params, timeField), where = `${field}<=?${span.sql}`, values = [cutoff,...span.values];
      if (params.dryRun) return Number((await session.get(`SELECT COUNT(*) count FROM ${table} WHERE ${where}`, values))?.count);
      return (await session.query(`DELETE FROM ${table} WHERE ${where} RETURNING id`, values)).length;
    }
    const smsDeleted = await clear('sms_codes','created_at',now-day);
    await clear('mcp_upload_tickets','expires_at',now-day,'created_at');
    const span = interval(params,'created_at');
    const stages = await session.query(`SELECT id,storage_dir,claimed_by FROM upload_stagings WHERE expires_at<=?${span.sql}`, [now,...span.values]);
    if (!params.dryRun) for (const stage of stages) {
      const dir = path.join(CONFIG.STORAGE_DIR,'_staging',String(stage.id));
      if (!stage.claimed_by && /^[\w-]+$/.test(stage.id) && dir === path.resolve(stage.storage_dir)) await fs.promises.rm(dir,{recursive:true,force:true});
      await session.run('DELETE FROM upload_stagings WHERE id=?',[stage.id]);
    }
    const visitsDeleted = await clear('visit_logs','visited_at',now-retention*day);
    const tokensDeleted = await clear('admin_stepup_tokens','expires_at',now);
    await clear('risk_blacklists','expires_at',now,'created_at');
    let ingestDeleted = 0;
    const ingest = path.join(CONFIG.STORAGE_DIR, '.ingest');
    for (const entry of await fs.promises.readdir(ingest, { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; })) {
      if (!entry.isFile()) continue;
      const file = path.join(ingest, entry.name);
      const stat = await fs.promises.lstat(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (stat && stat.mtimeMs < now - 3600_000) {
        ingestDeleted++;
        if (!params.dryRun) await fs.promises.rm(file, { force: true });
      }
    }
    const wikiWhere = `${staleWikiPredicate}${interval(params,'updated_at').sql}`;
    const wikiValues = interval(params,'updated_at').values;
    const wikiDeleted = params.dryRun ? Number((await session.get(`SELECT COUNT(*) count FROM project_wiki_pages WHERE ${wikiWhere}`,wikiValues))?.count)
      : (await session.query(`DELETE FROM project_wiki_pages WHERE ${wikiWhere} RETURNING project_id`,wikiValues)).length;
    return { smsDeleted, stagingsDeleted: stages.length, visitsDeleted, tokensDeleted, ingestDeleted, wikiDeleted };
  });
  const backupsDeleted = await pruneBackups(db,backupRetention,params.dryRun);
  let objectsDeleted = 0, derivativesDeleted = 0;
  if (!params.dryRun) {
    const swept = await sweepUnreferencedObjects();
    objectsDeleted = swept.removed + swept.staleTmpRemoved;
    const derivativeModule = './gateway/derivatives';
    let available = false;
    try { require.resolve(derivativeModule); available = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw error; }
    if (available) {
      const derivatives = await import(derivativeModule);
      if (typeof derivatives.sweepDerivativeCache === 'function') {
        const result = await derivatives.sweepDerivativeCache();
        derivativesDeleted = Number(result?.removed ?? result ?? 0) || 0;
      }
    }
    if (db.engine === 'sqlite') await db.run('PRAGMA incremental_vacuum(1000)').catch(() => {});
  }
  return {...counts, backupsDeleted, objectsDeleted, derivativesDeleted};
}
export async function runMaintenanceGc() {
  return maintenance({});
}

export async function listOpsJobs(): Promise<any[]> {
  const db = await getDb();
  for (const id of Object.keys(jobs)) await db.run("INSERT INTO ops_jobs(id,type,status,created_at) VALUES(?,?,'idle',?) ON CONFLICT(id) DO NOTHING", [id,id,Date.now()]);
  return (await db.query(`SELECT * FROM ops_jobs WHERE id IN (${Object.keys(jobs).map(() => '?').join(',')}) ORDER BY id`,Object.keys(jobs))).map(row => ({ id: row.id, name: jobs[row.type], status: row.status,
    lastRunAt: row.started_at, lastDurationMs: row.finished_at && row.started_at ? row.finished_at-row.started_at : null,
    lastAffectedCount: JSON.parse(row.result_json || '{}').affectedCount ?? null, lastError: row.error_message }));
}

export async function rerunOpsJob(jobId: string, params: JobParams = {}): Promise<{ok:boolean;affectedCount:number;message:string}> {
  if (!Object.hasOwn(jobs,jobId)) throw new Error('未知运维任务');
  await listOpsJobs();
  const db = await getDb(), span = interval(params,'created_at');
  const claimed = await db.transaction(session => session.get("UPDATE ops_jobs SET status='running',started_at=?,finished_at=NULL,error_message=NULL,payload_json=? WHERE id=? AND status<>'running' RETURNING id", [Date.now(),JSON.stringify(params),jobId]));
  if (!claimed) throw new Error('任务正在运行');
  try {
    let affectedCount = 0;
    if (jobId === 'gc_cleanup') affectedCount = Object.values(await maintenance(params)).reduce((sum,count) => sum+count,0);
    if (jobId === 'audit_chain_check') {
      const check = await verifyAuditChain();
      if (!check.valid) throw new Error(`审计链校验失败 ${check.brokenAtId}`);
      affectedCount = check.checked;
    }
    if (jobId === 'storage_reconcile') {
      affectedCount = await db.transaction(async session => {
        const projects = await session.query(`SELECT id,total_storage_bytes FROM projects WHERE TRUE${span.sql}${!params.dryRun && db.engine === 'postgres' ? ' ORDER BY id FOR UPDATE' : ''}`,span.values);
        let changed = 0;
        for (const project of projects) {
          const expected = await computeProjectPhysicalBytes(session,project.id);
          if (Number(project.total_storage_bytes ?? 0) === expected) continue;
          changed++;
          if (!params.dryRun) await session.run('UPDATE projects SET total_storage_bytes=? WHERE id=?',[expected,project.id]);
        }
        return changed;
      });
      if (!params.dryRun && affectedCount) invalidateAllProjects();
    }
    if (jobId === 'orphan_scan') {
      const live = new Set((await db.query('SELECT id FROM projects')).map(row => row.id));
      const entries = await fs.promises.readdir(CONFIG.STORAGE_DIR,{withFileTypes:true}).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
      for (const entry of entries) if (entry.isDirectory() && !internalStorageDirs.has(entry.name) && !live.has(entry.name)) {
        const modified = (await fs.promises.stat(path.join(CONFIG.STORAGE_DIR,entry.name))).mtimeMs;
        if ((!params.since || modified >= Date.parse(params.since)) && (!params.until || modified <= Date.parse(params.until))) affectedCount++;
      }
    }
    const result = { ok:true, affectedCount, message: params.dryRun ? '预检完成' : '任务完成' };
    await db.run("UPDATE ops_jobs SET status='ok',finished_at=?,result_json=? WHERE id=?", [Date.now(),JSON.stringify(result),jobId]);
    return result;
  } catch (error) { await db.run("UPDATE ops_jobs SET status='failed',finished_at=?,error_message=? WHERE id=?",[Date.now(),String(error),jobId]); throw error; }
}

export async function sendAlertWebhook(title:string, detail:string, severity:'info'|'warn'|'critical'='warn'):Promise<void> {
  for (const channel of await getConfigValue<string[]>('obs.alerts_channels')) {
    if (!['feishu','wecom','dingtalk','slack'].includes(channel)) continue;
    const url = await getConfigValue<string>(`obs.${channel}_webhook`);
    if (!url) continue;
    const text = `[${severity}] ${title}\n${detail}`;
    const payload = channel === 'slack' ? {text} : channel === 'feishu' ? {msg_type:'text',content:{text}} : {msgtype:'text',text:{content:text}};
    const response = await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    if (!response.ok) throw new Error(`告警发送失败 ${response.status}`);
  }
}
