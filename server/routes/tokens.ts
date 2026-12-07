import crypto from 'crypto';
import express from 'express';
import { AuthedRequest, requireAuth } from '../auth';
import { getDb } from '../db';
import { defaultScopes, hashToken } from '../pat';
import { consume } from '../rateLimit';
import { resolveBaseUrl } from '../urls';

const active = 'user_id=? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>?)';
const limit = 10;
const columns = 'id,name,token_prefix,scopes,last_used_at,expires_at,created_at';
function tokenInfo(row: Record<string, any>) {
  return { id: row.id, name: row.name, prefix: row.token_prefix, scopes: row.scopes.split(','),
    lastUsedAt: row.last_used_at, expiresAt: row.expires_at, createdAt: row.created_at };
}
export function createTokenRouter() {
  const router = express.Router();
  router.use(requireAuth, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  router.get('/', async (req: AuthedRequest, res, next) => {
    try {
      const rows = await (await getDb()).query(`SELECT ${columns} FROM user_api_tokens WHERE ${active} ORDER BY created_at DESC`, [req.user!.id, Date.now()]);
      res.json({ limit, mcpUrl: `${resolveBaseUrl(req)}/mcp`, tokens: rows.map(tokenInfo) });
    } catch (error) { next(error); }
  });
  router.post('/', async (req: AuthedRequest, res, next) => {
    try {
      const userId = req.user!.id;
      const rate = consume(`tokens:create:user:${userId}`, 3600_000, 20);
      if (!rate.allowed) return res.set('Retry-After', String(rate.retryAfterSec)).status(429).json({error:'RATE_LIMITED'});
      const name = typeof req.body?.name === 'string' ? req.body.name.replace(/\p{Cc}/gu, '').trim() : '';
      if (!name || [...name].length > 64) return res.status(400).json({error:'TOKEN_NAME_REQUIRED'});
      const days = req.body?.expiresInDays;
      if (days != null && ![30,90,365].includes(days)) return res.status(400).json({error:'INVALID_EXPIRY'});
      const token = `lgp_${crypto.randomBytes(36).toString('base64url')}`;
      const db = await getDb();
      const row = await db.transaction(async session => {
        if (db.engine === 'postgres') await session.get('SELECT id FROM users WHERE id=? FOR UPDATE', [userId]);
        const now = Date.now();
        const count = await session.get(`SELECT COUNT(*) AS count FROM user_api_tokens WHERE ${active}`, [userId, now]);
        if (Number(count?.count) >= limit) return null;
        const id = crypto.randomUUID();
        await session.run(`INSERT INTO user_api_tokens(id,user_id,name,token_prefix,token_hash,scopes,expires_at,created_at) VALUES(?,?,?,?,?,?,?,?)`,
          [id,userId,name,token.slice(0,10),hashToken(token),defaultScopes.join(','),days ? now + days * 86400_000 : null,now]);
        return session.get(`SELECT ${columns} FROM user_api_tokens WHERE id=?`, [id]);
      });
      if (!row) return res.status(409).json({error:'TOKEN_LIMIT_REACHED'});
      res.status(201).json({token, mcpUrl:`${resolveBaseUrl(req)}/mcp`, tokenInfo:tokenInfo(row)});
    } catch (error) { next(error); }
  });
  router.delete('/:id', async (req: AuthedRequest, res, next) => {
    try {
      const db = await getDb();
      const id = req.params.id, userId = req.user!.id;
      const result = await db.transaction(async session => {
        const row = await session.get(`SELECT revoked_at FROM user_api_tokens WHERE id=? AND user_id=?${db.engine === 'postgres' ? ' FOR UPDATE' : ''}`, [id,userId]);
        if (!row) return null;
        if (row.revoked_at !== null) return {ok:true,id,alreadyRevoked:true};
        await session.run('UPDATE user_api_tokens SET revoked_at=? WHERE id=? AND user_id=?', [Date.now(),id,userId]);
        return {ok:true,id};
      });
      if (!result) return res.status(404).json({error:'NOT_FOUND'});
      res.json(result);
    } catch (error) { next(error); }
  });
  return router;
}
