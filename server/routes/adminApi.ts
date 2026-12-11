import express, { Response, RequestHandler } from 'express';
import crypto from 'crypto';
import http from 'node:http';
import * as models from '../aiModelService';
import { periodStart, resetAiCircuits } from '../aiService';
import path from 'path';
import fs from 'fs/promises';
import jwt from 'jsonwebtoken';
import { CONFIG, isIsolatedPreviewOrigin } from '../config';
import { CONFIG_DOMAINS, DEFAULT_RATELIMIT_RULES } from '../configRegistry';
import * as configs from '../configService';
import * as auth from '../adminAuth';
import * as otp from '../totp';
import * as audit from '../auditService';
import * as ops from '../opsService';
import { invalidateRiskBlacklist } from '../riskBlacklist';
import { resetShareKeyUsage } from '../sharePull';
import { refreshRateLimits } from '../rateLimit';
import { getUserEffectiveQuota, invalidateQuotaCache } from '../quotaService';
import { AI_SCENE_KEYS, DbSession, getDb, isUserEmailConflict } from '../db';
import { invalidateAllProjects, invalidateProject } from '../cache/projectCache';
import { computeProjectPhysicalBytes, deleteVersionFiles } from '../storage/cas';
import { getPermissionsForRole, hasPermission, Permission } from '../rbac';
import { verifyPasswordAsync, httpOrigin, isValidEmail, maskEmail, maskPhone, normalizeEmail } from '../auth';

type Row = Record<string, any>;
type Req = auth.AdminAuthedRequest & { auditBefore?: unknown; auditAfter?: unknown; auditActor?: Row; auditReason?: string; auditResourceId?:string; bypass?: boolean };
type Resource = (req: Req) => string | null;
type Handler = (req: Req, db: DbSession, res: Response) => Promise<any>;
const day = 86400000, uuid = () => crypto.randomUUID();
const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
const resource: Resource = req => req.auditResourceId ?? req.params.id ?? req.params.sceneKey ?? req.params.code ?? req.params.version ?? req.params.versionId ?? req.params.pinId ?? req.params.ruleId ?? null;
const globalResource: Resource = () => null;
const actor = (req: Req) => req.admin!.id;
const reason = (req: Req) => req.auditReason ?? (req.body?.reason || req.body?.operationReason || req.body?.operation_reason || req.body?.note || req.body?.resolution || req.body?.confirmPhrase || null);
const snake = (name: string) => name.replace(/[A-Z]/g, ch => '_' + ch.toLowerCase());
const camel = (row: Row) => Object.fromEntries(Object.entries(row).map(([key,value]) => [key.replace(/_([a-z])/g, (_,letter) => letter.toUpperCase()),value]));
const select = (row: Row, keys: string[]) => Object.fromEntries(keys.filter(key => Object.hasOwn(row,key)).map(key => [key,row[key]]));
const nowIso = () => new Date().toISOString();
function fail(status: number, message: string, publicError?: string): never { throw Object.assign(new Error(message), { status, publicError }); }

function probeUrl(value: unknown) {
  let url: URL;
  try { url = new URL(text(value)); } catch { return fail(400, '模型服务地址无效'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
    fail(400, '模型服务地址必须为 HTTP(S)，且不能包含凭据、查询参数或片段');
  }
  return url;
}

function modelKey(value:unknown):string {
  if (typeof value!=='string' || value.trim().length<8 || value.length>512 || /[\x00-\x1f\x7f]/.test(value)) fail(400,'模型密钥须为 8 至 512 个字符，且不能包含控制字符');
  return value.trim();
}
async function testModelConnection(req: Req, savedModel?:Row) {
  const input = savedModel ? {baseUrl:savedModel.base_url,model:savedModel.model_id,localEngine:savedModel.is_local,apiKey:savedModel.is_local ? '' : models.readModelKey(savedModel)} : req.body ?? {};
  if (input.localEngine !== undefined && typeof input.localEngine !== 'boolean') fail(400, '本地引擎参数无效');
  const localEngine = input.localEngine === true;
  const [cloud, localBase, defaultModel] = await Promise.all([
    savedModel ? {baseUrl:input.baseUrl,key:'',mismatch:false} : configs.getCloudConnection(), configs.getConfigValue<string>('ai.local_engine.base_url'),
    configs.getConfigValue<string>(localEngine ? 'ai.local_engine.model' : 'ai.llm_model_default')
  ]);
  const url = probeUrl(input.baseUrl ?? (localEngine ? localBase : cloud.baseUrl));
  if (!localEngine && url.protocol!=='https:') fail(400,'云端模型必须使用 HTTPS');
  const baseUrl = url.href.replace(/\/+$/, '');
  const model = text(input.model ?? defaultModel, 256);
  if (input.apiKey !== undefined && typeof input.apiKey !== 'string') fail(400, '模型密钥格式无效');
  const suppliedKey = input.apiKey?.trim();
  const explicitKey = input.apiKey && !suppliedKey?.startsWith('****') ? modelKey(input.apiKey) : '';
  const savedKey = cloud.key;
  const apiKey = explicitKey || (!localEngine && url.origin === configs.safeOrigin(cloud.baseUrl) ? savedKey : '');
  const redact = (value: string) => [savedKey, explicitKey].filter(Boolean).reduce((result, secret) => result.replaceAll(secret, '****'), value);
  const summary = { model: redact(model), baseUrl: redact(baseUrl) };
  const signal = AbortSignal.timeout(Math.min(savedModel?.timeout_ms ?? 10000,30000));
  const started = performance.now();
  let response:http.IncomingMessage|undefined;
  const finish = (status: number, detail: {error: string} | {preview: string}, latencyMs = Math.round(performance.now() - started)) => {
    const ok = 'preview' in detail;
    req.auditAfter = { localEngine, ok, status, latencyMs };
    return { ...summary, ok, status, latencyMs, ...detail };
  };
  try {
    const send = await models.pinnedModelTarget(url,localEngine,signal);
    if (!localEngine && !apiKey) {
      const error = savedKey || cloud.mismatch ? '服务地址已变更，请为此地址填写模型 API Key' : '未配置模型 API Key，请先填写或保存密钥后再测试';
      return finish(0, {error}, 0);
    }
    response = await send(apiKey,{model,max_tokens:32,temperature:0,messages:[{role:'user',content:'Reply OK'}]});
    const status = response.statusCode ?? 0;
    if (status < 200 || status >= 300) return finish(status,{error:`模型服务返回 HTTP ${status}`});
    const payload = await models.modelResponseJson(response,signal,65536);
    signal.throwIfAborted();
    const message = payload?.choices?.[0]?.message;
    const reply = [message?.content,message?.reasoning_content,message?.reasoning].find(value => typeof value === 'string' && value.trim());
    if (typeof reply !== 'string' || !reply.trim()) return finish(status, {error: '模型服务未返回有效回复'});
    return finish(status, {preview: Array.from(redact(reply.trim())).slice(0, 80).join('')});
  } catch (error) {
    if ((error as {status?: number})?.status === 400) {
      if (savedModel) return finish(0,{error:(error as Error).message});
      throw error;
    }
    if (error instanceof models.ModelResponseError) return finish(response?.statusCode ?? 0,{error:error.message});
    return finish(0, {error: signal.aborted ? '连接模型服务超时' : '无法连接模型服务，请检查地址、网络与证书'});
  } finally {
    response?.destroy();
  }
}
function text(value: any, max = 2048) { if (typeof value !== 'string' || !value.trim() || value.length > max) fail(400,'文本无效'); return value.trim(); }
function passwordInput(value:unknown):string { if (typeof value !== 'string' || !value.length || value.length >1024) fail(400,'密码格式无效');return value; }
function number(value: any, max = Number.MAX_SAFE_INTEGER) { if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) fail(400,'数值无效'); return value; }
function choice(value: any, options: string[]) { if (!options.includes(value)) fail(400,'选项无效'); return String(value); }
function time(value: any) { if (value == null || value === '') return null; const ms = typeof value === 'number' ? value : Date.parse(value); if (!Number.isSafeInteger(ms)) fail(400,'时间无效'); return ms; }
async function rowBy(db: DbSession, table: string, id: string, column = 'id') { return await db.get(`SELECT * FROM ${table} WHERE ${column}=?`,[id]) ?? fail(404,'记录不存在'); }
async function count(db: DbSession, sql: string, values: any[] = []) { return Number((await db.get(sql,values))?.n ?? 0); }
let configWrites: Promise<void> = Promise.resolve();
function serializeConfigMutation<T>(work:() => Promise<T>):Promise<T> {
  const result = configWrites.then(async () => {
    const db = await getDb();
    if (db.engine === 'sqlite') return work();
    return db.transaction(async session => {
      await session.run('SELECT pg_advisory_xact_lock(60311501)');
      return work();
    });
  });
  configWrites = result.then(() => {}, () => {});
  return result;
}
async function insert(db: DbSession, table: string, row: Row) {
  const keys = Object.keys(row); await db.run(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`,Object.values(row));
}
async function update(db: DbSession, table: string, id: string, fields: Row, column = 'id') {
  const keys = Object.keys(fields); if (!keys.length) fail(400,'没有可修改字段');
  const row = await db.get(`UPDATE ${table} SET ${keys.map(key => `${key}=?`).join(',')} WHERE ${column}=? RETURNING *`,[...Object.values(fields),id]);
  return row ?? fail(404,'记录不存在');
}
function invalidateAdminProject(project: Row) {
  invalidateProject(project.id);
  invalidateProject(project.slug);
}
function schemaFields(body: Row, keys: string[]) { return Object.fromEntries(Object.entries(select(body,keys)).map(([key,value]) => [snake(key),value])); }
async function paginate(req: Req, db: DbSession, base: string, filters: Record<string,string>, search: string[], sort = 'created_at DESC') {
  const clauses: string[] = [], values: any[] = [];
  for (const [key,field] of Object.entries(filters)) if (req.query[key] && req.query[key] !== 'all') { clauses.push(`${field}${key === 'minRisk' ? '>=' : '='}?`); values.push(String(req.query[key])); }
  if (req.query.q && search.length) { clauses.push(`(${search.map(field => `LOWER(${field}) LIKE ?`).join(' OR ')})`); values.push(...search.map(() => `%${String(req.query.q).toLowerCase()}%`)); }
  const from = `FROM (${base}) listing${clauses.length ? ' WHERE '+clauses.join(' AND ') : ''}`;
  const page = Math.max(1,Math.trunc(Number(req.query.page)||1)), pageSize = Math.min(100,Math.max(1,Math.trunc(Number(req.query.pageSize || req.query.page_size)||20)));
  if (!Number.isSafeInteger((page-1)*pageSize)) fail(400,'页码无效');
  const total = await count(db,`SELECT COUNT(*) n ${from}`,values);
  const sortFields: Record<string,string> = req.path === '/users'
    ? {created_desc:'created_at DESC',last_login_desc:'last_login_at DESC',storage_desc:'storage_bytes DESC',projects_desc:'project_count DESC'}
    : req.path === '/projects' ? {updated_desc:'updated_at DESC',risk_desc:'risk_level DESC',views_desc:'total_views DESC',storage_desc:'total_storage_bytes DESC',created_desc:'created_at DESC'} : {};
  const requestedSort = String(req.query.sort || '');
  const order = Object.hasOwn(sortFields,requestedSort) ? sortFields[requestedSort] : sort;
  const items = await db.query(`SELECT * ${from} ORDER BY ${order},id LIMIT ? OFFSET ?`,[...values,pageSize,(page-1)*pageSize]);
  return {items,total,page,pageSize,totalPages:Math.ceil(total/pageSize)};
}
function serializeAdmin(row: Row) { return {id:row.id,username:row.username,role:row.role,permissions:getPermissionsForRole(row.role),totpEnabled:!!row.totp_enabled,status:row.status || 'active',lastLoginAt:row.last_login_at,createdAt:row.created_at}; }
function signKey(purpose: string) { return crypto.createHmac('sha256',auth.getAdminSigningSecret()).update(`lingo-admin:${purpose}`).digest(); }
function signTicket(purpose: string, claims: Row) { return jwt.sign(claims,signKey(purpose),{algorithm:'HS256',expiresIn:300,audience:purpose,issuer:'lingo-admin'}); }
function verifyTicket(purpose: string, token: string) {
  try { return jwt.verify(token,signKey(purpose),{algorithms:['HS256'],audience:purpose,issuer:'lingo-admin'}) as jwt.JwtPayload; } catch { return null; }
}
export function verifySafePreviewTicket(token: string, expectedProjectId?: string): {projectId:string;adminId:string;exp:number}|null {
  const claims = verifyTicket('safe-preview',token);
  if (!claims || typeof claims.projectId !== 'string' || typeof claims.adminId !== 'string' || !claims.exp || expectedProjectId !== undefined && expectedProjectId !== claims.projectId) return null;
  return {projectId:claims.projectId,adminId:claims.adminId,exp:claims.exp};
}
function log(req: Req, action: string, result: string, id: string|null) {
  const admin = req.admin || req.auditActor;
  return audit.writeAuditLog({actorAdminId:admin?.id,actorRole:admin?.role,action,resourceType:action.split(':')[0],resourceId:id,
    before:req.auditBefore ?? null,after:req.bypass ? {result:req.auditAfter,single_admin_bypass_2p:true} : req.auditAfter ?? null,
    operationReason:action.startsWith('ai:') ? null : reason(req),requestId:req.adminRequestId,ip:req.ip,userAgent:req.get('user-agent'),stepupVerified:!!req.stepUpVerified,result});
}

async function consumeTotpStep(session: DbSession, adminId: string, step: number) {
  if (!await session.get('UPDATE admin_users SET last_totp_step=? WHERE id=? AND (last_totp_step IS NULL OR last_totp_step < ?) RETURNING id',[step,adminId,step])) fail(401,'TOTP_REPLAYED');
}

async function challenge(db: DbSession, admin: Row, purpose: string, rebindSid?:string) {
  const secret = purpose === 'mfa_setup' ? otp.generateTotpSecret() : undefined, nonce = uuid();
  await insert(db,'admin_stepup_tokens',{id:nonce,admin_id:admin.id,action:purpose,expires_at:Date.now()+300000});
  const challengeToken = signTicket('mfa',{adminId:admin.id,purpose,nonce,tv:admin.token_version,rebindSid,seed:secret && auth.encryptTotpSecret(secret,admin.id)});
  return {challengeToken,totpSetup:secret ? {secret,otpauthUrl:otp.buildOtpAuthUri(admin.username,secret),issuer:'Lingo AI Admin',accountName:admin.username,challengeToken} : undefined};
}
async function checkedChallenge(req: Req, db: DbSession, purpose: string) {
  const claims = verifyTicket('mfa',req.body?.challengeToken);
  if (!claims || claims.purpose !== purpose) fail(401,'MFA_CHALLENGE_INVALID');
  const admin = await db.get('SELECT * FROM admin_users WHERE id=? AND token_version=? AND status=\'active\'',[claims.adminId,claims.tv]);
  const rebind = claims.rebindSid && req.admin && req.admin.id === claims.adminId && req.admin.sid === claims.rebindSid;
  if (!admin || !auth.isIpAllowedByCidrList(req.ip || '',admin.ip_allowlist) || (purpose === 'mfa_verify' || !!rebind) !== !!admin.totp_enabled || !await db.get('SELECT id FROM admin_stepup_tokens WHERE id=? AND admin_id=? AND action=? AND used_at IS NULL AND expires_at>?',[claims.nonce,admin.id,purpose,Date.now()])) fail(401,'MFA_CHALLENGE_INVALID');
  req.auditActor = admin;
  return {claims,admin};
}
async function checkLock(db: DbSession, key: string) {
  const cutoff = Date.now()-60000*await configs.getConfigValue<number>('admin.login_lock_minutes');
  const attempts = await count(db,`SELECT COUNT(*) n FROM login_attempts WHERE scope='admin' AND key_hash=? AND success=FALSE AND created_at>? AND created_at>COALESCE((SELECT MAX(created_at) FROM login_attempts WHERE scope='admin' AND key_hash=? AND success=TRUE),0)`,[key,cutoff,key]);
  if (attempts >= await configs.getConfigValue<number>('admin.login_max_failures')) fail(429,'ADMIN_LOGIN_LOCKED');
}
async function attempt(db: DbSession, username: string, success: boolean) { await insert(db,'login_attempts',{id:uuid(),scope:'admin',key_hash:hash(username.toLowerCase()),success,created_at:Date.now()}); }
async function loginSession(req: Req, res: Response, db: DbSession, admin: Row) {
  const fresh = await update(db,'admin_users',admin.id,{last_login_at:Date.now(),last_login_ip:req.ip});
  await attempt(db,admin.username,true);
  const sid = crypto.randomUUID(), adminToken = auth.computeAdminCsrfToken(sid);
  const sessionToken = await auth.mintAdminToken({id:fresh.id,role:fresh.role,token_version:fresh.token_version},sid);
  auth.setAdminCookie(res,sessionToken,req); req.auditActor=fresh; req.auditAfter={adminId:fresh.id};
  return {ok:true,admin:serializeAdmin(fresh),adminToken};
}

export function createAdminRouter(): express.Router {
  const router = express.Router();
  router.use(auth.checkAdminIpAllowlist,auth.enforceAdminOrigin,auth.attachAdminAuth);
  const requestMetrics: Array<{ms:number;status:number}> = [];
  router.use((_req,res,next) => {
    const start=performance.now(); res.once('finish',() => {
      requestMetrics.push({ms:performance.now()-start,status:res.statusCode});if(requestMetrics.length>1024) requestMetrics.shift();
    });next();
  });
  router.use((_req,res,next) => {res.set('Cache-Control','no-store'); next();});
  function route(method: 'get'|'post'|'put'|'patch'|'delete', url: string, perm: Permission|null, action: string, handler: Handler, step?: Resource, extra: RequestHandler[] = []) {
    const middlewares: RequestHandler[] = perm ? [auth.requireAdminPermission(perm)] : [];
    router[method](url,...middlewares,...extra,...(step ? [auth.requireAdminStepUp(action,step)] : []),async (req:Req,res,next) => {
      let success = false;
      try {
        const db=await getDb();
        const modifiesConfig = method !== 'get' && (url.startsWith('/configs/') || ['/cost/budgets','/risk/ratelimits/:ruleId','/approvals/:id/decide','/ops/restore'].includes(url));
        const data = modifiesConfig ? await serializeConfigMutation(() => handler(req,db,res)) : await handler(req,db,res);
        success = true;
        if (['risk:blacklist_add','risk:blacklist_import','risk:blacklist_remove','risk:ban_revoke'].includes(action)) invalidateRiskBlacklist();
        if (method !== 'get' && action !== 'audit:export') await log(req,action === 'user:ban' ? req.body.type==='permanent' ? 'user:ban_permanent':'user:ban_temp' : action,'success',(step || resource)(req));
        res.json({code:0,message:'ok',data,request_id:req.adminRequestId});
      } catch (error) {
        if (method !== 'get' && !success) try { await log(req,action,(error as any).status === 403 ? 'denied' : 'error',(step || resource)(req)); } catch (loggingError) { return next(loggingError); }
        next(error);
      }
    });
  }
  route('post','/auth/login',null,'auth:login',async (req,db) => {
    const username=text(req.body.username,120), password=passwordInput(req.body.password);
    await checkLock(db,hash(username.toLowerCase()));
    const admin=await db.get('SELECT * FROM admin_users WHERE username=?',[username]);
    if (!admin || admin.status !== 'active' || !auth.isIpAllowedByCidrList(req.ip || '',admin.ip_allowlist) || !await verifyPasswordAsync(password,admin.password_hash)) {
      await attempt(db,username,false); fail(401,'ADMIN_INVALID_CREDENTIALS');
    }
    req.auditActor=admin;
    return admin.totp_enabled ? {status:'mfa_required',nextStep:'mfa_verify',mfaRequired:true,...await challenge(db,admin,'mfa_verify')}
      : {status:'mfa_setup_required',nextStep:'mfa_setup',mfaSetupRequired:true,...await challenge(db,admin,'mfa_setup')};
  });
  route('post','/auth/mfa/setup',null,'auth:mfa_setup',async (req,db) => {
    const admin = req.body.challengeToken ? (await checkedChallenge(req,db,'mfa_setup')).admin : req.admin ? await rowBy(db,'admin_users',actor(req)) : fail(401,'MFA_CHALLENGE_INVALID');
    if (admin.totp_enabled) {
      if (!req.admin || !await auth.consumeStepUpToken(req.get('x-stepup-token') || '',actor(req),'auth:mfa_setup',admin.id)) fail(403,'ADMIN_STEPUP_REQUIRED');
      req.stepUpVerified=true;
    }
    return (await challenge(db,admin,'mfa_setup',admin.totp_enabled ? req.admin!.sid : undefined)).totpSetup;
  });
  for (const setup of [true,false]) route('post',setup ? '/auth/mfa/confirm' : '/auth/mfa/verify',null,setup ? 'auth:mfa_confirm' : 'auth:mfa_verify',async (req,db,res) => {
    const {admin,claims} = await checkedChallenge(req,db,setup ? 'mfa_setup' : 'mfa_verify');
    await checkLock(db,hash(admin.username.toLowerCase()));
    const code=text(req.body.code,32), hashes:string[]=JSON.parse(admin.recovery_codes_json || '[]');
    const recoveryCodeUsed=!setup && otp.verifyRecoveryCode(code,hashes);
    const step = recoveryCodeUsed ? null : otp.verifyTotpStep(auth.decryptTotpSecret(setup ? claims.seed : admin.totp_secret_enc,admin.id),code,await configs.getConfigValue<number>('admin.mfa_window'));
    if (!recoveryCodeUsed && step === null) {
      await attempt(db,admin.username,false); fail(401,'MFA_CODE_INVALID');
    }
    const recoveryCodes=setup ? otp.generateRecoveryCodes(10) : undefined;
    const usedHash = recoveryCodeUsed ? otp.hashRecoveryCode(code) : null;
    const remaining = recoveryCodeUsed ? hashes.filter(stored => stored !== usedHash) : hashes;
    await (await getDb()).transaction(async session => {
      if (step !== null) await consumeTotpStep(session,admin.id,step);
      if (!await session.get('UPDATE admin_stepup_tokens SET used_at=? WHERE id=? AND used_at IS NULL AND expires_at>? RETURNING id',[Date.now(),claims.nonce,Date.now()])) fail(401,'MFA_CHALLENGE_INVALID');
      if (setup && !await session.get('UPDATE admin_users SET totp_secret_enc=?,totp_enabled=TRUE,recovery_codes_json=?,token_version=token_version+1 WHERE id=? AND totp_enabled=? AND token_version=? RETURNING id',[claims.seed,JSON.stringify(recoveryCodes!.map(otp.hashRecoveryCode)),admin.id,!!claims.rebindSid,claims.tv])) fail(409,'双因素认证状态已变更');
      if (recoveryCodeUsed && !await session.get('UPDATE admin_users SET recovery_codes_json=? WHERE id=? AND recovery_codes_json=? RETURNING id',[JSON.stringify(remaining),admin.id,admin.recovery_codes_json])) fail(401,'MFA_CODE_INVALID');
    });
    return {...await loginSession(req,res,db,admin),recoveryCodes,recoveryCodeUsed,remainingRecoveryCodes:setup ? 10 : remaining.length};
  });
  router.use(auth.requireAdminAuth);
  route('post','/auth/stepup',null,'auth:stepup',async (req,db) => {
    const admin=await rowBy(db,'admin_users',actor(req)), action=text(req.body.action,100), resourceId=req.body.resourceId == null ? null : text(req.body.resourceId,200);
    await checkLock(db,hash(admin.username.toLowerCase()));
    const step=otp.verifyTotpStep(auth.decryptTotpSecret(admin.totp_secret_enc,admin.id),req.body.totpCode,await configs.getConfigValue<number>('admin.mfa_window'));
    if (!await verifyPasswordAsync(passwordInput(req.body.password),admin.password_hash) || step === null) {
      await attempt(db,admin.username,false); fail(403,'ADMIN_STEPUP_DENIED');
    }
    req.auditAfter={action,resourceId};
    const stepUpToken=await (await getDb()).transaction(async session => {
      await consumeTotpStep(session,admin.id,step);
      return auth.mintStepUpToken(admin.id,action,resourceId,session);
    });
    return {stepUpToken,action,resourceId,expiresAt:Date.now()+300000,ttlSec:300};
  });
  route('post','/auth/logout',null,'auth:logout',async (req,_db,res) => {await auth.revokeAdminSession(req.admin!);auth.clearAdminCookie(res,req);return {ok:true};});
  route('get','/auth/me',null,'auth:me',async (req,db) => ({admin:serializeAdmin(await rowBy(db,'admin_users',actor(req))),adminToken:auth.computeAdminCsrfToken(req.admin!.sid),
    pendingApplyCount:await count(db,'SELECT COUNT(*) n FROM system_configs WHERE pending_apply=TRUE'),pendingApprovalsCount:await count(db,"SELECT COUNT(*) n FROM admin_approval_requests WHERE status='pending' AND expires_at>?",[Date.now()]),
    singlePortMode:!process.env.ADMIN_ORIGIN,environment:CONFIG.NODE_ENV,isolationMode:process.env.ADMIN_ORIGIN ? 'three_domain' : 'single_port'}));

  type Operation = (id:string, payload:Row, adminId:string, db:DbSession) => Promise<Row>;
  const operations = new Map<Permission,Operation>();
  async function hasOtherApprover(req:Req, db:DbSession, perm:Permission) {
    const admins=await db.query("SELECT id,role FROM admin_users WHERE status='active' AND totp_enabled=TRUE");
    return admins.some(other => other.id !== actor(req) && hasPermission(other.role,perm));
  }
  async function dual(req:Req, db:DbSession, perm:Permission, id:string, payload:Row, approvalRequired=false) {
    if (!hasPermission(req.admin!.role,perm)) fail(403,'审批权限不足');
    if (approvalRequired || await hasOtherApprover(req,db,perm)) {
      const approvalId=uuid();
      await insert(db,'admin_approval_requests',{id:approvalId,action:perm,resource_type:payload.kind==='ai_model'?'ai_model':perm.split(':')[0],resource_id:id,payload_json:JSON.stringify(payload),reason:payload.kind==='ai_model'?'模型安全变更':reason(req),requester_admin_id:actor(req),expires_at:Date.now()+day,created_at:Date.now()});
      return req.auditAfter={ok:true,status:'pending_approval',approvalId};
    }
    req.bypass=true; return req.auditAfter=await operations.get(perm)!(id,payload,actor(req),db);
  }
  function need(req: Req, perm: Permission) { if (!hasPermission(req.admin!.role,perm)) fail(403,'ADMIN_PERMISSION_DENIED'); }
  const planKeys=['name','maxProjects','maxUploadMb','maxStorageBytes','maxVersionsPerProject','versionRetentionDays','pinsPerVersion','aiTokensPerDay','customSlugAllowed','customDomainAllowed','brandBadgeForced','hideBadgeAllowed','isActive','sortOrder'];
  function planFields(body:Row, keys:string[]) {
    const fields=schemaFields(body,keys);
    for (const [key,value] of Object.entries(fields)) {
      if (key === 'name') text(value,100);
      else if (/^(is_|custom_|brand_|hide_)/.test(key)) { if (typeof value !== 'boolean') fail(400,'布尔值无效'); }
      else number(value);
    }
    return fields;
  }
  operations.set('plan:price_change',async (id,payload,_adminId,db) => {
    const plan=camel(await update(db,'plan_tiers',id,planFields(payload,['priceCnyMonth','priceCnyYear']),'code'));
    return {ok:true,plan};
  });
  route('get','/plans','plan:read','plan:read',async (_req,db) => ({items:(await db.query('SELECT t.*,(SELECT COUNT(*) FROM users WHERE plan_code=t.code) user_count FROM plan_tiers t ORDER BY sort_order')).map(row => ({...camel(row),userCount:Number(row.user_count)}))}));
  route('post','/plans','plan:edit','plan:create',async (req,db) => {
    const code=text(req.body.code,32); if (!/^[a-z][a-z0-9_-]*$/.test(code)) fail(400,'套餐编码无效');
    const fields=planFields(req.body,[...planKeys,'priceCnyMonth','priceCnyYear']);
    await insert(db,'plan_tiers',{code,...fields}); invalidateQuotaCache();return req.auditAfter=camel(await rowBy(db,'plan_tiers',code,'code'));
  });
  route('patch','/plans/:code','plan:edit','plan:edit',async (req,db) => {
    if ('priceCnyMonth' in req.body || 'priceCnyYear' in req.body) fail(400,'请使用套餐价格变更接口');
    req.auditBefore=camel(await rowBy(db,'plan_tiers',req.params.code,'code'));
    const result=await update(db,'plan_tiers',req.params.code,planFields(req.body,planKeys),'code');invalidateQuotaCache();return req.auditAfter=camel(result);
  });
  route('post','/plans/:code/price','plan:price_change','plan:price_change',async (req,db) => {
    req.auditBefore=camel(await rowBy(db,'plan_tiers',req.params.code,'code'));
    return dual(req,db,'plan:price_change',req.params.code,{priceCnyMonth:number(req.body.priceCnyMonth),priceCnyYear:number(req.body.priceCnyYear)});
  },resource);

  const userSelect=`SELECT u.id,u.phone,u.email,u.nickname,u.status,u.plan_code,u.plan_expires_at,u.ban_reason,u.banned_until,u.kyc_status,u.admin_note,u.last_login_at,u.last_login_ip_masked,u.created_at,u.deleted_at,u.quota_overrides_json,t.name plan_name,
    (SELECT COUNT(*) FROM projects WHERE owner_id=u.id AND deleted_at IS NULL) project_count,
    (SELECT COALESCE(SUM(p.total_storage_bytes),0) FROM projects p WHERE p.owner_id=u.id) storage_bytes FROM users u LEFT JOIN plan_tiers t ON t.code=u.plan_code`;
  async function userItem(row:Row, req:Req) {
    const quota=await getUserEffectiveQuota(row.id);const {phone,email,quota_overrides_json,...safe}=row;
    const canReadPii=hasPermission(req.admin!.role,'user:kyc_read');
    return {...camel(safe),planCode:quota.planCode,email:canReadPii ? email ?? null : null,emailMasked:maskEmail(email),phoneMasked:maskPhone(phone),projectCount:Number(row.project_count),storageBytes:Number(row.storage_bytes),projectQuota:quota.maxProjects,storageQuotaBytes:quota.maxStorageBytes,aiTokensDailyQuota:quota.aiTokensPerDay,quotaOverrides:JSON.parse(quota_overrides_json || 'null')};
  }
  async function userDetail(db:DbSession,id:string,req:Req) {
    const row=await db.get(`${userSelect} WHERE u.id=?`,[id]) ?? fail(404,'用户不存在'), quota=await getUserEffectiveQuota(id);
    const recentAudits=hasPermission(req.admin!.role,'audit:read')
      ? (await db.query(`SELECT log.id,log.actor_admin_id,admin.username AS actor_username,log.actor_role,log.action,
        log.resource_type,log.resource_id,log.operation_reason,log.result,log.stepup_verified,log.created_at
        FROM admin_audit_logs log LEFT JOIN admin_users admin ON admin.id=log.actor_admin_id
        WHERE log.resource_type='user' AND log.resource_id=? ORDER BY log.created_at DESC, log.id DESC LIMIT 20`,[id])).map(camel)
      : [];
    const now=Date.now();
    const dayStart=periodStart(now,await configs.getConfigValue<string>('site.timezone') || 'Asia/Shanghai',false);
    const aiTokensToday=await count(db,`SELECT COALESCE(SUM(COALESCE(prompt_tokens,0)+COALESCE(completion_tokens,0)),0) n FROM ai_usage_logs WHERE user_id=? AND created_at>=? AND (status<>'pending' OR created_at>=?)`,[id,dayStart,now-180000]);
    return {...await userItem(row,req),recentAudits,aiTokensToday,effectiveQuota:{...quota,maxUploadMb:quota.maxUploadBytes/2**20},
      projects:(await db.query('SELECT id,name,slug,status,total_storage_bytes,total_views,updated_at FROM projects WHERE owner_id=? ORDER BY updated_at DESC',[id])).map(camel)};
  }
  route('get','/users','user:read','user:read',async (req,db) => {
    const page=await paginate(req,db,userSelect,{status:'status',plan:'plan_code'},['nickname','phone','email','id']);return {...page,items:await Promise.all(page.items.map(row => userItem(row,req)))};
  });
  route('get','/users/:id','user:read','user:read',(req,db) => userDetail(db,req.params.id,req));
  route('patch','/users/:id','user:update','user:update',async (req,db) => {
    const fields=schemaFields(req.body,['nickname','email','kycStatus','adminNote']);if ('nickname' in fields) text(fields.nickname,64);
    const existing=await rowBy(db,'users',req.params.id);
    if ('email' in fields) {
      const email=normalizeEmail(fields.email);
      if (fields.email === null || (typeof fields.email === 'string' && !email)) {
        if (!existing.phone) fail(400,'该用户未绑定手机号，不能清空登录邮箱','EMAIL_REQUIRED');
        fields.email=null;
      } else {
        if (!isValidEmail(email)) fail(400,'请输入有效的邮箱地址','INVALID_EMAIL');
        if (await db.get('SELECT id FROM users WHERE LOWER(email) = ? AND id <> ?',[email,existing.id])) {
          fail(409,'该邮箱已注册','EMAIL_EXISTS');
        }
        fields.email=email;
      }
    }
    req.auditBefore=select(existing,Object.keys(fields));
    try {
      await update(db,'users',existing.id,fields);
    } catch (error) {
      if (isUserEmailConflict(error)) fail(409,'该邮箱已注册','EMAIL_EXISTS');
      throw error;
    }
    req.auditAfter=fields;
    return userDetail(db,existing.id,req);
  });
  const permanent:RequestHandler=async (req,res,next) => {
    try {
      const user = await rowBy(await getDb(),'users',req.params.id);
      res.locals.banStatus = user.status;
      if (req.body.type!=='permanent' && user.status!=='banned_permanent') return next();
      return auth.requireAdminPermission('user:ban_permanent')(req,res,err => err ? next(err) : auth.requireAdminStepUp('user:ban_permanent',resource)(req,res,next));
    } catch (error) { next(error); }
  };
  route('post','/users/:id/ban','user:ban_temp','user:ban',async (req,db,res) => {
    const type=choice(req.body.type,['temp','permanent']), id=req.params.id, why=text(reason(req)), until=type==='temp' ? time(req.body.bannedUntil) ?? Date.now()+3600000*number(req.body.durationHours ?? 24) : null;
    if (until !== null && until<=Date.now()) fail(400,'封禁到期时间无效');
    req.auditBefore=select(await rowBy(db,'users',id),['status','banned_until']);
    const affected=await (await getDb()).transaction(async session => {
      if (!await session.get('UPDATE users SET status=?,ban_reason=?,banned_until=?,token_version=token_version+1 WHERE id=? AND status=? RETURNING id',[type==='temp'?'banned_temp':'banned_permanent',why,until,id,res.locals.banStatus])) fail(409,'用户状态已变更');
      return req.body.suspendProjects ? session.query("UPDATE projects SET status='suspended',suspend_reason=?,updated_at=? WHERE owner_id=? AND status='active' RETURNING id,slug",[why,Date.now(),id]) : [];
    });affected.forEach(invalidateAdminProject);const affectedProjects=affected.length;req.auditAfter={type,until,affectedProjects};return {ok:true,affectedProjects,user:await userDetail(db,id,req)};
  },undefined,[permanent]);
  async function unban(req:Req,db:DbSession,id:string) {
    const before=await rowBy(db,'users',id);if (!['banned_temp','banned_permanent'].includes(before.status)) fail(409,'用户当前未封禁');
    if (before.status==='banned_permanent') need(req,'user:ban_permanent');
    req.auditBefore=select(before,['status','banned_until','ban_reason']);req.auditAfter={status:'active'};
    if (!await db.get("UPDATE users SET status='active',banned_until=NULL,ban_reason=NULL WHERE id=? AND status=? RETURNING id",[id,before.status])) fail(409,'用户状态已变更');return {ok:true};
  }
  route('post','/users/:id/unban','user:ban_temp','user:unban',(req,db) => unban(req,db,req.params.id));
  route('post','/users/:id/plan','user:plan_change','user:plan_change',async (req,db) => {
    const id=req.params.id, plan=await rowBy(db,'plan_tiers',text(req.body.planCode,32),'code'), user=await rowBy(db,'users',id);
    if (!plan.is_active) fail(400,'套餐未启用');
    const fields={plan:plan.code,plan_code:plan.code,plan_expires_at:req.body.extendDays ? Math.max(Date.now(),user.plan_expires_at || 0)+day*number(req.body.extendDays,36500) : time(req.body.expiresAt)};
    req.auditBefore=select(user,Object.keys(fields));await update(db,'users',id,fields);invalidateQuotaCache(id);req.auditAfter=fields;return {ok:true,user:await userDetail(db,id,req)};
  });
  route('put','/users/:id/quota-overrides','user:quota_override','user:quota_override',async (req,db) => {
    const overrides=req.body.overrides;if (!overrides || typeof overrides!=='object' || Array.isArray(overrides)) fail(400,'配额覆盖无效');
    for (const [key,value] of Object.entries(overrides)) {
      if (!['maxProjects','maxUploadMb','maxStorageBytes','maxVersionsPerProject','pinsPerVersion','aiTokensPerDay','customSlugAllowed','customDomainAllowed','hideBrandBadge','versionRetentionDays'].includes(key)) fail(400,'未知配额字段');
      if (value !== null) { if (['customSlugAllowed','customDomainAllowed','hideBrandBadge'].includes(key)) { if (typeof value !== 'boolean') fail(400,'布尔值无效'); } else number(value); }
    }
    const id=req.params.id;req.auditBefore=JSON.parse((await rowBy(db,'users',id)).quota_overrides_json || 'null');await update(db,'users',id,{quota_overrides_json:JSON.stringify(overrides)});invalidateQuotaCache(id);req.auditAfter=overrides;return {ok:true,user:await userDetail(db,id,req)};
  },resource);
  route('delete','/users/:id','user:ban_permanent','user:delete',async (req,db) => {
    const id=req.params.id;req.auditBefore=select(await rowBy(db,'users',id),['status']);
    await (await getDb()).transaction(async session => {
      await session.run("UPDATE users SET deleted_at=?,status='deleted',token_version=token_version+1 WHERE id=?",[Date.now(),id]);
      return session.query("UPDATE projects SET status='deleted',deleted_at=?,updated_at=? WHERE owner_id=? AND deleted_at IS NULL RETURNING id,slug",[Date.now(),Date.now(),id]);
    }).then(rows => rows.forEach(invalidateAdminProject));invalidateQuotaCache(id);req.auditAfter={status:'deleted'};return {ok:true};
  },resource);

  const projectSelect=`SELECT p.id,p.name,p.slug,p.owner_id,p.status,p.suspend_reason,p.risk_level,p.current_version,p.total_views,p.passcode_enabled,p.watermark_enabled,p.hide_brand_badge,p.custom_domain,p.created_at,p.updated_at,p.last_visit_at,p.deleted_at,u.nickname owner_name,
    (SELECT COUNT(*) FROM project_versions WHERE project_id=p.id AND is_purged=FALSE) version_count,p.total_storage_bytes,
    (SELECT COUNT(*) FROM review_pins WHERE project_id=p.id AND deleted_at IS NULL) pin_count FROM projects p LEFT JOIN users u ON u.id=p.owner_id`;
  const projectItem=(row:Row) => ({...camel(row),versionCount:Number(row.version_count),totalStorageBytes:Number(row.total_storage_bytes),pinCount:Number(row.pin_count)});
  async function versions(db:DbSession,id:string) {return (await db.query('SELECT id,project_id,version_num,original_filename,entry_file,file_count,size_bytes,archive_sha256,is_purged,scan_status,scan_detail,changelog,created_at FROM project_versions WHERE project_id=? ORDER BY version_num DESC',[id])).map(camel);}
  async function projectDetail(db:DbSession,id:string) {
    const project = await db.get(`${projectSelect} WHERE p.id=?`,[id]) ?? fail(404,'项目不存在');
    const counts = await db.get(`SELECT COUNT(*) total, COUNT(CASE WHEN status='open' THEN 1 END) opened,
      COUNT(CASE WHEN status='resolved' THEN 1 END) resolved, COUNT(CASE WHEN is_hidden=TRUE THEN 1 END) hidden
      FROM review_pins WHERE project_id=? AND deleted_at IS NULL`, [id]);
    const visits = await db.query(`SELECT CAST(visited_at/86400000 AS BIGINT) bucket,COUNT(*) views FROM visit_logs
      WHERE project_id=? AND visited_at>=? GROUP BY 1 ORDER BY 1`,[id,Date.now()-30*day]);
    return {...projectItem(project),versions:await versions(db,id),visitSeries:visits.map(row => ({date:dateLabel(row.bucket),views:Number(row.views)})),
      pinsSummary:{total:Number(counts?.total),open:Number(counts?.opened),resolved:Number(counts?.resolved),hidden:Number(counts?.hidden)}};
  }
  route('get','/projects','project:read','project:read',async (req,db) => {const page=await paginate(req,db,projectSelect,{ownerId:'owner_id',status:'status',minRisk:'risk_level'},['id','slug','name','owner_name'],'updated_at DESC');return {...page,items:page.items.map(projectItem)};});
  route('get','/projects/:id','project:read','project:read',(req,db) => projectDetail(db,req.params.id));
  route('patch','/projects/:id','project:force_public','project:update',async (req,db) => {
    const fields=schemaFields(req.body,['name','slug','hideBrandBadge','watermarkEnabled','passcodeEnabled','customDomain','riskLevel']);
    if ('slug' in fields && (!/^[a-z0-9-]{1,64}$/.test(fields.slug) || (await configs.getConfigValue<string[]>('preview.slug_reserved_words')).includes(fields.slug))) fail(400,'短链无效');
    if ('name' in fields) text(fields.name,128);if ('risk_level' in fields) number(fields.risk_level,100);
    for (const key of ['hide_brand_badge','watermark_enabled','passcode_enabled']) if (key in fields && typeof fields[key] !== 'boolean') fail(400,'布尔值无效');
    req.auditBefore=select(await rowBy(db,'projects',req.params.id),Object.keys(fields));await update(db,'projects',req.params.id,{...fields,updated_at:Date.now()});req.auditAfter=fields;return projectDetail(db,req.params.id);
  });
  for (const verb of ['suspend','restore','delete'] as const) route('post',`/projects/:id/${verb}`,`project:${verb}`,`project:${verb}`,async (req,db) => {
    const project=await rowBy(db,'projects',req.params.id);req.auditBefore=select(project,['status','suspend_reason','deleted_at']);
    if (verb==='restore' && project.status==='takedown_451') need(req,'content:takedown_451');
    const status={suspend:'suspended',restore:'active',delete:'deleted'}[verb];
    await update(db,'projects',project.id,{status,suspend_reason:verb==='restore' ? null : text(reason(req)),deleted_at:verb==='delete' ? Date.now() : null,updated_at:Date.now()});req.auditAfter={status};return {ok:true};
  },verb==='delete' ? resource : undefined);
  route('post','/projects/:id/transfer','project:restore','project:transfer',async (req,db) => {
    const owner=await rowBy(db,'users',text(req.body.newOwnerId,64));if (owner.status!=='active') fail(400,'目标用户不可用');
    const project = await rowBy(db,'projects',req.params.id);
    req.auditBefore=select(project,['owner_id']);
    await update(db,'projects',project.id,{owner_id:owner.id,updated_at:Date.now(),source_pull_key_hash:null,
      source_pull_key_prefix:null,source_pull_key_created_at:null,source_pull_key_last_used_at:null});
    resetShareKeyUsage(project.id);
    req.auditAfter={ownerId:owner.id};return {ok:true};
  });
  async function removeDir(projectId:string,storageDir?:string) {
    if (!/^[\w-]+$/.test(projectId) || ['objects','_staging','.ingest','derivatives','backups'].includes(projectId.toLowerCase())) fail(400,'存储标识无效');
    const root=path.resolve(CONFIG.STORAGE_DIR,projectId);
    const target=storageDir===undefined ? root : path.resolve(storageDir);
    if (storageDir!==undefined && !target.startsWith(root+path.sep)) fail(409,'存储路径异常');
    for (let current=target;;current=path.dirname(current)) {
      const stat=await fs.lstat(current).catch(error => {if (error.code==='ENOENT') return null;throw error;});
      if (stat && !stat.isDirectory()) fail(409,'存储路径异常');
      if (current===CONFIG.STORAGE_DIR) break;
    }
    await fs.rm(target,{recursive:true,force:true});
  }
  operations.set('project:purge',async (id,payload) => (await getDb()).transaction(async session => {
    const project=await rowBy(session,'projects',id);if (project.slug!==payload.confirmSlug || project.status!=='deleted') fail(409,'请先移入回收站并确认项目短链');
    for (const table of ['version_files','project_wiki_pages','project_versions','review_pins','prd_documents','visit_logs','content_reports','content_appeals']) await session.run(`DELETE FROM ${table} WHERE project_id=?`,[id]);
    await session.run('DELETE FROM projects WHERE id=?',[id]);await removeDir(id);return project;
  }).then(project => {invalidateAdminProject(project);return {ok:true};}));
  route('post','/projects/:id/purge','project:purge','project:purge',async (req,db) => {
    const project=await rowBy(db,'projects',req.params.id);if (project.slug!==req.body.confirmSlug || project.status!=='deleted') fail(409,'请先移入回收站并确认项目短链');
    req.auditBefore=select(project,['id','slug','status']);return dual(req,db,'project:purge',project.id,{confirmSlug:project.slug});
  },resource);
  route('get','/projects/:id/versions','version:read','version:read',async (req,db) => ({items:await versions(db,req.params.id)}));
  route('post','/versions/:versionId/purge','version:purge','version:purge',async req => (await getDb()).transaction(async session => {
    const version=await rowBy(session,'project_versions',req.params.versionId);
    const project=await session.get(`SELECT * FROM projects WHERE id=?${(await getDb()).engine==='postgres'?' FOR UPDATE':''}`,[version.project_id]) ?? fail(404,'项目不存在');
    if (version.version_num===project.current_version) fail(409,'当前版本不可清除');
    req.auditBefore=select(version,['id','size_bytes','is_purged']);await update(session,'project_versions',version.id,{is_purged:true});
    await deleteVersionFiles(session,project.id,version.version_num);
    await session.run('DELETE FROM project_wiki_pages WHERE project_id=? AND version_num=?',[project.id,version.version_num]);
    await session.run('UPDATE projects SET total_storage_bytes=?,updated_at=? WHERE id=?',[await computeProjectPhysicalBytes(session,project.id),Date.now(),project.id]);
    await removeDir(project.id,text(version.storage_dir,4096));req.auditAfter={isPurged:true};return project;
  }).then(project => {invalidateAdminProject(project);return {ok:true};}),resource);
  route('post','/projects/:id/safe-preview','project:read','project:safe_preview',async (req,db) => {
    const project=await rowBy(db,'projects',req.params.id), ticket=signTicket('safe-preview',{projectId:project.id,adminId:actor(req)});
    const safeOrigin = httpOrigin(isIsolatedPreviewOrigin() ? CONFIG.APP_ORIGIN : CONFIG.PREVIEW_ORIGIN);
    return {ticket,expiresAt:Date.now()+300000,previewUrl:`${safeOrigin}/p/${encodeURIComponent(project.slug)}/?__admin_preview_ticket=${ticket}`,sandboxPolicy:await configs.getConfigValue('preview.sandbox_policy'),isolatedOrigin:Boolean(safeOrigin && (!CONFIG.ADMIN_ORIGIN || safeOrigin !== httpOrigin(CONFIG.ADMIN_ORIGIN)))};
  });

  const reportSelect='SELECT r.*,p.name project_name,p.slug project_slug,a.username assignee_username FROM content_reports r LEFT JOIN projects p ON p.id=r.project_id LEFT JOIN admin_users a ON a.id=r.assignee_admin_id';
  function reportItem(row:Row) {
    const result=camel(row);
    try {
      const detail=JSON.parse(row.detail);
      if (detail && typeof detail.detail==='string') result.detail=detail.detail;
      if (detail && typeof detail.contact==='string') result.reporterContact=detail.contact;
    } catch { }
    return result;
  }
  route('get','/reports','report:read','report:read',async (req,db) => {const page=await paginate(req,db,reportSelect,{status:'status',targetType:'target_type',minRisk:'risk_score'},['detail','reason_code','project_name','id'],'risk_score DESC,created_at DESC');return {...page,items:page.items.map(reportItem)};});
  route('get','/reports/:id','report:read','report:read',async (req,db) => {
    const report=await db.get(`${reportSelect} WHERE r.id=?`,[req.params.id]) ?? fail(404,'举报不存在');
    const project=report.project_id && await db.get(`${projectSelect} WHERE p.id=?`,[report.project_id]);
    const pin=report.target_type==='pin' && await db.get('SELECT id,content,author_name,author_ip_masked,is_hidden,moderation_status,risk_score,created_at FROM review_pins WHERE id=?',[report.target_id]);
    return {...reportItem(report),project:project ? projectItem(project) : null,pin:pin ? camel(pin) : null};
  });
  route('post','/reports/:id/assign','report:resolve','report:assign',async (req,db) => {
    const assignee=await rowBy(db,'admin_users',req.body.assigneeId);if (assignee.status!=='active'||!hasPermission(assignee.role,'report:resolve')) fail(400,'处理人无效');
    req.auditBefore=select(await rowBy(db,'content_reports',req.params.id),['assignee_admin_id','status']);
    const assigned=await db.get("UPDATE content_reports SET assignee_admin_id=?,status='processing' WHERE id=? AND status IN ('open','processing') RETURNING *",[assignee.id,req.params.id]);
    const report=camel(assigned ?? fail(409,'工单已处理'));req.auditAfter=report;return {ok:true,report};
  });
  async function hashBlacklist(db:DbSession,projectId:string,req:Req,latestOnly=false) {
    need(req,'risk:blacklist_edit');
    const archives=await db.query(`SELECT archive_sha256 FROM project_versions WHERE project_id=? ${latestOnly ? 'ORDER BY version_num DESC LIMIT 1' : 'AND archive_sha256 IS NOT NULL'}`,[projectId]);
    for (const archive of archives) if (/^[a-f0-9]{64}$/i.test(archive.archive_sha256)) await db.run("INSERT INTO risk_blacklists(id,kind,value,severity,note,created_by,created_at) VALUES(?,'hash',?,'high',?,?,?) ON CONFLICT(kind,value) DO NOTHING",[uuid(),archive.archive_sha256.toLowerCase(),reason(req),actor(req),Date.now()]);
  }
  async function moderatePin(db:DbSession,id:string,deleted:boolean,hidden:boolean) {
    const row=await rowBy(db,'review_pins',id);if (!deleted && row.deleted_at) fail(409,'批注已删除');
    await update(db,'review_pins',id,{is_hidden:hidden,moderation_status:deleted ? 'deleted' : hidden ? 'hidden' : 'visible',deleted_at:deleted ? Date.now() : null});
    await db.run('DELETE FROM project_wiki_pages WHERE project_id=?',[row.project_id]);
    return row.project_id as string;
  }
  route('post','/reports/:id/resolve','report:resolve','report:resolve',async req => (await getDb()).transaction(async session => {
    const report=await rowBy(session,'content_reports',req.params.id), decision=choice(req.body.decision,['resolve','reject','suspend_project','hide_pin','delete_pin','takedown_451','dismiss']);
    if (!['open','processing'].includes(report.status)) fail(409,'工单已处理');
    const resolution=text(req.body.resolution),projectId=report.project_id || (report.target_type==='project' && report.target_id);
    const updated=await session.get("UPDATE content_reports SET status=?,resolved_at=?,resolution=? WHERE id=? AND status IN ('open','processing') RETURNING *",[['reject','dismiss'].includes(decision)?'rejected':'resolved',Date.now(),resolution,report.id]) ?? fail(409,'工单已处理');
    if (decision==='suspend_project' || decision==='takedown_451') {
      need(req,decision==='suspend_project'?'project:suspend':'content:takedown_451');
      if (decision==='takedown_451' && !req.stepUpVerified) fail(403,'ADMIN_STEPUP_REQUIRED');
      const suspendReason=decision==='takedown_451' ? `${text(req.body.clauseCode,128)}：${text(req.body.publicMessage,1000)}` : resolution;
      await update(session,'projects',projectId,{status:decision==='suspend_project'?'suspended':'takedown_451',suspend_reason:suspendReason,updated_at:Date.now()});
    }
    let pinProjectId: string | undefined;
    if (decision==='hide_pin' || decision==='delete_pin') {need(req,decision==='hide_pin'?'pin:moderate':'pin:delete');if (report.target_type!=='pin') fail(400,'举报目标不是批注');pinProjectId=await moderatePin(session,report.target_id,decision==='delete_pin',true);}
    if (req.body.addHashToBlacklist) await hashBlacklist(session,projectId,req,decision==='takedown_451');
    req.auditBefore=select(report,['status','resolution']);req.auditAfter={decision,resolution};return {pinProjectId,report:camel(updated)};
  }).then(({pinProjectId,report}) => {if (pinProjectId) invalidateProject(pinProjectId);return {ok:true,report};}),undefined,[(req:Req,res,next) => {
    if (req.body.decision!=='takedown_451') return next();
    return auth.requireAdminPermission('content:takedown_451')(req,res,err => err ? next(err) : auth.requireAdminStepUp('content:takedown_451',req => req.params.id)(req,res,next));
  }]);
  route('post','/projects/:id/takedown','content:takedown_451','content:takedown_451',async req => (await getDb()).transaction(async session => {
    const project=await rowBy(session,'projects',req.params.id),clauseCode=text(req.body.clauseCode,128), publicMessage=text(req.body.publicMessage,1000);
    req.auditBefore=select(project,['status','suspend_reason']);await update(session,'projects',project.id,{status:'takedown_451',suspend_reason:publicMessage,updated_at:Date.now()});if (req.body.addHashBlacklist) await hashBlacklist(session,project.id,req);
    req.auditAfter={status:'takedown_451',clauseCode,publicMessage};return {ok:true};
  }),resource);
  const appealSelect='SELECT a.*,p.name project_name,p.slug project_slug FROM content_appeals a LEFT JOIN projects p ON p.id=a.project_id';
  const appealItem=(row:Row) => ({...camel(select(row,['id','project_id','project_name','project_slug','reason','status','decision_note','decided_by','decided_at','created_at'])),userId:row.appellant_user_id,evidence:row.evidence_json});
  route('get','/appeals','report:read','appeal:read',async (req,db) => {const page=await paginate(req,db,appealSelect,{status:'status'},['reason','project_name','id']);return {...page,items:page.items.map(appealItem)};});
  route('post','/appeals/:id/decide','appeal:decide','appeal:decide',async req => (await getDb()).transaction(async session => {
    const decision=choice(req.body.decision,['approve','reject']);
    const subject=await rowBy(session,'content_appeals',req.params.id);
    const project=await session.get(`SELECT status,deleted_at FROM projects WHERE id=?${(await getDb()).engine==='postgres'?' FOR UPDATE':''}`,[subject.project_id]);
    if (!project || project.deleted_at!=null || project.status==='deleted') fail(409,'申诉项目已删除');
    if (decision==='approve' && project.status==='takedown_451') need(req,'content:takedown_451');
    const appeal=await session.get("UPDATE content_appeals SET status=?,decision_note=?,decided_by=?,decided_at=? WHERE id=? AND status='open' RETURNING *",[decision==='approve'?'approved':'rejected',text(req.body.note),actor(req),Date.now(),req.params.id]);
    if (!appeal) fail(409,'申诉不存在或已处理');if (decision==='approve') await update(session,'projects',appeal.project_id,{status:'active',suspend_reason:null,updated_at:Date.now()});req.auditBefore={status:'open'};req.auditAfter={decision};return {ok:true,appeal:appealItem(appeal)};
  }),resource);
  for (const verb of ['hide','delete'] as const) route('post',`/pins/:pinId/${verb}`,verb==='hide'?'pin:moderate':'pin:delete',`pin:${verb}`,async (req,db) => {
    if (verb==='hide' && typeof req.body.hidden!=='boolean') fail(400,'隐藏状态无效');req.auditBefore=select(await rowBy(db,'review_pins',req.params.pinId),['is_hidden','deleted_at','moderation_status']);
    invalidateProject(await moderatePin(db,req.params.pinId,verb==='delete',verb==='delete'||req.body.hidden));req.auditAfter={hidden:req.body.hidden,deleted:verb==='delete'};return {ok:true};
  });

  const source=(value:string) => value==='floor'?'safety_floor':value;
  const effect=(value:string) => value==='sync_infra'?'linked':value;
  function configItem(item:configs.ConfigMeta) {
    const typeMap:Row={email:'string',cron:'string',string_array:'array',cidr_list:'cidr'};
    return {configKey:item.key,domain:item.domain,domainLabel:CONFIG_DOMAINS.find(domain => domain.id===item.domain)?.label,label:item.label,description:item.description,valueType:typeMap[item.type] || item.type,
      value:item.value,defaultValue:item.defaultValue,envName:item.envKey,isSecret:item.isSecret,maskedValue:item.isSecret ? item.value : null,source:source(item.source),effect:effect(item.applyMode),pendingApply:item.pendingApply,
      locked:item.source==='floor',lockedReason:item.source==='floor' ? item.safetyFloor?.reason : null,options:item.options,validation:{min:item.min,max:item.max,pattern:item.pattern}};
  }
  const revision=(item:configs.Revision) => ({id:item.id,version:item.version,status:item.status,actorAdminId:item.actorAdminId,reason:item.reason,createdAt:item.createdAt,publishedAt:item.publishedAt,changedKeys:item.diff.map(diff => diff.key),diffCount:item.diff.length});
  const draft=(item:configs.Revision|null) => item && ({...revision(item),fingerprint:item.fingerprint,changes:Object.fromEntries(item.diff.map(entry => [entry.key,entry.newValue]))});
  const pendingKeys=async () => (await configs.listConfigsWithMeta()).filter(item => item.pendingApply).map(item => item.key);
  async function published(id:string,adminId:string,expectedFingerprint:string) {
    const item=await configs.publishRevision(id,adminId,expectedFingerprint);return {ok:true,status:item.status,version:item.version,pendingApplyKeys:await pendingKeys()};
  }
  const requiresSecretPublish = (entry:{isSecret?:boolean;key:string}) => entry.isSecret || entry.key==='ai.local_engine.base_url';
  operations.set('config:publish_secret',async (id,payload,adminId,db) => {
    if (payload.kind==='ai_model') return applyModelChange(db,id,payload,adminId);
    return published(id,adminId,payload.fingerprint);
  });
  route('get','/configs','config:read','config:read',async req => {
    const all=await configs.listConfigsWithMeta();return {items:all.filter(item => !req.query.domain || item.domain===req.query.domain).map(configItem),domains:CONFIG_DOMAINS.map(domain => ({...domain,count:all.filter(item => item.domain===domain.id).length})),pendingApplyKeys:all.filter(item => item.pendingApply).map(item => item.key),activeDraft:draft(await configs.getActiveDraft()),currentVersion:await configs.getConfigVersion()};
  });
  route('get','/configs/draft','config:read','config:read',async () => ({draft:draft(await configs.getActiveDraft())}));
  route('post','/configs/draft','config:edit_draft','config:edit_draft',async req => {
    req.auditBefore=draft(await configs.getActiveDraft());
    const item=draft(await configs.saveDraft(req.body.changes ?? {},actor(req),text(req.body.reason ?? '编辑配置草稿'),req.body.removeKeys,req.body.expectedFingerprint));
    req.auditAfter=item;return {draft:item};
  });
  route('delete','/configs/draft','config:edit_draft','config:discard_draft',async req => {
    req.auditBefore=draft(await configs.discardDraft(actor(req),req.admin!.role==='super_admin'));return {ok:true};
  });
  route('get','/configs/revisions','config:read','config:read',async () => ({items:(await configs.listRevisions()).map(revision)}));
  route('get','/configs/revisions/:id/diff','config:read','config:read',async req => {
    const {revision:item,guardErrors}=await configs.getRevisionDiff(req.params.id);
    const diff=item.diff;
    return {revision:revision(item),fingerprint:item.fingerprint,entries:diff.map(entry => ({configKey:entry.key,domain:entry.domain,label:entry.label,oldValue:entry.oldValue,newValue:entry.newValue,oldSource:source(entry.oldSource),isSecret:entry.isSecret,effect:effect(entry.applyMode),requiresDualApproval:!!requiresSecretPublish(entry),impactWarning:entry.impacts.join('；'),guardPassed:entry.key!=='ai.llm_base_url'||!guardErrors.length})),warnings:[...new Set(diff.flatMap(entry => entry.impacts))],guardErrors,requiresDualApproval:diff.some(requiresSecretPublish),nginxChecklist:diff.filter(entry => entry.applyMode==='sync_infra').map(entry => `同步 ${entry.key} 并验证 Nginx 配置`)};
  });
  route('post','/configs/revisions/:id/publish','config:publish','config:publish',async (req,db) => {
    const id=req.params.id,{revision:item,guardErrors}=await configs.getRevisionDiff(id,req.body.expectedFingerprint);
    req.auditBefore={version:await configs.getConfigVersion()};
    if (guardErrors.length) fail(400,guardErrors[0]);
    if (item.status!=='draft') fail(400,'需要可发布的草稿');
    if (item.diff.some(requiresSecretPublish)) return dual(req,db,'config:publish_secret',id,{fingerprint:item.fingerprint});
    return req.auditAfter=await published(id,actor(req),item.fingerprint);
  },resource);
  operations.set('secret:rotate',async (id,payload,adminId) => {
    if (await configs.getConfigVersion()!==payload.baseline) fail(409,'回滚基线已变更');const result=await configs.rollbackToVersion(Number(id),adminId,payload.reason);return {ok:true,version:result.version,pendingApplyKeys:await pendingKeys()};
  });
  route('post','/configs/rollback/:version','config:rollback','config:rollback',async (req,db) => {
    const version=Number(req.params.version),baseline=await configs.getConfigVersion();req.auditBefore={version:baseline};
    const changes=await db.query("SELECT diff_json FROM system_config_revisions WHERE version>? AND status<>'draft'",[version]);
    if (changes.some(row => (JSON.parse(row.diff_json) as configs.ConfigDiff[]).some(requiresSecretPublish))) return dual(req,db,'secret:rotate',req.params.version,{baseline,reason:text(reason(req))});
    const item=await configs.rollbackToVersion(version,actor(req),text(reason(req)));return req.auditAfter={ok:true,version:item.version,pendingApplyKeys:await pendingKeys()};
  },resource);
  route('post','/configs/import-env','config:edit_draft','config:import_env',async req => {const item=await configs.importEnvIntoDraft(actor(req));const importedKeys=item?.diff.map(entry => entry.key) ?? [];req.auditAfter={changedKeys:importedKeys};return {draft:draft(item),importedKeys};});
  route('get','/configs/consistency','config:read','config:read',async () => {
    const report=await configs.getConsistencyReport(),items=[...report.drifts.map((entry,index) => ({id:`drift-${index}`,key:entry.key,severity:'warn',category:entry.layers.includes('floor')?'safety_floor':entry.layers.includes('nginx')?'limit':'env_drift',title:entry.key,detail:entry.message})),...report.startupWarnings.map((warning,index) => ({id:`startup-${index}`,key:'startup',severity:'error',category:'origin',title:'启动检查',detail:warning}))];
    return {checkedAt:nowIso(),passed:!report.startupWarnings.length,errorCount:report.startupWarnings.length,warnCount:report.drifts.length,items};
  });
  route('post','/configs/quick-apply','config:publish','config:quick_apply',async (req,db) => {
    req.auditReason = '快捷生效配置';
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) fail(400,'需要配置变更对象');
    const {changes = {},resetKeys = [],reason:inputReason} = req.body;
    const definitions = configs.quickApplyDefinitions(changes,resetKeys);
    const hasSecret = definitions.some(requiresSecretPublish);
    if (hasSecret) need(req,'config:publish_secret');
    if (inputReason !== undefined && typeof inputReason !== 'string') fail(400,'配置变更原因必须为字符串');
    const suppliedReason = inputReason?.trim() ? text(inputReason) : undefined;
    if (suppliedReason && definitions.some(item => item.isSecret && typeof changes[item.key] === 'string' && changes[item.key] && suppliedReason.includes(changes[item.key]))) {
      fail(400,'配置变更原因不能包含密钥');
    }
    const needsApproval = hasSecret && await hasOtherApprover(req,db,'config:publish_secret');
    if (hasSecret && !needsApproval) req.bypass = true;
    const adminId = actor(req);
    const result = needsApproval
      ? await configs.requestQuickApplyApproval(changes,adminId,suppliedReason,resetKeys,async (session,item) => {
        req.auditReason = item.reason;
        const approval = await dual(req,session,'config:publish_secret',item.id,{fingerprint:item.fingerprint},true);
        return approval.approvalId;
      })
      : await configs.quickApplyConfig(changes,adminId,suppliedReason,resetKeys);
    const changedKeys = result.revision?.diff.map(entry => entry.key) ?? [];
    const approvalId = 'approvalId' in result ? result.approvalId : undefined;
    req.auditReason = result.revision?.reason ?? suppliedReason ?? '快捷生效配置（无改动）';
    req.auditAfter = {changedKeys,version:result.version,resetKeys,resets:resetKeys,approvalId};
    return {ok:true,changed:result.changed,version:result.version,status:approvalId ? 'pending_approval' : 'published',
      approvalId,changedKeys,pendingApplyKeys:await pendingKeys()};
  });
  route('get','/configs/:key','config:read','config:read',async req => configItem((await configs.listConfigsWithMeta()).find(item => item.key===req.params.key) ?? fail(404,'配置项不存在')));

  route('post','/ai/test-connection','config:edit_draft','ai:test_connection',req=>testModelConnection(req));
  function modelNumber(body:Row,key:string,min:number,max:number) {
    const value = body[key];
    if (value == null) return null;
    if (typeof value !== 'number' || !Number.isFinite(value) || value<min || value>max || (key!=='temperature' && !Number.isInteger(value))) fail(400,`${key} 参数无效`);
    return value;
  }
  route('get','/ai/models','config:read','ai:models_read',async (_req,db) => {
    const bindings = await db.query('SELECT scene_key,mode,primary_model_id,fallback_model_id FROM ai_scene_bindings ORDER BY scene_key');
    const rows = await db.query('SELECT * FROM ai_models ORDER BY is_default DESC,enabled DESC,created_at,id');
    return {items:rows.map(row=>models.modelItem(row,bindings.filter(binding=>binding.primary_model_id===row.id || binding.fallback_model_id===row.id || (row.is_default && binding.mode==='default')).map(binding=>binding.scene_key)))};
  });
  function modelAudit(row:Row,keyChanged=false) {
    return {...camel(select(row,['id','name','provider','base_url','model_id','is_local','enabled','is_default'])),keyChanged};
  }
  async function deletionBindings(session:DbSession,id:string,force:boolean) {
    const boundScenes = await models.boundScenes(session,id);
    if (boundScenes.length && !force) throw Object.assign(new Error('该模型仍被服务场景引用，请先切换或确认强制解除'),{status:409,boundScenes});
    return boundScenes;
  }
  async function applyModelChange(session:DbSession,id:string,payload:Row,adminId:string) {
    const old = await session.get('SELECT * FROM ai_models WHERE id=?',[id]);
    if ((old?.updated_at ?? null)!==payload.expectedUpdatedAt) fail(409,'模型已变更，请重新提交');
    const before = old && modelAudit(old);
    const now = Math.max(Date.now(),(old?.updated_at ?? 0)+1);
    if (payload.operation==='delete') {
      const clearedScenes = await deletionBindings(session,id,payload.force);
      await session.run(`UPDATE ai_scene_bindings SET mode=CASE WHEN primary_model_id=? THEN 'default' ELSE mode END,
        primary_model_id=NULLIF(primary_model_id,?),fallback_model_id=NULLIF(fallback_model_id,?),updated_by=?,updated_at=?
        WHERE primary_model_id=? OR fallback_model_id=? OR (mode='default' AND ?=TRUE)`,[id,id,id,adminId,now,id,id,old!.is_default]);
      await session.run('DELETE FROM ai_models WHERE id=?',[id]);
      const item={ok:true,clearedScenes};
      return {item,before,after:{...item,id,keyChanged:!!old!.api_key_enc}};
    }
    const fields = {...payload.fields,updated_at:now};
    const firstEnabled = fields.enabled && !old?.enabled && !await session.get('SELECT 1 FROM ai_models WHERE enabled=TRUE LIMIT 1');
    fields.is_default = fields.enabled && (payload.isDefault ?? (old?.is_default || firstEnabled));
    if (fields.is_default) await session.run('UPDATE ai_models SET is_default=FALSE,updated_at=CASE WHEN updated_at>=? THEN updated_at+1 ELSE ? END WHERE is_default=TRUE AND id<>?',[now,now,id]);
    if (payload.apiKeyEnc) {
      models.readModelKey({id,api_key_enc:payload.apiKeyEnc});
      fields.api_key_enc=payload.apiKeyEnc;
    } else if (payload.clearApiKey) fields.api_key_enc=null;
    if (old && (payload.apiKeyEnc || payload.clearApiKey || fields.base_url!==old.base_url || fields.model_id!==old.model_id || fields.is_local!==old.is_local)) {
      Object.assign(fields,{last_test_status:null,last_test_error:null,last_test_at:null,last_test_latency_ms:null});
    }
    if (old) await update(session,'ai_models',id,fields);
    else await insert(session,'ai_models',{id,...fields,created_by:payload.createdBy,created_at:now});
    const row = await rowBy(session,'ai_models',id);
    return {item:models.modelItem(row,await models.boundScenes(session,id)),before,after:modelAudit(row,!!payload.apiKeyEnc || !!payload.clearApiKey)};
  }
  async function changeModel(req:Req,operation:'create'|'update'|'delete') {
    const body = req.body ?? {};
    const id = req.auditResourceId = operation==='create' ? uuid() : req.params.id;
    const result = await models.modelMutation(async session => {
      const old = operation==='create' ? null : await rowBy(session,'ai_models',id);
      req.auditBefore = old && modelAudit(old);
      const payload:Row = {kind:'ai_model',operation,expectedUpdatedAt:old?.updated_at ?? null,createdBy:actor(req)};
      let sensitive:boolean;
      if (operation==='delete') {
        sensitive=!!old!.api_key_enc;
        if (sensitive) need(req,'config:publish_secret');
        payload.force=req.query.force==='true' || body.force===true;
        await deletionBindings(session,id,payload.force);
      } else {
      for (const key of ['enabled','isLocal','isDefault','clearApiKey']) if (body[key]!==undefined && typeof body[key]!=='boolean') fail(400,`${key} 参数无效`);
      const enabled = body.enabled ?? old?.enabled ?? true;
      const local = body.isLocal ?? old?.is_local ?? false;
      const url = probeUrl(body.baseUrl===undefined ? old?.base_url : body.baseUrl);
      const baseUrl=url.href.replace(/\/+$/,'');
      sensitive=body.apiKey!==undefined || body.clearApiKey===true || local!==(old?.is_local ?? false) || (!!old?.api_key_enc && old.base_url!==baseUrl);
      if (sensitive) need(req,'config:publish_secret');
      if (!local && url.protocol!=='https:') fail(400,'云端模型必须使用 HTTPS');
      const key = body.apiKey===undefined ? '' : modelKey(body.apiKey);
      if (key.startsWith('****') || (key && body.clearApiKey)) fail(400,'请填写真实密钥或清除旧密钥');
      if (local && (key || (old?.api_key_enc && !old.is_local && !body.clearApiKey))) fail(400,'本地引擎不使用云端密钥，请先清除密钥');
      if (old?.api_key_enc && configs.safeOrigin(old.base_url)!==url.origin && !key && !body.clearApiKey) {
        fail(400,'修改模型服务地址来源时请重新填写对应 API Key 或勾选清除旧密钥，防止旧密钥发送至新服务商');
      }
      const fields:Row = {name:text(body.name===undefined ? old?.name : body.name,80),model_id:text(body.modelId===undefined ? old?.model_id : body.modelId,128),
        provider:choice(body.provider===undefined ? old?.provider : body.provider,['deepseek','qwen','openai','zhipu','moonshot','ollama','custom']),
        base_url:baseUrl,enabled,is_local:local};
      for (const [field,min,max] of [['temperature',0,2],['maxTokens',128,16384],['timeoutMs',3000,180000]] as const) {
        if (body[field]!==undefined) fields[snake(field)] = modelNumber(body,field,min,max);
      }
      if (body.note!==undefined) fields.note = body.note===null || body.note==='' ? null : text(body.note);
      Object.assign(payload,{fields,isDefault:body.isDefault,clearApiKey:body.clearApiKey});
      if (key) {
        if (Object.values(fields).some(value=>typeof value==='string' && value.includes(key))) fail(400,'模型信息不能包含密钥');
        payload.apiKeyEnc=models.encryptModelKey(id,key);
      }
      }
      if (sensitive && await hasOtherApprover(req,session,'config:publish_secret')) return dual(req,session,'config:publish_secret',id,payload,true);
      req.bypass=sensitive;
      const applied=await applyModelChange(session,id,payload,actor(req));
      req.auditAfter=applied.after;
      return applied.item;
    });
    if (!('approvalId' in result)) resetAiCircuits(id);
    return result;
  }
  route('post','/ai/models','config:publish','ai:model_create',req=>changeModel(req,'create'));
  route('patch','/ai/models/:id','config:publish','ai:model_update',req=>changeModel(req,'update'));
  route('delete','/ai/models/:id','config:publish','ai:model_delete',req=>changeModel(req,'delete'));
  route('post','/ai/models/:id/test','config:edit_draft','ai:model_test',async (req,db)=>{
    const row = await rowBy(db,'ai_models',req.params.id);
    const result = await testModelConnection(req,row);
    const tested = await db.get(`UPDATE ai_models SET last_test_status=?,last_test_latency_ms=?,last_test_error=?,last_test_at=?
      WHERE id=? AND updated_at=? RETURNING id`,[result.ok?'ok':'error',result.latencyMs,'error' in result ? result.error : null,Date.now(),row.id,row.updated_at]);
    if (!tested) fail(409,'模型已变更，请重新探测');
    return result;
  });
  route('get','/ai/scenes','config:read','ai:scenes_read',async (_req,db)=>{
    const rows = await db.query('SELECT * FROM ai_scene_bindings');
    return {items:await Promise.all(AI_SCENE_KEYS.map(key=>models.sceneItem(rows.find(row=>row.scene_key===key)!)))};
  });
  route('put','/ai/scenes/:sceneKey','config:publish','ai:scene_update',async req=>{
    const sceneKey = req.params.sceneKey;
    if (!AI_SCENE_KEYS.some(key=>key===sceneKey)) fail(400,'场景无效');
    const body = req.body ?? {};
    const mode = choice(body.mode,['default','model','local_rules']);
    const row = await models.modelMutation(async session=>{
      const primary = mode==='model' ? text(body.primaryModelId,128) : null;
      const fallback = mode!=='local_rules' && body.fallbackModelId!=null && body.fallbackModelId!=='' ? text(body.fallbackModelId,128) : null;
      req.auditBefore=camel(select(await rowBy(session,'ai_scene_bindings',sceneKey,'scene_key'),['scene_key','mode','primary_model_id','fallback_model_id','temperature','max_tokens']));
      if (primary && primary===fallback) fail(400,'主备模型不能相同');
      for (const id of [primary,fallback]) if (id && !await session.get('SELECT id FROM ai_models WHERE id=? AND enabled=TRUE',[id])) fail(400,'模型不存在或已停用');
      return update(session,'ai_scene_bindings',sceneKey,{mode,primary_model_id:primary,fallback_model_id:fallback,
        temperature:modelNumber(body,'temperature',0,2),max_tokens:modelNumber(body,'maxTokens',128,16384),updated_by:actor(req),updated_at:Date.now()},'scene_key');
    });
    req.auditAfter=camel(select(row,['scene_key','mode','primary_model_id','fallback_model_id','temperature','max_tokens']));
    return models.sceneItem(row);
  });

  function rangeStart(range:string) {
    const days:Record<string,number>={'24h':1,'7d':7,'30d':30,'90d':90};
    const now=new Date();if (range==='month') return new Date(now.getFullYear(),now.getMonth(),1).getTime();
    if (!Object.hasOwn(days,range)) fail(400,'时间范围无效');return Date.now()-day*days[range];
  }
  const today=() => new Date().setHours(0,0,0,0);
  const daySql='CAST(created_at/86400000 AS BIGINT)';
  const dateLabel=(bucket:number) => new Date(Number(bucket)*day).toISOString().slice(0,10);
  const aiAgg=`COUNT(*) requests,COALESCE(SUM(prompt_tokens),0) prompt,COALESCE(SUM(completion_tokens),0) completion,COALESCE(SUM(cost_micro_cny),0) cost,
    COUNT(CASE WHEN status NOT IN ('ok','success') THEN 1 END) failures,COUNT(CASE WHEN status='fallback' THEN 1 END) fallbacks`;
  const aiStats=(row:Row) => ({requests:Number(row.requests),tokens:Number(row.prompt)+Number(row.completion),costCny:Number(row.cost)/1e6,failures:Number(row.failures),fallbacks:Number(row.fallbacks)});
  async function circuit(db:DbSession) {
    const cutoff=Date.now()-1000*await configs.getConfigValue<number>('ai.circuit.open_sec');
    return await db.get("SELECT id FROM ai_usage_logs WHERE error_code='CIRCUIT_OPEN' AND created_at>? LIMIT 1",[cutoff]) ? 'open':'closed';
  }
  route('get','/cost/ai/summary','ai:usage_read','ai:usage_read',async (req,db) => {
    const range=String(req.query.range || '7d'), start=rangeStart(range);
    const row=(await db.get(`SELECT ${aiAgg} FROM ai_usage_logs WHERE created_at>=?`,[start]))!,total=aiStats(row);
    const costSince=async (since:number) => (await count(db,'SELECT SUM(cost_micro_cny) n FROM ai_usage_logs WHERE created_at>=?',[since]))/1e6;
    const series=(await db.query(`SELECT ${daySql} bucket,${aiAgg} FROM ai_usage_logs WHERE created_at>=? GROUP BY 1 ORDER BY 1`,[start])).map(item => ({date:dateLabel(item.bucket),...aiStats(item)}));
    return {range,totalTokens:total.tokens,promptTokens:Number(row.prompt),completionTokens:Number(row.completion),totalCostCny:total.costCny,todayCostCny:await costSince(today()),monthCostCny:await costSince(rangeStart('month')),avg7dDailyCostCny:await costSince(rangeStart('7d'))/7,
      dailyBudgetCny:await configs.getConfigValue('ai.daily_cost_cny_global'),monthlyBudgetCny:await configs.getConfigValue('ai.monthly_cost_cny_global'),requestCount:total.requests,failureCount:total.failures,failureRate:total.requests?total.failures/total.requests:0,fallbackCount:total.fallbacks,circuitState:await circuit(db),circuitFailureThreshold:await configs.getConfigValue('ai.circuit.failure_threshold'),circuitOpenSec:await configs.getConfigValue('ai.circuit.open_sec'),series};
  });
  route('get','/cost/ai/breakdown','ai:usage_read','ai:usage_read',async (req,db) => {
    const range=String(req.query.range||'7d'),start=rangeStart(range);
    const canReadPii=hasPermission(req.admin!.role,'user:kyc_read');
    const grouped=(columns:string,where='') => db.query(`SELECT ${columns},${aiAgg},AVG(latency_ms) latency FROM ai_usage_logs WHERE created_at>=? ${where} GROUP BY ${columns} ORDER BY cost DESC LIMIT 100`,[start]);
    return {range,byTask:(await grouped('task_type')).map(row => ({taskType:row.task_type,...aiStats(row),failureRate:Number(row.failures)/Number(row.requests)})),byModel:(await grouped('provider,model')).map(row => ({provider:row.provider ?? '',model:row.model ?? '',...aiStats(row),avgLatencyMs:Number(row.latency)})),topUsers:await Promise.all((await grouped('user_id','AND user_id IS NOT NULL')).slice(0,20).map(async row => {
      const user=await db.get('SELECT nickname,email,phone,plan_code FROM users WHERE id=?',[row.user_id]);return {userId:row.user_id,nickname:user?.nickname,email:canReadPii ? user?.email ?? null : null,emailMasked:maskEmail(user?.email),phoneMasked:maskPhone(user?.phone),planCode:user?.plan_code,...aiStats(row)};
    }))};
  });
  const smsAgg="COUNT(*) sent,COUNT(CASE WHEN delivery_status IN ('sent','delivered','success','ok') THEN 1 END) success,COUNT(CASE WHEN delivery_status IN ('failed','error') THEN 1 END) failed,COALESCE(SUM(cost_micro_cny),0) cost";
  const smsStats=(row:Row) => ({sent:Number(row.sent),success:Number(row.success),failed:Number(row.failed),costCny:Number(row.cost)/1e6});
  route('get','/cost/sms/summary','ai:usage_read','sms:usage_read',async (req,db) => {
    const range=String(req.query.range||'7d'),start=rangeStart(range), where=' FROM sms_codes WHERE created_at>=?',stats=smsStats((await db.get(`SELECT ${smsAgg}${where}`,[start]))!);
    const grouped=(column:string) => db.query(`SELECT ${column} bucket,${smsAgg}${where} GROUP BY 1 ORDER BY 1`,[start]);
    return {range,provider:await configs.getConfigValue('sms.provider'),unitPriceCny:await configs.getConfigValue('sms.unit_price_cny'),totalSent:stats.sent,successCount:stats.success,failureCount:stats.failed,successRate:stats.sent?stats.success/stats.sent:0,totalCostCny:stats.costCny,
      series:(await grouped(daySql)).map(row => ({date:dateLabel(row.bucket),...smsStats(row)})),byFailureReason:(await grouped('delivery_status')).filter(row => Number(row.failed)).map(row => ({reason:row.bucket,count:Number(row.failed)})),byPurpose:(await grouped('purpose')).map(row => ({purpose:row.bucket||'unknown',count:Number(row.sent),costCny:Number(row.cost)/1e6})),byProvider:(await grouped('provider')).map(row => ({provider:row.bucket||'unknown',count:Number(row.sent),successRate:Number(row.success)/Number(row.sent),costCny:Number(row.cost)/1e6}))};
  });
  async function publishChanges(req:Req,changes:Row) {
    if (await configs.getActiveDraft()) fail(409,'已有活动配置草稿，请先处理');
    const item=await configs.saveDraft(changes,actor(req),text(reason(req)));if (!item) return {ok:true,updatedKeys:[]};if (item.diff.some(entry => !Object.hasOwn(changes,entry.key))) fail(409,'草稿包含其他配置变更');
    await configs.publishRevision(item.id,actor(req));req.auditAfter=changes;return {ok:true,updatedKeys:Object.keys(changes)};
  }
  route('patch','/cost/budgets','ai:budget_set','ai:budget_set',async req => {
    const keys:Row={dailyCostCnyGlobal:'ai.daily_cost_cny_global',monthlyCostCnyGlobal:'ai.monthly_cost_cny_global',circuitFailureThreshold:'ai.circuit.failure_threshold',circuitOpenSec:'ai.circuit.open_sec',dailyTokensFree:'ai.daily_tokens_free',dailyTokensPro:'ai.daily_tokens_pro',dailyTokensTeam:'ai.daily_tokens_team'};
    const changes=Object.fromEntries(Object.entries(select(req.body,Object.keys(keys))).map(([key,value]) => [keys[key],number(value)]));req.auditBefore=Object.fromEntries(await Promise.all(Object.keys(changes).map(async key => [key,await configs.getConfigValue(key)])));return publishChanges(req,changes);
  },globalResource);
  route('get','/overview/metrics','user:read','overview:read',async (_req,db) => {
    const start=today(), from=start-6*day, sum=(table:string,col:string,since:number) => count(db,`SELECT SUM(${col}) n FROM ${table} WHERE created_at>=?`,[since]);
    const trends7d=Array.from({length:7},(_,index) => ({date:new Date(from+index*day).toLocaleDateString('en-CA'),newUsers:0,uploads:0,views:0,aiCostCny:0}));
    for (const [table,col,aggregate,field] of [['users','created_at','COUNT(*)','newUsers'],['project_versions','created_at','COUNT(*)','uploads'],['visit_logs','visited_at','COUNT(*)','views'],['ai_usage_logs','created_at','SUM(cost_micro_cny)','aiCostCny']] as const) {
      const rows=await db.query(`SELECT CAST((${col}-?)/86400000 AS BIGINT) bucket,${aggregate} value FROM ${table} WHERE ${col}>=? GROUP BY 1`,[from,from]);
      for (const row of rows) if (trends7d[row.bucket]) trends7d[row.bucket][field]=Number(row.value)/(field==='aiCostCny'?1e6:1);
    }
    return {todayNewUsers:trends7d[6].newUsers,totalUsers:await count(db,'SELECT COUNT(*) n FROM users'),activeProjects:await count(db,"SELECT COUNT(*) n FROM projects WHERE status='active'"),totalProjects:await count(db,'SELECT COUNT(*) n FROM projects'),uploads24h:await count(db,'SELECT COUNT(*) n FROM project_versions WHERE created_at>=?',[Date.now()-day]),uploads24hBytes:await sum('project_versions','size_bytes',Date.now()-day),todayAiCostCny:trends7d[6].aiCostCny,todayAiTokens:await sum('ai_usage_logs','prompt_tokens+completion_tokens',start),aiDailyBudgetCny:await configs.getConfigValue('ai.daily_cost_cny_global'),todaySmsCount:await count(db,'SELECT COUNT(*) n FROM sms_codes WHERE created_at>=?',[start]),todaySmsCostCny:await sum('sms_codes','cost_micro_cny',start)/1e6,trends7d};
  });
  route('get','/overview/health','user:read','overview:read',async (_req,db) => {
    const storage=await ops.getStorageStats(), sms=smsStats((await db.get(`SELECT ${smsAgg} FROM sms_codes WHERE created_at>?`,[Date.now()-day]))!);
    const smsFailureRate=sms.sent?sms.failed/sms.sent:0;
    return {overall:storage.uploadsFrozen?'critical':CONFIG.startupWarnings.length || storage.usagePercent>=storage.warnPercent?'warn':'ok',api5xxRate:requestMetrics.filter(item => item.status>=500).length/(requestMetrics.length || 1),p95LatencyMs:requestMetrics.length ? requestMetrics.map(item => item.ms).sort((left,right) => left-right)[Math.ceil(requestMetrics.length*.95)-1]:0,
      diskUsagePercent:storage.usagePercent,diskWarnPercent:storage.warnPercent,diskFreezePercent:storage.freezePercent,diskUsedBytes:storage.usedBytes,diskTotalBytes:storage.totalBytes,llmCircuitState:await circuit(db),smsProvider:await configs.getConfigValue('sms.provider'),smsChannelStatus:smsFailureRate>.15?'warn':'ok',smsFailureRate,dbDriver:storage.dbDriver,dbStatus:'ok',uptimeSec:Math.floor(process.uptime()),startupWarnings:CONFIG.startupWarnings,checkedAt:nowIso()};
  });
  route('get','/overview/todos','user:read','overview:read',async (_req,db) => {
    const keys=await pendingKeys(),openReportsCount=await count(db,"SELECT COUNT(*) n FROM content_reports WHERE status='open'"),openAppealsCount=await count(db,"SELECT COUNT(*) n FROM content_appeals WHERE status='open'"),pendingApprovalsCount=await count(db,"SELECT COUNT(*) n FROM admin_approval_requests WHERE status='pending' AND expires_at>?",[Date.now()]);
    return {openReportsCount,openAppealsCount,pendingApprovalsCount,pendingApplyConfigsCount:keys.length,pendingApplyKeys:keys,items:[{id:'reports',kind:'report',title:`待审举报 ${openReportsCount}`,targetTab:'review',count:openReportsCount},{id:'appeals',kind:'appeal',title:`待裁决申诉 ${openAppealsCount}`,targetTab:'review',count:openAppealsCount},{id:'approvals',kind:'approval',title:`待复核操作 ${pendingApprovalsCount}`,targetTab:'audit',count:pendingApprovalsCount},{id:'configs',kind:'pending_apply',title:`待应用配置 ${keys.length}`,targetTab:'config',count:keys.length}].filter(item => item.count)};
  });

  const rules = () => configs.getConfigValue<Row[]>('ratelimit.rules');
  function ruleItem(row:Row) {
    const base=DEFAULT_RATELIMIT_RULES.find(rule => rule.id===row.id)!;
    const active=!row.overrideUntil || time(row.overrideUntil)!>Date.now();
    return {id:row.id,endpoint:row.endpoint,dimension:row.dimension,windowSec:active ? row.windowSec : base.windowSec,limit:active ? row.max : base.max,defaultWindowSec:base.windowSec,defaultLimit:base.max,lockSec:active ? row.lockSec : base.lockSec,enabled:active ? row.enabled!==false : true,overrideUntil:row.overrideUntil};
  }
  route('get','/risk/ratelimits','ratelimit:override','ratelimit:read',async () => ({items:(await rules()).map(ruleItem)}));
  route('put','/risk/ratelimits/:ruleId','ratelimit:override','ratelimit:override',async req => {
    const current=await rules(),row=current.find(rule => rule.id===req.params.ruleId) ?? fail(404,'规则不存在');
    req.auditBefore=ruleItem(row);
    const replacement={...row,windowSec:number(req.body.windowSec),max:number(req.body.limit),lockSec:req.body.lockSec ?? row.lockSec,enabled:req.body.enabled ?? true,overrideUntil:time(req.body.overrideUntil)};
    if (typeof replacement.enabled!=='boolean' || replacement.overrideUntil!==null && replacement.overrideUntil<=Date.now()) fail(400,'限流覆盖无效');
    await publishChanges(req,{'ratelimit.rules':current.map(rule => rule===row ? replacement : rule)});req.auditAfter=ruleItem(replacement);return {ok:true,rule:req.auditAfter};
  });
  async function blacklist(db:DbSession,body:Row,req:Req) {
    const kind=choice(body.kind,['domain','keyword','hash','ip','phone','email']);
    const raw=kind === 'email' ? normalizeEmail(body.value) : text(body.value,1024);
    const value=['domain','hash'].includes(kind) ? raw.toLowerCase() : raw;
    if (kind==='email' && !isValidEmail(value)) fail(400,'请输入有效的邮箱地址','INVALID_EMAIL');
    if (kind==='hash' && !/^[0-9a-f]{64}$/.test(value)) fail(400,'SHA-256 无效');
    const row={id:uuid(),kind,value,scope:body.scope ?? null,severity:choice(body.severity || 'medium',['low','medium','high','critical']),note:body.note ?? null,created_by:actor(req),expires_at:time(body.expiresAt),created_at:Date.now()};
    const keys=Object.keys(row);
    return db.get(`INSERT INTO risk_blacklists (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')}) ON CONFLICT(kind,value) DO NOTHING RETURNING *`,Object.values(row));
  }
  route('get','/risk/blacklists','risk:blacklist_edit','risk:blacklist_read',async (req,db) => {const page=await paginate(req,db,'SELECT * FROM risk_blacklists',{kind:'kind'},['value','note']);return {...page,items:page.items.map(camel)};});
  route('post','/risk/blacklists','risk:blacklist_edit','risk:blacklist_add',async (req,db) => {const row=await (await getDb()).transaction(session => blacklist(session,req.body,req));return req.auditAfter=camel(row ?? fail(409,'黑名单条目已存在'));});
  route('post','/risk/blacklists/import','risk:blacklist_edit','risk:blacklist_import',async req => {
    const items=req.body.items;if (!Array.isArray(items) || items.length>2000) fail(400,'导入列表无效');
    return (await getDb()).transaction(async session => {
      const conflicts:string[]=[];for (const item of items) if (!await blacklist(session,item,req)) conflicts.push(item.value);
      return req.auditAfter={ok:true,inserted:items.length-conflicts.length,skipped:conflicts.length,conflicts};
    });
  });
  route('delete','/risk/blacklists/:id','risk:blacklist_edit','risk:blacklist_remove',async (req,db) => {req.auditBefore=camel(await rowBy(db,'risk_blacklists',req.params.id));await db.run('DELETE FROM risk_blacklists WHERE id=?',[req.params.id]);return {ok:true};});
  route('get','/risk/bans','risk:blacklist_edit','risk:bans',async (_req,db) => {
    const now=Date.now(),lockMs=60000*await configs.getConfigValue<number>('admin.login_lock_minutes'),threshold=await configs.getConfigValue<number>('admin.login_max_failures');
    const locked=await db.query(`SELECT scope,key_hash,COUNT(*) n,MAX(created_at) latest FROM login_attempts a WHERE success=FALSE AND created_at>? AND created_at>COALESCE((SELECT MAX(created_at) FROM login_attempts b WHERE b.key_hash=a.key_hash AND b.scope=a.scope AND b.success=TRUE),0) GROUP BY scope,key_hash HAVING COUNT(*)>=?`,[now-lockMs,threshold]);
    return {items:[...(await db.query("SELECT * FROM users WHERE status IN ('banned_temp','banned_permanent') AND (banned_until IS NULL OR banned_until>?)",[now])).map(row => ({id:`user:${row.id}`,subjectType:'user',subjectValue:row.email || maskPhone(row.phone) || row.id,reason:row.ban_reason,source:'manual',expiresAt:row.banned_until,createdAt:row.created_at,active:true})),
      ...(await db.query("SELECT * FROM risk_blacklists WHERE kind IN ('ip','phone','email') AND (expires_at IS NULL OR expires_at>?)",[now])).map(row => ({id:`list:${row.id}`,subjectType:row.kind,subjectValue:row.value,reason:row.note || '黑名单',source:'manual',bannedBy:row.created_by,expiresAt:row.expires_at,createdAt:row.created_at,active:true})),
      ...locked.map(row => ({id:`lock:${row.scope}:${row.key_hash}`,subjectType:'user',subjectValue:row.key_hash.slice(0,12),reason:'登录尝试超过限制',source:'auto_ratelimit',expiresAt:Number(row.latest)+lockMs,createdAt:Number(row.latest),active:true}))]};
  });
  route('post','/risk/bans/:id/revoke','risk:blacklist_edit','risk:ban_revoke',async (req,db) => {
    const [kind,id,key]=req.params.id.split(':');
    if (kind==='user') {need(req,'user:ban_temp');return unban(req,db,id);}
    if (kind==='list') {req.auditBefore=camel(await rowBy(db,'risk_blacklists',id));await db.run("DELETE FROM risk_blacklists WHERE id=? AND kind IN ('ip','phone','email')",[id]);}
    else if (kind==='lock' && key) {if (id==='admin') need(req,'admin:user_manage');await insert(db,'login_attempts',{id:uuid(),scope:id,key_hash:key,success:true,created_at:Date.now()});}
    else fail(404,'封禁记录不存在');req.auditAfter={active:false};return {ok:true};
  });
  function filters(input:Row) {return {actorAdminId:input.actor,action:input.action,resourceType:input.resourceType,resourceId:input.resourceId,result:input.result,from:input.since,to:input.until,page:Number(input.page)||1,pageSize:Number(input.pageSize || input.page_size)||20};}
  const auditItem=(row:Row) => ({...camel(row),beforeJson:JSON.parse(row.before_json || 'null'),afterJson:JSON.parse(row.after_json || 'null')});
  route('get','/audit','audit:read','audit:read',async req => {const page=await audit.queryAuditLogs(filters(req.query));return {...page,items:page.items.map(auditItem)};});
  route('post','/audit/export','audit:export','audit:export',async req => {
    const format=choice(req.body.format,['csv','json']) as 'csv'|'json', result=await audit.exportAuditLogs(filters(req.body),format,{actorAdminId:actor(req),actorRole:req.admin!.role,requestId:req.adminRequestId,operationReason:reason(req),stepupVerified:true,ip:req.ip,userAgent:req.get('user-agent')});
    req.auditAfter={format,signature:result.signature};return {...result,format,filename:`lingo-audit-${nowIso().slice(0,10)}.${format}`};
  },globalResource);
  route('get','/audit/verify-chain','audit:read','audit:verify',async () => {const result=await audit.verifyAuditChain();return {valid:result.valid,checkedCount:result.checked,brokenAtId:result.brokenAtId,latestEntryHash:result.latestHash,verifiedAt:nowIso()};});
  route('get','/audit/:id','audit:read','audit:read',async (req,db) => auditItem(await rowBy(db,'admin_audit_logs',req.params.id)));
  route('get','/ops/backups','op:backup_run','op:backup_list',async () => ({items:await ops.listBackups()}));
  route('post','/ops/backups','op:backup_run','op:backup_run',async req => ({ok:true,backup:req.auditAfter=await ops.createBackup(actor(req))}));
  operations.set('op:restore',(id,_payload,adminId) => ops.restoreBackup(id,adminId));
  route('post','/ops/restore','op:restore','op:restore',async (req,db) => {
    const id=text(req.body.backupId,64),phrase=text(req.body.confirmPhrase,200);
    if (phrase !== 'RESTORE') fail(400,'恢复确认短语不匹配');
    await rowBy(db,'ops_backups',id);return dual(req,db,'op:restore',id,{});
  },req => req.body.backupId);
  route('post','/ops/cache/flush','op:cache_flush','op:cache_flush',async (req,db) => {
    invalidateAllProjects();
    configs.flushCache(); models.flushModelPlans(); resetAiCircuits(); invalidateQuotaCache(); invalidateRiskBlacklist();
    if ((await getDb()).engine==='postgres') await db.run("SELECT pg_notify('lingo_configs','0'), pg_notify('lingo_projects','')");
    await refreshRateLimits(); return req.auditAfter={ok:true,clearedAt:nowIso()};
  });
  route('get','/ops/jobs','op:job_rerun','op:job_list',async () => ({items:await ops.listOpsJobs()}));
  route('post','/ops/jobs/:id/rerun','op:job_rerun','op:job_rerun',async req => {if (req.body.dryRun!==undefined && typeof req.body.dryRun!=='boolean') fail(400,'预检参数无效');return req.auditAfter=await ops.rerunOpsJob(req.params.id,select(req.body,['since','until','dryRun']));});
  route('get','/ops/storage','op:backup_run','op:storage',() => ops.getStorageStats());
  async function notice(req:Req,db:DbSession,existing?:Row,userId?:string) {
    const body={...existing && camel(existing),...req.body};
    const audience=userId ? 'user' : choice(body.audience,['all','user','plan']),targetUserId=audience==='user'?text(userId || body.targetUserId,64):null,targetPlan=audience==='plan'?text(body.targetPlan,32):null;
    if (targetUserId) await rowBy(db,'users',targetUserId);if (targetPlan) await rowBy(db,'plan_tiers',targetPlan,'code');
    const fields={level:choice(body.level || 'info',['info','warn','critical']),title:text(body.title,255),body:text(body.body,10000),audience,target_user_id:targetUserId || targetPlan,target_plan:targetPlan,starts_at:time(body.startsAt),ends_at:time(body.endsAt),published_by:actor(req)};
    if (fields.starts_at && fields.ends_at && fields.starts_at>=fields.ends_at) fail(400,'通知时段无效');
    req.auditBefore=existing && camel(existing);const id=existing?.id || uuid();
    if (existing) await update(db,'system_notices',id,fields);else await insert(db,'system_notices',{id,...fields,created_at:Date.now()});return req.auditAfter=camel(await rowBy(db,'system_notices',id));
  }
  route('post','/users/:id/notify','user:update','user:notify',async (req,db) => ({ok:true,noticeId:(await notice(req,db,undefined,req.params.id)).id}));
  route('get','/notices','user:read','notice:read',async (_req,db) => ({items:(await db.query('SELECT * FROM system_notices ORDER BY created_at DESC')).map(camel)}));
  route('post','/notices','user:update','notice:create',(req,db) => notice(req,db));
  route('patch','/notices/:id','user:update','notice:update',async (req,db) => notice(req,db,await rowBy(db,'system_notices',req.params.id)));
  route('delete','/notices/:id','user:update','notice:delete',async (req,db) => {req.auditBefore=camel(await rowBy(db,'system_notices',req.params.id));await db.run('DELETE FROM system_notices WHERE id=?',[req.params.id]);return {ok:true};});
  function approvalPayload(row:Row) {
    const payload=JSON.parse(row.payload_json || '{}');
    if (Object.hasOwn(payload,'apiKeyEnc')) { delete payload.apiKeyEnc; payload.hasApiKey=true; }
    return payload;
  }
  const approvalItem=(row:Row) => ({...camel(select(row,['id','action','resource_type','resource_id','reason','requester_admin_id','requester_username','approver_admin_id','approver_username','expires_at','created_at','decided_at'])),status:row.status==='executed'?'approved':row.status,summary:`${row.action} ${row.resource_id || ''}`,payloadJson:approvalPayload(row)});
  route('get','/approvals','config:read','approval:read',async (req,db) => {
    const rows=await db.query('SELECT r.*,a.username requester_username,b.username approver_username FROM admin_approval_requests r LEFT JOIN admin_users a ON a.id=r.requester_admin_id LEFT JOIN admin_users b ON b.id=r.approver_admin_id ORDER BY r.created_at DESC');
    return {items:rows.filter(row => row.requester_admin_id===actor(req) || hasPermission(req.admin!.role,row.action) || req.admin!.role==='auditor').map(row => approvalItem({...row,status:row.status==='pending' && row.expires_at<=Date.now()?'expired':row.status}))};
  });
  route('post','/approvals/:id/decide','config:read','approval:decide',async (req,db) => {
    const row=await rowBy(db,'admin_approval_requests',req.params.id),action=row.action as Permission;
    if (row.requester_admin_id===actor(req)) fail(403,'不能审批本人提交的请求');need(req,action);
    const operation=operations.get(action) ?? fail(400,'审批动作无效');
    const requester=await rowBy(db,'admin_users',row.requester_admin_id);if (requester.status!=='active'||!hasPermission(requester.role,action)) fail(403,'发起人已失去操作权限');
    const decision=choice(req.body.decision,['approve','reject']),status=decision==='approve'?'approved':'rejected';
    const claim=async (session:DbSession,nextStatus:string) => {
      if (!await session.get("UPDATE admin_approval_requests SET status=?,decided_at=?,approver_admin_id=? WHERE id=? AND status='pending' AND expires_at>? RETURNING id",[nextStatus,Date.now(),actor(req),row.id,Date.now()])) fail(409,'申请已处理或过期');
    };
    req.auditBefore=approvalItem(row);
    if (row.resource_type==='ai_model' && decision==='approve') {
      const payload=JSON.parse(row.payload_json);
      const applied=await models.modelMutation(async session=>{
        await claim(session,'executed');
        return operation(row.resource_id,payload,actor(req),session);
      });
      resetAiCircuits(row.resource_id);
      await audit.writeAuditLog({actorAdminId:actor(req),actorRole:req.admin!.role,action:`ai:model_${payload.operation}`,resourceType:'ai_model',resourceId:row.resource_id,requestId:req.adminRequestId,stepupVerified:!!req.stepUpVerified,before:applied.before,after:{...applied.after,approvalId:row.id,requesterAdminId:row.requester_admin_id},result:'success'});
    } else {
      await (await getDb()).transaction(session=>claim(session,status));
      if (decision==='approve') {
      try {const result=await operation(row.resource_id,JSON.parse(row.payload_json),actor(req),db);await update(db,'admin_approval_requests',row.id,{status:'executed'});
        await audit.writeAuditLog({actorAdminId:actor(req),actorRole:req.admin!.role,action,resourceType:row.resource_type,resourceId:row.resource_id,operationReason:row.reason,requestId:req.adminRequestId,stepupVerified:!!req.stepUpVerified,after:{approvalId:row.id,requesterAdminId:row.requester_admin_id,result},result:'success'});
      } catch (error) {await db.run("UPDATE admin_approval_requests SET status='pending',approver_admin_id=NULL,decided_at=NULL WHERE id=? AND status='approved'",[row.id]);throw error;}
      }
    }
    const approval=approvalItem(await rowBy(db,'admin_approval_requests',row.id));req.auditAfter={approval,note:req.body.note};return {ok:true,approval};
  },undefined,[(req,res,next) => req.body.decision==='approve' ? auth.requireAdminStepUp('approval:decide',req => req.params.id)(req,res,next) : next()]);
  router.use((req:Req,res) => {res.status(404).json({code:404,message:'管理接口不存在',data:null,request_id:req.adminRequestId});});
  router.use((err:any, req:Req, res:Response, _next:express.NextFunction) => {
    const status=err.status || (err.code === '23505' || /unique constraint/i.test(err.message) ? 409 : 400);
    const message=err.status ? err.message : /^(?:[\u3400-\u9fff]|[a-z_]+\.[\w.]+:)/.test(err.message) ? err.message : '管理操作失败';
    res.status(status).json({code:message==='TOTP_REPLAYED' ? message : err.status ? status : 'ADMIN_OPERATION_FAILED',message,data:err.boundScenes ? {boundScenes:err.boundScenes} : null,request_id:req.adminRequestId,...(err.publicError ? {error:err.publicError} : {})});
  });
  return router;
}
