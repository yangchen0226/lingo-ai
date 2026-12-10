import { CONFIG } from './config';
import { getCloud } from './edition';
import { promises as dns } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { aborted } from 'node:util';
import http from 'node:http';
import https from 'node:https';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';
import { AI_SCENE_KEYS, DbSession, dbEvents, getDb } from './db';
import { decryptSecretEnvelope, encryptSecretEnvelope, getCloudConnection, getConfigValue, listConfigsWithMeta, maskSecret, onConfigChange, safeOrigin } from './configService';

export type AiSceneKey = typeof AI_SCENE_KEYS[number];
const unsafeIps = new BlockList();
for (const [ip,prefix] of [['0.0.0.0',8],['169.254.0.0',16],['224.0.0.0',4],['240.0.0.0',4],['100.100.100.200',32]] as const) unsafeIps.addSubnet(ip,prefix);
for (const [ip,prefix] of [['fd00:ec2::254',128],['::',128],['64:ff9b::',96],['64:ff9b:1::',48],['2002::',16],['2001::',32],['fe80::',10],['ff00::',8]] as const) unsafeIps.addSubnet(ip,prefix,'ipv6');
const privateIps = new BlockList();
for (const [ip,prefix] of [['10.0.0.0',8],['172.16.0.0',12],['192.168.0.0',16],['100.64.0.0',10]] as const) privateIps.addSubnet(ip,prefix);
privateIps.addSubnet('fc00::',7,'ipv6');
const loopbackIps = new BlockList();
loopbackIps.addSubnet('127.0.0.0',8);
loopbackIps.addAddress('::1','ipv6');

export class ModelResponseError extends Error {}
export async function modelResponseJson(response:http.IncomingMessage,signal:AbortSignal,limit:number) {
  const encoding = (response.headers['content-encoding'] || 'identity').trim().toLowerCase();
  const decoders = new Map([['gzip',createGunzip],['deflate',createInflate],['br',createBrotliDecompress]] as const);
  const decoder = decoders.get(encoding as 'gzip'|'deflate'|'br')?.();
  if (encoding !== 'identity' && !decoder) throw new ModelResponseError('模型服务返回了不支持的压缩响应');
  const chunks:Buffer[] = [];
  let received = 0,decoded = 0;
  const wireLimit = new Transform({transform(chunk:Buffer,_encoding,done) {
    received += chunk.length;
    if (received > limit) return done(new ModelResponseError(`模型服务响应体超过 ${limit} 字节`));
    done(null,chunk);
  }});
  const collect = new Writable({write(chunk:Buffer,_encoding,done) {
    decoded += chunk.length;
    if (decoded > limit) return done(new ModelResponseError(`模型服务解压后响应超过 ${limit} 字节`));
    chunks.push(chunk);
    done();
  }});
  await pipeline([response,wireLimit,...(decoder ? [decoder] : []),collect],{signal});
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

const poolOptions = {keepAlive:true,maxSockets:8,maxFreeSockets:4};
const httpPool = new http.Agent(poolOptions);
const httpsPool = new https.Agent(poolOptions);
for (const pool of [httpPool, httpsPool]) {
  const getName = pool.getName.bind(pool);
  pool.getName = (options: http.RequestOptions & {pinnedAddresses?:string} = {}) => `${getName(options)}:${options.pinnedAddresses || ''}`;
}

export async function pinnedModelTarget(url:URL,isLocal:boolean,signal:AbortSignal,opts?:{stream?:boolean}) {
  if (!isLocal && url.protocol!=='https:') throw Object.assign(new Error('云端模型必须使用 HTTPS'),{status:400});
  const hostname = url.hostname.replace(/^\[|\]$/g,'');
  const ipFamily = isIP(hostname);
  signal.throwIfAborted();
  const addresses = ipFamily ? [{address:hostname,family:ipFamily}] : await Promise.race([
    dns.lookup(hostname,{all:true}),aborted(signal,url).then(():never=>{throw new Error('timeout');})
  ]);
  if (!addresses.length) throw new ModelResponseError('模型服务域名未解析到地址');
  const localBase = isLocal ? await getConfigValue<string>('ai.local_engine.base_url') : '';
  for (const {address,family} of addresses) {
    const type = family===4 ? 'ipv4':'ipv6';
    const loopback = loopbackIps.check(address,type);
    if (unsafeIps.check(address,type) || (!isLocal && (loopback || privateIps.check(address,type)))) {
      throw Object.assign(new Error('目标地址属于受限内网或元数据网段，禁止探测'),{status:400});
    }
    if (isLocal && (CONFIG.IS_PROD || !loopback) && url.origin!==safeOrigin(localBase)) {
      throw Object.assign(new Error('本地引擎仅允许回环地址或已配置的本地服务来源'),{status:400});
    }
  }
  return (apiKey:string,payload:unknown) => new Promise<http.IncomingMessage>((resolve,reject) => {
    const secure = url.protocol==='https:';
    const options:https.RequestOptions = {method:'POST',agent:opts?.stream ? (secure ? httpsPool : httpPool) : false,signal,...(secure && !ipFamily ? {servername:hostname} : {}),
      ...(opts?.stream ? {pinnedAddresses:addresses.map(item => item.address).join(',')} : {}),
      lookup:(_host,options,callback) => {
        if (options.all) callback(null,addresses); else callback(null,addresses[0].address,addresses[0].family);
      },headers:{'Content-Type':'application/json',...(opts?.stream ? {Accept:'text/event-stream','Accept-Encoding':'identity'} : {'Accept-Encoding':'gzip, deflate, br'}),...(apiKey?{Authorization:`Bearer ${apiKey}`}:{})}};
    (secure?https:http).request(`${url.href.replace(/\/+$/,'')}/chat/completions`,options,resolve).once('error',reject).end(JSON.stringify(payload));
  });
}
type Row = Record<string, any>;
const sceneMeta: Record<AiSceneKey,{name:string;description:string}> = {
  pin_analyze: {name:'批注智能诊断',description:'自动分析访客定点批注的清晰度、重复度、冲突并生成修复实现提示词'},
  prd_generate: {name:'PRD 规范自动生成',description:'用内置 prd-writer 技能从原型字段、交互和评审决议生成 Markdown 需求文档'},
  qa: {name:'访客「问原型」实时问答',description:'通过项目 Wiki 检索页面、PRD 和原型证据，回答访客问题并提供引用'},
  owner_review: {name:'负责人评审智能总结',description:'沿 Wiki 链接查阅需求、交互与评审批注，定位流程风险和验收缺口'}
};

const keyContext = (id:string) => `lingo-ai-model-key:v1:${id}`;
export const encryptModelKey = (id:string,key:string) => encryptSecretEnvelope(keyContext(id),key);
export const readModelKey = (row:Row):string => row.api_key_enc ? decryptSecretEnvelope(keyContext(row.id),row.api_key_enc) : '';

export async function reencryptAiModelKeys(session:DbSession,pg:boolean,activeKeyId:string) {
  let changed = 0;
  for (const row of await session.query(`SELECT id,api_key_enc FROM ai_models WHERE api_key_enc IS NOT NULL${pg ? ' FOR UPDATE' : ''}`)) {
    if (row.api_key_enc.split(':')[2] === activeKeyId) continue;
    const clear = readModelKey(row);
    const rotated = encryptModelKey(row.id,clear);
    if (readModelKey({id:row.id,api_key_enc:rotated})!==clear) throw new Error('模型密钥轮换校验失败');
    await session.run('UPDATE ai_models SET api_key_enc=? WHERE id=?',[rotated,row.id]);
    changed++;
  }
  return changed;
}

export interface ModelCandidate {
  id:string; name:string; modelId:string; baseUrl:string; provider:string; apiKey:string; isLocal:boolean; isDefault:boolean;
  temperature:number; maxTokens:number; timeoutMs:number;
}
interface ScenePlan { candidates:ModelCandidate[]; useLegacyConfig:boolean; forceLocalRules:boolean }
const plans = new Map<AiSceneKey,{expires:number;plan:Promise<ScenePlan>}>();
export function flushModelPlans() { plans.clear(); }
dbEvents.on('config',flushModelPlans);
onConfigChange(flushModelPlans);

export async function modelMutation<T>(write:(session:DbSession)=>Promise<T>) {
  const db = await getDb();
  const result = await db.transaction(async session => {
    if (db.engine === 'postgres') await session.run('SELECT pg_advisory_xact_lock(60311494)');
    const result = await write(session);
    if (db.engine === 'postgres') await session.run("SELECT pg_notify('lingo_configs','0')");
    return result;
  });
  flushModelPlans();
  return result;
}

async function buildPlan(sceneKey:AiSceneKey):Promise<ScenePlan> {
  const db = await getDb();
  const rows = await db.query(`SELECT binding.mode,binding.temperature AS scene_temperature,binding.max_tokens AS scene_max_tokens,model.*
    FROM ai_scene_bindings binding LEFT JOIN ai_models model ON model.enabled=TRUE AND binding.mode<>'local_rules' AND
      ((binding.mode='default' AND model.is_default=TRUE) OR model.id=binding.primary_model_id OR model.id=binding.fallback_model_id)
    WHERE binding.scene_key=? ORDER BY CASE WHEN model.id=binding.primary_model_id OR (binding.mode='default' AND model.is_default=TRUE) THEN 0 ELSE 1 END`,[sceneKey]);
  if (!rows.length) throw new Error('缺少 AI 服务场景');
  const forceLocalRules = rows[0].mode === 'local_rules';
  if (!rows[0].id) return {candidates:[],forceLocalRules,useLegacyConfig:rows[0].mode==='default' && !await db.get('SELECT 1 FROM ai_models LIMIT 1')};
  const [temperature,maxTokens,timeoutMs,localTimeout] = await Promise.all(['ai.temperature','ai.max_tokens','ai.timeout_ms','ai.local_engine.timeout_ms'].map(key => getConfigValue<number>(key)));
  const candidates:ModelCandidate[] = [];
  for (const row of rows) {
    let apiKey:string;
    try { apiKey=row.is_local ? '' : readModelKey(row); } catch { console.warn('模型凭证无法解密',row.id); continue; }
    candidates.push({id:row.id,name:row.name,modelId:row.model_id,baseUrl:row.base_url,provider:row.provider,
      apiKey,isLocal:row.is_local,isDefault:row.is_default,temperature:row.scene_temperature ?? row.temperature ?? temperature,
      maxTokens:row.scene_max_tokens ?? row.max_tokens ?? maxTokens,timeoutMs:row.timeout_ms ?? (row.is_local ? localTimeout : timeoutMs)});
  }
  return {candidates,useLegacyConfig:false,forceLocalRules};
}

async function baseSceneExecutionPlan(sceneKey:AiSceneKey) {
  const cached = plans.get(sceneKey);
  if (cached && cached.expires>Date.now()) return cached.plan;
  const plan = buildPlan(sceneKey);
  plans.set(sceneKey,{expires:Date.now()+5000,plan});
  try { return await plan; } catch (error) { if (plans.get(sceneKey)?.plan===plan) plans.delete(sceneKey); throw error; }
}

export function resolveSceneExecutionPlan(sceneKey:AiSceneKey) {
  const plan = baseSceneExecutionPlan(sceneKey);
  const aiPlan = getCloud()?.aiPlan;
  return aiPlan
    ? plan.then(base => {
        const cloned = { ...base, candidates: base.candidates.map(candidate => ({ ...candidate })) };
        return aiPlan(sceneKey, cloned) ?? cloned;
      })
    : plan;
}

export function modelItem(row:Row,boundScenes:string[]) {
  let apiKeyMasked = '', keyDecryptError = false;
  try { apiKeyMasked=maskSecret(readModelKey(row)); } catch { keyDecryptError=true; }
  return {id:row.id,name:row.name,provider:row.provider,baseUrl:row.base_url,modelId:row.model_id,isLocal:row.is_local,
    enabled:row.enabled,isDefault:row.is_default,hasApiKey:!!row.api_key_enc,apiKeyMasked,keyDecryptError,boundScenes,
    temperature:row.temperature,maxTokens:row.max_tokens,timeoutMs:row.timeout_ms,note:row.note,lastTestStatus:row.last_test_status,
    lastTestLatencyMs:row.last_test_latency_ms,lastTestError:row.last_test_error,lastTestAt:row.last_test_at,
    createdBy:row.created_by,createdAt:row.created_at,updatedAt:row.updated_at};
}

export async function boundScenes(session:DbSession,id:string):Promise<string[]> {
  return (await session.query(`SELECT scene_key FROM ai_scene_bindings WHERE primary_model_id=? OR fallback_model_id=? OR
    (mode='default' AND EXISTS(SELECT 1 FROM ai_models WHERE id=? AND is_default=TRUE)) ORDER BY scene_key`,[id,id,id])).map(row=>row.scene_key);
}

export function legacyRoute(sceneKey:AiSceneKey,defs:Awaited<ReturnType<typeof listConfigsWithMeta>>) {
  const override = (key:string) => defs.find(item=>item.key===key && item.source==='db')?.value as any;
  const route = override(`ai.route.${sceneKey}`) ?? override('ai.routes')?.[sceneKey] ?? {};
  return {model:route.model || override('ai.llm_model_default') || CONFIG.LLM_MODEL,provider:route.provider || 'deepseek'};
}

export async function sceneItem(row:Row) {
  const sceneKey = row.scene_key as AiSceneKey;
  const plan = await resolveSceneExecutionPlan(sceneKey);
  const candidate = plan.candidates[0];
  let effectiveModel:{source:string;id?:string;name:string;modelId:string;provider:string;enabled:boolean;fallbackActive?:boolean} = plan.forceLocalRules
    ? {source:'local_rules',name:'本地规则引擎',modelId:'deterministic',provider:'local',enabled:true}
    : {source:'unconfigured',name:'无可用模型（已停用或未设默认）',modelId:'',provider:'none',enabled:false};
  if (candidate) {
    effectiveModel = {source:row.mode==='default' && candidate.isDefault ? 'default_model':'scene_model',
      id:candidate.id,name:candidate.name,modelId:candidate.modelId,provider:candidate.provider,enabled:true,
      fallbackActive:candidate.id===row.fallback_model_id && !(row.mode==='default' && candidate.isDefault)};
  } else if (plan.useLegacyConfig) {
    const {model,provider} = legacyRoute(sceneKey,await listConfigsWithMeta('ai'));
    const cloud = await getCloudConnection();
    const local = !cloud.key && await getConfigValue<boolean>('ai.local_engine.enabled');
    const modelId = local ? await getConfigValue<string>('ai.local_engine.model') : model;
    effectiveModel = {source:'legacy_config',name:modelId,modelId,provider:local?'local_engine':provider,enabled:!!cloud.key || local};
  }
  return {sceneKey,...sceneMeta[sceneKey],mode:row.mode,primaryModelId:row.primary_model_id,fallbackModelId:row.fallback_model_id,
    temperature:row.temperature,maxTokens:row.max_tokens,updatedBy:row.updated_by,updatedAt:row.updated_at,effectiveModel};
}
