import crypto from 'crypto';
import { editionMeta, getCloud } from '../edition';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express, { Request, Response } from 'express';
import multer from 'multer';
import { PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import jwt from 'jsonwebtoken';
import { getConfigValue } from '../configService';
import { isRiskBlacklisted } from '../riskBlacklist';
import { checkDiskFreeze, getUserEffectiveQuota } from '../quotaService';
import { CONFIG, isIsolatedPreviewOrigin, isPreviewHost } from '../config';
import { claimStagingIntoProject, publishPrototypeBuffer, publishPrototypeFile, PublishError, revertVersion } from '../publishService';
import { ensureVersionManifestAndDiff, fallbackTitle, SourceChannel, timelineColumns, versionDetails } from '../versionDiff';
import { resolveBaseUrl } from '../urls';
import { Account, accountBlocked, BlockedAccount, hashToken, headerToken, patFailureKey, touchPatLastUsed, verifyPat } from '../pat';
import { authenticateShareProject, generateShareKey, resetShareKeyUsage, shareFailureKey, touchShareKeyUsed } from '../sharePull';
import { createTokenRouter } from './tokens';
import { createMcpKitRouter } from '../mcpKit';
import { DbAdapter, getDb, isUserEmailConflict } from '../db';
import { invalidateProject } from '../cache/projectCache';
import { packJson, unpackJson } from '../jsonColumn';
import { computeOwnerPhysicalBytes, deleteVersionFiles } from '../storage/cas';
import { etagMatches } from '../gateway/preparedAssets';
import { finishPush, ownedVersion, storedFiles, storedZip, withHeavySlot } from '../mcpTools';
import {
  AuthedRequest,
  AuthUser,
  clearAuthCookie,
  hashPassword,
  hashPasswordAsync,
  httpOrigin,
  isValidEmail,
  maskEmail,
  maskPhone,
  normalizeEmail,
  requireAuth,
  setAuthCookie,
  signAuthToken,
  signVisitorPasscodeCookie,
  verifyPasswordAsync,
  verifyVisitorCapabilityToken,
  visitorCors
} from '../auth';
import { buildSamplePrototypeZip, PageDomDigest, skipReport } from '../zipEngine';
import {
  analyzeReviewPin,
  answerReviewQuestion,
  streamReviewQuestion, type ReviewParams,
  PrdRule,
  ReviewPinRecord
} from '../aiService';
import { openSse } from '../aiStream';
import { clipChars } from '../aiContext';
import { clearFailures, consume, createRateLimiter, failureLockRemaining, limitRegistration, registerFailure } from '../rateLimit';
import { ensurePanorama, sanitizeCardOffsets, sanitizeViewport, toRequirementBriefs, type ProjectTreePayload, type PanoramaRequirement } from '../requirements';
import { regeneratePrdPreservingManual,savePrd } from '../prdStore';
import { parsePrdMarkdown, rulesMarkdown } from '../prdSkill';
import { compileProjectWiki,ensureProjectWiki,readWikiPage,wikiDirectory } from '../wikiEngine';

export const apiRouter = express.Router();

type ApiRequest = AuthedRequest & { patTokenId?: string };
export const apiPatGuard: express.RequestHandler = async (req: ApiRequest, res, next) => {
  const token = headerToken(req);
  if (!token?.startsWith('lgp_')) return next();
  if (/^\/mcp\/upload\/?$/i.test(req.path)) return res.status(403).json({error:'PAT_PATH_FORBIDDEN',message:'Use the one-time lup_ upload ticket from lingo_prepare_upload.'});
  try {
    if (await isRiskBlacklisted('ip',req.ip || req.socket.remoteAddress || '')) return res.status(403).json({error:'IP_BLACKLISTED'});
    const failureKey = patFailureKey(req);
    const retryAfterSec = failureLockRemaining(failureKey);
    if (retryAfterSec) return res.set('Retry-After',String(retryAfterSec)).status(429).json({error:'RATE_LIMITED'});
    const identity = await verifyPat(token);
    if (!identity) {
      registerFailure(failureKey,60_000,30,60_000);
      return res.status(401).json({error:'UNAUTHORIZED'});
    }
    if (req.method !== 'GET' || !/^\/projects\/[^/]+\/download\/?$/.test(req.path) || !identity.scopes.includes('mcp:read')) {
      return res.status(403).json({error:'PAT_PATH_FORBIDDEN'});
    }
    req.patTokenId = identity.tokenId;
    req.user = identity.user;
    next();
  } catch (error) {
    if (error instanceof BlockedAccount) return res.status(403).json({error:'ACCOUNT_BANNED'});
    next(error);
  }
};

apiRouter.get('/share/:slug/download', async (req, res, next) => {
  res.set({'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
  if (isPreviewHost(req.get('host'))) return res.status(404).json({error:'NOT_FOUND'});
  try {
    const ip = req.ip || req.socket.remoteAddress || '';
    if (await isRiskBlacklisted('ip',ip)) return res.status(403).json({error:'FORBIDDEN'});
    const failureKey = shareFailureKey(ip);
    const token = headerToken(req);
    const locked = failureLockRemaining(failureKey);
    if (locked) return res.set('Retry-After',String(locked)).status(429).json({error:'RATE_LIMITED'});
    const unauthorized = () => res.set('WWW-Authenticate','Bearer realm="lingo-ai"').status(401).json({error:'UNAUTHORIZED'});
    if (!token) return unauthorized();
    const eligible = await authenticateShareProject(token,String(req.params.slug).toLowerCase());
    if (!eligible) {
      registerFailure(failureKey,60_000,30,60_000);
      return unauthorized();
    }
    const rate = consume(`sharepull:download:${ip}`,60_000,10);
    if (!rate.allowed) return res.set('Retry-After',String(rate.retryAfterSec)).status(429).json({error:'RATE_LIMITED'});
    if (Object.keys(req.query).some(key => key.toLowerCase() === 'version')) return res.status(400).json({error:'VERSION_NOT_ALLOWED',message:'分享源码下载仅支持当前生效版本'});
    const row = eligible.project;
    touchShareKeyUsed(row.id,row.source_pull_key_hash!);
    await sendVersionZip(res,row.slug,row.slug,eligible.version);
  } catch (error) { next(error); }
});

const visitorReads = ['/projects/:id/public-pins', '/projects/:id/public-prd', '/projects/:id/public-manifest'];
const visitorWrites = ['/projects/:id/pins', '/projects/:id/ai/ask'];
apiRouter.options([...visitorReads, ...visitorWrites], visitorCors);
apiRouter.get(visitorReads, visitorCors);
apiRouter.post(visitorWrites, visitorCors);

type LoginUser = AuthUser & { status?:string; token_version?:number; banned_until?:number; ban_reason?:string; deleted_at?:number };
function blocked(user:LoginUser, res:Response) {
  if (user.deleted_at || user.status === 'banned_permanent' || (user.status === 'banned_temp' && (!user.banned_until || Number(user.banned_until) > Date.now()))) {
    res.status(403).json({ error:'ACCOUNT_BANNED', bannedUntil:user.banned_until ?? null, reason:user.ban_reason ?? null });
    return true;
  }
  return false;
}
apiRouter.use(async (req:ApiRequest,res,next) => {
  try {
    if (req.patTokenId) return next();
    if (await isRiskBlacklisted('ip',req.ip || req.socket.remoteAddress || '')) return res.status(403).json({error:'IP_BLACKLISTED'});
    if (!(req.method==='POST' && req.path==='/auth/logout') && !['GET','HEAD','OPTIONS'].includes(req.method) && await getConfigValue<boolean>('site.maintenance_enabled')) {
      return res.status(503).json({ error:'MAINTENANCE', message:await getConfigValue('site.maintenance_message') });
    }
    const token = req.headers.authorization?.match(/^Bearer (\S+)$/i)?.[1] || req.cookies?.lingo_session;
    req.user = null;
    if (token && !['/health','/auth/logout'].includes(req.path)) {
      let identity;
      try { identity = jwt.verify(token,CONFIG.JWT_SECRET,{algorithms:['HS256']}) as {sub:string;tv?:number}; } catch { return next(); }
      if (typeof identity.sub !== 'string') return next();
      const user = await (await getDb()).get<LoginUser>(`SELECT id,phone,email,nickname,plan,is_verified,preferred_lang,status,token_version,banned_until,ban_reason,deleted_at,
        (password_hash IS NOT NULL AND password_hash <> '') AS has_password FROM users WHERE id=?`,[identity.sub]);
      if (!user) return next();
      if (req.path === '/notices' && (user.deleted_at || user.status !== 'active')) return next();
      if (blocked(user,res)) return;
      if (['active','banned_temp'].includes(user.status ?? 'active') && (identity.tv ?? 0) === (user.token_version ?? 0)) req.user = user;
    }
    next();
  } catch (error) { next(error); }
});

apiRouter.use((req: ApiRequest, res, next) => {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return next();
  const origin = req.get('origin');
  const host = req.get('host');
  const expectedOrigin = httpOrigin(CONFIG.APP_ORIGIN) || (host ? httpOrigin(`${req.protocol}://${host}`) : '');
  const previewOrigin = httpOrigin(CONFIG.PREVIEW_ORIGIN);
  const site = req.get('sec-fetch-site')?.toLowerCase();
  if (req.method === 'POST' && /^\/projects\/[^/]+\/(?:pins|ai\/ask)\/?$/i.test(req.path)) {
    if (site === 'same-site' || site === 'cross-site' || (origin !== undefined && origin !== expectedOrigin)) {
      req.user = null;
      for (const key of Object.keys(req.cookies || {})) if (key.startsWith('lingo_pass_')) delete req.cookies[key];
    }
    return next();
  }
  const bearerAuthenticated = req.patTokenId || (req.user && /^Bearer \S+$/i.test(req.get('authorization') || ''));
  const upload = req.method === 'POST' && /^\/(?:upload|projects\/[^/]+\/versions)\/?$/i.test(req.path);
  if ((origin !== undefined && (origin === 'null' || (origin === previewOrigin && previewOrigin !== expectedOrigin) || (expectedOrigin && origin !== expectedOrigin))) ||
      (site !== undefined && site !== 'same-origin' && site !== 'none' && !bearerAuthenticated) ||
      (!upload && req.cookies?.lingo_session && /^(application\/x-www-form-urlencoded|text\/plain|multipart\/form-data)/i.test(req.get('content-type') || ''))) {
    return res.status(403).json({error:'CSRF_ORIGIN_DENIED', message:'跨源写操作被拒绝 / Cross-origin mutation denied'});
  }
  next();
});

function runMulterSingle(req: Request, res: Response, filename: string, fileSize: number, fields: number, parts: number): Promise<void> {
  const destFile = path.join(ingestDir(), filename);
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanupAbort = () => {
      if (settled) return;
      settled = true;
      req.off('timeout', onAbort);
      req.off('aborted', onAbort);
      req.off('error', onAbort);
      req.off('close', onClose);
      fs.promises.rm(destFile, { force: true }).catch(() => {});
      reject(new Error('UPLOAD_ABORTED'));
    };
    const onAbort = () => cleanupAbort();
    const onClose = () => { if (!req.complete) cleanupAbort(); };
    req.setTimeout(120_000);
    req.once('timeout', onAbort).once('aborted', onAbort).once('error', onAbort).once('close', onClose);
    multer({ storage: ingestStorage(filename), limits: { fileSize, files: 1, fields, parts } }).single('file')(req, res, (error?: any) => {
      req.off('timeout', onAbort);
      req.setTimeout(600_000);
      req.off('aborted', onAbort);
      req.off('error', onAbort);
      req.off('close', onClose);
      if (settled) {
        fs.promises.rm(destFile, { force: true }).catch(() => {});
        return;
      }
      settled = true;
      if (error) {
        fs.promises.rm(destFile, { force: true }).catch(() => {});
        return reject(error);
      }
      resolve();
    });
  });
}

const parseUpload:express.RequestHandler = async (req:AuthedRequest,res,next) => {
  try {
    const fileSize = req.user ? (await getUserEffectiveQuota(req.user.id)).maxUploadBytes : await getConfigValue<number>('upload.max_upload_mb_free') * 2**20;
    await runMulterSingle(req, res, `web-${crypto.randomUUID()}.bin`, fileSize, 5, 6);
    next();
  } catch (error: any) {
    if (error?.message === 'UPLOAD_ABORTED') {
      if (!res.headersSent && !res.writableEnded) {
        res.set('Connection', 'close').status(400).json({ error: 'UPLOAD_ABORTED', message: '上传中断，请重试 / Upload interrupted' });
      }
      return;
    }
    next(error);
  }
};

apiRouter.use('/tokens', createTokenRouter());
apiRouter.use('/mcp-kit', createMcpKitRouter());

export function grantOwnerPreviewCookie(res: Response, projectId: string, passcode: string) {
  const secure = !!res.req?.secure || res.req?.headers['x-forwarded-proto'] === 'https' || process.env.COOKIE_SECURE === 'true';
  res.cookie(`lingo_owner_${projectId}`,signVisitorPasscodeCookie(projectId,`owner:${passcode}`),{httpOnly:true,sameSite:'lax',path:'/s',maxAge:30*86400000,secure});
  res.cookie(`lingo_pass_${projectId}`, signVisitorPasscodeCookie(projectId, passcode), {
    httpOnly: true,
    secure,
    sameSite: 'lax',
    path: '/',
    maxAge: 30 * 24 * 3600 * 1000
  });
}

async function getUserQuota(db: DbAdapter, user: AuthUser) {
  const row = await db.get<{ used: number }>(
    `SELECT COUNT(*) AS used FROM projects WHERE owner_id = ? AND deleted_at IS NULL AND status <> 'deleted'`,
    [user.id]
  );
  const effective = await getUserEffectiveQuota(user.id);
  const limit = effective.maxProjects;
  const maxUploadMb = effective.maxUploadBytes / 2**20;
  return {
    used: Number(row?.used ?? 0),
    usedProjects: Number(row?.used ?? 0), usedStorageBytes: await computeOwnerPhysicalBytes(db,user.id),
    limit,
    maxUploadMb
  };
}

function serializeUser(user: AuthUser & { password_hash?: string | null }) {
  return {
    id: user.id,
    email: user.email ?? null,
    emailMasked: maskEmail(user.email),
    phone: user.phone ?? null,
    phoneMasked: maskPhone(user.phone),
    nickname: user.nickname,
    plan: user.plan,
    isVerified: Boolean(user.is_verified),
    hasPassword: Boolean(user.has_password ?? user.password_hash),
    preferredLang: user.preferred_lang === 'en' ? 'en' : 'zh'
  };
}

function mapPinRow(p: any) {
  return {
    id: p.id,
    versionNum: p.version_num,
    pinIndex: p.pin_index,
    pagePath: p.page_path,
    xPercent: p.x_percent,
    yPercent: p.y_percent,
    anchorSelector: p.anchor_selector || null,
    anchorOffsetX: p.anchor_offset_x ?? null,
    anchorOffsetY: p.anchor_offset_y ?? null,
    anchorText: p.anchor_text || null,
    routeKey: p.route_key || null,
    authorName: p.author_name,
    content: p.content,
    status: p.status,
    createdAt: p.created_at,
    aiVerdict: p.ai_verdict || null,
    aiReasonZh: p.ai_reason_zh || null,
    aiReasonEn: p.ai_reason_en || null,
    aiPromptZh: p.ai_prompt_zh || null,
    aiPromptEn: p.ai_prompt_en || null,
    aiAnalyzedAt: p.ai_analyzed_at ?? null,
    seenAt: p.owner_seen_at ?? null
  };
}

/**
 * Older project versions may store pages in archive order. Put the entry view
 * first so regenerated PRD rules anchor on the real entry page.
 */
function orderDigestByEntry(domDigest: PageDomDigest[], entryFile: string): PageDomDigest[] {
  if (!Array.isArray(domDigest) || domDigest.length === 0) return domDigest;
  const entry = domDigest.find(page => page.path === entryFile);
  if (!entry) return domDigest;
  return [entry, ...domDigest.filter(page => page.path !== entryFile)];
}

const MAX_ANCHOR_SELECTOR_LEN = 1024;
const MAX_ROUTE_KEY_LEN = 1024;
const MAX_ANCHOR_TEXT_LEN = 160;

function parseFiniteNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toPinAnalyzeSnapshot(row: any) {
  return {
    id: row.id,
    pin_index: row.pin_index,
    page_path: row.page_path,
    author_name: row.author_name,
    content: row.content,
    anchor_text: row.anchor_text ?? null,
    anchor_selector: row.anchor_selector ?? null,
    route_key: row.route_key ?? null
  };
}

async function visiblePrdRules(db:DbAdapter, projectId:string, json?:string):Promise<PrdRule[]> {
  if (!json) return [];
  const rules=unpackJson<PrdRule[]>(json,[]);
  if (!Array.isArray(rules)) return [];
  const pinRule=(rule:PrdRule) => typeof rule?.id==='string' && rule.id.startsWith('rule-pin-');
  if (!rules.some(pinRule)) return rules;
  const visible=await db.query('SELECT id FROM review_pins WHERE project_id=? AND is_hidden=FALSE AND deleted_at IS NULL',[projectId]);
  const ids=new Set(visible.map(pin => `rule-pin-${pin.id}`));
  return rules.filter(rule => !pinRule(rule) || ids.has(rule.id));
}

/**
 * Runs the AI triage for one review pin and persists the verdict, the
 * bilingual rationale and the copyable implementation prompt. Called in the
 * background on pin creation and synchronously on owner re-analysis.
 */
async function analyzePinById(
  db: DbAdapter,
  project: any,
  pin: {
    id: string;
    pin_index: number;
    page_path: string;
    author_name: string;
    content: string;
    anchor_text?: string | null;
    anchor_selector?: string | null;
    route_key?: string | null;
  }
) {
  const verRow = await db.get<any>(
    `SELECT dom_digest_json FROM project_versions WHERE project_id = ? AND version_num = ?`,
    [project.id, project.current_version]
  );
  const prdRow = await db.get<any>(`SELECT rules_json FROM prd_documents WHERE project_id = ?`, [
    project.id
  ]);
  const domDigest = unpackJson<PageDomDigest[]>(verRow?.dom_digest_json, []);
  const prdRules = await visiblePrdRules(db,project.id,prdRow?.rules_json);
  const existing = await db.query<any>(
    `SELECT pin_index, page_path, author_name, content FROM review_pins
     WHERE project_id = ? AND id <> ? AND is_hidden = FALSE AND deleted_at IS NULL ORDER BY pin_index ASC`,
    [project.id, pin.id]
  );

  if (!await db.get('SELECT id FROM review_pins WHERE id=? AND project_id=? AND is_hidden=FALSE AND deleted_at IS NULL',[pin.id,project.id])) return;
  const analysis = await analyzeReviewPin({
    userId:project.owner_id, projectId:project.id,
    projectName: project.name,
    pagePath: pin.page_path,
    pin: {
      pinIndex: pin.pin_index,
      authorName: pin.author_name,
      content: pin.content,
      anchorText: pin.anchor_text || null,
      anchorSelector: pin.anchor_selector || null,
      routeKey: pin.route_key || null
    },
    page: domDigest.find(page => page.path === pin.page_path),
    prdRules,
    existingPins: existing.map(row => ({
      pinIndex: row.pin_index,
      pagePath: row.page_path,
      authorName: row.author_name,
      content: row.content
    }))
  });

  await db.run(
    `UPDATE review_pins
     SET ai_verdict = ?, ai_reason_zh = ?, ai_reason_en = ?, ai_prompt_zh = ?, ai_prompt_en = ?, ai_analyzed_at = ?
     WHERE id = ? AND is_hidden = FALSE AND deleted_at IS NULL`,
    [
      analysis.verdict,
      analysis.reasonZh,
      analysis.reasonEn,
      analysis.promptZh,
      analysis.promptEn,
      Date.now(),
      pin.id
    ]
  );
  return analysis;
}

async function loadProjectReviewContext(db: DbAdapter, project: any) {
  const verRow = await db.get<any>(
    `SELECT panorama_json, dom_digest_json, entry_file, storage_dir FROM project_versions
     WHERE project_id = ? AND version_num = ?`,
    [project.id, project.current_version]
  );
  const prdRow = await db.get<any>(`SELECT rules_json FROM prd_documents WHERE project_id = ?`, [
    project.id
  ]);
  const pins = await db.query<ReviewPinRecord>(
    `SELECT id, pin_index, page_path, author_name, content, status, anchor_text, anchor_selector, route_key, ai_verdict, ai_reason_zh
     FROM review_pins WHERE project_id = ? AND is_hidden = FALSE AND deleted_at IS NULL ORDER BY pin_index ASC`,
    [project.id]
  );
  return {
    panorama: ensurePanorama(unpackJson(verRow?.panorama_json, {}), verRow?.entry_file || 'index.html'),
    domDigest: unpackJson<PageDomDigest[]>(verRow?.dom_digest_json, []),
    prdRules: await visiblePrdRules(db,project.id,prdRow?.rules_json),
    pins,
    storageDir: verRow?.storage_dir,
    entryFile: verRow?.entry_file || 'index.html'
  };
}

async function buildFullProjectPayload(db: DbAdapter, projectRow: any, req: AuthedRequest, res?: Response, claimWithDom = false) {
  if (res) {
    grantOwnerPreviewCookie(res, projectRow.id, projectRow.passcode);
  }
  const include = String(req.query.include ?? '').split(',').map(name => name.trim());
  const includeDom = claimWithDom || include.includes('dom');
  const includeAnalytics = include.includes('analytics');
  const [versions, pins, prdRow, visits] = await Promise.all([db.query<any>(
    `SELECT ${timelineColumns}
     FROM project_versions WHERE project_id = ? AND is_purged = FALSE ORDER BY version_num DESC`,
    [projectRow.id]
  ), db.query<any>(
    `SELECT id, version_num, pin_index, page_path, x_percent, y_percent,
            anchor_selector, anchor_offset_x, anchor_offset_y, anchor_text, route_key,
            author_name, content, status,
            ai_verdict, ai_reason_zh, ai_reason_en, ai_prompt_zh, ai_prompt_en, ai_analyzed_at,
            owner_seen_at, created_at
     FROM review_pins WHERE project_id = ? AND is_hidden = FALSE AND deleted_at IS NULL ORDER BY pin_index ASC`,
    [projectRow.id]
  ), db.get<any>(
    `SELECT * FROM prd_documents WHERE project_id = ?`,
    [projectRow.id]
  ), includeAnalytics ? db.query<any>(
    `SELECT device_type, duration_sec, visited_at FROM visit_logs WHERE project_id = ? ORDER BY visited_at DESC LIMIT 200`,
    [projectRow.id]
  ) : []]);
  const selected = versions.find(v => v.version_num === projectRow.current_version) || versions[0];
  const currentVer = selected && await db.get(`SELECT entry_file,panorama_json${includeDom ? ',dom_digest_json' : ''} FROM project_versions WHERE project_id=? AND version_num=?`,[projectRow.id,selected.version_num]);

  const mobileVisits = visits.filter(v => v.device_type === 'mobile').length;
  const avgDurationSec =
    visits.length > 0
      ? Math.round(visits.reduce((acc, v) => acc + (v.duration_sec || 0), 0) / visits.length)
      : 0;

  const baseUrl = resolveBaseUrl(req);
  const entryFile = currentVer?.entry_file || 'index.html';
  const panorama = ensurePanorama(unpackJson(currentVer?.panorama_json, {}), entryFile);

  return {
    id: projectRow.id,
    slug: projectRow.slug,
    name: projectRow.name,
    currentVersion: projectRow.current_version,
    shareUrl: `${baseUrl}/p/${projectRow.slug}`,
    previewEntryUrl: `/s/${projectRow.slug}/${entryFile}`,
    entryFile,
    isOwner: Boolean(req.user && req.user.id === projectRow.owner_id),
    sourcePull: {
      enabled: Boolean(projectRow.source_pull_enabled), hasKey: Boolean(projectRow.source_pull_key_hash),
      keyPrefix: projectRow.source_pull_key_prefix ?? null, keyCreatedAt: projectRow.source_pull_key_created_at ?? null,
      keyLastUsedAt: projectRow.source_pull_key_last_used_at ?? null
    },
    passcodeEnabled: projectRow.passcode_enabled,
    shareToolbarEnabled: Boolean(projectRow.share_toolbar_enabled ?? true),
    shareAiChatEnabled: Boolean(projectRow.share_ai_chat_enabled ?? true),
    passcode: projectRow.passcode,
    watermarkEnabled: projectRow.watermark_enabled,
    watermarkText: projectRow.watermark_text,
    expiryDays: projectRow.expiry_days,
    expiresAt: projectRow.expires_at,
    totalViews: projectRow.total_views,
    createdAt: projectRow.created_at,
    updatedAt: projectRow.updated_at,
    versions: versions.map(versionDetails),
    panorama,
    ...(includeDom ? {domDigest:unpackJson<PageDomDigest[]>(currentVer?.dom_digest_json, [])} : {}),
    unreadPins: pins.filter(p => !p.owner_seen_at && p.status === 'open').length,
    pins: pins.map(mapPinRow),
    prd: prdRow
      ? {
          basedOnVersion: prdRow.based_on_version,
          title: prdRow.title,
          ...await prdFields(db,projectRow.id,prdRow),
          updatedAt: prdRow.updated_at
        }
      : { basedOnVersion: projectRow.current_version, title: projectRow.name, rules: [], updatedAt: Date.now() },
    ...(includeAnalytics ? {analytics: {
      totalViews: projectRow.total_views,
      recentSessions: visits.length,
      mobileRatio: visits.length > 0 ? Math.round((mobileVisits / visits.length) * 100) : 0,
      avgDurationSec
    }} : {})
  };
}

async function handleIncomingPackage(
  req: AuthedRequest,
  res: Response,
  source: Buffer|string,
  originalFilename: string,
  targetProjectId?: string,
  changelog?: string,
  commitTitle?: string,
  sourceChannel: SourceChannel = 'web',
  preferredName?: string
) {
  try {
    const input={user:req.user,originalFilename,targetProjectId,changelog,commitTitle,sourceChannel,preferredName};
    const outcome = typeof source==='string' ? await publishPrototypeFile({...input,filePath:source}).finally(()=>fs.promises.rm(source,{force:true})) : await publishPrototypeBuffer({...input,buffer:source});
    if (outcome.requiresAuth) return res.json({...outcome,...skipReport(outcome.summary)});
    invalidateProject(outcome.project.id);
    await outcome.finalizePrd();
    const db = await getDb();
    const project = await buildFullProjectPayload(db, await db.get('SELECT * FROM projects WHERE id=?',[outcome.project.id]), req, res);
    return res.json({requiresAuth:false, project,versionMeta:outcome.versionMeta,...skipReport(outcome)});
  } catch (error) {
    if (error instanceof PublishError) return res.status(uploadErrorStatus(error.message)).json({error:error.message, message:error.detail});
    throw error;
  }
}

// ==================== Health & Auth Routes ====================

apiRouter.get('/meta', (_req,res) => {
  const isolatedPreview = isIsolatedPreviewOrigin();
  res.set('Cache-Control','no-store').json({...editionMeta(), appOrigin:httpOrigin(CONFIG.APP_ORIGIN),previewOrigin:isolatedPreview ? httpOrigin(CONFIG.PREVIEW_ORIGIN) : '',isolatedPreview});
});

apiRouter.get('/health', async (_req, res) => {
  const db = await getDb();
  res.json({ ok: true, dbEngine: db.engine, timestamp: Date.now(),startupWarnings:CONFIG.startupWarnings,maintenanceMode:await getConfigValue('site.maintenance_enabled') });
});

apiRouter.get('/auth/me', async (req: AuthedRequest, res) => {
  if (!req.user) {
    return res.json({ user: null, quota: null });
  }
  const db = await getDb();
  const quota = await getUserQuota(db, req.user);
  return res.json({ user: serializeUser(req.user), quota });
});

async function respondWithSession(db: DbAdapter, user: LoginUser & { password_hash?: string | null }, req: Request, res: Response, status: number) {
  const token = signAuthToken(user.id, user.token_version ?? 0);
  setAuthCookie(res, token);

  const stagingToken = typeof req.body?.stagingToken === 'string' ? req.body.stagingToken.trim() : '';
  let claimedProject = null;
  let claimError: string | null = null;
  if (stagingToken) {
    try {
      const project = await claimStagingIntoProject(db, user, stagingToken);
      if (project) {
        (req as AuthedRequest).user = user;
        invalidateProject(project.id);
        claimedProject = await buildFullProjectPayload(db, project, req, res, true);
      }
    } catch (error) {
      claimError = error instanceof Error && /^[A-Z0-9_]{2,64}$/.test(error.message) ? error.message : 'CLAIM_FAILED';
    }
  }
  const quota = await getUserQuota(db, user);
  return res.status(status).json({ ok: true, token, user: serializeUser(user), quota, claimedProject, claimError });
}

const emailExists = { error: 'EMAIL_EXISTS', message: '该邮箱已注册，请直接登录 / This email is already registered' };
const emailBlacklisted = { error: 'EMAIL_BLACKLISTED', message: '该邮箱已被加入黑名单 / This email is blacklisted' };
const weakPassword = { error: 'WEAK_PASSWORD', message: '密码长度须为 6–128 个字符 / Password must be 6–128 characters' };
const DUMMY_PASSWORD_HASH = hashPassword('lingo-timing-guard-dummy');
const PASSWORD_FAILURE_WINDOW_MS = 15 * 60 * 1000;

function passwordLocked(res: Response, retryAfterSec: number) {
  return res.set('Retry-After', String(retryAfterSec)).status(429).json({
    error: 'LOGIN_LOCKED',
    retryAfterSec,
    message: `尝试次数过多，请 ${retryAfterSec} 秒后重试 / Too many attempts, retry in ${retryAfterSec}s`
  });
}

apiRouter.post('/auth/register', limitRegistration, async (req, res, next) => {
  try {
    if (await getConfigValue<boolean>('site.registration_enabled') === false) {
      return res.status(403).json({ error: 'REGISTRATION_DISABLED', message: '当前暂未开放新用户注册 / Registration is currently disabled' });
    }
    const email = normalizeEmail(req.body?.email);
    if (!isValidEmail(email)) return res.status(400).json({ error: 'INVALID_EMAIL', message: '请输入有效的邮箱地址 / Enter a valid email address' });
    if (await isRiskBlacklisted('email', email)) return res.status(403).json(emailBlacklisted);
    const password = req.body?.password;
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) return res.status(400).json(weakPassword);

    const nickname = (typeof req.body?.nickname === 'string' ? req.body.nickname.trim().slice(0, 32) : '')
      || email.split('@')[0].slice(0, 24) || 'User';
    const db = await getDb();
    if (await db.get('SELECT id FROM users WHERE LOWER(email) = ?', [email])) return res.status(409).json(emailExists);

    const id = crypto.randomUUID();
    const passwordHash = await hashPasswordAsync(password);
    const now = Date.now();
    let user: (LoginUser & { password_hash: string | null }) | null;
    try {
      user = await db.get<LoginUser & { password_hash: string | null }>(`INSERT INTO users (id, phone, email, password_hash, nickname, plan, is_verified, preferred_lang, created_at, last_login_at)
        VALUES (?, NULL, ?, ?, ?, 'free', TRUE, 'zh', ?, ?) ON CONFLICT DO NOTHING RETURNING *`,
      [id, email, passwordHash, nickname, now, now]);
    } catch (error) {
      if (isUserEmailConflict(error)) return res.status(409).json(emailExists);
      throw error;
    }
    if (!user) return res.status(409).json(emailExists);
    return await respondWithSession(db, user, req, res, 201);
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/auth/password-login', async (req, res, next) => {
  try {
    const email = normalizeEmail(req.body?.email ?? req.body?.account);
    const password = req.body?.password;
    if (!isValidEmail(email) || typeof password !== 'string' || password.length < 6 || password.length > 128) {
      return res.status(400).json({
        error: 'INVALID_CREDENTIALS',
        message: '请输入有效的邮箱和 6–128 个字符的密码 / Enter a valid email and a 6–128 character password'
      });
    }
    if (await isRiskBlacklisted('email', email)) return res.status(403).json(emailBlacklisted);
    const credentialKey = `login-pwd:${req.ip || 'unknown'}:${email}`;
    const lockedSec = failureLockRemaining(credentialKey);
    if (lockedSec > 0) return passwordLocked(res, lockedSec);

    const db = await getDb();
    const user = await db.get<LoginUser & { password_hash: string | null }>(
      `SELECT * FROM users WHERE LOWER(email) = ?`, [email]
    );
    const passwordMatches = await verifyPasswordAsync(password, user?.password_hash || DUMMY_PASSWORD_HASH);
    if (!user?.password_hash || !passwordMatches) {
      const failure = registerFailure(credentialKey, PASSWORD_FAILURE_WINDOW_MS, 8, PASSWORD_FAILURE_WINDOW_MS);
      if (failure.locked) return passwordLocked(res, failure.retryAfterSec);
      return res.status(401).json({
        error: 'WRONG_PASSWORD',
        message: '邮箱或密码不正确 / Incorrect email or password'
      });
    }
    clearFailures(credentialKey);
    if (user.phone && await isRiskBlacklisted('phone', user.phone)) return res.status(403).json({error:'PHONE_BLACKLISTED'});
    if (blocked(user,res)) return;
    await db.run(`UPDATE users SET last_login_at = ? WHERE id = ?`, [Date.now(), user.id]);
    return await respondWithSession(db, user, req, res, 200);
  } catch (error) {
    next(error);
  }
});

apiRouter.post('/auth/password/set', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    const { password, currentPassword } = req.body ?? {};
    const nickname = typeof req.body?.nickname === 'string' ? req.body.nickname.trim().slice(0, 32) || null : null;
    if (typeof password !== 'string' || password.length < 6 || password.length > 128) return res.status(400).json(weakPassword);

    const credentialKey = `pwd-set:${req.ip || 'unknown'}:${req.user!.id}`;
    const lockedSec = failureLockRemaining(credentialKey);
    if (lockedSec > 0) return passwordLocked(res, lockedSec);
    const db = await getDb();
    const current = await db.get<{ password_hash: string | null }>('SELECT password_hash FROM users WHERE id = ?', [req.user!.id]);
    if (!current) return res.status(401).json({error:'AUTH_REQUIRED'});
    if (current.password_hash && (typeof currentPassword !== 'string' || currentPassword.length > 128
        || !(await verifyPasswordAsync(currentPassword, current.password_hash)))) {
      const failure = registerFailure(credentialKey, PASSWORD_FAILURE_WINDOW_MS, 8, PASSWORD_FAILURE_WINDOW_MS);
      if (failure.locked) return passwordLocked(res, failure.retryAfterSec);
      return res.status(401).json({ error: 'WRONG_CURRENT_PASSWORD', message: '当前密码不正确 / Current password is incorrect' });
    }
    const hash = await hashPasswordAsync(password);
    const user = await db.get(
      `UPDATE users SET password_hash = ?, nickname = COALESCE(?, nickname), token_version = COALESCE(token_version,0) + 1
       WHERE id = ? AND COALESCE(token_version,0) = ? AND deleted_at IS NULL RETURNING id,token_version`,
      [hash, nickname, req.user!.id,(req.user as LoginUser).token_version ?? 0]
    );
    if (!user) return res.status(401).json({error:'AUTH_REQUIRED'});
    clearFailures(credentialKey);
    const token = signAuthToken(user.id,user.token_version);
    setAuthCookie(res,token);
    return res.json({ ok: true, token });
  } catch (error) {
    next(error);
  }
});

apiRouter.patch('/auth/lang', requireAuth, async (req: AuthedRequest, res) => {
  const lang = req.body?.lang === 'en' ? 'en' : 'zh';
  const db = await getDb();
  await db.run(`UPDATE users SET preferred_lang = ? WHERE id = ?`, [lang, req.user!.id]);
  res.json({ ok: true, lang });
});

apiRouter.post('/auth/logout', (_req, res) => {
  clearAuthCookie(res);
  res.json({ ok: true });
});

// ==================== Upload & Project Management Routes ====================

async function diskGuard(_req:Request,res:Response,next:express.NextFunction) {
  try {
    if ((await checkDiskFreeze()).frozen) return res.status(503).json({error:'DISK_FROZEN'});
    next();
  } catch (error) { next(error); }
}
function uploadErrorStatus(code:string) {
  if (code==='UPLOAD_TICKET_REQUIRED' || code==='UPLOAD_TICKET_REVOKED') return 401;
  if (code==='UPLOAD_TICKET_USED') return 409;
  if (code==='UPLOAD_TICKET_EXPIRED') return 410;
  if (code==='UPLOAD_TICKET_NOT_FOUND') return 404;
  if (code==='ACCOUNT_BANNED') return 403;
  if (code==='RATE_LIMITED') return 429;
  if (code==='BUSY' || code==='MAINTENANCE') return 503;
  if (code==='UNSUPPORTED_MEDIA_TYPE') return 415;
  if (code === 'DISK_FROZEN') return 503;
  if (code === 'PACKAGE_TOO_LARGE') return 413;
  if (code === 'PROJECT_NOT_FOUND') return 404;
  if (code.endsWith('_QUOTA_EXCEEDED')) return 403;
  return 400;
}
const ingestDir=()=>path.join(CONFIG.STORAGE_DIR,'.ingest');
function ingestStorage(name:string) {
  return multer.diskStorage({destination:ingestDir(),filename:(_req,_file,callback)=>callback(null,name)});
}
async function claimTicket(token:string) {
  const db=await getDb();
  return db.transaction(async session=>{
    const ticket=await session.get(`SELECT * FROM mcp_upload_tickets WHERE token_hash=?${db.engine==='postgres'?' FOR UPDATE':''}`,[hashToken(token)]);
    if(!ticket) throw new Error('UPLOAD_TICKET_NOT_FOUND');
    if(ticket.status!=='pending') throw new Error('UPLOAD_TICKET_USED');
    if(ticket.expires_at<=Date.now()) throw new Error('UPLOAD_TICKET_EXPIRED');
    const user=await session.get<Account>('SELECT id,email,phone,nickname,plan,preferred_lang,is_verified,status,banned_until,deleted_at,token_version FROM users WHERE id=?',[ticket.owner_id]);
    if(!user || user.deleted_at!==null) throw new Error('UPLOAD_TICKET_NOT_FOUND');
    if(accountBlocked(user) || !['active','banned_temp'].includes(user.status)) throw new Error('ACCOUNT_BANNED');
    if((ticket.user_token_version ?? 0) !== (user.token_version ?? 0)) throw new Error('UPLOAD_TICKET_REVOKED');
    if(ticket.pat_id && !await session.get('SELECT id FROM user_api_tokens WHERE id=? AND user_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)',[ticket.pat_id,user.id,Date.now()])) throw new Error('UPLOAD_TICKET_REVOKED');
    const maintenance=await session.get('SELECT value_text FROM system_configs WHERE config_key=?',['site.maintenance_enabled']);
    if(maintenance?.value_text==='true') throw new Error('MAINTENANCE');
    if(!consume(`mcp:push:${user.id}`,3600_000,20).allowed) throw new Error('RATE_LIMITED');
    if(ticket.target_project_id && !await session.get("SELECT id FROM projects WHERE id=? AND owner_id=? AND status='active' AND deleted_at IS NULL",[ticket.target_project_id,user.id])) throw new Error('PROJECT_NOT_FOUND');
    await session.run("UPDATE mcp_upload_tickets SET status='uploading',consumed_at=? WHERE id=?",[Date.now(),ticket.id]);
    return {ticket,user};
  });
}
async function mcpUploadHandler(req:Request,res:Response,next:express.NextFunction) {
  let tmp:string|undefined, ticketId:string|undefined, received=0;
  try {
    const token=req.get('authorization')?.match(/^Bearer (lup_\S+)$/i)?.[1];
    if(!token) throw new Error('UPLOAD_TICKET_REQUIRED');
    const type=(req.get('content-type')||'').split(';')[0].trim().toLowerCase();
    if(!['multipart/form-data','','application/zip','application/octet-stream'].includes(type)) throw new Error('UNSUPPORTED_MEDIA_TYPE');
    const {ticket,user}=await claimTicket(token);
    ticketId=ticket.id; tmp=path.join(ingestDir(),ticket.id);
    const meta=JSON.parse(ticket.meta_json);
    let originalFilename=ticket.original_filename;
    if(type==='multipart/form-data') {
      try {
        await runMulterSingle(req, res, ticket.id, ticket.max_bytes, 3, 4);
      } catch (error: any) {
        if (error?.message === 'UPLOAD_ABORTED') throw error;
        throw new Error(error?.code === 'LIMIT_FILE_SIZE' ? 'PACKAGE_TOO_LARGE' : 'INVALID_ARCHIVE');
      }
      received=req.file?.size??0;
      const name=path.posix.basename(Buffer.from(req.file?.originalname??'','latin1').toString('utf8').replace(/\\/g,'/'));
      if(!meta.explicitFilename && /\.(?:zip|html?)$/i.test(name) && !/[\x00-\x1f:\uFFFD]/.test(name) && name.length<=255) originalFilename=name;
    } else {
      if(Number(req.get('content-length'))>ticket.max_bytes) throw new Error('PACKAGE_TOO_LARGE');
      const body=new PassThrough();
      const abort=()=>body.destroy(new Error('UPLOAD_ABORTED'));
      req.setTimeout(120_000);
      req.once('timeout',abort).once('aborted',abort).once('error',abort).pipe(body);
      try {
        await pipeline(body,new Transform({transform(chunk,_encoding,callback){received+=chunk.length; callback(received>ticket.max_bytes?new Error('PACKAGE_TOO_LARGE'):null,chunk);}}),fs.createWriteStream(tmp,{flags:'wx',mode:0o600}));
      } finally { req.off('timeout',abort).off('aborted',abort).off('error',abort); req.setTimeout(600_000); req.unpipe(body); }
    }
    if(!received) throw new Error('INVALID_ARCHIVE');
    const filePath=tmp;
    const result=await withHeavySlot(()=>publishPrototypeFile({user,filePath,originalFilename,targetProjectId:ticket.target_project_id,preferredName:meta.name,changelog:meta.changelog,commitTitle:meta.commitTitle,sourceChannel:'mcp',shareToolbarEnabled:meta.shareToolbarEnabled,shareAiChatEnabled:meta.shareAiChatEnabled}));
    const payload=await finishPush(user.id,resolveBaseUrl(req),result,!ticket.target_project_id);
    await fs.promises.rm(tmp,{force:true}); tmp=undefined;
    await (await getDb()).run("UPDATE mcp_upload_tickets SET status='done',result_json=?,bytes_received=? WHERE id=?",[JSON.stringify(payload),received,ticketId]);
    res.json(payload);
  } catch(error:any) {
    const code=/^[A-Z][A-Z_]+$/.test(error.message)?error.message:'UPLOAD_FAILED';
    try {
      if(ticketId) await (await getDb()).run("UPDATE mcp_upload_tickets SET status='failed',error_code=?,bytes_received=? WHERE id=?",[code,received,ticketId]);
      if(res.headersSent || res.writableEnded) return;
      if(code==='BUSY') res.set('Retry-After','5');
      if(code==='PACKAGE_TOO_LARGE' || code==='UPLOAD_ABORTED') res.set('Connection','close');
      res.status(code==='UPLOAD_FAILED'?500:uploadErrorStatus(code)).json({error:code,message:error instanceof PublishError?error.detail:code});
    } catch(failed) { next(failed); }
  } finally { if(tmp) await fs.promises.rm(tmp,{force:true}).catch(next); }
}
apiRouter.post('/mcp/upload',createRateLimiter('mcp_upload'),diskGuard,mcpUploadHandler);
apiRouter.post('/upload', createRateLimiter('upload'),diskGuard, parseUpload, async (req: AuthedRequest, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'NO_FILE', message: '请选择 .zip 或 .html 原型包' });
    }
    const originalFilename = Buffer.from(req.file.originalname, 'latin1').toString('utf8');
    const projectId = req.body?.projectId ? String(req.body.projectId) : undefined;
    const changelog = req.body?.changelog ? String(req.body.changelog) : undefined;
    const preferredName = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 60) || undefined : undefined;
    if (!validCommitFields(req.body)) return res.status(400).json({error:'INVALID_COMMIT_METADATA'});
    return await handleIncomingPackage(req, res, req.file.path, originalFilename, projectId, changelog,req.body?.commitTitle,'web',preferredName);
  } catch (err: any) {
    const code = err?.message || 'UPLOAD_PARSE_ERROR';
    const msgMap: Record<string, string> = {
      UNSUPPORTED_FORMAT: '仅支持上传 .zip 压缩包或 .html 单文件 / Only .zip or .html supported',
      NO_HTML_ENTRY_FOUND: '压缩包内未找到可渲染的 HTML 入口文件 / No .html file found inside archive',
      NO_VALID_STATIC_FILES: '压缩包内未包含合法的静态网页资源 / No supported static files',
      INVALID_ARCHIVE: '压缩包已损坏或格式不正确 / Corrupt or invalid archive',
      ARCHIVE_HASH_BLOCKED:'归档命中风险黑名单 / Archive hash blocked',
      ARCHIVE_PATH_TRAVERSAL:'路径不安全 / Unsafe archive path', ARCHIVE_SYMLINK:'不支持符号链接 / Symlinks are not supported',
      ARCHIVE_PARSE_TIMEOUT:'解析超时 / Archive analysis timed out', ARCHIVE_COMPRESSION_RATIO:'压缩比过高 / Excessive compression ratio',
      ARCHIVE_CENTRAL_DIRECTORY_TOO_LARGE:'压缩包目录过大 / ZIP directory exceeds 16 MiB',UPLOAD_FILENAME_BLOCKED:'文件名不允许 / Filename blocked',
      FILE_TOO_LARGE: '单文件 HTML 超过体积上限 / Single HTML file exceeds size limit',
      ARCHIVE_UNZIPPED_TOO_LARGE: `解压大小超限 / Uncompressed limit: ${await getConfigValue('upload.max_unzipped_bytes')} bytes total, ${await getConfigValue('upload.max_single_file_bytes')} per file`,
      TOO_MANY_FILES_IN_ARCHIVE: `压缩包条目过多 / Too many entries (kept-file limit: ${await getConfigValue('upload.max_zip_files')})`
    };
    const publicCode = /^[A-Z_]+$/.test(code) ? code : 'UPLOAD_PARSE_ERROR';
    return res.status(uploadErrorStatus(publicCode)).json({ error: publicCode, message: msgMap[publicCode] || publicCode });
  } finally { if(req.file) await fs.promises.rm(req.file.path,{force:true}); }
});

apiRouter.post('/upload/sample', createRateLimiter('upload_sample'),diskGuard, async (req: AuthedRequest, res) => {
  try {
    const sampleBuf = buildSamplePrototypeZip();
    const projectId = req.body?.projectId ? String(req.body.projectId) : undefined;
    return await handleIncomingPackage(
      req,
      res,
      sampleBuf,
      'crm-leads-pool-v2.zip',
      projectId,
      typeof req.body?.changelog === 'string' ? req.body.changelog : undefined,'初始化官方示例原型','sample'
    );
  } catch (err: any) {
    const code = /^[A-Z_]+$/.test(err?.message) ? err.message : 'SAMPLE_BUILD_ERROR';
    return res.status(uploadErrorStatus(code)).json({ error:code, message:code });
  }
});

apiRouter.post('/projects/claim', requireAuth, async (req: AuthedRequest, res) => {
  const stagingToken = String(req.body?.stagingToken || '');
  const preferredName = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 60) || undefined : undefined;
  if (!stagingToken) {
    return res.status(400).json({ error: 'MISSING_STAGING_TOKEN' });
  }
  const db = await getDb();
  try {
    const projRow = await claimStagingIntoProject(db, req.user!, stagingToken, preferredName);
    if (!projRow) {
      return res.status(404).json({ error: 'STAGING_EXPIRED', message: '暂存原型包已过期或已被认领' });
    }
    invalidateProject(projRow.id);
    const payload = await buildFullProjectPayload(db, projRow, req, res);
    const quota = await getUserQuota(db, req.user!);
    return res.json({ ok: true, project: payload, quota });
  } catch (err: any) {
    if (/^[A-Z_]+$/.test(err?.message)) return res.status(uploadErrorStatus(err.message)).json({error:err.message});
    return res.status(500).json({ error: 'CLAIM_ERROR', message: '认领项目失败' });
  }
});

function matchesEtag(req: Request, res: Response, parts: unknown[]): boolean {
  const tag = '"' + crypto.createHash('sha256').update(JSON.stringify(parts)).digest('base64url') + '"';
  res.set('ETag', tag);
  return etagMatches(req.get('If-None-Match'),tag);
}

apiRouter.get('/projects', requireAuth, async (req: AuthedRequest, res) => {
  const db = await getDb();
  const rows = await db.query<any>(
    `SELECT p.*, v.entry_file AS version_entry_file, v.page_count, v.requirement_count, v.requirements_brief_json, v.diff_summary_json,
            CASE WHEN v.page_count IS NULL THEN v.panorama_json END AS version_panorama_json,
            v.commit_title,v.changelog,v.version_num,v.source_channel,v.created_at AS latest_version_at,
            (SELECT COUNT(*) FROM project_versions pv WHERE pv.project_id=p.id AND pv.is_purged=FALSE) AS version_count,
            (SELECT COUNT(*) FROM review_pins r
             WHERE r.project_id = p.id AND r.is_hidden = FALSE AND r.deleted_at IS NULL AND r.owner_seen_at IS NULL AND r.status = 'open') AS unread_pins
     FROM projects p
     LEFT JOIN project_versions v ON v.project_id = p.id AND v.version_num = p.current_version AND v.is_purged = FALSE
     WHERE p.owner_id = ? AND p.status = 'active' AND p.deleted_at IS NULL
     ORDER BY p.updated_at DESC`,
    [req.user!.id]
  );
  const baseUrl = resolveBaseUrl(req);
  const quota = await getUserQuota(db, req.user!);
  res.set('Cache-Control','private, no-cache');
  if (matchesEtag(req,res,[req.user!.id,baseUrl,quota,rows.map(row => [row.id,row.slug,row.name,row.current_version,
    row.passcode_enabled,row.share_toolbar_enabled,row.share_ai_chat_enabled,row.watermark_enabled,row.expiry_days,row.total_views,
    row.unread_pins,row.version_count,row.commit_title,row.changelog,row.source_channel,row.latest_version_at,row.page_count,
    row.requirement_count,row.requirements_brief_json,row.diff_summary_json,row.updated_at,row.version_num,row.version_entry_file,row.version_panorama_json])])) return res.status(304).end();
  const payload = {
    quota,
    projects: rows.map(r => {
      const panorama = r.page_count == null ? ensurePanorama(unpackJson(r.version_panorama_json, {}), r.version_entry_file || 'index.html') : null;
      const realPageCount = panorama ? new Set(panorama.nodes.filter(n => n.kind !== 'ai_edge' && !n.id.startsWith('__')).map(n => n.path)).size : Number(r.page_count);
      return {
      id: r.id,
      slug: r.slug,
      name: r.name,
      currentVersion: r.current_version,
      shareUrl: `${baseUrl}/p/${r.slug}`,
      passcodeEnabled: r.passcode_enabled,
      shareToolbarEnabled: Boolean(r.share_toolbar_enabled ?? true),
      shareAiChatEnabled: Boolean(r.share_ai_chat_enabled ?? true),
      watermarkEnabled: r.watermark_enabled,
      expiryDays: r.expiry_days,
      totalViews: r.total_views,
      unreadPins: Number(r.unread_pins) || 0,
      pageCount: realPageCount, versionCount:Number(r.version_count),latestCommitTitle:fallbackTitle(r),
      latestSourceChannel:r.source_channel || 'web',latestVersionAt:r.latest_version_at == null ? null : Number(r.latest_version_at),
      requirementCount: panorama ? panorama.requirements.length : Number(r.requirement_count),
      requirements: panorama ? toRequirementBriefs(panorama.requirements) : unpackJson(r.requirements_brief_json, []),
      diffSummary: unpackJson(r.diff_summary_json,null),
      updatedAt: r.updated_at
      };
    })
  };
  res.type('application/json; charset=utf-8').end(JSON.stringify(payload));
});

apiRouter.get('/projects/:id/download', requireAuth, async (req: ApiRequest, res, next) => {
  const rate = consume(`download:user:${req.user!.id}`,60_000,10);
  if (!rate.allowed) return res.status(429).set('Retry-After',String(rate.retryAfterSec)).json({error:'RATE_LIMITED'});
  try {
    const requested = req.query.version;
    if (requested !== undefined && (typeof requested !== 'string' || !/^[1-9]\d*$/.test(requested) || !Number.isSafeInteger(Number(requested)))) return res.status(404).json({error:'VERSION_NOT_FOUND'});
    const {project,version} = await ownedVersion(req.user!.id,{projectId:req.params.id,version:requested === undefined ? undefined : Number(requested)});
    if (req.patTokenId) touchPatLastUsed(req.patTokenId);
    await sendVersionZip(res,project.slug,project.name,version);
  } catch (error) {
    const code = error instanceof Error ? error.message : '';
    const status = ({PROJECT_NOT_FOUND:404,VERSION_NOT_FOUND:404,VERSION_PURGED:409} as Record<string,number>)[code];
    if (status) return res.status(status).json({error:code});
    next(error);
  }
});

async function sendVersionZip(res: Response, projectSlug: string, projectName: string, version: Record<string,any>) {
  try {
    const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(),'lingo-download-'));
    try {
      const file = path.join(tmp,'package.zip');
      await withHeavySlot(async () => {
        storedZip(storedFiles(version.storage_dir)).writeZip(file);
      });
      const slug = String(projectSlug).replace(/[^a-z0-9_-]/gi,'-') || 'prototype';
      const name = encodeURIComponent(`${projectName}-v${version.version_num}.zip`).replace(/['()*]/g,char=>`%${char.charCodeAt(0).toString(16)}`);
      res.type('application/zip').set('Content-Length',String((await fs.promises.stat(file)).size))
        .set('Content-Disposition',`attachment; filename="${slug}-v${version.version_num}.zip"; filename*=UTF-8''${name}`).set('Cache-Control','private, no-store');
      await new Promise<void>((resolve,reject) => res.sendFile(file,{dotfiles:'allow',cacheControl:false},error => error ? reject(error) : resolve()));
    } finally { await fs.promises.rm(tmp,{recursive:true,force:true}); }
  } catch (error) {
    if (res.headersSent || res.destroyed || ['ECONNABORTED','EPIPE'].includes((error as NodeJS.ErrnoException)?.code || '')) {
      if (!res.writableEnded) res.destroy();
      return;
    }
    if (error instanceof Error && error.message === 'BUSY') return res.status(503).json({error:'BUSY'});
    throw error;
  }
}

apiRouter.get('/projects/:id', requireAuth, async (req: AuthedRequest, res,next) => {
  try {
  const db = await getDb();
  const row = await db.get<any>(
    `SELECT * FROM projects WHERE id = ? AND owner_id = ? AND status = 'active'`,
    [req.params.id, req.user!.id]
  );
  if (!row) {
    return res.status(404).json({ error: 'NOT_FOUND', message: '项目不存在' });
  }
  const payload = await buildFullProjectPayload(db, row, req, res);
  return res.json({ project: payload });
  } catch (error) { next(error); }
});

function validCommitFields(body: {commitTitle?:unknown; changelog?:unknown} | undefined) {
  return (body?.commitTitle === undefined || (typeof body.commitTitle === 'string' && body.commitTitle.length <= 200)) &&
    (body?.changelog === undefined || (typeof body.changelog === 'string' && body.changelog.length <= 500));
}

async function ownedTimelineVersion(req: AuthedRequest, res: Response, includePurged = false) {
  const versionNum = Number(req.params.versionNum);
  if (!/^[1-9]\d*$/.test(req.params.versionNum) || !Number.isSafeInteger(versionNum) || versionNum > 2147483647) {
    res.status(400).json({error:'INVALID_VERSION'}); return;
  }
  const db = await getDb();
  const row = await db.get(`SELECT v.* FROM project_versions v JOIN projects p ON p.id=v.project_id
    WHERE p.owner_id=? AND p.id=? AND p.status='active' AND p.deleted_at IS NULL AND v.version_num=? ${includePurged ? '' : 'AND v.is_purged=FALSE'}`,[req.user!.id,req.params.id,versionNum]);
  if (!row) { res.status(404).json({error:'VERSION_NOT_FOUND'}); return; }
  return {row,db};
}

apiRouter.get('/projects/:id/versions/:versionNum/diff', requireAuth, async (req: AuthedRequest,res,next) => {
  try {
    res.set('Cache-Control','private, no-store');
    const owned = await ownedTimelineVersion(req,res,true);
    if (owned) res.json({diff:await ensureVersionManifestAndDiff(owned.db,owned.row.project_id,owned.row,{persist:!(await getConfigValue<boolean>('site.maintenance_enabled'))})});
  } catch (error) { next(error); }
});
apiRouter.get('/projects/:id/versions/:versionNum/panorama', requireAuth, async (req: AuthedRequest,res,next) => {
  try {
    res.set('Cache-Control','private, no-store');
    const owned = await ownedTimelineVersion(req,res);
    if (!owned) return;
    const {row} = owned;
    res.json({versionNum:row.version_num,entryFile:row.entry_file,panorama:ensurePanorama(unpackJson(row.panorama_json,{}),row.entry_file),domDigest:unpackJson(row.dom_digest_json,[])});
  } catch (error) { next(error); }
});
apiRouter.patch('/projects/:id/versions/:versionNum', requireAuth, async (req: AuthedRequest,res,next) => {
  try {
    res.set('Cache-Control','private, no-store');
    const {commitTitle,changelog} = req.body ?? {};
    if (!validCommitFields(req.body) || (commitTitle === undefined && changelog === undefined) || commitTitle?.trim() === '') return res.status(400).json({error:'INVALID_COMMIT_METADATA'});
    const owned = await ownedTimelineVersion(req,res);
    if (!owned) return;
    const {db,row} = owned;
    await db.run('UPDATE project_versions SET commit_title=COALESCE(?,commit_title),changelog=COALESCE(?,changelog) WHERE id=? AND is_purged=FALSE',[commitTitle?.trim() ?? null,changelog?.replace(/\r\n?/g,'\n').trim() ?? null,row.id]);
    invalidateProject(row.project_id);
    const updated = await db.get(`SELECT ${timelineColumns} FROM project_versions WHERE id=? AND is_purged=FALSE`,[row.id]);
    if (!updated) return res.status(404).json({error:'VERSION_NOT_FOUND'});
    res.json({version:versionDetails(updated)});
  } catch (error) { next(error); }
});

apiRouter.patch('/projects/:id/panorama-layout', requireAuth, async (req: AuthedRequest, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    const userId = req.user!.id;
    const rl = consume(`panorama:layout:${userId}`, 60_000, 120);
    if (!rl.allowed) return res.set('Retry-After', String(rl.retryAfterSec)).status(429).json({ error: 'RATE_LIMITED', message: '操作过于频繁，请稍后重试' });
    const rawOffsets = req.body?.cardOffsets;
    const rawViewport = req.body?.viewport;
    const viewport = sanitizeViewport(rawViewport);
    if ((rawOffsets === undefined && rawViewport === undefined) || (rawViewport != null && !viewport) ||
        (rawOffsets !== undefined && (!rawOffsets || typeof rawOffsets !== 'object' || Array.isArray(rawOffsets) || Object.keys(rawOffsets).length > 600))) {
      return res.status(400).json({ error: 'INVALID_LAYOUT', message: '无效的画布布局数据 / Invalid panorama layout' });
    }
    const requestedVersion = req.body?.version;
    if (requestedVersion != null && (!Number.isSafeInteger(requestedVersion) || requestedVersion < 1 || requestedVersion > 2147483647)) {
      return res.status(400).json({ error: 'INVALID_VERSION', message: '无效的版本号 / Invalid version' });
    }
    const db = await getDb();
    const lock = db.engine === 'postgres' ? ' FOR UPDATE' : '';
    const result = await db.transaction(async session => {
      const project = await session.get(`SELECT * FROM projects WHERE id = ? AND owner_id = ? AND status = 'active' AND deleted_at IS NULL${lock}`, [req.params.id, userId]);
      if (!project) return { error: 'NOT_FOUND', message: '项目不存在' };
      const verRow = await session.get(`SELECT id, version_num, entry_file, panorama_json FROM project_versions WHERE project_id = ? AND version_num = ? AND is_purged = FALSE${lock}`, [project.id, requestedVersion ?? project.current_version]);
      if (!verRow) return { error: 'VERSION_NOT_FOUND', message: '版本不存在或已清理' };
      const nextPanorama = ensurePanorama(unpackJson(verRow.panorama_json,{}), verRow.entry_file || 'index.html');
      if (rawOffsets !== undefined) nextPanorama.cardOffsets = sanitizeCardOffsets(rawOffsets, new Set(nextPanorama.nodes.map(node => node.id)), new Set(nextPanorama.requirements.map(requirement => requirement.id)));
      if (rawViewport === null) delete nextPanorama.viewport;
      else if (viewport) nextPanorama.viewport = viewport;
      await session.run('UPDATE project_versions SET panorama_json = ? WHERE id = ?', [packJson(nextPanorama), verRow.id]);
      await session.run('UPDATE projects SET updated_at = ? WHERE id = ?', [Date.now(), project.id]);
      return { ok: true, version: verRow.version_num, cardOffsets: nextPanorama.cardOffsets ?? {}, viewport: nextPanorama.viewport ?? null };
    });
    if (!result.error) invalidateProject(req.params.id);
    return res.status(result.error ? 404 : 200).json(result);
  } catch (error) {
    return next(error);
  }
});

apiRouter.get('/projects/:id/wiki',requireAuth,async (req:AuthedRequest,res,next)=>{
  try {
    res.set('Cache-Control', 'private, no-store');
    const db=await getDb();
    const project=await db.get("SELECT id,current_version FROM projects WHERE id=? AND owner_id=? AND status='active' AND deleted_at IS NULL",[req.params.id,req.user!.id]);
    if (!project) return res.status(404).json({error:'NOT_FOUND'});
    await ensureProjectWiki(db,project.id,project.current_version);
    const base={projectId:project.id,version:project.current_version};
    if (typeof req.query.slug==='string') {
      const page=await readWikiPage(db,project.id,base.version,req.query.slug);
      return page ? res.json({...base,...page}) : res.status(404).json({error:'PAGE_NOT_FOUND'});
    }
    return res.json({...base,pages:await wikiDirectory(db,project.id,base.version)});
  } catch(error) {next(error);}
});

apiRouter.get('/projects/:id/tree', requireAuth, async (req: AuthedRequest, res) => {
  const db = await getDb();
  const project = await db.get<any>(`SELECT id, owner_id, current_version FROM projects WHERE id=? AND owner_id=? AND status='active' AND deleted_at IS NULL`, [req.params.id, req.user!.id]);
  if (!project) return res.status(404).json({ error: 'NOT_FOUND' });
  const version = await db.get<any>(`SELECT version_num, entry_file, panorama_json FROM project_versions WHERE project_id=? AND version_num=? AND is_purged=FALSE`, [project.id, project.current_version]);
  if (!version) return res.status(404).json({ error: 'VERSION_NOT_FOUND' });
  const panorama = ensurePanorama(unpackJson(version.panorama_json,{}), version.entry_file || 'index.html');
  const pins = await db.query<any>(`SELECT page_path, status FROM review_pins WHERE project_id=? AND is_hidden=FALSE AND deleted_at IS NULL`, [project.id]);
  const counts = new Map<string, { openPins: number; totalPins: number }>();
  pins.forEach(pin => { const count = counts.get(pin.page_path) || { openPins: 0, totalPins: 0 }; count.totalPins++; if (pin.status === 'open') count.openPins++; counts.set(pin.page_path, count); });
  const pages = panorama.requirements.flatMap(requirement => requirement.pages.map(page => ({ path: page.path, title: page.title, requirementId: requirement.id, ...(counts.get(page.path) || { openPins: 0, totalPins: 0 }) })));
  const payload: ProjectTreePayload = { projectId: project.id, version: version.version_num, entryPath: version.entry_file || 'index.html', requirements: panorama.requirements, pages };
  return res.json(payload);
});

apiRouter.delete('/projects/:id', requireAuth, async (req: AuthedRequest, res) => {
  const db = await getDb();
  const row = await db.get<any>(
    `SELECT * FROM projects WHERE id = ? AND owner_id = ?`,
    [req.params.id, req.user!.id]
  );
  if (!row) return res.status(404).json({ error: 'NOT_FOUND' });

  await db.transaction(async session => {
    const now=Date.now();
    await session.run("UPDATE projects SET status='deleted',deleted_at=?,updated_at=?,total_storage_bytes=0 WHERE id=?",[now,now,row.id]);
    await session.run('UPDATE project_versions SET is_purged=TRUE WHERE project_id=?',[row.id]);
    await session.run('DELETE FROM project_wiki_pages WHERE project_id=?',[row.id]);
    await deleteVersionFiles(session,row.id);
  });
  invalidateProject(row.id);
  const projDir = path.join(CONFIG.STORAGE_DIR, row.id);
  fs.rmSync(projDir, { recursive: true, force: true });
  const quota = await getUserQuota(db, req.user!);
  return res.json({ ok: true, quota });
});

apiRouter.patch('/projects/:id/settings', requireAuth, async (req: AuthedRequest, res,next) => {
  try {
  const db = await getDb();
  const row = await db.get<any>(
    `SELECT * FROM projects WHERE id = ? AND owner_id = ? AND status = 'active'`,
    [req.params.id, req.user!.id]
  );
  if (!row) return res.status(404).json({ error: 'NOT_FOUND' });

  let name = row.name;
  if (typeof req.body?.name === 'string' && req.body.name.trim()) {
    name = req.body.name.trim().slice(0, 80);
  }

  let slug = row.slug;
  if (typeof req.body?.slug === 'string' && req.body.slug.trim()) {
    const cleanSlug = req.body.slug
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '')
      .slice(0, 32);
    if (cleanSlug !== row.slug) {
      const reserved = await getConfigValue<string[]>('preview.slug_reserved_words');
      if ([...reserved,'admin','api','login','register','health','p','v','static','assets','share','preview','docs','help','support'].includes(cleanSlug)) return res.status(400).json({error:'SLUG_RESERVED'});
      if (!/^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/.test(cleanSlug)) return res.status(400).json({error:'INVALID_SLUG'});
      const taken = await db.get(`SELECT id FROM projects WHERE slug = ?`, [cleanSlug]);
      if (taken) {
        return res.status(409).json({ error: 'SLUG_TAKEN', message: '该自定义短链已被占用' });
      }
      if (!(await getUserEffectiveQuota(req.user!.id)).customSlugAllowed) return res.status(403).json({error:'CUSTOM_SLUG_NOT_ALLOWED'});
      slug = cleanSlug;
    }
  }

  for (const field of ['shareToolbarEnabled', 'shareAiChatEnabled']) {
    if (Object.hasOwn(req.body ?? {}, field) && typeof req.body[field] !== 'boolean') {
      return res.status(400).json({error:'INVALID_SETTING', message:`${field} must be a boolean`});
    }
  }
  const passcodeEnabled =
    typeof req.body?.passcodeEnabled === 'boolean' ? req.body.passcodeEnabled : row.passcode_enabled;

  let passcode = row.passcode;
  if (req.body?.refreshPasscode) {
    passcode = String(crypto.randomInt(1000,10000));
  } else if (typeof req.body?.passcode === 'string' && /^[a-zA-Z0-9]{4,12}$/.test(req.body.passcode.trim())) {
    passcode = req.body.passcode.trim();
  }

  const watermarkEnabled =
    typeof req.body?.watermarkEnabled === 'boolean'
      ? req.body.watermarkEnabled
      : row.watermark_enabled;

  const watermarkText =
    typeof req.body?.watermarkText === 'string' && req.body.watermarkText.trim()
      ? req.body.watermarkText.trim().slice(0, 100)
      : row.watermark_text;

  let expiryDays = row.expiry_days;
  let expiresAt = row.expires_at;
  if (typeof req.body?.expiryDays === 'number' && [0, 7, 30].includes(req.body.expiryDays)) {
    expiryDays = req.body.expiryDays;
    expiresAt = expiryDays === 0 ? null : Date.now() + expiryDays * 24 * 3600 * 1000;
  }

  await db.run(
    `UPDATE projects
     SET name = ?, slug = ?, passcode_enabled = ?, passcode = ?, watermark_enabled = ?, watermark_text = ?, expiry_days = ?, expires_at = ?, source_pull_enabled = ?, share_toolbar_enabled = COALESCE(?, share_toolbar_enabled), share_ai_chat_enabled = COALESCE(?, share_ai_chat_enabled), updated_at = ?
     WHERE id = ?`,
    [
      name,
      slug,
      passcodeEnabled,
      passcode,
      watermarkEnabled,
      watermarkText,
      expiryDays,
      expiresAt,
      typeof req.body?.sourcePullEnabled === 'boolean' ? req.body.sourcePullEnabled : row.source_pull_enabled,
      req.body?.shareToolbarEnabled ?? null,
      req.body?.shareAiChatEnabled ?? null,
      Date.now(),
      row.id
    ]
  );

  invalidateProject(row.id);
  if (slug !== row.slug) { invalidateProject(row.slug); invalidateProject(slug); }
  const updated = await db.get<any>(`SELECT * FROM projects WHERE id = ?`, [row.id]);
  const payload = await buildFullProjectPayload(db, updated, req, res);
  return res.json({ project: payload });
  } catch (error) { next(error); }
});

const keyManagementPath = '/projects/:id/source-pull-key';
const ownedKeyProject = (db: DbAdapter, req: AuthedRequest) => db.get(
  "SELECT * FROM projects WHERE id = ? AND owner_id = ? AND status = 'active' AND deleted_at IS NULL", [req.params.id,req.user!.id]);

apiRouter.post(keyManagementPath, requireAuth, async (req: AuthedRequest, res, next) => {
  res.set('Cache-Control','no-store');
  try {
    const db = await getDb();
    const row = await ownedKeyProject(db,req);
    if (!row) return res.status(404).json({error:'NOT_FOUND'});
    const rate = consume(`sharepull:key:${req.user!.id}`,3600_000,20);
    if (!rate.allowed) return res.set('Retry-After',String(rate.retryAfterSec)).status(429).json({error:'RATE_LIMITED'});
    const token = generateShareKey(), prefix = token.slice(0,10), now = Date.now();
    const updated = await db.get(`UPDATE projects SET source_pull_key_hash = ?, source_pull_key_prefix = ?, source_pull_key_created_at = ?,
      source_pull_key_last_used_at = NULL, source_pull_enabled = TRUE, updated_at = ?
      WHERE id = ? AND owner_id = ? AND status = 'active' AND deleted_at IS NULL RETURNING *`,[hashToken(token),prefix,now,now,row.id,req.user!.id]);
    if (!updated) return res.status(404).json({error:'NOT_FOUND'});
    invalidateProject(row.id);
    resetShareKeyUsage(row.id);
    return res.status(201).json({token,prefix,createdAt:now,mcpUrl:`${resolveBaseUrl(req)}/mcp`,project:await buildFullProjectPayload(db,updated,req,res)});
  } catch (error) { next(error); }
});

apiRouter.delete(keyManagementPath, requireAuth, async (req: AuthedRequest, res, next) => {
  res.set('Cache-Control','no-store');
  try {
    const db = await getDb();
    const row = await ownedKeyProject(db,req);
    if (!row) return res.status(404).json({error:'NOT_FOUND'});
    const updated = await db.get(`UPDATE projects SET source_pull_key_hash = NULL, source_pull_key_prefix = NULL, source_pull_key_created_at = NULL,
      source_pull_key_last_used_at = NULL, updated_at = CASE WHEN source_pull_key_hash IS NULL THEN updated_at ELSE ? END
      WHERE id = ? AND owner_id = ? AND status = 'active' AND deleted_at IS NULL RETURNING *`,[Date.now(),row.id,req.user!.id]);
    if (!updated) return res.status(404).json({error:'NOT_FOUND'});
    invalidateProject(row.id);
    resetShareKeyUsage(row.id);
    return res.json({ok:true,...(!row.source_pull_key_hash ? {alreadyRevoked:true} : {}),project:await buildFullProjectPayload(db,updated,req,res)});
  } catch (error) { next(error); }
});

apiRouter.post('/projects/:id/rollback', requireAuth, createRateLimiter('upload'),diskGuard, async (req: AuthedRequest, res,next) => {
  const targetVersion = req.body?.targetVersion;
  if (typeof targetVersion !== 'number' || !Number.isSafeInteger(targetVersion) || targetVersion < 1 || targetVersion > 2147483647) return res.status(400).json({error:'INVALID_VERSION'});
  if (!validCommitFields(req.body)) return res.status(400).json({error:'INVALID_COMMIT_METADATA'});
  try {
    const db = await getDb();
    const newVersion = await revertVersion(db,req.user!.id,req.params.id,targetVersion,req.body.commitTitle,req.body.changelog);
    invalidateProject(req.params.id);
    const updated = (await db.get('SELECT * FROM projects WHERE id=?',[req.params.id]))!;
    await regeneratePrdPreservingManual(db,updated,newVersion);
    res.json({project:await buildFullProjectPayload(db,updated,req,res),rolledBackTo:targetVersion,newVersion});
  } catch (error) {
    const code = (error as Error).message;
    if (code === 'VERSION_NOT_FOUND' || code === 'PROJECT_NOT_FOUND') return res.status(404).json({error:code});
    if (['ALREADY_CURRENT_VERSION','DISK_FROZEN','VERSION_QUOTA_EXCEEDED','STORAGE_QUOTA_EXCEEDED'].includes(code)) return res.status(uploadErrorStatus(code)).json({error:code});
    next(error);
  }
});

// ==================== Review Pins, PRD & AI Q&A Routes ====================

function hasVisitorOrOwnerAccess(req: AuthedRequest, project: any): boolean {
  if (project.passcode_enabled && isPreviewHost(req.get('host'))) return false;
  if (project.deleted_at) return false;
  if (project.expires_at && Date.now() > project.expires_at) return false;
  if (req.user && req.user.id === project.owner_id) return true;
  if (!project.passcode_enabled) return true;
  const cookieVal = req.cookies?.[`lingo_pass_${project.id}`];
  return cookieVal === signVisitorPasscodeCookie(project.id, project.passcode) ||
    verifyVisitorCapabilityToken(req.get('x-lingo-visitor-token'), project.id, project.passcode);
}

const PRD_TAGS = new Set(['core', 'risk', 'edge', 'review_sync']);

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLength) : '';
}

function cleanPagePath(value: unknown, fallback: string): string {
  const raw = cleanText(value, 255).replace(/\\/g, '/').replace(/^\/+/, '');
  if (!raw) return fallback;
  if (raw.split('/').some(seg => seg === '..')) return fallback;
  return raw;
}

/**
 * Sanitizes a hand-edited PRD document submitted from the workspace. Every
 * saved rule is stamped `manual: true` so automatic re-syncs (upload, pin
 * status changes) can preserve human-curated wording instead of silently
 * discarding it.
 */
function sanitizeManualPrdRules(rawRules: unknown, fallbackPage: string): PrdRule[] | null {
  if (!Array.isArray(rawRules) || rawRules.length === 0 || rawRules.length > 80) return null;
  const usedIds = new Set<string>();
  const rules: PrdRule[] = [];

  rawRules.forEach((raw, index) => {
    const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const titleZh = cleanText(item.titleZh, 160) || cleanText(item.titleEn, 160);
    const titleEn = cleanText(item.titleEn, 160) || titleZh;
    const descZh = cleanText(item.descZh, 8000) || cleanText(item.descEn, 8000);
    const descEn = cleanText(item.descEn, 8000) || descZh;
    if (!titleZh && !descZh) return;

    let id = cleanText(item.id, 64) || `rule-manual-${index + 1}`;
    while (usedIds.has(id)) id = `${id}-${index + 1}`;
    usedIds.add(id);

    rules.push({
      id,
      code: cleanText(item.code, 8) || String(rules.length + 1).padStart(2, '0'),
      titleZh: titleZh || `规则 ${index + 1}`,
      titleEn: titleEn || `Rule ${index + 1}`,
      descZh,
      descEn,
      sourcePage: cleanPagePath(item.sourcePage, fallbackPage),
      tag: (PRD_TAGS.has(String(item.tag)) ? String(item.tag) : 'core') as PrdRule['tag'],
      ...(item.manual === false ? {} : { manual: true })
    } as PrdRule);
  });

  return rules.length > 0 ? rules : null;
}

async function prdFields(db:DbAdapter,id:string,row:any) {
  const rules=await visiblePrdRules(db,id,row?.rules_json);
  const filtered=rules.length!==unpackJson(row?.rules_json,[]).length;
  return {rules,markdownZh:filtered ? rulesMarkdown(row.title,rules) : row?.markdown_zh || '',markdownEn:filtered ? rulesMarkdown(row.title,rules,'en') : row?.markdown_en || '',skillName:row?.skill_name ?? null,skillVersion:row?.skill_version ?? null,generatedBy:row?.generated_by ?? null};
}

apiRouter.get('/projects/:id/public-pins', async (req: AuthedRequest, res) => {
  const db = await getDb();
  const project = await db.get<any>(`SELECT * FROM projects WHERE id = ? AND status = 'active'`, [
    req.params.id
  ]);
  if (!project || !hasVisitorOrOwnerAccess(req, project)) {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }
  const pins = await db.query<any>(
    `SELECT id, pin_index, page_path, x_percent, y_percent,
            anchor_selector, anchor_offset_x, anchor_offset_y, anchor_text, route_key,
            author_name, content, status, created_at
     FROM review_pins WHERE project_id = ? AND is_hidden = FALSE AND deleted_at IS NULL ORDER BY pin_index ASC`,
    [project.id]
  );
  return res.json({ pins });
});

// Read-only PRD feed used by the visitor overlay drawer ("左语雀 × 右蓝湖").
apiRouter.get('/projects/:id/public-prd', async (req: AuthedRequest, res) => {
  const db = await getDb();
  const project = await db.get<any>(`SELECT * FROM projects WHERE id = ? AND status = 'active'`, [
    req.params.id
  ]);
  if (!project || !hasVisitorOrOwnerAccess(req, project)) {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }
  if (project.share_toolbar_enabled === false && req.user?.id !== project.owner_id) {
    return res.status(403).json({error:'SHARE_TOOLBAR_DISABLED', message:'分享页已关闭 PRD 与悬浮工具栏 / PRD & floating toolbar are disabled on this share link'});
  }
  const prdRow = await db.get<any>(
    `SELECT * FROM prd_documents WHERE project_id = ?`,
    [project.id]
  );
  return res.json({
    title: prdRow?.title || `${project.name} · PRD`,
    basedOnVersion: prdRow?.based_on_version || project.current_version,
    updatedAt: prdRow?.updated_at || Date.now(),
    ...await prdFields(db,project.id,prdRow)
  });
});

apiRouter.get('/projects/:id/public-manifest', async (req: AuthedRequest, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const db = await getDb();
  const project = await db.get<any>(`SELECT * FROM projects WHERE id=? AND status='active' AND deleted_at IS NULL`, [req.params.id]);
  if (!project || !hasVisitorOrOwnerAccess(req, project)) return res.status(403).json({ error: 'FORBIDDEN' });
  if (project.share_toolbar_enabled === false && req.user?.id !== project.owner_id) {
    return res.status(403).json({ error: 'SHARE_TOOLBAR_DISABLED', message: '分享页已关闭 PRD 与悬浮工具栏 / PRD & floating toolbar are disabled on this share link' });
  }
  const version = await db.get<any>(`SELECT version_num, entry_file, panorama_json FROM project_versions WHERE project_id=? AND version_num=? AND is_purged=FALSE`, [project.id, project.current_version]);
  if (!version) return res.status(404).json({ error: 'VERSION_NOT_FOUND' });
  const remaining = project.expires_at == null ? Infinity : Math.floor((project.expires_at-Date.now())/1000);
  const cacheable = req.get('Origin') !== 'null' && !project.passcode_enabled && project.share_toolbar_enabled && remaining > 5;
  if (cacheable) {
    const maxAge = Math.min(30,remaining);
    res.set('Cache-Control',`public, max-age=${maxAge}, stale-while-revalidate=${Math.min(60,remaining-maxAge)}`);
    if (matchesEtag(req,res,[project.id,project.current_version,project.updated_at])) return res.status(304).end();
  } else if (req.get('Origin') !== 'null') res.set('Cache-Control','private, no-store');
  const panorama = ensurePanorama(unpackJson(version.panorama_json,{}), version.entry_file || 'index.html');
  const payload = { version: version.version_num, entryPath: version.entry_file || 'index.html', requirements: panorama.requirements.map(requirement => ({ id: requirement.id, name: requirement.name, entryPath: requirement.entryPath, ...(requirement.folderPrefix ? { folderPrefix: requirement.folderPrefix } : {}), pageCount: requirement.pageCount, pages: requirement.pages.map(page => ({ path: page.path, title: page.title })) })) };
  return res.type('application/json; charset=utf-8').end(JSON.stringify(payload));
});

apiRouter.post('/projects/:id/pins', async (req: AuthedRequest, res) => {
  const db = await getDb();
  const project = await db.get<any>(`SELECT * FROM projects WHERE id = ? AND status = 'active'`, [
    req.params.id
  ]);
  if (!project || !hasVisitorOrOwnerAccess(req, project)) {
    return res.status(403).json({ error: 'FORBIDDEN', message: '无权限发表批注' });
  }

  const budget = consume(`pins:ip:${req.ip || 'unknown'}:${project.id}`, 60 * 60 * 1000, 30);
  if (!budget.allowed) {
    return res.status(429).json({
      error: 'PIN_RATE_LIMITED',
      retryAfterSec: budget.retryAfterSec,
      message: `批注过于频繁，请 ${budget.retryAfterSec} 秒后重试 / Too many pins, retry in ${budget.retryAfterSec}s`
    });
  }

  const content = String(req.body?.content || '').trim();
  if ([...content].length > await getConfigValue<number>('preview.pin_content_max_chars')) return res.status(400).json({error:'PIN_TOO_LONG'});
  const pinQuota = await getUserEffectiveQuota(project.owner_id);
  if (!content) {
    return res.status(400).json({ error: 'EMPTY_CONTENT', message: '批注内容不能为空' });
  }
  const pagePath = String(req.body?.pagePath || 'index.html').trim().slice(0, 200);
  const parsedX = parseFiniteNumber(req.body?.xPercent);
  const parsedY = parseFiniteNumber(req.body?.yPercent);
  const xPercent = Math.max(0, Math.min(100, parsedX !== null ? parsedX : 50));
  const yPercent = Math.max(0, Math.min(100, parsedY !== null ? parsedY : 50));

  let anchorSelector: string | null = null;
  if (req.body?.anchorSelector !== undefined && req.body?.anchorSelector !== null) {
    if (typeof req.body.anchorSelector !== 'string') {
      return res.status(400).json({ error: 'INVALID_ANCHOR', message: '锚点选择器格式无效' });
    }
    const trimmedSel = req.body.anchorSelector.trim();
    if (trimmedSel.length > MAX_ANCHOR_SELECTOR_LEN) {
      return res.status(400).json({
        error: 'INVALID_ANCHOR',
        message: `锚点选择器超过最大长度限制 (${MAX_ANCHOR_SELECTOR_LEN})`
      });
    }
    anchorSelector = trimmedSel || null;
  }

  let routeKey: string | null = null;
  if (req.body?.routeKey !== undefined && req.body?.routeKey !== null) {
    if (typeof req.body.routeKey !== 'string') {
      return res.status(400).json({ error: 'INVALID_ANCHOR', message: '路由标识格式无效' });
    }
    const trimmedRoute = req.body.routeKey.trim();
    if (trimmedRoute.length > MAX_ROUTE_KEY_LEN) {
      return res.status(400).json({
        error: 'INVALID_ANCHOR',
        message: `路由标识超过最大长度限制 (${MAX_ROUTE_KEY_LEN})`
      });
    }
    routeKey = trimmedRoute || null;
  }

  const rawOx = parseFiniteNumber(req.body?.anchorOffsetX);
  const rawOy = parseFiniteNumber(req.body?.anchorOffsetY);
  const anchorOffsetX = rawOx !== null ? Math.max(0, Math.min(1, rawOx)) : null;
  const anchorOffsetY = rawOy !== null ? Math.max(0, Math.min(1, rawOy)) : null;
  const anchorText =
    typeof req.body?.anchorText === 'string' && req.body.anchorText.trim()
      ? req.body.anchorText.trim().slice(0, MAX_ANCHOR_TEXT_LEN)
      : null;
  const isOwner = Boolean(req.user && req.user.id === project.owner_id);
  const authorName =
    req.user?.nickname ||
    (typeof req.body?.authorName === 'string' && req.body.authorName.trim()
      ? req.body.authorName.trim().slice(0, 32)
      : '评审访客');

  const pinId = crypto.randomUUID();
  const now = Date.now();
  // Feedback dropped by the owner themselves is already "seen"; anything a
  // visitor posts stays unread so the workspace can push it back to the owner.
  const ownerSeenAt = isOwner ? now : null;

  const nextIndex = await db.transaction(async session => {
    const current = await session.get(`SELECT current_version FROM projects WHERE id=? AND status='active' AND deleted_at IS NULL${db.engine === 'postgres' ? ' FOR UPDATE' : ''}`,[project.id]);
    if (current?.current_version !== project.current_version) return 0;
    const counts = await session.get(`SELECT MAX(pin_index) AS latest, COUNT(CASE WHEN version_num=? AND deleted_at IS NULL THEN 1 END) AS used FROM review_pins WHERE project_id=?`,[project.current_version,project.id]);
    if (Number(counts?.used) >= pinQuota.pinsPerVersion) return 0;
    const pinIndex = Number(counts?.latest ?? 0) + 1;
    await session.run(
    `INSERT INTO review_pins (
      id, project_id, version_num, pin_index, page_path, x_percent, y_percent,
      anchor_selector, anchor_offset_x, anchor_offset_y, anchor_text, route_key,
      author_name, content, status, owner_seen_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    [
      pinId,
      project.id,
      project.current_version,
      pinIndex,
      pagePath,
      xPercent,
      yPercent,
      anchorSelector,
      anchorOffsetX,
      anchorOffsetY,
      anchorText,
      routeKey,
      authorName,
      content,
      ownerSeenAt,
      now
    ]
  );
    return pinIndex;
  });
  if (!nextIndex) return res.status(403).json({error:'PIN_QUOTA_EXCEEDED'});
  await compileProjectWiki(db,project.id,project.current_version);

  const pinSnapshot = toPinAnalyzeSnapshot({
    id: pinId,
    pin_index: nextIndex,
    page_path: pagePath,
    author_name: authorName,
    content,
    anchor_text: anchorText,
    anchor_selector: anchorSelector,
    route_key: routeKey
  });
  void analyzePinById(db, project, pinSnapshot).catch(err =>
    console.error('[Pin Triage Error]', err)
  );

  return res.json({
    ok: true,
    pin: {
      id: pinId,
      versionNum: project.current_version,
      pinIndex: nextIndex,
      pagePath,
      xPercent,
      yPercent,
      anchorSelector,
      anchorOffsetX,
      anchorOffsetY,
      anchorText,
      routeKey,
      authorName,
      content,
      status: 'open',
      createdAt: now,
      aiVerdict: null,
      aiReasonZh: null,
      aiReasonEn: null,
      aiPromptZh: null,
      aiPromptEn: null,
      aiAnalyzedAt: null,
      seenAt: ownerSeenAt
    }
  });
});

apiRouter.post('/projects/:id/pins/mark-seen', requireAuth, async (req: AuthedRequest, res) => {
  const db = await getDb();
  const project = await db.get<any>(
    `SELECT id FROM projects WHERE id = ? AND owner_id = ? AND status = 'active'`,
    [req.params.id, req.user!.id]
  );
  if (!project) {
    return res.status(404).json({ error: 'NOT_FOUND' });
  }

  const countRow = await db.get<{ c: number }>(
    `SELECT COUNT(*) AS c FROM review_pins
     WHERE project_id = ? AND is_hidden = FALSE AND deleted_at IS NULL AND owner_seen_at IS NULL AND status = 'open'`,
    [project.id]
  );
  const marked = Number(countRow?.c) || 0;
  if (marked > 0) {
    await db.run(
      `UPDATE review_pins SET owner_seen_at = ?
       WHERE project_id = ? AND is_hidden = FALSE AND deleted_at IS NULL AND owner_seen_at IS NULL AND status = 'open'`,
      [Date.now(), project.id]
    );
  }
  return res.json({ ok: true, marked });
});

apiRouter.post('/projects/:id/pins/:pinId/analyze', requireAuth,createRateLimiter('pin_analyze'), async (req: AuthedRequest, res) => {
  const db = await getDb();
  const project = await db.get<any>(
    `SELECT * FROM projects WHERE id = ? AND owner_id = ? AND status = 'active'`,
    [req.params.id, req.user!.id]
  );
  if (!project) {
    return res.status(404).json({ error: 'NOT_FOUND' });
  }
  const pinRow = await db.get<any>(
    `SELECT * FROM review_pins WHERE id = ? AND project_id = ? AND is_hidden = FALSE AND deleted_at IS NULL`,
    [req.params.pinId, project.id]
  );
  if (!pinRow) {
    return res.status(404).json({ error: 'PIN_NOT_FOUND', message: '批注不存在' });
  }

  await analyzePinById(db, project, toPinAnalyzeSnapshot(pinRow));
  const updated = await db.get<any>(`SELECT * FROM review_pins WHERE id = ? AND is_hidden = FALSE AND deleted_at IS NULL`, [pinRow.id]);
  if (!updated) return res.status(404).json({error:'PIN_NOT_FOUND'});
  return res.json({ ok: true, pin: mapPinRow(updated) });
});

apiRouter.patch('/projects/:id/pins/:pinId', requireAuth, async (req: AuthedRequest, res) => {
  const status = String(req.body?.status || 'synced');
  if (!['open', 'resolved', 'synced'].includes(status)) {
    return res.status(400).json({ error: 'INVALID_STATUS' });
  }

  const db = await getDb();
  const project = await db.get<any>(
    `SELECT * FROM projects WHERE id = ? AND owner_id = ? AND status = 'active'`,
    [req.params.id, req.user!.id]
  );
  if (!project) return res.status(404).json({ error: 'NOT_FOUND' });

  const changed = await db.get(
    `UPDATE review_pins SET status = ?, owner_seen_at = COALESCE(owner_seen_at, ?)
     WHERE id = ? AND project_id = ? AND is_hidden = FALSE AND deleted_at IS NULL RETURNING id`,
    [status, Date.now(), req.params.pinId, project.id]
  );
  if (!changed) return res.status(404).json({error:'PIN_NOT_FOUND'});

  // Re-sync PRD rules when a pin is synced or unsynced, while preserving any
  // PRD sections the PM hand-edited in the workspace.
  await regeneratePrdPreservingManual(db,project,project.current_version);

  const payload = await buildFullProjectPayload(db, project, req, res);
  return res.json({ project: payload });
});

apiRouter.patch('/projects/:id/prd', requireAuth, async (req: AuthedRequest, res) => {
  const db = await getDb();
  const project = await db.get<any>(
    `SELECT * FROM projects WHERE id = ? AND owner_id = ? AND status = 'active'`,
    [req.params.id, req.user!.id]
  );
  if (!project) return res.status(404).json({ error: 'NOT_FOUND', message: '项目不存在 / Project not found' });

  const verRow = await db.get<any>(
    `SELECT entry_file, dom_digest_json FROM project_versions WHERE project_id = ? AND version_num = ?`,
    [project.id, project.current_version]
  );
  const fallbackPage = verRow?.entry_file || 'index.html';
  const pagePaths: string[] = (() => {
    try {
      return unpackJson<Array<{path?:string}>>(verRow?.dom_digest_json,[]).map(p => p.path || '').filter(Boolean);
    } catch {
      return [fallbackPage];
    }
  })();
  const body=req.body || {};
  const existing=await db.get('SELECT * FROM prd_documents WHERE project_id=?',[project.id]);
  if (!['rules','title','markdownZh','markdownEn'].some(key=>key in body) || ['title','markdownZh','markdownEn'].some(key=>key in body && typeof body[key]!=='string')) return res.status(400).json({error:'INVALID_PRD'});
  if (('markdownZh' in body && !body.markdownZh.trim()) || ('markdownEn' in body && !body.markdownEn.trim())) {
    return res.status(400).json({ error: 'INVALID_PRD_MARKDOWN', message: 'PRD 正文不能为空 / PRD markdown cannot be empty' });
  }
  const existingRules = unpackJson<PrdRule[]>(existing?.rules_json,[]);
  let rules: PrdRule[] | null;
  if (body.rules !== undefined) {
    rules = sanitizeManualPrdRules(body.rules, fallbackPage);
  } else if (typeof body.markdownZh === 'string') {
    const parsed = parsePrdMarkdown(body.markdownZh.slice(0, 120000), pagePaths.length ? pagePaths : [fallbackPage]);
    const syncedPinRules = existingRules.filter(rule => rule.id.startsWith('rule-pin-'));
    rules = parsed.length
      ? [...parsed.map(section => ({ ...section, manual: true })), ...syncedPinRules].slice(0, 80)
      : existingRules.map(rule => ({ ...rule, manual: true }));
  } else {
    rules = existingRules;
  }
  if (!rules) {
    return res.status(400).json({
      error: 'INVALID_PRD_RULES',
      message: 'PRD 规范条目格式不正确（需 1-80 条，且每条至少包含标题或描述）/ Invalid PRD rules payload'
    });
  }

  const title =
    cleanText(req.body?.title, 200) || existing?.title || `${project.name} · PRD`;
  const markdownZh=typeof body.markdownZh==='string' ? body.markdownZh.slice(0,120000) : body.rules || !existing?.markdown_zh ? rulesMarkdown(title,rules) : existing.markdown_zh;
  const markdownEn=typeof body.markdownEn==='string' ? body.markdownEn.slice(0,120000) : body.rules || !existing?.markdown_en ? rulesMarkdown(title,rules,'en') : existing.markdown_en;
  await savePrd(db,project.id,project.current_version,title,{rules,markdownZh,markdownEn,generatedBy:'manual',tokenCost:0},await getConfigValue<string>('ai.prompt_version'));
  await compileProjectWiki(db,project.id,project.current_version);

  const payload = await buildFullProjectPayload(db, project, req, res);
  return res.json({ project: payload });
});

apiRouter.post('/projects/:id/prd/regenerate', requireAuth,createRateLimiter('prd_regenerate'), async (req: AuthedRequest, res) => {
  const db = await getDb();
  const project = await db.get<any>(
    `SELECT * FROM projects WHERE id = ? AND owner_id = ? AND status = 'active'`,
    [req.params.id, req.user!.id]
  );
  if (!project) return res.status(404).json({ error: 'NOT_FOUND' });

  const verRow = await db.get<any>(
    `SELECT dom_digest_json, entry_file, panorama_json, storage_dir FROM project_versions
     WHERE project_id = ? AND version_num = ?`,
    [project.id, project.current_version]
  );
  if (!verRow) return res.status(404).json({error:'VERSION_NOT_FOUND'});
  await regeneratePrdPreservingManual(db,project,project.current_version,verRow,{forceOverwriteManualMarkdown:true});

  const payload = await buildFullProjectPayload(db, project, req, res);
  return res.json({ project: payload });
});

const AI_ASK_WINDOW_MS = 10 * 60 * 1000;
const AI_ASK_MAX = 20;

async function reviewResponse(req:AuthedRequest,res:Response,project:any,question:string,mode:'ask'|'review') {
  const body = req.body || {};
  for (const key of ['pagePath','lang','question','focus','stream','checkup'] as const) {
    if (body[key] !== undefined && typeof body[key] !== (key === 'stream' || key === 'checkup' ? 'boolean' : 'string')) return res.status(400).json({error:'INVALID_REVIEW_INPUT'});
  }
  if (body.history !== undefined && !Array.isArray(body.history)) return res.status(400).json({error:'INVALID_REVIEW_INPUT'});
  const controller = new AbortController();
  const cancel = () => { if (!res.writableEnded) controller.abort(); };
  res.once('close',cancel);
  let sse:ReturnType<typeof openSse> | undefined;
  try {
    const ctx = await loadProjectReviewContext(await getDb(), project);
    const params:ReviewParams = {...ctx,question,mode,lang:body.lang === 'en' ? 'en' : 'zh',history:body.history,checkup:body.checkup === true,userId:req.user?.id ?? project.owner_id,projectId:project.id,
      currentPagePath:cleanPagePath(body.pagePath,ctx.entryFile),projectName:project.name,currentVersion:project.current_version};
    if (body.stream !== true && !String(req.headers.accept || '').includes('text/event-stream')) return res.json(await answerReviewQuestion(params));
    req.socket.setTimeout(0);
    res.setTimeout(0);
    await streamReviewQuestion(params,{send(event,data) {
      if (controller.signal.aborted || res.destroyed) return;
      sse ??= openSse(res);
      sse.send(event,data);
    }},controller.signal);
  } catch (error:any) {
    if (controller.signal.aborted) return;
    const unavailable = error?.code === 'AI_UPSTREAM_UNAVAILABLE';
    const payload = unavailable ? {error:'AI_UPSTREAM_UNAVAILABLE',message:'AI 上游服务不可用'} : {error:'INTERNAL_ERROR',message:'服务暂时不可用'};
    if (sse) sse.send('error',payload); else return res.status(unavailable ? 503 : 500).json(payload);
  } finally { sse?.close(); res.off('close',cancel); }
}

// External visitors ask the review question box about prototype & PRD logic.
apiRouter.post('/projects/:id/ai/ask', async (req: AuthedRequest, res) => {
  const db = await getDb();
  const project = await db.get<any>(`SELECT * FROM projects WHERE id = ? AND status = 'active'`, [
    req.params.id
  ]);
  if (!project || !hasVisitorOrOwnerAccess(req, project)) {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }

  if (project.share_ai_chat_enabled === false && req.user?.id !== project.owner_id) {
    return res.status(403).json({error:'SHARE_AI_DISABLED', message:'分享页已关闭「问原型」对话入口 / Ask AI dialog is disabled on this share link'});
  }
  const question = typeof req.body?.question === 'string' ? clipChars(req.body.question.trim(),500) : '';
  if (!question) return res.status(400).json({ error: 'EMPTY_QUESTION' });
  const budget = consume(
    `aiask:ip:${req.ip || 'unknown'}:${project.id}`,
    AI_ASK_WINDOW_MS,
    AI_ASK_MAX
  );
  if (!budget.allowed) {
    return res.status(429).json({
      error: 'AI_RATE_LIMITED',
      retryAfterSec: budget.retryAfterSec,
      message: `提问过于频繁，请 ${budget.retryAfterSec} 秒后重试 / Too many questions, retry in ${budget.retryAfterSec}s`
    });
  }

  return reviewResponse(req,res,project,question,'ask');
});

// Owner-side AI review: audits the whole prototype + PRD for logic gaps.
apiRouter.post('/projects/:id/ai/review', requireAuth, async (req: AuthedRequest, res) => {
  const db = await getDb();
  const project = await db.get<any>(
    `SELECT * FROM projects WHERE id = ? AND owner_id = ? AND status = 'active'`,
    [req.params.id, req.user!.id]
  );
  if (!project) {
    return res.status(404).json({ error: 'NOT_FOUND' });
  }

  const budget = consume(`aireview:user:${req.user!.id}`, 60 * 60 * 1000, 60);
  if (!budget.allowed) {
    return res.status(429).json({
      error: 'AI_RATE_LIMITED',
      retryAfterSec: budget.retryAfterSec,
      message: `评审过于频繁，请 ${budget.retryAfterSec} 秒后重试 / Too many reviews, retry in ${budget.retryAfterSec}s`
    });
  }

  const focus = typeof req.body?.focus === 'string' ? clipChars(req.body.focus.trim(),300) : '';
  return reviewResponse(req,res,project,focus,'review');
});

apiRouter.post('/reports', async (req:AuthedRequest,res) => {
  const limit = await getConfigValue<number>('safety.report_rate_per_ip');
  const budget = consume(`reports:${req.ip}`,3600000,limit);
  if (!budget.allowed) return res.set('Retry-After',String(budget.retryAfterSec)).status(429).json({error:'REPORT_RATE_LIMITED'});
  const {targetType,targetId,reasonCode,detail,contact} = req.body ?? {};
  if (!['project','pin','version'].includes(targetType) || typeof targetId !== 'string' || !targetId || !cleanText(reasonCode,64)) return res.status(400).json({error:'INVALID_REPORT'});
  if (!req.user && await getConfigValue<boolean>('safety.report_require_contact') && !cleanText(contact,200)) return res.status(400).json({error:'CONTACT_REQUIRED'});
  const db = await getDb();
  const target = await db.get(targetType === 'project' ? 'SELECT id AS project_id FROM projects WHERE id=?' : targetType === 'pin' ? 'SELECT project_id FROM review_pins WHERE id=? AND is_hidden=FALSE AND deleted_at IS NULL' : 'SELECT project_id FROM project_versions WHERE id=?',[targetId]);
  if (!target) return res.status(404).json({error:'TARGET_NOT_FOUND'});
  const id = crypto.randomUUID();
  const ip = String(req.ip || '').replace(/^::ffff:/,'');
  const masked = ip.includes(':') ? `${ip.split(':').slice(0,3).join(':')}::` : ip.replace(/\.\d+$/,'.*');
  await db.run(`INSERT INTO content_reports(id,target_type,target_id,project_id,reporter_user_id,reporter_ip_masked,reason_code,detail,created_at) VALUES(?,?,?,?,?,?,?,?,?)`,[id,targetType,targetId,target.project_id,req.user?.id ?? null,masked,cleanText(reasonCode,64),JSON.stringify({detail:cleanText(detail,4000),contact:cleanText(contact,200)}),Date.now()]);
  res.status(201).json({id,status:'open'});
});

apiRouter.post('/appeals',requireAuth,async (req:AuthedRequest,res) => {
  const {projectId,reason,contact,evidence} = req.body ?? {};
  if (typeof projectId !== 'string' || !cleanText(reason,4000)) return res.status(400).json({error:'INVALID_APPEAL'});
  const db = await getDb();
  const project = await db.get(`SELECT id FROM projects WHERE id=? AND owner_id=? AND deleted_at IS NULL AND status IN ('suspended','takedown_451')`,[projectId,req.user!.id]);
  if (!project) return res.status(404).json({error:'PROJECT_NOT_APPEALABLE'});
  const id = crypto.randomUUID();
  await db.run('INSERT INTO content_appeals(id,project_id,appellant_user_id,appellant_contact,reason,evidence_json,created_at) VALUES(?,?,?,?,?,?,?)',[id,projectId,req.user!.id,cleanText(contact,200),cleanText(reason,4000),JSON.stringify(Array.isArray(evidence) ? evidence.slice(0,10).map(value => cleanText(value,500)) : []),Date.now()]);
  res.status(201).json({id,status:'open'});
});

apiRouter.get('/notices',async (req:AuthedRequest,res) => {
  const now = Date.now();
  const plan = req.user ? (await getUserEffectiveQuota(req.user.id)).planCode : null;
  const notices = await (await getDb()).query(`SELECT id,level,title,body,starts_at,ends_at FROM system_notices WHERE (starts_at IS NULL OR starts_at<=?) AND (ends_at IS NULL OR ends_at>?) AND (audience='all' OR (audience='user' AND target_user_id=?) OR (audience='plan' AND target_user_id=?) OR audience=?) ORDER BY created_at DESC LIMIT 100`,[now,now,req.user?.id ?? null,plan,plan ? `plan:${plan}` : null]);
  res.set('Cache-Control','private, no-store').json({notices});
});

// Unified JSON 404 for unknown API routes (never falls through to SPA HTML).
apiRouter.use((req, res, next) => {
  if (/^\/cloud(?:\/|$)/i.test(req.path) && getCloud()?.registerApi) return next();
  res.status(404).json({ error: 'API_NOT_FOUND', message: '接口不存在 / Endpoint not found' });
});
