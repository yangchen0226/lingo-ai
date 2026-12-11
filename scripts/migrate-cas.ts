import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import initSqlJs from 'sql.js';
import { CONFIG } from '../server/config';
import { getDb, type DbSession } from '../server/db';
import { packJson, unpackJson } from '../server/jsonColumn';
import { ensurePanorama, toRequirementBriefs } from '../server/requirements';
import { internalStorageDirs, staleWikiPredicate } from '../server/opsService';
import { computeProjectPhysicalBytes, materialize, objectPath, recordVersionFiles } from '../server/storage/cas';
import { buildFileManifest, checkedStorageDir, computeVersionDiff, serializeManifest, snapshot, walkVersionFiles, type FileManifestEntry, type VersionDiffPayload } from '../server/versionDiff';

type Row = Record<string, any>;
type NativeReader = new (file:string, options:{readonly:boolean;fileMustExist:boolean}) => {prepare(sql:string): {all():unknown[]};close():void};
const inode = (stat: fs.Stats) => `${stat.dev}:${stat.ino}`;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const statIfPresent = (file: string) => fs.promises.lstat(file).catch(error => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});

async function openReadOnly(): Promise<{ query: DbSession['query']; close: () => Promise<void> }> {
  if (CONFIG.DATABASE_URL) {
    const pool = new Pool({connectionString:CONFIG.DATABASE_URL,options:'-c default_transaction_read_only=on'});
    return {query:async <T>(sql:string) => (await pool.query(sql)).rows as T[],close:() => pool.end()};
  }
  const file = path.join(CONFIG.DATA_DIR,'lingo.sqlite');
  let dbNative: InstanceType<NativeReader> | undefined;
  try {
    const NativeSqlite: NativeReader = require('better-sqlite3');
    dbNative = new NativeSqlite(file,{readonly:true,fileMustExist:true});
  } catch (error) {
    if (!['MODULE_NOT_FOUND','ERR_DLOPEN_FAILED'].includes((error as NodeJS.ErrnoException).code ?? '') && !/Could not locate the bindings file/i.test(String(error))) throw error;
  }
  if (dbNative) {
    const db = dbNative;
    return {query:async <T>(sql:string) => db.prepare(sql).all() as T[],close:async () => { db.close(); }};
  }
  if ((await statIfPresent(`${file}-wal`))?.size) throw new Error('Dry run needs a native SQLite reader when a WAL is present');
  const db = new (await initSqlJs()).Database(await fs.promises.readFile(file));
  return {query:async <T>(sql:string) => {
    const stmt = db.prepare(sql), rows: T[] = [];
    try { while (stmt.step()) rows.push(stmt.getAsObject() as T); }
    finally { stmt.free(); }
    return rows;
  },close:async () => db.close()};
}

async function resolveFiles(dir: string, row: Row, verify: boolean) {
  const manifest = unpackJson<FileManifestEntry[] | {entries:FileManifestEntry[]} | null>(row.file_manifest_json,null);
  const known = new Map((Array.isArray(manifest) ? manifest : manifest?.entries ?? []).map(entry => [entry.path,entry]));
  const before = verify ? await buildFileManifest(dir) : undefined;
  if (before) {
    if (row.manifest_sha256) assert.equal(before.manifestSha256,row.manifest_sha256,`Stored manifest digest mismatch: ${dir}`);
    const actual = new Map(before.allEntries.map(entry => [entry.path,entry]));
    for (const [name, entry] of known) assert.deepEqual(actual.get(name),entry,`Stored file digest mismatch: ${dir}/${name}`);
    return before;
  }
  const allEntries: FileManifestEntry[] = [];
  await walkVersionFiles(dir,async (name,file) => {
    const handle = await fs.promises.open(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const {size} = await handle.stat(), entry = known.get(name);
      if (entry?.bytes === size && /^[a-f0-9]{64}$/.test(entry.sha256)) allEntries.push(entry);
      else {
        const sha = createHash('sha256');
        for await (const chunk of handle.createReadStream({autoClose:false})) sha.update(chunk);
        allEntries.push({path:name,sha256:sha.digest('hex'),bytes:size});
      }
    } finally { await handle.close(); }
  });
  allEntries.sort((left,right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0);
  return {allEntries,manifestSha256:hash(JSON.stringify(allEntries))};
}

async function orphanDirs(db: {query:DbSession['query']}, knownStorageDirs: Set<string>) {
  const entries = await fs.promises.readdir(CONFIG.STORAGE_DIR,{withFileTypes:true}).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  });
  const projects = new Set((await db.query('SELECT id FROM projects')).map(row => row.id));
  const referenced = new Set<string>();
  if (!entries.length) return [];
  const root = await fs.promises.realpath(CONFIG.STORAGE_DIR);
  for (const {storage_dir} of await db.query('SELECT storage_dir FROM project_versions')) {
    if (!storage_dir) continue;
    knownStorageDirs.add(storage_dir);
    const resolved = path.resolve(storage_dir);
    for (const [base, folder] of [[path.resolve(CONFIG.STORAGE_DIR),resolved],[root,resolved],[root,await fs.promises.realpath(resolved).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      return resolved;
    })]]) {
      const relative = path.relative(base,folder);
      if (relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)) referenced.add(relative.split(path.sep)[0]);
    }
  }
  return entries.filter(entry => entry.isDirectory() && !internalStorageDirs.has(entry.name) && !projects.has(entry.name) && !referenced.has(entry.name))
    .map(entry => path.join(root,entry.name)).sort();
}

async function main() {
  const args = process.argv.slice(2), limitArg = args.find(arg => arg.startsWith('--limit='));
  const limit = limitArg ? Number(limitArg.slice(8)) : undefined;
  const apply = args.includes('--apply'), verify = args.includes('--verify'), purge = args.includes('--purge-orphans');
  if (args.includes('--help')) {
    console.log('Usage: npx tsx scripts/migrate-cas.ts [--dry-run | --apply] [--purge-orphans] [--verify] [--limit=N]\nStop other SQLite writers before using --apply with the sql.js engine.');
    return;
  }
  if (args.some(arg => !['--apply','--dry-run','--verify','--purge-orphans'].includes(arg) && !/^--limit=\d+$/.test(arg)) || (apply && args.includes('--dry-run')) || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))) throw new Error('Invalid options: see --help');
  const writer = apply ? await getDb() : null;
  const db = writer ?? await openReadOnly();
  try {
    const rows = await db.query(`SELECT * FROM project_versions WHERE is_purged=FALSE ORDER BY project_id,version_num${limit === undefined ? '' : ` LIMIT ${limit}`}`);
    const knownStorageDirs = new Set<string>();
    const orphans = await orphanDirs(db,knownStorageDirs);
    for (const dir of orphans) console.log(JSON.stringify({orphan:dir}));
    const oldInodes = new Map<string,{bytes:number; links:number; replaced:number}>();
    const created = new Map<string,number>();
    let migrated = 0, missing = 0, alreadyLinked = 0, purged = 0;
    for (const row of rows) {
      const dir = await checkedStorageDir(row.storage_dir).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!dir) {
        if (verify) throw new Error(`Missing version directory: ${row.storage_dir}`);
        missing++;
        console.warn(`Missing version directory: ${row.storage_dir}`);
        continue;
      }
      const manifest = await resolveFiles(dir,row,verify);
      for (const entry of manifest.allEntries) {
        const file = path.join(dir,entry.path);
        const source = await fs.promises.lstat(file), object = await statIfPresent(objectPath(entry.sha256));
        if (object?.isFile() && inode(source) === inode(object)) { alreadyLinked++; continue; }
        if (verify && object && (!object.isFile() || (await hashFile(objectPath(entry.sha256))) !== entry.sha256)) throw new Error(`Invalid CAS object: ${entry.sha256}`);
        const objectExists = object?.isFile() && object.size === source.size;
        const linked = writer ? (await materialize(file,entry.sha256)).linked : true;
        if (!objectExists && !created.has(entry.sha256)) created.set(entry.sha256,entry.bytes);
        if (linked) {
          const key = inode(source), previous = oldInodes.get(key);
          if (previous) previous.replaced++;
          else oldInodes.set(key,{bytes:source.size,links:source.nlink,replaced:1});
        }
      }
      if (verify && writer) assert.deepEqual((await buildFileManifest(dir)).allEntries,manifest.allEntries,`Migration changed file bytes: ${dir}`);
      if (writer) await writer.transaction(async session => {
        if (writer.engine === 'postgres') await session.get('SELECT id FROM projects WHERE id=? FOR UPDATE',[row.project_id]);
        const current = await session.get(`SELECT * FROM project_versions WHERE id=? AND is_purged=FALSE${writer.engine === 'postgres' ? ' FOR UPDATE' : ''}`,[row.id]);
        if (!current || current.storage_dir !== row.storage_dir) throw new Error(`Version changed during migration: ${row.id}`);
        await recordVersionFiles(session,row.project_id,row.version_num,manifest.allEntries);
        const version = snapshot(current);
        const parent = version.parentVersionNum && await session.get('SELECT * FROM project_versions WHERE project_id=? AND version_num=?',[row.project_id,version.parentVersionNum]);
        const baseline = parent ? snapshot(parent) : undefined;
        if (baseline && !baseline.isPurged) {
          const files = await session.query<FileManifestEntry>('SELECT file_path AS path,sha256,bytes FROM version_files WHERE project_id=? AND version_num=?',[row.project_id,baseline.versionNum]);
          if (files.length) baseline.fileManifestJson = files.map(file => ({...file,bytes:Number(file.bytes)}));
        }
        const diff = unpackJson<VersionDiffPayload | null>(current.diff_json,null) ?? computeVersionDiff({...version,fileManifestJson:manifest.allEntries,manifestSha256:manifest.manifestSha256},baseline);
        const panorama = ensurePanorama(current.panorama_json,current.entry_file);
        const summary: Row = {
          page_count:unpackJson<unknown[]>(current.dom_digest_json,[]).length,
          requirement_count:panorama.requirements.length,
          requirements_brief_json:JSON.stringify(toRequirementBriefs(panorama.requirements)),
          diff_summary_json:diff.baselineUnavailable ? null : JSON.stringify(diff.summary)
        };
        const columns = Object.keys(summary).filter(column => Object.hasOwn(current,column));
        await session.run(`UPDATE project_versions SET file_manifest_json=?,manifest_sha256=?,diff_json=?,panorama_json=?${columns.map(column => `,${column}=?`).join('')} WHERE id=?`,
          [packJson(serializeManifest(manifest.allEntries)),manifest.manifestSha256,version.parentVersionNum === null || diff.baselineUnavailable ? null : packJson(diff),packJson(current.panorama_json),...columns.map(column => summary[column]),row.id]);
        await session.run('UPDATE projects SET total_storage_bytes=? WHERE id=?',[await computeProjectPhysicalBytes(session,row.project_id),row.project_id]);
      });
      migrated++;
    }
    if (writer) await writer.transaction(async session => {
      await session.run(`DELETE FROM project_wiki_pages WHERE ${staleWikiPredicate}`);
      for (const [table,key,column] of [['prd_documents','project_id','rules_json'],['project_wiki_pages','slug','links_json']]) {
        const fields = table === 'project_wiki_pages' ? ' AND project_id=? AND version_num=?' : '';
        for (const row of await session.query(`SELECT * FROM ${table} WHERE LENGTH(${column})>4096 AND ${column} NOT LIKE 'gz:%'`)) {
          const packed = packJson(row[column]);
          if (packed !== row[column]) await session.run(`UPDATE ${table} SET ${column}=? WHERE ${key}=? AND ${column}=?${fields}`,[packed,row[key],row[column],...(fields ? [row.project_id,row.version_num] : [])]);
        }
      }
    });
    if (purge && writer && orphans.length) {
      const root = await fs.promises.realpath(CONFIG.STORAGE_DIR);
      const trash = path.join(root,'.ingest','.trash');
      await fs.promises.mkdir(trash,{recursive:true,mode:0o700});
      if (await fs.promises.realpath(trash) !== trash) throw new Error('Invalid quarantine directory');
      for (const dir of orphans) {
        const quarantinePath = path.join(trash,randomUUID());
        const moved = await writer.transaction(async session => {
          if (writer.engine === 'postgres') await session.run('LOCK TABLE projects, project_versions IN SHARE MODE');
          if (await session.get('SELECT 1 FROM projects WHERE id=?',[path.basename(dir)])) return false;
          const paths = await session.query('SELECT DISTINCT storage_dir FROM project_versions');
          if (paths.some(row => row.storage_dir && !knownStorageDirs.has(row.storage_dir))) return false;
          const stat = await statIfPresent(dir);
          if (!stat?.isDirectory() || await fs.promises.realpath(dir) !== dir) return false;
          if (Date.now() - stat.mtimeMs < 3600_000) { console.warn(`Skipping recent orphan: ${dir}`); return false; }
          await fs.promises.rename(dir,quarantinePath);
          return true;
        });
        if (moved) {
          await fs.promises.rm(quarantinePath,{recursive:true,force:true});
          purged++;
        }
      }
    }
    const bytesSaved = [...oldInodes.values()].reduce((sum,entry) => sum + (entry.replaced === entry.links ? entry.bytes : 0),0) - [...created.values()].reduce((sum,bytes) => sum+bytes,0);
    console.log(JSON.stringify({mode:apply ? 'apply' : 'dry-run',verify,versions:migrated,missing,alreadyLinked,orphans:orphans.length,purged,bytesSaved}));
  } finally { await db.close(); }
}

async function hashFile(file: string) {
  const digest = createHash('sha256');
  const handle = await fs.promises.open(file,fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { for await (const chunk of handle.createReadStream({autoClose:false})) digest.update(chunk); }
  finally { await handle.close(); }
  return digest.digest('hex');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
