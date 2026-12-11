import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import type { AuthUser } from '../server/auth';

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

async function physicalUsage(root: string) {
  const seen = new Set<string>();
  let bytes = 0, allocated = 0;
  async function walk(dir: string) {
    for (const entry of await fs.readdir(dir,{withFileTypes:true})) {
      const file = path.join(dir,entry.name);
      if (entry.isDirectory()) await walk(file);
      if (!entry.isFile()) continue;
      const stat = await fs.lstat(file), key = `${stat.dev}:${stat.ino}`;
      if (seen.has(key)) continue;
      seen.add(key);
      bytes += stat.size;
      allocated += stat.blocks * 512;
    }
  }
  await walk(root);
  return {bytes,allocated};
}

async function main() {
  const home = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'lingo-storage-bench-'));
  try {
    process.env.DATA_DIR = home;
    process.env.DATABASE_URL = '';
    process.env.CAS_DEDUP_ENABLED = 'true';
    process.env.LLM_API_KEY = '';
    const {CONFIG} = await import('../server/config');
    const {objectsRoot,objectPath} = await import('../server/storage/cas');
    const {getDb} = await import('../server/db');
    const {publishPrototypeBuffer,revertVersion} = await import('../server/publishService');
    const {callTool,storedFiles,storedZip} = await import('../server/mcpTools');
    const db = await getDb();
    try {
      const user: AuthUser = {id:randomUUID(),phone:null,email:'storage-benchmark@example.com',nickname:'Storage benchmark',plan:'free',is_verified:true,preferred_lang:'en'};
      const now = Date.now();
      await db.run('INSERT INTO users(id,email,nickname,plan,is_verified,preferred_lang,created_at,last_login_at) VALUES(?,?,?,?,?,?,?,?)',[user.id,user.email,user.nickname,user.plan,true,user.preferred_lang,now,now]);
      const assets = new Map(Array.from({length:32},(_,index) => [`assets/asset-${index}.woff2`,randomBytes(256 * 1024)] as const));
      const initial = new Map<string,Buffer>([['index.html',Buffer.from('<title>Storage benchmark</title><main>Version one</main>')],...assets]);
      const updated = new Map(initial).set('index.html',Buffer.from('<title>Storage benchmark</title><main>Version two</main>'));
      const archive = (files: Map<string,Buffer>) => {
        const zip = new AdmZip();
        for (const [name,bytes] of files) zip.addFile(name,bytes);
        return zip.toBuffer();
      };
      const measure = async () => {
        const storage = await physicalUsage(CONFIG.STORAGE_DIR);
        assert.deepEqual(storage,await physicalUsage(objectsRoot()),'every stored byte must share a CAS inode');
        return storage;
      };
      const firstArchive = archive(initial);
      const first = await publishPrototypeBuffer({user,buffer:firstArchive,originalFilename:'storage.zip',sourceChannel:'mcp'});
      assert.ok(!first.requiresAuth);
      const projectId = first.project.id;
      const v1 = await measure();
      const nextArchive = archive(updated);
      const second = await publishPrototypeBuffer({user,targetProjectId:projectId,buffer:nextArchive,originalFilename:'storage.zip',sourceChannel:'mcp'});
      assert.ok(!second.requiresAuth);
      assert.equal(second.version,2);
      const v2 = await measure();
      assert.ok(v2.bytes-v1.bytes <= v1.bytes * 0.05);
      assert.ok(v2.allocated-v1.allocated <= v1.allocated * 0.05);
      assert.equal(await revertVersion(db,user.id,projectId,1),3);
      const v3 = await measure();
      assert.deepEqual(v3,v2,'rollback must allocate no additional file bytes');
      const project = await db.get('SELECT total_storage_bytes FROM projects WHERE id=?',[projectId]);
      assert.equal(Number(project?.total_storage_bytes),v3.bytes);
      const ctx = {kind:'user' as const,user,baseUrl:'http://localhost',ip:'127.0.0.1',scopes:['mcp:read']};
      for (const [version,expected,uploaded] of [[1,initial,firstArchive],[2,updated,nextArchive],[3,initial,firstArchive]] as const) {
        const row = await db.get('SELECT storage_dir,archive_sha256,diff_json FROM project_versions WHERE project_id=? AND version_num=?',[projectId,version]);
        assert.ok(row);
        assert.equal(row.archive_sha256,hash(uploaded));
        if (version === 1) assert.equal(row.diff_json,null);
        const zip = new AdmZip(storedZip(storedFiles(row.storage_dir)).toBuffer());
        assert.equal(zip.getEntries().filter(entry => !entry.isDirectory).length,expected.size);
        for (const [name,bytes] of expected) {
          const sha = hash(bytes);
          assert.equal(hash(zip.getEntry(name)!.getData()),sha);
          const stored: Stats = await fs.stat(path.join(row.storage_dir,name));
          const object = await fs.stat(objectPath(sha));
          assert.deepEqual([stored.dev,stored.ino,stored.mode & 0o777],[object.dev,object.ino,0o444]);
        }
        const mcp = await callTool(ctx,'lingo_pull_prototype',{projectId,version,mode:'files',paths:['index.html','assets/asset-0.woff2'],includeBinaryBase64:true});
        assert.ok(!mcp.isError,JSON.stringify(mcp.structuredContent));
        assert.equal(mcp.structuredContent.files.length,2);
        for (const file of mcp.structuredContent.files) assert.equal(hash(Buffer.from(file.content,file.encoding)),hash(expected.get(file.path)!));
      }
      console.log(JSON.stringify({v1,v2,v3,v2Delta:v2.bytes-v1.bytes,rollbackDelta:v3.bytes-v2.bytes,verified:'ZIP and MCP SHA-256'},null,2));
    } finally { await db.close(); }
  } finally { await fs.rm(home,{recursive:true,force:true}); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
