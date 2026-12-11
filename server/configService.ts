import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { readFile } from 'fs/promises';
import path from 'path';
import { isDeepStrictEqual } from 'util';
import { CONFIG } from './config';
import { ConfigApplyMode, ConfigDefinition, CONFIG_MAP, CONFIG_REGISTRY, validateConfigValue } from './configRegistry';
import { dbEvents, DbSession, getDb } from './db';
import { encryptTotpSecret, decryptTotpSecret } from './adminAuth';

export type ConfigValues = Record<string, unknown>;
type Values = ConfigValues;
export type ConfigSource = 'floor' | 'db' | 'env' | 'default';
export interface ConfigMeta extends ConfigDefinition {
  value: unknown; source: ConfigSource; hasValue: boolean; pendingApply: boolean; version: number;
}
export interface ConfigDiff {
  key: string; label: string; domain: string; oldValue: unknown; newValue: unknown;
  isSecret: boolean; applyMode: ConfigApplyMode; impacts: string[]; oldSource: ConfigSource; newSource: ConfigSource;
}
export interface Revision {
  fingerprint: string;
  id: string; version: number; status: 'draft'|'published'|'superseded'; actorAdminId: string; reason: string;
  createdAt: number; publishedAt: number|null; publishedBy: string|null; diff: ConfigDiff[]; impacts: string[];
}
export interface ConfigDrift { key:string; layers:string[]; message:string }
interface RevisionRow {
  id:string; version:number; status:Revision['status']; snapshot_json:string; diff_json:string; actor_admin_id:string;
  reason:string; created_at:number; published_at:number|null; published_by:string|null;
}
interface ConfigRow { config_key:string; value_text:string|null; value_enc:string|null; version:number; pending_apply:boolean }
interface ConfigState { version:number; values:Values; pending:Set<string> }

function definition(key:string):ConfigDefinition {
  const def = CONFIG_MAP.get(key);
  if (!def) throw new Error(`未知配置键: ${key}`);
  return def;
}
function masterKey(encoded:string) {
  const bytes = Buffer.from(encoded,'base64');
  if (bytes.length !== 32 || bytes.toString('base64') !== encoded) throw new Error('配置主密钥需要 32 字节 Base64');
  return {bytes,id:createHash('sha256').update(bytes).digest('hex').slice(0,8)};
}
function encrypt(key:string,version:number,value:string) {
  return encryptSecretEnvelope(`${key}:${version}`,value);
}
export function encryptSecretEnvelope(aad:string,value:string) {
  const master = masterKey(CONFIG.CONFIG_MASTER_KEY);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',master.bytes,iv);
  cipher.setAAD(Buffer.from(aad));
  const ciphertext = Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
  return ['enc','v1',master.id,iv.toString('base64'),cipher.getAuthTag().toString('base64'),ciphertext.toString('base64')].join(':');
}
function decrypt(key:string,version:number,envelope:string) {
  return decryptSecretEnvelope(`${key}:${version}`,envelope);
}
export function decryptSecretEnvelope(aad:string,envelope:string) {
  const [prefix,format,id,iv,tag,ciphertext,...extra] = envelope.split(':');
  if (prefix !== 'enc' || format !== 'v1' || !/^[a-f0-9]{8}$/.test(id) || ciphertext === undefined || extra.length) throw new Error('非法配置密文');
  for (const encoded of [CONFIG.CONFIG_MASTER_KEY,CONFIG.CONFIG_MASTER_KEY_PREV].filter(Boolean)) {
    const master = masterKey(encoded);
    if (master.id !== id) continue;
    const nonce = Buffer.from(iv,'base64');
    const authTag = Buffer.from(tag,'base64');
    if (nonce.length !== 12 || authTag.length !== 16) throw new Error('非法配置认证参数');
    const decipher = createDecipheriv('aes-256-gcm',master.bytes,nonce,{authTagLength:16});
    decipher.setAAD(Buffer.from(aad));
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(Buffer.from(ciphertext,'base64')),decipher.final()]).toString('utf8');
  }
  throw new Error('缺少密文对应的配置主密钥');
}
export function maskSecret(val:unknown):string {
  if (val == null || val === '') return '';
  const chars = [...String(val)];
  return '****' + (chars.length > 4 ? chars.slice(-4).join('') : '');
}

function envValue(def:ConfigDefinition):unknown {
  const raw = def.envKey && process.env[def.envKey] || (def.key === 'site.app_origin' ? process.env.PUBLIC_BASE_URL : undefined);
  if (!raw) return undefined;
  switch (def.type) {
    case 'number': return Number(raw);
    case 'boolean': return raw === 'true' ? true : raw === 'false' ? false : raw;
    case 'json': return JSON.parse(raw);
    case 'cidr_list': case 'string_array': return raw.startsWith('[') ? JSON.parse(raw) : raw.split(',').map(item => item.trim());
    default: return raw;
  }
}

function effective(def:ConfigDefinition,values:Values):{value:unknown;source:ConfigSource} {
  const floor = CONFIG.IS_PROD ? def.safetyFloor : undefined;
  if (floor && 'prodValue' in floor) return {value:floor.prodValue,source:'floor'};
  const stored = Object.hasOwn(values,def.key);
  const env = stored ? undefined : envValue(def);
  const source = stored ? 'db' : env !== undefined ? 'env' : 'default';
  const value = stored ? values[def.key] : source === 'env' ? env : def.defaultValue;
  if (floor?.prodMax !== undefined && Number(value) > floor.prodMax) return {value:floor.prodMax,source:'floor'};
  if (floor?.prodMin !== undefined && Number(value) < floor.prodMin) return {value:floor.prodMin,source:'floor'};
  if (floor?.forbidSubstring && String(value).toLowerCase().includes(floor.forbidSubstring)) return {value:def.defaultValue,source:'floor'};
  if (source === 'env') {
    try { validateConfigValue(def,value,CONFIG.IS_PROD); }
    catch { return {value:def.defaultValue,source:'default'}; }
  }
  return {value,source};
}
function snapshot(values:Values,version:number,encode:boolean):Values {
  return Object.fromEntries(Object.entries(values).map(([key,value]) => [key,definition(key).isSecret
    ? (encode ? encrypt(key,version,String(value)) : decrypt(key,version,String(value))) : value]));
}
function openSnapshot(revision:RevisionRow):Values {
  return snapshot(JSON.parse(revision.snapshot_json),revision.version,false);
}
export async function validateBackupSecrets(configs:ConfigRow[], revisions:RevisionRow[], models:Record<string,any>[]) {
  const {readModelKey}=await import('./aiModelService');
  for (const row of configs) if (row.value_enc != null || definition(row.config_key).isSecret) decrypt(row.config_key,row.version,row.value_enc!);
  for (const row of revisions) openSnapshot(row);
  for (const row of models) if (row.api_key_enc!=null) readModelKey(row);
}
async function readState(session:DbSession):Promise<ConfigState> {
  const rows = await session.query<ConfigRow & {published_version:number|string}>(`SELECT r.version AS published_version, c.* FROM
    (SELECT COALESCE(MAX(version),0) AS version FROM system_config_revisions WHERE status='published') r LEFT JOIN system_configs c ON TRUE`);
  const values:Values = Object.create(null);
  const pending = new Set<string>();
  for (const row of rows) {
    if (!row.config_key) continue;
    const def = definition(row.config_key);
    values[def.key] = def.isSecret ? decrypt(def.key,row.version,row.value_enc!) : JSON.parse(row.value_text!);
    if (row.pending_apply) pending.add(def.key);
  }
  return {values,pending,version:Number(rows[0].published_version)};
}

let cache: Promise<ConfigState>|undefined;
let expiresAt = 0;
let frozenSnapshot: Readonly<{ version: number; values: Readonly<Values> }> | undefined;
let frozenSnapshotState: ConfigState | undefined;
const listeners = new Set<(version:number)=>void>();
let lastNotification = -1;
export function flushCache():void {
  cache = undefined;
  expiresAt = 0;
  frozenSnapshot = undefined;
  frozenSnapshotState = undefined;
}
export function onConfigChange(listener:(version:number)=>void):()=>void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function notify(version:number) {
  flushCache();
  if (version > 0 && version === lastNotification) return;
  lastNotification = version;
  for (const listener of listeners) try { listener(version); } catch { console.warn('配置变更监听回调失败'); }
}
dbEvents.on('config',notify);
function deepFreeze<T>(obj: T): Readonly<T> {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const val of Object.values(obj as Record<string, unknown>)) deepFreeze(val);
  }
  return obj;
}
async function cached():Promise<ConfigState> {
  if (cache && expiresAt > Date.now()) return cache;
  expiresAt = Date.now()+5000;
  const reading = getDb().then(readState);
  cache = reading;
  try { return await reading; } catch (error) { if (cache === reading) flushCache(); throw error; }
}
export async function getConfigSnapshot(): Promise<Readonly<{ version: number; values: Readonly<Values> }>> {
  const state = await cached();
  if (frozenSnapshot && frozenSnapshotState === state) return frozenSnapshot;
  const resolved: Values = Object.create(null);
  for (const def of CONFIG_REGISTRY) {
    resolved[def.key] = structuredClone(effective(def, state.values).value);
  }
  frozenSnapshot = Object.freeze({ version: state.version, values: deepFreeze(resolved) });
  frozenSnapshotState = state;
  return frozenSnapshot;
}
export async function getConfigVersion():Promise<number> { return (await cached()).version; }
export async function getConfigValue<T=unknown>(key:string):Promise<T> {
  return structuredClone(effective(definition(key),(await cached()).values).value) as T;
}
export async function getConfigValueFast<T=unknown>(key:string):Promise<T> {
  const snap = await getConfigSnapshot();
  return (key in snap.values ? snap.values[key] : definition(key).defaultValue) as T;
}
export function safeOrigin(raw:unknown):string|null {
  try { return new URL(String(raw)).origin; } catch { return null; }
}
export async function getCloudConnection() {
  const {values} = await cached();
  const base = effective(definition('ai.llm_base_url'),values);
  const credential = effective(definition('ai.llm_api_key'),values);
  const baseUrl = String(base.source === 'db' ? base.value : CONFIG.LLM_BASE_URL);
  const key = String(credential.value || CONFIG.LLM_API_KEY || '');
  const mismatch = !!key && base.source === 'db' && !(credential.source === 'db' && credential.value) &&
    (!safeOrigin(baseUrl) || safeOrigin(baseUrl) !== safeOrigin(CONFIG.LLM_BASE_URL));
  return {baseUrl, key:mismatch ? '' : key, mismatch};
}
export async function getAllEffective():Promise<Values> {
  const {values} = await cached();
  return structuredClone(Object.fromEntries(CONFIG_REGISTRY.map(def => [def.key,effective(def,values).value])));
}
export async function listConfigsWithMeta(domain?:string):Promise<ConfigMeta[]> {
  const state = await cached();
  return structuredClone(CONFIG_REGISTRY.filter(def => !domain || def.domain === domain).map(def => {
    const {value,source} = effective(def,state.values);
    return {...def,defaultValue:def.isSecret ? maskSecret(def.defaultValue) : def.defaultValue,source,
      value:def.isSecret ? maskSecret(value) : value,hasValue:value !== '' && value != null,pendingApply:state.pending.has(def.key),version:state.version};
  }));
}

function checkConsistency(values:Values,keys:string[]) {
  const get = (key:string) => effective(definition(key),values).value;
  const related = (...names:string[]) => names.some(name => keys.includes(name));
  const originKeys = ['site.app_origin','site.preview_origin','site.admin_origin'];
  if (related(...originKeys,'site.cookie_domain','site.force_https')) {
    const urls = originKeys.map(key => {
      const value = String(get(key));
      validateConfigValue(definition(key),value,CONFIG.IS_PROD);
      return new URL(value);
    });
    const hosts = urls.map(url => url.hostname.toLowerCase().replace(/\.+$/, ''));
    const singleLocal = !CONFIG.IS_PROD && new Set(urls.map(url => url.origin)).size === 1 && ['localhost','127.0.0.1','[::1]'].includes(hosts[0]);
    if (!singleLocal && (hosts[1] === hosts[0] || hosts[1] === hosts[2])) throw new Error('原型预览域必须独立于主站和后台');
    const cookie = String(get('site.cookie_domain')).trim().replace(/^\.+|\.+$/g,'').toLowerCase();
    const matches = (host:string) => host === cookie || host.endsWith('.'+cookie);
    if (!singleLocal && (!matches(hosts[0]) || matches(hosts[1]) || (hosts[2] !== hosts[0] && matches(hosts[2])))) throw new Error('用户 Cookie 域必须仅覆盖主站');
  }
  const signatures = ['auth.jwt_secret','auth.passcode_sign_secret','admin.session_secret'];
  if (related(...signatures) && new Set(signatures.map(get)).size !== 3) throw new Error('会话签名密钥必须独立');
  for (const [low,high,strict] of [
    ['storage.disk_warn_percent','storage.disk_freeze_percent',true],['preview.passcode_min_length','preview.passcode_max_length',false],
    ['preview.heartbeat_min_interval_ms','preview.heartbeat_interval_ms',false],['feature.poll_interval_ms','feature.poll_backoff_max_ms',false],
    ['upload.max_single_file_bytes','upload.max_unzipped_bytes',false],['ai.daily_cost_cny_global','ai.monthly_cost_cny_global',false]
  ] as const) if (related(low,high) && (strict ? Number(get(low)) >= Number(get(high)) : Number(get(low)) > Number(get(high)))) throw new Error(`${low} 与 ${high} 不一致`);
  if (related('preview.default_expiry_days','preview.allowed_expiry_days') && !(get('preview.allowed_expiry_days') as number[]).includes(Number(get('preview.default_expiry_days')))) throw new Error('默认有效期不在可选天数内');
  if (related('ratelimit.store','ratelimit.redis_url') && get('ratelimit.store') === 'redis' && !get('ratelimit.redis_url')) throw new Error('Redis 限流需要连接地址');
}
function diffBetween(before:Values,after:Values):ConfigDiff[] {
  const diff:ConfigDiff[] = [];
  for (const key of new Set([...Object.keys(before),...Object.keys(after)])) {
    if (isDeepStrictEqual(before[key],after[key])) continue;
    const def = definition(key);
    const old = effective(def,before);
    const next = effective(def,after);
    const impacts:string[] = [];
    if (def.domain === 'ai' || def.domain === 'sms') impacts.push('影响外部调用成本或服务质量');
    if (def.domain === 'upload' || def.domain === 'storage') impacts.push('影响磁盘占用、资源上限或上传范围');
    if (['auth','ratelimit','preview','safety','site'].includes(def.domain)) impacts.push('影响访问控制、可用性或公开攻击面');
    if (def.isSecret) impacts.push('密钥变更需要复核并检查凭据切换');
    if (def.applyMode !== 'hot') impacts.push(def.applyMode === 'restart' ? '需要重启应用' : '需要同步基础设施');
    diff.push({key,label:def.label,domain:def.domain,isSecret:def.isSecret,applyMode:def.applyMode,impacts,
      oldSource:old.source,newSource:next.source,oldValue:def.isSecret ? maskSecret(old.value) : old.value,newValue:def.isSecret ? maskSecret(next.value) : next.value});
  }
  return diff;
}
function fingerprint(row:RevisionRow) {
  return createHash('sha256').update(JSON.stringify([row.id,row.reason,row.snapshot_json,row.diff_json])).digest('hex');
}
function revisionMeta(row:RevisionRow):Revision {
  const diff:ConfigDiff[] = JSON.parse(row.diff_json);
  return {id:row.id,fingerprint:fingerprint(row),version:row.version,status:row.status,reason:row.reason,actorAdminId:row.actor_admin_id,
    createdAt:row.created_at,publishedAt:row.published_at,publishedBy:row.published_by,diff,impacts:[...new Set(diff.flatMap(entry => entry.impacts))]};
}
const publishConflict = '草稿内容已变化，请重新预览 Diff 后再发布';
async function byId(session:DbSession,id:string,expectedFingerprint?:string) {
  const row = await session.get<RevisionRow>('SELECT * FROM system_config_revisions WHERE id=?',[id]);
  if (expectedFingerprint !== undefined && (!row || row.status !== 'draft' || fingerprint(row) !== expectedFingerprint)) {
    throw Object.assign(new Error(publishConflict),{status:409});
  }
  if (!row) throw Object.assign(new Error('配置版本不存在'),{status:404});
  return row;
}
export async function getActiveDraft():Promise<Revision|null> {
  const row = await (await getDb()).get<RevisionRow>("SELECT * FROM system_config_revisions WHERE status='draft'");
  return row ? revisionMeta(row) : null;
}
export async function listRevisions(limit=50):Promise<Revision[]> {
  const rows = await (await getDb()).query<RevisionRow>('SELECT * FROM system_config_revisions ORDER BY version DESC LIMIT ?',[Math.min(500,Math.max(1,Math.trunc(limit)||50))]);
  return rows.map(revisionMeta);
}
function publishGuardErrors(current:Values, next:Values, diff:ConfigDiff[]):string[] {
  const base = diff.find(entry => entry.key === 'ai.llm_base_url');
  const baseDef = definition('ai.llm_base_url');
  if (!base || safeOrigin(effective(baseDef,current).value) === safeOrigin(effective(baseDef,next).value)) return [];
  const oldKey = effective(definition('ai.llm_api_key'),current).value || CONFIG.LLM_API_KEY;
  if (oldKey && !(next['ai.llm_api_key'] && next['ai.llm_api_key'] !== oldKey && diff.some(entry => entry.key === 'ai.llm_api_key'))) {
    return ['切换云端模型服务地址时必须在同一草稿中显式填写新的 API Key，防止旧密钥发送至新服务商'];
  }
  return [];
}
export async function getRevisionDiff(revisionId:string,expectedFingerprint?:string) {
  const db = await getDb();
  const row = await byId(db,revisionId,expectedFingerprint);
  const revision = revisionMeta(row);
  const guardErrors = row.status === 'draft' ? publishGuardErrors((await readState(db)).values,openSnapshot(row),revision.diff) : [];
  return {revision,guardErrors};
}
function uuidv7() {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(Date.now(),0,6);
  bytes[6] = (bytes[6] & 15) | 112;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
async function locked<T>(fn:(session:DbSession,pg:boolean)=>Promise<T>) {
  const db = await getDb();
  return db.transaction(async session => {
    if (db.engine === 'postgres') await session.run('SELECT pg_advisory_xact_lock(60311494)');
    return fn(session,db.engine === 'postgres');
  });
}
async function insertDraft(session:DbSession,id:string,version:number,encoded:string,diff:ConfigDiff[],actor:string,reason:string) {
  await session.run(`INSERT INTO system_config_revisions(id,version,status,snapshot_json,diff_json,actor_admin_id,reason,created_at)
    VALUES(?,?,'draft',?,?,?,?,?)`,[id,version,encoded,JSON.stringify(diff),actor,reason,Date.now()]);
}
async function writeDraft(session:DbSession,changes:Values,actor:string,reason:string,replace=false,removeKeys:string[]=[],expectedFingerprint?:string) {
  if (!actor?.trim() || !reason?.trim()) throw new Error('配置变更需要操作人和原因');
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) throw new Error('需要按配置键提交变更');
  const draft = await session.get<RevisionRow>("SELECT * FROM system_config_revisions WHERE status='draft'");
  if (expectedFingerprint !== undefined && expectedFingerprint !== (draft ? fingerprint(draft) : '')) {
    throw Object.assign(new Error('共享草稿已在其他位置被更新，请刷新后再保存'),{status:409});
  }
  if (draft && (draft.actor_admin_id !== actor || replace)) throw new Error('已有活动草稿，无法覆盖');
  const state = await readState(session);
  const values = replace ? Object.create(null) : {...(draft ? openSnapshot(draft) : state.values)};
  if (!Array.isArray(removeKeys)) throw new Error('撤回键列表无效');
  for (const key of removeKeys) {
    definition(key);
    if (Object.hasOwn(state.values,key)) values[key]=state.values[key];
    else delete values[key];
  }
  for (const [key,value] of Object.entries(changes)) {
    validateConfigValue(definition(key),value,CONFIG.IS_PROD);
    values[key] = value;
  }
  const diff = diffBetween(state.values,values);
  checkConsistency(values,diff.map(entry => entry.key));
  if (!diff.length) {
    if (draft) await session.run("DELETE FROM system_config_revisions WHERE id=? AND status='draft'",[draft.id]);
    return null;
  }
  const version = draft?.version ?? state.version + 1;
  const id = draft?.id ?? uuidv7();
  const encoded = JSON.stringify(snapshot(values,version,true));
  if (draft) await session.run('UPDATE system_config_revisions SET snapshot_json=?,diff_json=?,reason=?,approvals_json=NULL WHERE id=?',[encoded,JSON.stringify(diff),reason,id]);
  else await insertDraft(session,id,version,encoded,diff,actor,reason);
  return byId(session,id);
}
export async function saveDraft(changes:Values,actorAdminId:string,reason:string,removeKeys?:string[],expectedFingerprint?:string):Promise<Revision|null> {
  return locked(async session => {
    const row=await writeDraft(session,changes,actorAdminId,reason,false,removeKeys,expectedFingerprint);
    return row && revisionMeta(row);
  });
}
export async function discardDraft(actorAdminId:string,isSuperAdmin:boolean) {
  return locked(async session => {
    const draft=await session.get<RevisionRow>("SELECT * FROM system_config_revisions WHERE status='draft'");
    if (!draft) return null;
    if (!isSuperAdmin && draft.actor_admin_id!==actorAdminId) throw Object.assign(new Error('只能废弃本人创建的草稿'),{status:403});
    await session.run("DELETE FROM system_config_revisions WHERE id=? AND status='draft'",[draft.id]);
    return revisionMeta(draft);
  });
}
async function publish(session:DbSession,row:RevisionRow,actor:string,pg:boolean):Promise<Revision> {
  if (!actor?.trim() || row.status !== 'draft') throw new Error('需要操作人和可发布的草稿');
  const state = await readState(session);
  if (state.version+1 !== row.version) throw new Error('草稿基线已变更');
  const next = openSnapshot(row);
  const diff = diffBetween(state.values,next);
  const [guardError] = publishGuardErrors(state.values,next,diff);
  if (guardError) throw Object.assign(new Error(guardError),{status:400});
  if (!diff.length) throw new Error('没有待发布的配置变更');
  for (const [key,value] of Object.entries(next)) validateConfigValue(definition(key),value,CONFIG.IS_PROD);
  checkConsistency(next,diff.map(entry => entry.key));
  const now = Date.now();
  for (const {key,applyMode} of diff) {
    if (!Object.hasOwn(next,key)) { await session.run('DELETE FROM system_configs WHERE config_key=?',[key]); continue; }
    const def = definition(key);
    const value = next[key];
    await session.run(`INSERT INTO system_configs(config_key,value_text,value_enc,value_type,is_secret,source,version,pending_apply,updated_by,updated_at)
      VALUES(?,?,?,?,?,'db',?,?,?,?) ON CONFLICT(config_key) DO UPDATE SET value_text=excluded.value_text,value_enc=excluded.value_enc,
      value_type=excluded.value_type,is_secret=excluded.is_secret,source=excluded.source,version=excluded.version,pending_apply=excluded.pending_apply,
      updated_by=excluded.updated_by,updated_at=excluded.updated_at`,[key,def.isSecret ? null : JSON.stringify(value),def.isSecret ? encrypt(key,row.version,String(value)) : null,
      def.type,def.isSecret,row.version,applyMode !== 'hot',actor,now]);
  }
  const pending = diff.filter(entry => entry.applyMode !== 'hot').map(({key,applyMode}) => ({key,applyMode}));
  if (pending.length) await session.run(`INSERT INTO ops_jobs(id,type,status,payload_json,created_by,created_at) VALUES(?,'config_apply','pending',?,?,?)`,
    [uuidv7(),JSON.stringify({version:row.version,items:pending}),actor,now]);
  await session.run("UPDATE system_config_revisions SET status='superseded' WHERE status='published'");
  await session.run("UPDATE system_config_revisions SET status='published',published_at=?,published_by=?,diff_json=? WHERE id=?",[now,actor,JSON.stringify(diff),row.id]);
  if (pg) await session.run("SELECT pg_notify('lingo_configs',?)",[String(row.version)]);
  return revisionMeta(await byId(session,row.id));
}
export async function publishRevision(revisionId:string,actorAdminId:string,expectedFingerprint?:string):Promise<Revision> {
  const result = await locked(async (session,pg) => publish(session,await byId(session,revisionId,expectedFingerprint),actorAdminId,pg));
  notify(result.version);
  return result;
}
export function quickApplyDefinitions(changes:ConfigValues,resetKeys:string[] = []) {
  if (!changes || typeof changes !== 'object' || ![null,Object.prototype].includes(Object.getPrototypeOf(changes))) throw new Error('变更必须为配置键值对象');
  if (!Array.isArray(resetKeys) || !resetKeys.every(key => typeof key === 'string')) throw new Error('重置键必须为字符串数组');
  return [...new Set([...Object.keys(changes),...resetKeys])].map(definition);
}

async function prepareQuickApply(session:DbSession,changes:ConfigValues,actorAdminId:string,reason?:string,resetKeys:string[] = []) {
  quickApplyDefinitions(changes,resetKeys);
  if (!actorAdminId?.trim()) throw new Error('配置变更需要操作人');
  if (await session.get("SELECT * FROM system_config_revisions WHERE status='draft'")) {
    throw Object.assign(new Error('当前存在未发布的配置草稿，请先在配置中心发布或废弃草稿后再使用一键生效'),{status:409});
  }
  const state = await readState(session);
  const next = {...state.values};
  for (const key of resetKeys) delete next[key];
  for (const [key,value] of Object.entries(changes)) {
    validateConfigValue(definition(key),value,CONFIG.IS_PROD);
    next[key] = value;
  }
  const diff = diffBetween(state.values,next);
  if (!diff.length) return {version:state.version,row:null};
  const [guardError] = publishGuardErrors(state.values,next,diff);
  if (guardError) throw Object.assign(new Error(guardError),{status:400});
  const keys = diff.map(entry => entry.key);
  checkConsistency(next,keys);
  const summary = reason?.trim() || `快捷生效配置: ${keys.slice(0,6).join(', ')}${keys.length > 6 ? ` 等 ${keys.length} 项` : ''}`;
  const id = uuidv7(), version = state.version + 1;
  await insertDraft(session,id,version,JSON.stringify(snapshot(next,version,true)),diff,actorAdminId,summary);
  return {version:state.version,row:await byId(session,id)};
}

export async function quickApplyConfig(changes:ConfigValues,actorAdminId:string,reason?:string,resetKeys?:string[]):Promise<{changed:boolean;version:number;revision:Revision|null}> {
  const result = await locked(async (session,pg) => {
    const {version,row} = await prepareQuickApply(session,changes,actorAdminId,reason,resetKeys);
    if (!row) return {changed:false,version,revision:null};
    const revision = await publish(session,row,actorAdminId,pg);
    return {changed:true,version:revision.version,revision};
  });
  if (result.changed) notify(result.version);
  return result;
}

export async function requestQuickApplyApproval(changes:ConfigValues,actorAdminId:string,reason:string|undefined,resetKeys:string[],
  submit:(session:DbSession,draft:Revision)=>Promise<string>) {
  return locked(async session => {
    const {version,row} = await prepareQuickApply(session,changes,actorAdminId,reason,resetKeys);
    const revision = row && revisionMeta(row);
    const approvalId = revision ? await submit(session,revision) : undefined;
    return {changed:!!revision,version,revision,approvalId};
  });
}
export async function rollbackToVersion(targetVersion:number,actorAdminId:string,reason:string):Promise<Revision> {
  const result = await locked(async (session,pg) => {
    const row = await session.get<RevisionRow>("SELECT * FROM system_config_revisions WHERE version=? AND status='superseded'",[targetVersion]);
    if (!row) throw new Error('找不到已归档的目标版本');
    const draft = await writeDraft(session,openSnapshot(row),actorAdminId,reason,true);
    if (!draft) throw new Error('没有待回滚的配置变更');
    return publish(session,draft,actorAdminId,pg);
  });
  notify(result.version);
  return result;
}
export async function importEnvIntoDraft(actorAdminId:string):Promise<Revision|null> {
  const changes:Values = {};
  for (const def of CONFIG_REGISTRY) {
    const value = envValue(def);
    if (value !== undefined) changes[def.key] = value;
  }
  return saveDraft(changes,actorAdminId,'从当前环境变量导入');
}
export async function reencryptAllSecrets() {
  const {reencryptAiModelKeys,flushModelPlans} = await import('./aiModelService');
  const result = await locked(async (session,pg) => {
    const active = masterKey(CONFIG.CONFIG_MASTER_KEY);
    let configs = 0, revisions = 0, totpSecrets = 0;
    const rotate = (key:string,version:number,envelope:string) => {
      const clear = decrypt(key,version,envelope);
      if (envelope.split(':')[2] === active.id) return envelope;
      const rotated = encrypt(key,version,clear);
      if (decrypt(key,version,rotated) !== clear) throw new Error('密钥轮换校验失败');
      return rotated;
    };
    for (const row of await session.query<ConfigRow>('SELECT * FROM system_configs WHERE is_secret=TRUE')) {
      const rotated = rotate(row.config_key,row.version,row.value_enc!);
      if (rotated === row.value_enc) continue;
      await session.run('UPDATE system_configs SET value_enc=? WHERE config_key=?',[rotated,row.config_key]); configs++;
    }
    for (const row of await session.query<RevisionRow>('SELECT * FROM system_config_revisions')) {
      const values:Values = JSON.parse(row.snapshot_json);
      let changed = false;
      for (const [key,value] of Object.entries(values)) if (definition(key).isSecret) {
        values[key] = rotate(key,row.version,String(value));
        if (values[key] !== value) changed = true;
      }
      if (!changed) continue;
      await session.run('UPDATE system_config_revisions SET snapshot_json=? WHERE id=?',[JSON.stringify(values),row.id]); revisions++;
    }
    for (const admin of await session.query(`SELECT id,totp_secret_enc FROM admin_users WHERE totp_secret_enc IS NOT NULL${pg ? ' FOR UPDATE' : ''}`)) {
      const rotated=encryptTotpSecret(decryptTotpSecret(admin.totp_secret_enc,admin.id),admin.id);
      await session.run('UPDATE admin_users SET totp_secret_enc=? WHERE id=?',[rotated,admin.id]);
      totpSecrets++;
    }
    const aiModelKeys = await reencryptAiModelKeys(session,pg,active.id);
    if (pg) await session.run("SELECT pg_notify('lingo_configs','0')");
    return {configs,revisions,totpSecrets,aiModelKeys};
  });
  flushCache();
  flushModelPlans();
  return result;
}

export async function getConsistencyReport():Promise<{version:number;drifts:ConfigDrift[];startupWarnings:string[]}> {
  const state = await cached();
  const drifts:ConfigDrift[] = [];
  for (const def of CONFIG_REGISTRY) {
    const env = envValue(def);
    const stored = Object.hasOwn(state.values,def.key);
    const {value,source} = effective(def,state.values);
    if (env !== undefined && !stored && source === 'default') drifts.push({key:def.key,layers:['env','default'],message:'环境变量格式无效，已使用代码默认值'});
    if (env !== undefined && stored && !isDeepStrictEqual(env,state.values[def.key])) drifts.push({key:def.key,layers:['env','db'],message:'环境变量与已发布值不同'});
    if (source === 'floor' && (stored || env !== undefined) && !isDeepStrictEqual(value,stored ? state.values[def.key] : env)) drifts.push({key:def.key,layers:[stored ? 'db':'env','floor'],message:'生产安全底线覆盖了配置'});
    if (source !== 'default' && !def.isSecret && !isDeepStrictEqual(value,def.defaultValue)) drifts.push({key:def.key,layers:['default',source],message:'生效配置与代码默认值不同'});
    if (state.pending.has(def.key)) drifts.push({key:def.key,layers:['db',def.applyMode],message:'等待重启或基础设施同步'});
  }
  const key = 'upload.max_upload_mb_pro';
  try {
    const nginx = (await readFile(path.resolve('deploy/nginx.conf'),'utf8')).replace(/#[^\n]*/g,'');
    const match = /\bclient_max_body_size\s+(\d+)([kmg]?)\s*;/i.exec(nginx);
    const bytes = match && Number(match[1])*1024**['','k','m','g'].indexOf(match[2].toLowerCase());
    if (bytes !== Number(effective(definition(key),state.values).value)*2**20) drifts.push({key,layers:['nginx','effective'],message:'Nginx 上传限制与套餐上限不同或未显式配置'});
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    drifts.push({key,layers:['nginx'],message:'当前实例缺少可检查的 Nginx 配置文件'});
  }
  return {version:state.version,drifts,startupWarnings:[...CONFIG.startupWarnings]};
}
