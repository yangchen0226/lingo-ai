import fs from 'fs';
import path from 'path';
import type { OutgoingHttpHeaders, OutgoingHttpHeader } from 'node:http';
import express, { NextFunction, Request, Response } from 'express';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import { CONFIG, isPreviewHost, normalizeHost } from './config';
import { getDb, flushDb } from './db';
import { attachAdminAuth, bootstrapSuperAdmin, checkAdminIpAllowlist, enforceAdminOrigin, requireAdminAuth } from './adminAuth';
import { getAllEffective } from './configService';
import { refreshRateLimits } from './rateLimit';
import { getCloud, initEdition } from './edition';
import { createAdminRouter } from './routes/adminApi';
import { runMaintenanceGc } from './opsService';
import { apiPatGuard, apiRouter } from './routes/api';
import { createSkillMdAliasHandler } from './mcpKit';
import { mcpGate, mcpRouter, rpcError } from './mcpServer';
import { gatewayRouter } from './routes/gateway';

function suppressPreviewCookies(res: Response) {
  if (res.locals.previewHost) return;
  res.locals.previewHost = true;
  res.removeHeader('Set-Cookie');
  const setHeader = res.setHeader.bind(res), append = res.append.bind(res), writeHead = res.writeHead.bind(res);
  res.setHeader = (name, value) => name.toLowerCase() === 'set-cookie' ? res : setHeader(name, value);
  res.append = (name, value) => name.toLowerCase() === 'set-cookie' ? res : append(name, value);
  res.writeHead = (status: number, reason?: string | OutgoingHttpHeaders | OutgoingHttpHeader[], headers?: OutgoingHttpHeaders | OutgoingHttpHeader[]) => {
    const supplied = typeof reason === 'string' ? headers : reason ?? headers;
    const filtered = Array.isArray(supplied)
      ? supplied.filter((_value, index) => String(supplied[index - index % 2]).toLowerCase() !== 'set-cookie')
      : Object.fromEntries(Object.entries(supplied || {}).filter(([name]) => name.toLowerCase() !== 'set-cookie'));
    res.removeHeader('Set-Cookie');
    return typeof reason === 'string' ? writeHead(status, reason, filtered) : writeHead(status, filtered);
  };
}

export async function createApp() {
  fs.mkdirSync(CONFIG.STORAGE_DIR, { recursive: true });
  fs.mkdirSync(path.join(CONFIG.STORAGE_DIR,'.ingest'),{recursive:true,mode:0o700});
  try { new TextDecoder('gb18030'); } catch { console.warn('[HIGH] GB18030 decoder unavailable; Windows ZIP names may be misdecoded'); }
  await getDb();
  await getAllEffective();
  await bootstrapSuperAdmin();
  await refreshRateLimits();
  await initEdition();
  const cloudModule = getCloud();

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(compression({filter: (req, res) => res.locals.skipCompression !== true && !res.hasHeader('Content-Encoding') && !String(res.getHeader('Content-Type')).toLowerCase().includes('text/event-stream') && compression.filter(req, res)}));
  app.use(cookieParser());
  app.use((req,res,next) => {
    if (!isPreviewHost(req.get('host'))) return next();
    suppressPreviewCookies(res);
    req.cookies = Object.create(null);
    delete req.headers.cookie;
    delete req.headers['x-lingo-token'];
    delete req.headers.authorization;
    const read = req.method === 'GET' || req.method === 'HEAD';
    const visitor = ['GET','POST','OPTIONS'].includes(req.method);
    if (read && (req.path === '/__lingo_overlay.js' || req.path.startsWith('/s/'))) return next();
    if ((read || visitor) && req.path.startsWith('/p/')) return next();
    if (visitor && /^\/api\/projects\/[^/]+\/(?:public-manifest|public-pins|public-prd|pins|ai\/ask)\/?$/.test(req.path)) return next();
    if (read && req.path !== '/' && !/^\/(?:admin|api|mcp|mcp-guide|skill\.md)(?:\/|$)/i.test(req.path)) {
      try {
        const referer = new URL(req.get('referer') || '');
        if (normalizeHost(referer.host) === normalizeHost(req.get('host')) && referer.pathname.startsWith('/s/')) return next();
      } catch { return res.set('Cache-Control','no-store').sendStatus(404); }
    }
    return res.set('Cache-Control','no-store').sendStatus(404);
  });
  app.use('/mcp', mcpGate);
  const mcpOwnerJson = express.json({limit:'72mb',strict:true});
  const mcpGuestJson = express.json({limit:'64kb',strict:true});
  app.use('/mcp', (req,res,next) => (res.locals.mcp?.kind === 'share_pull' ? mcpGuestJson : mcpOwnerJson)(req,res,next));
  app.use('/api', apiPatGuard);
  const appJson = express.json({ limit: '2mb' });
  const appUrlencoded = express.urlencoded({ extended: true });
  app.use((req, res, next) => /^\/api\/mcp\/upload\/?$/i.test(req.path) ? next() : appJson(req, res, next));
  app.use((req, res, next) => /^\/api\/mcp\/upload\/?$/i.test(req.path) ? next() : appUrlencoded(req, res, next));

  // 1. Platform REST API
  if (cloudModule?.registerAdmin) {
    const cloudAdminRouter = express.Router();
    cloudAdminRouter.use(checkAdminIpAllowlist, enforceAdminOrigin, attachAdminAuth, requireAdminAuth, (_req, res, next) => {
      res.set('Cache-Control', 'no-store');
      next();
    });
    cloudModule.registerAdmin(cloudAdminRouter);
    cloudAdminRouter.use((_req, res) => res.status(404).json({ error: 'API_NOT_FOUND', message: '接口不存在 / Endpoint not found' }));
    app.use('/api/admin/v1/cloud', cloudAdminRouter);
  }
  app.use('/api/admin/v1', createAdminRouter());
  app.use('/api', apiRouter);
  if (cloudModule?.registerApi) {
    const cloudApiRouter = express.Router();
    cloudModule.registerApi(cloudApiRouter);
    app.use('/api/cloud', cloudApiRouter);
    app.use('/api/cloud', (_req, res) => res.status(404).json({ error:'API_NOT_FOUND', message:'接口不存在 / Endpoint not found' }));
  }
  app.use('/mcp', mcpRouter);
  app.get('/skill.md', createSkillMdAliasHandler());

  // 2. External Prototype Share Gateway & Closed Shadow DOM Overlay
  app.use(gatewayRouter);
  app.use((_req,res,next) => res.locals.previewHost ? res.set('Cache-Control','no-store').sendStatus(404) : next());

  // 3. Serve built React SPA in production
  const clientDistDir = ['dist/client','dist'].map(dir => path.resolve(process.cwd(),dir)).find(dir => fs.existsSync(path.join(dir,'index.html')));
  if (clientDistDir) {
    const indexHtmlPath = path.join(clientDistDir, 'index.html');
    const serveClient = express.static(clientDistDir, {setHeaders(res, file) {
      if (file === indexHtmlPath) {
        res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      } else if (file.includes(`${path.sep}assets${path.sep}`)) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    }});
    app.use((req,res,next) => /^\/(api|mcp|s|p|server)(\/|$)/i.test(req.path) ? next() : serveClient(req,res,next));
    app.get('*', (req, res, next) => {
      if (/^\/(api|mcp|s|p)(\/|$)/i.test(req.path)) {
        return next();
      }
      // Never return index.html (200 text/html) for missing static assets or stale hashed JS/CSS chunks
      if (req.path.startsWith('/assets/') || /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|json)$/i.test(req.path)) {
        return res.set('Cache-Control', 'no-store').sendStatus(404);
      }
      res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(indexHtmlPath);
    });
  }

  // 4. Structured, bilingual error handling (multer oversize, malformed zip,
  //    invalid JSON body, unexpected middleware errors). Never leak stacks.
  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    const isApi = req.path.startsWith('/api');
    const isMcp = /^\/mcp(?:\/|$)/i.test(req.path);
    const maxUploadMb = Math.round(CONFIG.MAX_UPLOAD_BYTES_PRO / (1024 * 1024));

    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = '服务暂时不可用，请稍后重试 / Service temporarily unavailable';

    if (err?.code === 'LIMIT_FILE_SIZE' || err?.type === 'entity.too.large') {
      status = 413;
      code = 'PACKAGE_TOO_LARGE';
      message = `上传内容超过体积上限（${maxUploadMb}MB）/ Upload exceeds ${maxUploadMb}MB limit`;
    } else if (err?.code === 'LIMIT_UNEXPECTED_FILE') {
      status = 400;
      code = 'UNEXPECTED_FILE_FIELD';
      message = '上传字段不正确，请使用 file 字段 / Unexpected upload field, use "file"';
    } else if (err?.code === 'LIMIT_FILE_COUNT') {
      status = 400;
      code = 'TOO_MANY_FILES';
      message = '单次仅支持上传 1 个文件 / Only one file per upload';
    } else if (err instanceof SyntaxError && (err as any).type === 'entity.parse.failed') {
      status = 400;
      code = 'INVALID_JSON';
      message = '请求体 JSON 格式错误 / Malformed JSON body';
    } else if (err?.name === 'MulterError') {
      status = 400;
      code = 'UPLOAD_ERROR';
      message = err?.message || '文件上传失败 / Upload failed';
    } else if (err?.message === 'REQUEST_ABORTED') {
      status = 499;
      code = 'REQUEST_ABORTED';
      message = '请求已中断 / Request aborted';
    }

    if (status >= 500) {
      console.error('[Lingo Server Error]', err);
    }

    if (res.headersSent) {
      return res.end();
    }
    if (isMcp) return res.status(status).json(rpcError(null,status===400 ? -32700 : status===413 ? -32600 : -32603,
      status===400 ? 'Parse error' : status===413 ? 'Payload too large' : 'Internal error'));
    if (isApi || req.accepts(['json', 'html']) === 'json') {
      return res.status(status).json({ error: code, message });
    }
    res.status(status).type('text/plain; charset=utf-8').send(message);
  });

  return app;
}

if (require.main === module) {
  createApp()
    .then(app => {
      const server = app.listen(CONFIG.PORT, '0.0.0.0', () => {
        console.log(`Lingo AI server listening on http://0.0.0.0:${CONFIG.PORT}`);
      });

      server.keepAliveTimeout = 65_000;
      server.headersTimeout = 66_000;
      server.requestTimeout = 1_800_000;
      let maintenance:Promise<unknown>|undefined;
      const gcTimer = setInterval(() => {
        maintenance ??= runMaintenanceGc().catch(() => console.warn('维护清理失败')).finally(() => { maintenance = undefined; });
      }, 30 * 60 * 1000);
      gcTimer.unref();

      let closing = false;
      const shutdown = async () => {
        if (closing) return;
        closing = true;
        clearInterval(gcTimer);
        await new Promise<void>(resolve => server.close(() => resolve()));
        await maintenance;
        const db = await getDb();
        flushDb();
        await db.close();
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch(err => {
      console.error('Failed to start Lingo AI server:', err);
      process.exit(1);
    });
}
