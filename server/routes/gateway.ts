import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { resolveProjectBySlug, resolveProjectVersion } from '../cache/projectCache';
import { etagMatches, negotiateEncoding, prepareAsset } from '../gateway/preparedAssets';
import { webpDerivative } from '../gateway/derivatives';
import { unpackJson } from '../jsonColumn';
import zlib from 'zlib';
import express, { Request, Response } from 'express';
import { load } from 'cheerio';
import { getDb } from '../db';
import { attachOptionalUser, AuthedRequest, httpOrigin, signVisitorCapabilityToken, signVisitorPasscodeCookie, verifyVisitorCapabilityToken, visitorCors } from '../auth';
import { clearFailures, createRateLimiter, failureLockRemaining, registerFailure } from '../rateLimit';
import { verifySafePreviewTicket } from './adminApi';
import { getUserEffectiveQuota } from '../quotaService';
import { getConfigValue, getConfigSnapshot } from '../configService';
import { CONFIG, isIsolatedPreviewOrigin, isPreviewHost, normalizeHost } from '../config';
import { isValidPublicSandboxPolicy } from '../configRegistry';
import { ensurePanorama } from '../requirements';

export const gatewayRouter = express.Router();

/** Unlock brute-force policy: 5 failures inside 10 minutes => 10 minute cooldown. */
const UNLOCK_WINDOW_MS = 10 * 60 * 1000;
const UNLOCK_MAX_FAILURES = 5;
const UNLOCK_LOCK_MS = 10 * 60 * 1000;

function injectIntoHtmlHead(html: string, snippet: string): string {
  // Find the first real <head...> tag outside HTML comments (<!-- ... -->)
  const tokenRe = /<!--[\s\S]*?(?:-->|$)|<head\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(html)) !== null) {
    if (match[0].startsWith('<!--')) continue;
    const insertAt = match.index + match[0].length;
    return html.slice(0, insertAt) + snippet + html.slice(insertAt);
  }
  return html.replace(/^(\s*(?:<!doctype[^>]*>\s*)?(?:<html\b[^>]*>\s*)?)/i, start => start + snippet);
}

async function relativeRealPath(filePath: string, rootDir: string): Promise<string | null> {
  try {
    const [root, target] = await Promise.all([fs.promises.realpath(rootDir), fs.promises.realpath(filePath)]);
    return target.startsWith(root + path.sep) ? path.relative(root, target) : null;
  } catch {
    return null;
  }
}

async function sendTextAsset(res: Response, key: string, read: () => Promise<Buffer>) {
  if (res.locals.protectedAsset || res.locals.safePreview) {
    return res.end(res.req.method === 'HEAD' ? undefined : await read());
  }
  res.vary('Accept-Encoding');
  res.locals.skipCompression = true;
  const encoding = negotiateEncoding(res.req.get('Accept-Encoding'));
  if (!encoding) return res.status(406).end();
  const asset = await prepareAsset(key, read);
  const etag = `"${asset.hash}${encoding === 'br' ? '-br' : encoding === 'gzip' ? '-gz' : ''}"`;
  res.set('ETag', etag);
  if (etagMatches(res.req.get('If-None-Match'), etag)) return res.status(304).end();
  if (encoding !== 'identity') res.set('Content-Encoding', encoding);
  const body = asset[encoding === 'identity' ? 'raw' : encoding];
  res.set('Content-Length', String(body.length));
  return res.end(res.req.method === 'HEAD' ? undefined : body);
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Paths that belong to the Lingo gateway itself and must never be rewritten
 * into prototype-relative URLs.
 */
const PLATFORM_PATH_RE = /^\/(?:(?:api|mcp|mcp-guide|p|s)(?:[/?#]|$)|(?:skill\.md|__lingo_overlay\.js)(?:[?#]|$))/i;

function pageDepth(relPagePath: string): number {
  return Math.max(0, relPagePath.split('/').length - 1);
}

function relativePrefix(relPagePath: string): string {
  const depth = pageDepth(relPagePath);
  return depth > 0 ? '../'.repeat(depth) : '';
}

function toPrototypeRelative(rawUrl: string, prefix: string): string {
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) return rawUrl;
  if (PLATFORM_PATH_RE.test(rawUrl)) return rawUrl;
  const rest = rawUrl.slice(1);
  if (!rest) return prefix || './';
  return prefix + rest;
}

function rewriteSrcset(value: string, prefix: string): string {
  return value
    .split(',')
    .map(part => {
      const trimmed = part.trim();
      if (!trimmed) return part;
      const [url, ...descriptor] = trimmed.split(/\s+/);
      return [toPrototypeRelative(url, prefix), ...descriptor].join(' ');
    })
    .join(', ');
}

const TAG_RE = /<([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const ATTR_URL_RE = /(\b(?:src|href|poster|action|formaction|data)\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi;
const SRCSET_RE = /(\bsrcset\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi;

/**
 * Rewrites root-absolute asset URLs (`/assets/app.js`, Vite / React / Vue dist
 * output) into prototype-relative URLs so the same archive also works when it
 * is mounted under `/s/:slug/...` (including nested pages). Anchor/`data:`
 * URLs, cross-origin URLs and Lingo's own gateway paths are left untouched.
 */
export function rewritePrototypeHtml(html: string, relPagePath: string): string {
  const prefix = relativePrefix(relPagePath);
  return html.replace(TAG_RE, (whole, tagName: string, attrs: string) => {
    const rewrittenAttrs = String(attrs)
      .replace(ATTR_URL_RE, (_m, lead: string, dq?: string, sq?: string) => {
        const value = dq !== undefined ? dq : sq ?? '';
        const quote = dq !== undefined ? '"' : "'";
        return `${lead}${quote}${toPrototypeRelative(value, prefix)}${quote}`;
      })
      .replace(SRCSET_RE, (_m, lead: string, dq?: string, sq?: string) => {
        const value = dq !== undefined ? dq : sq ?? '';
        const quote = dq !== undefined ? '"' : "'";
        return `${lead}${quote}${rewriteSrcset(value, prefix)}${quote}`;
      });
    return `<${tagName}${rewrittenAttrs}>`;
  });
}

/**
 * CSS emitted by bundlers may still reference `/assets/...` (fonts, masks,
 * background images). Rewrite `url(...)` and string `@import` targets relative
 * to the stylesheet's own location.
 */
export function rewritePrototypeCss(css: string, relCssPath: string): string {
  const prefix = relativePrefix(relCssPath);
  const rewritten = css.replace(
    /url\(\s*(?:(["'])(.*?)\1|([^)"']+))\s*\)/gi,
    (match, quote?: string, quoted?: string, bare?: string) => {
      const value = (quoted !== undefined ? quoted : bare || '').trim();
      if (!value.startsWith('/') || value.startsWith('//') || PLATFORM_PATH_RE.test(value)) {
        return match;
      }
      const rest = value.slice(1);
      const next = rest ? prefix + rest : prefix || './';
      const q = quote || '';
      return `url(${q}${next}${q})`;
    }
  );
  return rewritten.replace(
    /(@import\s+)(["'])(\/[^"']*)\2/gi,
    (match, lead: string, quote: string, value: string) => {
      if (PLATFORM_PATH_RE.test(value)) return match;
      return `${lead}${quote}${prefix}${value.slice(1)}${quote}`;
    }
  );
}

function buildSafePreviewCsp(req: Request, projectSlug?: string, includeAncestors = true): string {
  const reviewer = CONFIG.ADMIN_ORIGIN ? httpOrigin(CONFIG.ADMIN_ORIGIN) || "'self'" : "'self'";
  const frameAncestors = reviewer === "'self'" ? "'self'" : `'self' ${reviewer}`;
  const trustedOrigins = [httpOrigin(CONFIG.APP_ORIGIN), httpOrigin(CONFIG.PREVIEW_ORIGIN)].filter(Boolean);
  const reqHost = req.get('host');
  const matchedTrusted = reqHost
    ? trustedOrigins.find(origin => normalizeHost(new URL(origin).host) === normalizeHost(reqHost))
    : '';
  const devFallback = !CONFIG.IS_PROD && reqHost ? httpOrigin(`${req.protocol}://${reqHost}`) : '';
  const currentOrigin = matchedTrusted || devFallback || '';
  const scopedProject = currentOrigin && projectSlug ? `${currentOrigin}/s/${encodeURIComponent(projectSlug)}/` : '';
  const directives = [
    'sandbox allow-same-origin',
    "default-src 'self' data: blob:",
    "style-src 'self' 'unsafe-inline' data: blob:",
    "style-src-attr 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data: blob:",
    "script-src 'none'",
    "form-action 'none'",
    "object-src 'none'",
    `frame-src ${scopedProject || "'none'"}`,
    `base-uri ${scopedProject || "'none'"}`
  ];
  if (includeAncestors) directives.push(`frame-ancestors ${frameAncestors}`);
  return directives.join('; ');
}

function applySandboxHeaders(res: Response, filePath: string, { values }: Awaited<ReturnType<typeof getConfigSnapshot>>, projectSlug?: string) {
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (res.locals.safePreview) {
    res.set('Cross-Origin-Resource-Policy','same-origin');
    res.removeHeader('X-Frame-Options');
    res.set('Content-Security-Policy', buildSafePreviewCsp(res.req, projectSlug, true));
    res.set('Cache-Control','private, no-store');
    res.set('Referrer-Policy',res.req.query.__admin_preview_ticket ? 'no-referrer' : 'same-origin');
    return;
  }
  const policy = String(values['preview.embed_param_policy']);
  let ancestor = "'self'";
  if (['deny','disabled'].includes(policy)) {
    ancestor = "'none'";
    res.setHeader('X-Frame-Options','DENY');
  } else if (policy === 'allow' && res.req.query.embed === '1') {
    ancestor = '*';
  } else if (res.locals.isIsolatedPublic) {
    ancestor += ` ${httpOrigin(CONFIG.APP_ORIGIN)}`;
  } else res.setHeader('X-Frame-Options','SAMEORIGIN');
  let sandbox = '';
  if (CONFIG.IS_PROD) {
    let directive = String(values['preview.sandbox_policy']);
    if (res.locals.isIsolatedPublic && isIsolatedPreviewOrigin() && !res.locals.protectedAsset) {
      const publicPolicy = String(values['preview.public_sandbox_policy']);
      if (isValidPublicSandboxPolicy(publicPolicy)) directive = publicPolicy;
      else console.warn('[HIGH] Invalid public sandbox policy; using opaque preview sandbox');
    }
    sandbox = `${directive}; `;
  }
  res.setHeader('Content-Security-Policy', `${sandbox}frame-ancestors ${ancestor}`);
  if (res.locals.protectedAsset) { res.set('Cache-Control','private, no-store'); return; }

  if (res.locals.isRefererFallback) { res.set('Cache-Control','private, max-age=0, must-revalidate'); res.vary('Referer'); return; }
  const isHtml = /\.(html?|xhtml)$/i.test(filePath);
  if (res.locals.versionedMount && res.locals.isIsolatedPublic) {
    let cacheControl = 'public, max-age=31536000, immutable';
    if (isHtml) {
      const ttl = Number(values['preview.cache.versioned_html_ttl_sec']) || 0;
      cacheControl = ttl <= 0 ? 'no-cache, max-age=0, must-revalidate' : `public, max-age=${ttl}, stale-while-revalidate=${Math.min(60, ttl * 2)}`;
    }
    res.set('Cache-Control', cacheControl);
    return;
  }
  if (isHtml) {
    res.setHeader('Cache-Control', String(values['preview.cache.html_header']));
    return;
  }
  const base = path.basename(filePath);
  const looksHashed = /[-.]((?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]{8,32})\.(?:js|mjs|cjs|css|map|json|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|pdf)$/i.test(base);
  if (looksHashed) {
    res.setHeader('Cache-Control', `public, max-age=${values['preview.cache.hashed_asset_ttl_sec']}, immutable`);
  } else if (/\.(js|mjs|cjs|css|map|json)$/i.test(filePath)) {
    res.setHeader('Cache-Control', `public, max-age=${values['preview.cache.script_css_ttl_sec']}`);
  } else {
    res.setHeader('Cache-Control', `public, max-age=${values['preview.cache.media_font_ttl_sec']}`);
  }
}

function isFileSafeRelativePath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0')) return false;
  return relPath
    .split(/[\\/]+/)
    .every(segment => segment !== '' && segment !== '.' && segment !== '..');
}

function maskIp(ip: string): string {
  const clean = ip.replace('::ffff:', '');
  const parts = clean.split('.');
  if (parts.length === 4) {
    return `${parts[0]}.${parts[1]}.${parts[2]}.*`;
  }
  return clean.slice(0, 12) + '*';
}

function hasValidGateCookie(req: Request, project: any): boolean {
  if (!project.passcode_enabled) return true;
  const cookieVal = req.cookies?.[`lingo_pass_${project.id}`];
  return cookieVal === signVisitorPasscodeCookie(project.id, project.passcode);
}

function renderMinimalStatusPage(titleZh: string, titleEn: string, descZh: string, descEn: string, status = 404): [number, string] {
  return [
    status,
    `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escapeHtml(titleZh)} · Lingo AI</title>
  <style>
    body { margin: 0; min-height: 100vh; min-height: 100dvh; padding: calc(16px + env(safe-area-inset-top)) 16px calc(16px + env(safe-area-inset-bottom)); box-sizing: border-box; display: flex; align-items: center; justify-content: center; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: radial-gradient(circle at 30% 25%, rgba(167,243,208,0.28), transparent 45%), radial-gradient(circle at 75% 75%, rgba(199,210,254,0.28), transparent 45%), #F8FAFC; color: #0F172A; }
    .card { box-sizing: border-box; width: min(380px, 100%); padding: 36px 32px; border-radius: 26px; background: rgba(255,255,255,0.82); backdrop-filter: blur(28px); -webkit-backdrop-filter: blur(28px); border: 1px solid rgba(255,255,255,0.95); box-shadow: 0 24px 60px -15px rgba(15,23,42,0.08); text-align: center; }
    .gem { width: 34px; height: 34px; margin: 0 auto 14px; display: flex; align-items: center; justify-content: center; }
    h2 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 13px; color: #64748B; line-height: 1.6; margin: 0 0 20px; }
    a { display: inline-flex; height: 36px; align-items: center; padding: 0 18px; border-radius: 99px; background: #0F172A; color: #FFF; text-decoration: none; font-size: 12.5px; font-weight: 600; }
    @media (max-width: 440px) { .card { padding: 28px 22px; border-radius: 22px; } }
  </style>
</head>
<body>
  <div class="card">
    <div class="gem"><svg width="32" height="32" viewBox="0 0 24 24" fill="none"><path d="M12 2.2 19.8 8.4 17 19.6 12 22 7 19.6 4.2 8.4 12 2.2Z" fill="#10B981"/><path d="M12 2.2 16.2 9.4 12 13.8 7.8 9.4 12 2.2Z" fill="#A7F3D0" fill-opacity="0.85"/></svg></div>
    <h2>${escapeHtml(titleZh)}</h2>
    <p>${escapeHtml(descZh)}<br/><span style="font-size:11.5px;opacity:0.8">${escapeHtml(titleEn)} — ${escapeHtml(descEn)}</span></p>
    <a href="${escapeHtml(httpOrigin(CONFIG.APP_ORIGIN) || '/')}">前往 Lingo AI 主页</a>
  </div>
</body>
</html>`
  ];
}

function renderPasscodeGateHtml(project: any): string {
  const safeName = escapeHtml(project.name);
  const safeSlug = escapeHtml(project.slug);
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${safeName} · 访问凭证校验 | Lingo AI</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100vh; min-height: 100dvh; display: flex; flex-direction: column; align-items: center; justify-content: center;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", "Hiragino Sans GB", sans-serif;
      background:
        radial-gradient(45% 45% at 28% 26%, rgba(167, 243, 208, 0.34), transparent 70%),
        radial-gradient(45% 45% at 74% 72%, rgba(199, 210, 254, 0.34), transparent 70%),
        #F8FAFC;
      color: #0F172A;
      padding: calc(20px + env(safe-area-inset-top)) calc(16px + env(safe-area-inset-right)) calc(20px + env(safe-area-inset-bottom)) calc(16px + env(safe-area-inset-left));
    }
    .lang-btn {
      position: fixed; top: calc(16px + env(safe-area-inset-top)); right: calc(16px + env(safe-area-inset-right));
      height: 32px; padding: 0 12px; border-radius: 99px;
      border: 1px solid rgba(15,23,42,0.08); background: rgba(255,255,255,0.75);
      backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px); font-size: 12px; font-weight: 600; color: #334155; cursor: pointer;
    }
    .gate-card {
      width: 392px; max-width: 100%; height: 396px;
      padding: 36px 34px 28px;
      border-radius: 28px;
      background: rgba(255, 255, 255, 0.80);
      backdrop-filter: blur(30px) saturate(180%);
      -webkit-backdrop-filter: blur(30px) saturate(180%);
      border: 1px solid rgba(255, 255, 255, 0.96);
      box-shadow: 0 28px 68px -16px rgba(15, 23, 42, 0.09), 0 2px 6px rgba(15, 23, 42, 0.03);
      display: flex; flex-direction: column; justify-content: space-between; text-align: center;
      transition: transform 0.25s cubic-bezier(0.22, 1, 0.36, 1);
    }
    .gate-card.shake { animation: shake 0.36s ease; }
    @keyframes shake {
      0%, 100% { transform: translateX(0); }
      25% { transform: translateX(-7px); }
      50% { transform: translateX(7px); }
      75% { transform: translateX(-4px); }
    }
    .brand { display: inline-flex; align-items: center; gap: 8px; justify-content: center; margin-bottom: 10px; }
    .gem { display: inline-flex; align-items: center; justify-content: center; }
    .brand-name { font-size: 17px; font-weight: 700; letter-spacing: -0.02em; }
    h1 { font-size: 18px; font-weight: 650; margin: 6px 0 6px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .sub { font-size: 12.5px; color: #64748B; margin: 0; line-height: 1.5; }
    .input-wrap { margin: 16px 0 10px; }
    input {
      width: 100%; height: 48px; border-radius: 14px;
      border: 1px solid rgba(15, 23, 42, 0.10);
      background: rgba(248, 250, 252, 0.9);
      text-align: center; font-size: 19px; font-weight: 700; letter-spacing: 0.25em;
      color: #0F172A; outline: none; transition: all 0.2s;
    }
    input:focus { border-color: #10B981; background: #FFF; box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.14); }
    .err { min-height: 18px; font-size: 12px; color: #EF4444; margin-bottom: 6px; }
    .submit-btn {
      width: 100%; height: 44px; border-radius: 13px; border: none;
      background: #0F172A; color: #FFF; font-size: 13.5px; font-weight: 600;
      cursor: pointer; transition: transform 0.15s, background 0.2s;
    }
    .submit-btn:hover { background: #1E293B; }
    .submit-btn:active { transform: scale(0.985); }
    .foot { font-size: 11px; color: #94A3B8; }
    @media (max-width: 440px) {
      .gate-card { height: auto; min-height: 360px; padding: 28px 22px 24px; }
    }
  </style>
</head>
<body>
  <button class="lang-btn" id="langBtn" type="button">EN</button>
  <form class="gate-card" id="gateForm">
    <div>
      <div class="brand">
        <span class="gem"><svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M12 2.2 19.8 8.4 17 19.6 12 22 7 19.6 4.2 8.4 12 2.2Z" fill="#10B981"/><path d="M12 2.2 16.2 9.4 12 13.8 7.8 9.4 12 2.2Z" fill="#A7F3D0" fill-opacity="0.85"/></svg></span>
        <span class="brand-name">Lingo AI</span>
      </div>
      <h1>${safeName}</h1>
      <p class="sub" id="subTxt">该产品原型已开启安全访问保护，请输入访问密码</p>
    </div>

    <div>
      <div class="input-wrap">
        <input id="codeInput" type="password" inputmode="text" maxlength="12" placeholder="••••" autocomplete="off" autofocus />
      </div>
      <div class="err" id="errTxt"></div>
      <button class="submit-btn" id="submitBtn" type="submit">解锁并查看原型</button>
    </div>

    <div class="foot" id="footTxt">Protected by Lingo AI · v${project.current_version}</div>
  </form>

  <script>
    (function() {
      var lang = 'zh';
      var dict = {
        zh: {
          sub: '该产品原型已开启安全访问保护，请输入访问密码',
          btn: '解锁并查看原型',
          errEmpty: '请输入访问密码',
          errWrong: '访问密码不正确，请核对后重试',
          errLocked: '错误次数过多，请 {s} 秒后再试',
          toggle: 'EN'
        },
        en: {
          sub: 'This prototype is passcode-protected. Enter passcode to continue.',
          btn: 'Unlock Prototype',
          errEmpty: 'Please enter the passcode',
          errWrong: 'Incorrect passcode, please try again',
          errLocked: 'Too many attempts. Try again in {s}s',
          toggle: '中'
        }
      };
      var langBtn = document.getElementById('langBtn');
      var subTxt = document.getElementById('subTxt');
      var submitBtn = document.getElementById('submitBtn');
      var errTxt = document.getElementById('errTxt');
      var codeInput = document.getElementById('codeInput');
      var form = document.getElementById('gateForm');

      langBtn.addEventListener('click', function() {
        lang = lang === 'zh' ? 'en' : 'zh';
        subTxt.textContent = dict[lang].sub;
        submitBtn.textContent = dict[lang].btn;
        langBtn.textContent = dict[lang].toggle;
        errTxt.textContent = '';
      });

      form.addEventListener('submit', function(e) {
        e.preventDefault();
        var code = codeInput.value.trim();
        if (!code) {
          errTxt.textContent = dict[lang].errEmpty;
          return;
        }
        errTxt.textContent = '';
        fetch('/p/${safeSlug}/unlock', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ passcode: code })
        })
        .then(function(r) { return r.json().then(function(d) { return { ok: r.ok, status: r.status, data: d }; }).catch(function() { return { ok: r.ok, status: r.status, data: {} }; }); })
        .then(function(res) {
          if (res.ok && res.data.redirectUrl) {
            window.location.replace(res.data.redirectUrl + window.location.search);
          } else {
            if (res.status === 429) {
              var waitSec = Number(res.data.retryAfterSec) || 30;
              errTxt.textContent = dict[lang].errLocked.replace('{s}', String(waitSec));
            } else {
              errTxt.textContent = dict[lang].errWrong;
            }
            form.classList.remove('shake');
            void form.offsetWidth;
            form.classList.add('shake');
            codeInput.select();
          }
        });
      });
    })();
  </script>
</body>
</html>`;
}

// 1. Visitor Share Link Entry: GET /p/:slug
function projectGate(req:Request,res:Response,project:any,refererAsset=false) {
  const isolated = isIsolatedPreviewOrigin();
  const onPreview = isPreviewHost(req.get('host'));
  const host = normalizeHost(req.get('host'));
  const onApp = isolated && host === normalizeHost(new URL(CONFIG.APP_ORIGIN).host);
  const mode = (req.get('sec-fetch-mode') || '').toLowerCase();
  if (isolated && !onApp && !onPreview && (refererAsset || !['GET','HEAD'].includes(req.method))) {
    res.set('Cache-Control','no-store').sendStatus(404);
    return false;
  }
  if (onPreview && (project.passcode_enabled || req.query.__admin_preview_ticket !== undefined)) {
    res.set('Cache-Control','no-store');
    if (refererAsset || !['GET','HEAD'].includes(req.method) || (mode && mode !== 'navigate')) res.sendStatus(404);
    else res.redirect(302, `${httpOrigin(CONFIG.APP_ORIGIN)}${req.originalUrl}`);
    return false;
  }
  if (!isolated && CONFIG.PREVIEW_ORIGIN && (CONFIG.IS_PROD || req.query.__admin_preview_ticket)) {
    const previewOrigin = httpOrigin(CONFIG.PREVIEW_ORIGIN);
    if (!previewOrigin || host !== normalizeHost(new URL(previewOrigin).host)) {
      if (previewOrigin && req.method === 'GET' && /^\/p\//.test(req.path)) res.redirect(302, `${previewOrigin}${req.originalUrl}`);
      else res.set('Cache-Control','no-store').sendStatus(404);
      return false;
    }
  }
  const scope = `/s/${encodeURIComponent(project.slug)}/`;
  const assetCookie=`lingo_preview_assets_${project.id}`;
  const ticket = onPreview ? undefined : req.query.__admin_preview_ticket ?? (req.path.startsWith(scope) ? req.cookies?.lingo_safe_preview : refererAsset ? req.cookies?.[assetCookie] : undefined);
  const claims = typeof ticket === 'string' ? verifySafePreviewTicket(ticket,project.id) : null;
  const safe = !!claims;
  if (isolated && (safe || project.passcode_enabled) && !onApp) {
    res.set('Cache-Control','no-store').redirect(302,`${httpOrigin(CONFIG.APP_ORIGIN)}${req.originalUrl}`);
    return false;
  }
  if ((safe || project.passcode_enabled) && mode !== 'navigate') {
    const site = (req.get('sec-fetch-site') || '').toLowerCase();
    const referer = httpOrigin(req.get('referer') || '');
    if (site === 'same-site' || (isolated && referer && new URL(referer).protocol === 'https:' && isPreviewHost(new URL(referer).host))) {
      res.set('Cache-Control','no-store').sendStatus(403);
      return false;
    }
  }
  const status = project.deleted_at || project.status === 'deleted' ? 404 :
    project.status === 'active' || (safe && ['suspended','under_review','takedown_451','frozen'].includes(project.status)) ? 200 :
    project.status === 'takedown_451' ? 451 : 403;
  if (status !== 200) {
    const title = status === 451 ? '该项目已依法下架' : status === 403 ? '该项目已暂停访问' : '该项目不存在';
    const reason = status === 404 ? '' : escapeHtml(String(project.suspend_reason || '如有异议，可联系项目负责人。'));
    const appealUrl = `${escapeHtml(CONFIG.APP_ORIGIN)}/#appeal`;
    res.set({'Cache-Control':'no-store','X-Robots-Tag':'noindex, nofollow'}).status(status).send(`<!DOCTYPE html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#faf9f6;color:#252627;font:16px system-ui}main{max-width:32em;padding:2em}small{font-family:monospace}a{color:inherit}</style><main><small>HTTP ${status}</small><h1>${title}</h1><p>${reason}</p>${status === 404 ? '' : `<a href="${appealUrl}">提交申诉</a>`}</main></html>`);
    return false;
  }
  res.locals.safePreview = safe;
  res.locals.protectedAsset = project.passcode_enabled;
  res.locals.isIsolatedPublic = onPreview;
  if (project.passcode_enabled) res.set('Cache-Control','private, no-store');
  if (isolated && !onPreview && !safe && !project.passcode_enabled && refererAsset) {
    res.set('Cache-Control','no-store').sendStatus(404);
    return false;
  }
  if (claims && req.query.__admin_preview_ticket) {
    const options={httpOnly:true,secure:req.secure,sameSite:'strict' as const,maxAge:Math.max(0,claims.exp*1000-Date.now())};
    res.cookie('lingo_safe_preview',ticket,{...options,path:scope});
    res.cookie(assetCookie,ticket,{...options,path:'/'});
  }
  if (safe) res.set({'Referrer-Policy':'no-referrer','Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow','Content-Security-Policy':buildSafePreviewCsp(req, project.slug, false)});
  return true;
}

gatewayRouter.get('/p/:slug', async (req, res) => {
  const db = await getDb();
  const project = await resolveProjectBySlug(db, req.params.slug);

  if (!project) {
    const [code, html] = renderMinimalStatusPage(
      '原型链接不存在或已下线',
      'Prototype Not Found',
      '请确认分享短链是否拼写正确，或联系原型发布者获取最新链接。',
      'Please verify the share URL with the product owner.',
      404
    );
    return res.status(code).send(html);
  }

  if (!projectGate(req,res,project)) return;
  if (!res.locals.safePreview && project.expires_at && Date.now() > project.expires_at) {
    const [code, html] = renderMinimalStatusPage(
      '该分享外链已过有效期',
      'Share Link Expired',
      '为保障产品资料安全，该原型外链已自动到期失效，请联系产品经理续期。',
      'This time-limited prototype link has expired.',
      410
    );
    return res.status(code).send(html);
  }

  if (!res.locals.safePreview && !hasValidGateCookie(req, project)) {
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    return res.status(200).type('html').end(req.method === 'HEAD' ? undefined : renderPasscodeGateHtml(project));
  }

  const verRow = await resolveProjectVersion(db, project, project.current_version);
  if (!verRow) return res.status(404).send('Version assets missing');
  const defaultEntryFile = String(verRow.entry_file || 'index.html');
  const requestedRequirement = typeof req.query.req === 'string' ? req.query.req : '';
  let requestedEntry: string | undefined;
  if (requestedRequirement) {
    const row = await db.get('SELECT panorama_json FROM project_versions WHERE project_id=? AND version_num=? AND is_purged=FALSE', [project.id, project.current_version]);
    requestedEntry = ensurePanorama(unpackJson(row?.panorama_json, {}), defaultEntryFile).requirements.find(item => item.id === requestedRequirement)?.entryPath;
  }
  const targetEntryFile = requestedEntry && isFileSafeRelativePath(requestedEntry) ? requestedEntry : defaultEntryFile;
  const entryFile = targetEntryFile.split('/').map(encodeURIComponent).join('/');

  // Record visit analytics (skip internal workspace iframe embeds)
  let visitId = '';
  const { values } = await getConfigSnapshot();
  const embedPolicy = String(values['preview.embed_param_policy']);
  const ua = req.get('user-agent') || '';
  const blocked = (values['preview.bot_ua_blocklist'] as string[]).some(token => token.trim() && ua.toLowerCase().includes(token.trim().toLowerCase()));
  if (!res.locals.safePreview && req.query.embed === '1' && ['disabled','deny'].includes(embedPolicy)) return res.status(403).send('禁止嵌入该原型');
  if (req.method !== 'HEAD' && !blocked && !res.locals.safePreview && !(req.query.embed === '1' && embedPolicy === 'ignore')) {
    visitId = crypto.randomUUID();
    const deviceType = /Mobile|Android|iPhone|iPad/i.test(ua) ? 'mobile' : 'desktop';
    await db.run(
      `INSERT INTO visit_logs (id, project_id, version_num, device_type, duration_sec, ip_masked, visited_at)
       VALUES (?, ?, ?, ?, 5, ?, ?)`,
      [visitId, project.id, project.current_version, deviceType, maskIp(req.ip || ''), Date.now()]
    );
    await db.run(`UPDATE projects SET total_views = total_views + 1 WHERE id = ?`, [project.id]);
  }

  const qs = new URLSearchParams(req.query as Record<string, string>);
  qs.delete('req');
  qs.delete('__admin_preview_ticket');
  if (visitId) qs.set('vid', visitId);
  const querySuffix = qs.toString() ? `?${qs.toString()}` : '';
  const mount = isIsolatedPreviewOrigin() && !project.passcode_enabled && !res.locals.safePreview
    ? `${httpOrigin(CONFIG.PREVIEW_ORIGIN)}/s/${encodeURIComponent(project.slug)}/__v${project.current_version}` : `/s/${encodeURIComponent(project.slug)}`;
  res.set('Cache-Control', (res.locals.safePreview || project.passcode_enabled) ? 'private, no-store' : 'no-store');
  if (mount.startsWith('http') && !res.locals.isIsolatedPublic) res.set('Link', `<${httpOrigin(CONFIG.PREVIEW_ORIGIN)}>; rel=preconnect`);
  return res.redirect(302, `${mount}/${entryFile}${querySuffix}`);
});

// 2. Passcode Unlock POST: /p/:slug/unlock
gatewayRouter.post('/p/:slug/unlock', async (req, res) => {
  if (isIsolatedPreviewOrigin() && normalizeHost(req.get('host')) !== normalizeHost(new URL(CONFIG.APP_ORIGIN).host)) return res.set('Cache-Control','no-store').sendStatus(404);
  const passcode = String(req.body?.passcode || '').trim();
  const db = await getDb();
  const project = await db.get<any>(
    `SELECT * FROM projects WHERE slug = ? AND status = 'active' AND deleted_at IS NULL`,
    [req.params.slug]
  );
  if (!project) {
    return res.status(404).json({ error: 'NOT_FOUND', message: '项目不存在 / Project not found' });
  }

  // Brute-force guard: 4-digit passcodes are trivially enumerable without a lock.
  const throttleKey = `unlock:${req.ip || 'unknown'}:${project.id}`;
  const lockedSec = failureLockRemaining(throttleKey);
  if (lockedSec > 0) {
    return res.status(429).json({
      error: 'UNLOCK_LOCKED',
      retryAfterSec: lockedSec,
      message: `尝试次数过多，请 ${lockedSec} 秒后再试 / Too many attempts, retry in ${lockedSec}s`
    });
  }

  if (!project.passcode_enabled) {
    return res.json({
      ok: true,
      redirectUrl: `/p/${project.slug}`
    });
  }

  if (passcode !== project.passcode) {
    const failure = registerFailure(
      throttleKey,
      UNLOCK_WINDOW_MS,
      UNLOCK_MAX_FAILURES,
      UNLOCK_LOCK_MS
    );
    if (failure.locked) {
      return res.status(429).json({
        error: 'UNLOCK_LOCKED',
        retryAfterSec: failure.retryAfterSec,
        message: `尝试次数过多，请 ${failure.retryAfterSec} 秒后再试 / Too many attempts, retry in ${failure.retryAfterSec}s`
      });
    }
    return res.status(403).json({
      error: 'INVALID_PASSCODE',
      message: '密码不正确 / Incorrect passcode',
      remainingAttempts: failure.remaining
    });
  }

  clearFailures(throttleKey);

  const verRow = await db.get<any>(
    `SELECT entry_file FROM project_versions WHERE project_id = ? AND version_num = ? AND is_purged = FALSE`,
    [project.id, project.current_version]
  );

  if (!verRow) return res.status(404).json({error:'VERSION_NOT_FOUND'});
  res.cookie(`lingo_pass_${project.id}`, signVisitorPasscodeCookie(project.id, project.passcode), {
    httpOnly: true,
    secure: !!req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.COOKIE_SECURE === 'true',
    sameSite: 'lax',
    path: '/',
    maxAge: 24 * 3600 * 1000
  });

  return res.json({
    ok: true,
    redirectUrl: `/p/${encodeURIComponent(project.slug)}`
  });
});

// 3. Visit Duration Heartbeat
gatewayRouter.options('/p/:slug/heartbeat', visitorCors);
gatewayRouter.post('/p/:slug/heartbeat', visitorCors, createRateLimiter('heartbeat'), async (req, res) => {
  if (isIsolatedPreviewOrigin() && !isPreviewHost(req.get('host')) && normalizeHost(req.get('host')) !== normalizeHost(new URL(CONFIG.APP_ORIGIN).host)) return res.set('Cache-Control','no-store').sendStatus(404);
  const project = await findActiveProject(req.params.slug);
  if (isPreviewHost(req.get('host')) && (project?.passcode_enabled || req.query.__admin_preview_ticket !== undefined)) return res.set('Cache-Control','no-store').sendStatus(404);
  if (!project || project.status !== 'active' || project.deleted_at || (project.expires_at && project.expires_at <= Date.now()) ||
      (!hasValidGateCookie(req, project) && (!project.passcode_enabled || !verifyVisitorCapabilityToken(req.get('x-lingo-visitor-token'), project.id, project.passcode)))) {
    return res.status(403).json({ error: 'FORBIDDEN' });
  }
  const visitId = String(req.body?.visitId || '');
  const durationSec = Math.floor(Math.min(await getConfigValue<number>('preview.heartbeat_max_duration_sec'), Math.max(0, Number(req.body?.durationSec) || 0)));
  if (visitId && durationSec > 0) {
    const db = await getDb();
    await db.run(
      `UPDATE visit_logs SET duration_sec = CASE WHEN duration_sec < ? THEN ? ELSE duration_sec END WHERE id = ? AND project_id IN (SELECT id FROM projects WHERE slug=? AND status='active' AND deleted_at IS NULL)`,
      [durationSec, durationSec, visitId,req.params.slug]
    );
  }
  res.json({ ok: true });
});

// 4. Closed Shadow DOM Overlay & Anti-Tamper Watermark Script
export const OVERLAY_PROTOCOL_VERSION = 'lingo-overlay-2';

export const OVERLAY_SCRIPT_SOURCE = `(function() {
  var boot = (typeof window !== 'undefined' && window.__lingoOverlayBoot && typeof window.__lingoOverlayBoot === 'object')
    ? window.__lingoOverlayBoot
    : null;
  var scriptEl = document.currentScript || document.querySelector('script[data-lingo-slug]');
  if (!scriptEl && !boot) return;

  var PROTOCOL = ${JSON.stringify(OVERLAY_PROTOCOL_VERSION)};
  var projectId = (boot && boot.projectId) || (scriptEl && scriptEl.getAttribute('data-project-id')) || '';
  var slug = (boot && boot.slug) || (scriptEl && scriptEl.getAttribute('data-lingo-slug')) || '';
  var version = String((boot && boot.version) || (scriptEl && scriptEl.getAttribute('data-version')) || '1');
  var isHistorical = boot ? Boolean(boot.historical) : scriptEl && scriptEl.getAttribute('data-historical') === '1';
  var pagePath = (boot && boot.pagePath) || (scriptEl && scriptEl.getAttribute('data-page')) || 'index.html';
  var visitorToken = (scriptEl && scriptEl.getAttribute('data-visitor-token')) || '';
  if (visitorToken && scriptEl && typeof scriptEl.removeAttribute === 'function') {
    scriptEl.removeAttribute('data-visitor-token');
  }
  var parentOrigin = (boot && boot.parentOrigin) || (scriptEl && scriptEl.getAttribute('data-parent-origin')) || '';
  var opaqueOrigin = window.origin === 'null' || window.location.origin === 'null';
  // Derive trusted origin strictly from window.location.href so prototype-controlled <base href> cannot widen scope
  var trustedOrigin = '';
  try { trustedOrigin = new URL(window.location.href || '').origin; } catch (e) {}
  if (!trustedOrigin || trustedOrigin === 'null') trustedOrigin = window.location.origin;

  function mark() {
    try { Object.defineProperty(window, '__LINGO_OVERLAY_MOUNTED__', { value: true, writable: false, configurable: false }); } catch (e) {}
    try { Object.defineProperty(window, '__LINGO_PROTO_SLUG__', { value: slug, writable: false, configurable: false }); } catch (e) {}
    try { Object.defineProperty(window, '__LINGO_OVERLAY_VERSION__', { value: PROTOCOL, writable: false, configurable: false }); } catch (e) {}
  }
  mark();

  var hasParentOrigin = /^https?:\\/\\//.test(parentOrigin);
  var parentTarget = hasParentOrigin ? parentOrigin : (!opaqueOrigin && window.location.origin ? window.location.origin : '');
  var projectPrefix = '/s/' + encodeURIComponent(slug) + '/';
  var versionPrefix = projectPrefix + '__v' + version + '/';
  var mountPrefix = (window.location.pathname || '').indexOf(versionPrefix) === 0 ? versionPrefix : projectPrefix;
  var nativeFetch = (boot && typeof boot.nativeFetch === 'function')
    ? boot.nativeFetch
    : (typeof window.fetch === 'function' ? window.fetch.bind(window) : (typeof fetch === 'function' ? fetch : null));

  function visitorFetch(url, opts) {
    opts = opts || {};
    if (visitorToken) {
      opts.headers = Object.assign({}, opts.headers, { 'X-Lingo-Visitor-Token': visitorToken });
      opts.redirect = 'error';
    }
    if (opaqueOrigin) opts.credentials = 'omit';
    var doFetch = nativeFetch || fetch;
    return doFetch(new URL(url, window.location.href).href, opts);
  }
  var watermarkOn = boot ? Boolean(boot.watermark) : (scriptEl && scriptEl.getAttribute('data-watermark') === '1');
  var watermarkText = (boot && boot.watermarkText) || (scriptEl && scriptEl.getAttribute('data-watermark-text')) || 'Lingo AI';

  var params = new URLSearchParams(window.location.search);
  var isClean = boot ? Boolean(boot.clean) : (scriptEl && scriptEl.getAttribute('data-clean') === '1');
  var shareToolbar = boot ? boot.shareToolbar !== false : (!scriptEl || scriptEl.getAttribute('data-share-toolbar') !== '0');
  var shareAiChat = boot ? boot.shareAiChat !== false : (!scriptEl || scriptEl.getAttribute('data-share-ai-chat') !== '0');
  var forcedBrand = boot ? Boolean(boot.forcedBrand) : (scriptEl && scriptEl.getAttribute('data-forced-brand') === '1');
  var guardIntervalMs = Number((boot && boot.guardInterval) || (scriptEl && scriptEl.getAttribute('data-guard-interval'))) || 1000;
  var visitId = params.get('vid') || '';
  var lang = !shareToolbar && /^en/i.test((window.navigator || {}).language || '') ? 'en' : 'zh';
  var ovState = { pinMode: false };
  var shadow = null;

  // Multi-level ancestor detection + opaque-origin handshake.
  // Axure / Figma / multi-page prototypes may nest iframes arbitrarily deep.
  // Every frame installs link interception & hop-by-hop protocol relay, while only the
  // prototype root renders watermark, forced brand, floating dock, and pins.
  var isTopFrame = window.self === window.top;
  function isSameProtoAncestor(p) {
    if (!p) return false;
    var hasMarker = (p.__LINGO_OVERLAY_VERSION__ === PROTOCOL || p.__LINGO_OVERLAY_MOUNTED__ === true) &&
      p.__LINGO_PROTO_SLUG__ === slug;
    if (!hasMarker) return false;
    var pPath = String((p.location && p.location.pathname) || '');
    return pPath.indexOf(projectPrefix) === 0;
  }
  function findProtoRoot() {
    var w = window;
    for (var guard = 0; guard < 32; guard++) {
      var p;
      try { p = w.parent; } catch (e) { break; }
      if (!p || p === w) break;
      try {
        if (!isSameProtoAncestor(p)) break;
      } catch (e) {
        break;
      }
      w = p;
    }
    return w;
  }
  var protoRoot = findProtoRoot();
  var sameOriginChild = protoRoot !== window;
  // Hop-by-hop delegation: every child frame delegates strictly to its immediate window.parent
  // so every receiver can authenticate ev.source against window.frames.
  var delegate = sameOriginChild ? window.parent : null;
  var isProtoRoot = !sameOriginChild;
  // Preserve embed bridge even after in-iframe relative link navigation that omits ?embed=1
  var isEmbed = params.get('embed') === '1' || (!isTopFrame && isProtoRoot && Boolean(parentTarget));

  var rootCleanups = [];
  function addRootListener(target, type, fn, opts) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(type, fn, opts);
    rootCleanups.push(function() {
      try {
        if (typeof target.removeEventListener === 'function') target.removeEventListener(type, fn, opts);
      } catch (e) {}
    });
  }

  var rootUiCleanup = null;
  function teardownRootUi() {
    if (typeof rootUiCleanup === 'function') {
      var cleanup = rootUiCleanup;
      rootUiCleanup = null;
      try { cleanup(); } catch (e) {}
    }
  }

  var myNonce = '';
  var helloTimers = [];
  var helloSettled = !(!isTopFrame && isProtoRoot && opaqueOrigin);
  var pendingChildNav = null;
  var pendingChildNavTimer = null;
  function clearHelloTimers() {
    for (var i = 0; i < helloTimers.length; i++) {
      try { clearTimeout(helloTimers[i]); } catch (e) {}
    }
    helloTimers = [];
  }
  function clearPendingChildNavTimer() {
    if (pendingChildNavTimer) {
      try { clearTimeout(pendingChildNavTimer); } catch (e) {}
      pendingChildNavTimer = null;
    }
  }
  function makeNonce() {
    try {
      var c = (typeof crypto !== 'undefined' && crypto) || (window && window.crypto);
      if (c && typeof c.getRandomValues === 'function') {
        var buf = new Uint8Array(16);
        c.getRandomValues(buf);
        var hex = '';
        for (var i = 0; i < buf.length; i++) {
          hex += ('0' + buf[i].toString(16)).slice(-2);
        }
        return hex;
      }
    } catch (e) {}
    return Math.random().toString(36).slice(2) + '-' + Date.now().toString(36);
  }

  function isDirectChildFrame(src) {
    if (!src || src === window || src === window.parent) return false;
    try {
      var frames = window.frames;
      if (frames && typeof frames.length === 'number') {
        for (var i = 0; i < frames.length; i++) {
          if (frames[i] === src) return true;
        }
        return false;
      }
    } catch (e) {}
    try {
      if (src.parent === window) return true;
    } catch (e) {}
    return false;
  }

  function isParentListening() {
    if (sameOriginChild) {
      try { return Boolean(window.parent && window.parent.__LINGO_OVERLAY_LISTENING__); } catch (e) {}
      return false;
    }
    return Boolean(!isProtoRoot && delegate);
  }

  function postToDelegate(msg) {
    if (!delegate || typeof delegate.postMessage !== 'function') return false;
    try {
      delegate.postMessage(msg, '*');
      return true;
    } catch (e) {
      return false;
    }
  }

  function flushPendingChildNav() {
    if (!pendingChildNav) return;
    clearPendingChildNavTimer();
    var item = pendingChildNav;
    pendingChildNav = null;
    postToDelegate({
      type: 'LINGO_PROTO_NAVIGATE',
      slug: slug,
      v: PROTOCOL,
      url: item.url,
      selfOnly: Boolean(item.selfOnly)
    });
  }

  function isInPrototypeScope(urlObj) {
    if (!urlObj) return false;
    if (urlObj.protocol !== 'http:' && urlObj.protocol !== 'https:') return false;
    if (!trustedOrigin || trustedOrigin === 'null') return false;
    return urlObj.origin === trustedOrigin && urlObj.pathname.indexOf(projectPrefix) === 0;
  }

  function preserveRootQueryParams(nextUrl, currentSearch) {
    try {
      var keep = new URLSearchParams(currentSearch || '');
      ['embed', 'vid'].forEach(function(k) {
        if (keep.has(k) && !nextUrl.searchParams.has(k)) {
          nextUrl.searchParams.set(k, keep.get(k));
        }
      });
    } catch (e) {}
    return nextUrl;
  }

  function pinVersionMount(nextUrl) {
    // Keep unversioned /s/<slug>/... absolute links pinned to the active /s/<slug>/__vN/ mount
    if (mountPrefix === versionPrefix &&
        nextUrl.pathname.indexOf(projectPrefix) === 0 &&
        nextUrl.pathname.indexOf(projectPrefix + '__v') !== 0) {
      nextUrl.pathname = versionPrefix + nextUrl.pathname.slice(projectPrefix.length);
    }
    return nextUrl;
  }

  function navigateWindowLocation(targetWin, targetUrlObj, preserveFromSearch) {
    var loc = targetWin.location;
    var next = pinVersionMount(new URL(targetUrlObj.href));
    if (preserveFromSearch !== null && preserveFromSearch !== undefined) {
      preserveRootQueryParams(next, preserveFromSearch);
    }
    if (next.pathname === loc.pathname && next.search === loc.search) {
      loc.hash = next.hash;
      return;
    }
    if (typeof loc.assign === 'function') {
      loc.assign(next.href);
    } else {
      loc.href = next.href;
    }
  }

  function sanitizeRelayPayload(payload) {
    if (!payload || typeof payload !== 'object') return null;
    if (payload.type === 'LINGO_PAGE_LOADED') {
      return {
        type: 'LINGO_PAGE_LOADED',
        pagePath: String(payload.pagePath || '').slice(0, 512),
        routeKey: String(payload.routeKey || '').slice(0, 1024),
        title: String(payload.title || '').slice(0, 200)
      };
    }
    if (payload.type === 'LINGO_PIN_CREATED') {
      return { type: 'LINGO_PIN_CREATED' };
    }
    if (payload.type === 'LINGO_OPEN_REVIEW') {
      return { type: 'LINGO_OPEN_REVIEW' };
    }
    return null;
  }

  function isAnchorWithHref(node) {
    if (!node || node.nodeType !== 1) return false;
    if (String(node.tagName || '').toLowerCase() !== 'a') return false;
    var h = (node.getAttribute && node.getAttribute('href')) ||
      (node.getAttributeNS && node.getAttributeNS('http://www.w3.org/1999/xlink', 'href'));
    return Boolean(h);
  }

  function findAnchor(targetNode) {
    var el = targetNode;
    if (!el) return null;
    if (el.nodeType === 3) el = el.parentElement || el.parentNode;
    if (!el || el.nodeType !== 1) return null;
    if (typeof el.closest === 'function') {
      try {
        var found = el.closest('a[href], a[xlink\\\\:href]');
        if (found) return found;
      } catch (err) {
        try {
          var foundPlain = el.closest('a[href]');
          if (foundPlain) return foundPlain;
        } catch (err2) {}
      }
    }
    var cur = el;
    for (var depth = 0; cur && depth < 64; depth++) {
      if (isAnchorWithHref(cur)) return cur;
      cur = cur.parentElement || cur.parentNode;
    }
    return null;
  }

  var sendHelloToParent = function() {};

  function installLinkInterceptor() {
    if (typeof document.addEventListener !== 'function') return;
    // Under strict CSP sandbox, both target="_top" and target="_parent"
    // resolve to an ancestor browsing context and are blocked by the browser.
    // Intercept in bubble phase so prototype onclick+preventDefault still wins.
    document.addEventListener('click', function(e) {
      if (!e || e.defaultPrevented || ovState.pinMode || e.button !== 0 ||
          e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;

      var a = findAnchor(e.target);
      if (!a) return;
      if (a.hasAttribute && a.hasAttribute('download')) return;

      var target = String((a.getAttribute && a.getAttribute('target')) || '').trim().toLowerCase();
      if (target !== '_top' && target !== '_parent') return;

      var raw = ((a.getAttribute && a.getAttribute('href')) ||
        (a.getAttributeNS && a.getAttributeNS('http://www.w3.org/1999/xlink', 'href')) || '').trim();
      if (!raw) return;
      if (/^(?:mailto:|tel:|sms:|javascript:|blob:|data:)/i.test(raw)) return;

      var url;
      try {
        url = new URL(raw, a.baseURI || document.baseURI || window.location.href);
      } catch (err) {
        return;
      }

      if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

      var inScope = isInPrototypeScope(url);
      if (!inScope) {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof window.open === 'function') {
          // noopener returns null even on success per HTML spec; never show a false blocked-popup toast
          window.open(url.href, '_blank', 'noopener,noreferrer');
        }
        return;
      }

      if (typeof e.preventDefault === 'function') e.preventDefault();
      var selfOnly = target === '_parent';

      // Opaque child still awaiting HELLO ACK: queue briefly so a fast click navigates root, not child
      if (isProtoRoot && !isTopFrame && opaqueOrigin && !helloSettled) {
        pendingChildNav = { url: url.href, selfOnly: selfOnly };
        sendHelloToParent();
        clearPendingChildNavTimer();
        pendingChildNavTimer = setTimeout(function() {
          pendingChildNavTimer = null;
          if (isProtoRoot && pendingChildNav) {
            var item = pendingChildNav;
            pendingChildNav = null;
            try { navigateWindowLocation(window, new URL(item.url), window.location.search); } catch (err) {}
          }
        }, 250);
        return;
      }

      // Prototype root handles _top and _parent by navigating itself (preserving ?embed & ?vid)
      if (isProtoRoot) {
        navigateWindowLocation(window, url, window.location.search);
        return;
      }

      // Nested child (same-origin or opaque): delegate hop-by-hop via window.parent.
      // If a deferred parent overlay hasn't attached its message listener yet, queue until PARENT_READY/ACK.
      if (isParentListening()) {
        postToDelegate({ type: 'LINGO_PROTO_NAVIGATE', slug: slug, v: PROTOCOL, url: url.href, selfOnly: selfOnly });
      } else {
        pendingChildNav = { url: url.href, selfOnly: selfOnly };
        sendHelloToParent();
      }
    }, false);
  }

  function broadcastParentReadyToChildren() {
    try {
      var frames = window.frames;
      if (!frames || typeof frames.length !== 'number') return;
      for (var i = 0; i < frames.length; i++) {
        var child = frames[i];
        if (child && child !== window && typeof child.postMessage === 'function') {
          try { child.postMessage({ type: 'LINGO_PROTO_PARENT_READY', slug: slug, v: PROTOCOL }, '*'); } catch (e) {}
        }
      }
    } catch (e) {}
  }

  // Every overlay frame (root and nested children) listens for inter-frame protocol messages
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('message', function(ev) {
      if (!ev || !ev.data || typeof ev.data !== 'object') return;
      var d = ev.data;
      if (d.v !== PROTOCOL || d.slug !== slug) return;
      if (ev.origin && ev.origin !== 'null' && ev.origin !== window.location.origin && ev.origin !== trustedOrigin) return;

      if (d.type === 'LINGO_PROTO_PARENT_READY') {
        if (ev.source === window.parent) {
          if (sameOriginChild) {
            delegate = window.parent;
            flushPendingChildNav();
          } else if (isProtoRoot && !isTopFrame && opaqueOrigin) {
            sendHelloToParent();
          }
        }
        return;
      }

      if (d.type === 'LINGO_PROTO_HELLO_ACK') {
        if (myNonce && d.nonce === myNonce && ev.source === window.parent) {
          clearHelloTimers();
          helloSettled = true;
          delegate = window.parent;
          isProtoRoot = false;
          isEmbed = false;
          teardownRootUi();
          flushPendingChildNav();
        }
        return;
      }

      // All upward child-to-parent messages MUST come from an authenticated direct child in window.frames
      if (!isDirectChildFrame(ev.source)) return;

      if (d.type === 'LINGO_PROTO_HELLO') {
        if (typeof d.nonce === 'string' && d.nonce && typeof ev.source.postMessage === 'function') {
          try {
            ev.source.postMessage({ type: 'LINGO_PROTO_HELLO_ACK', slug: slug, v: PROTOCOL, nonce: d.nonce }, '*');
          } catch (e) {}
        }
        return;
      }

      if (d.type === 'LINGO_PROTO_NAVIGATE') {
        if (typeof d.url !== 'string' || !d.url) return;
        if (d.selfOnly) {
          var selfParsed;
          try { selfParsed = new URL(d.url); } catch (e) { return; }
          if (!isInPrototypeScope(selfParsed)) return;
          navigateWindowLocation(window, selfParsed, isProtoRoot ? window.location.search : null);
          return;
        }
        if (!isProtoRoot && delegate) {
          if (isParentListening()) {
            postToDelegate({ type: 'LINGO_PROTO_NAVIGATE', slug: slug, v: PROTOCOL, url: d.url });
          } else {
            pendingChildNav = { url: d.url, selfOnly: false };
            sendHelloToParent();
          }
          return;
        }
        if (isProtoRoot) {
          var parsed;
          try { parsed = new URL(d.url); } catch (e) { return; }
          if (!isInPrototypeScope(parsed)) return;
          navigateWindowLocation(window, parsed, window.location.search);
        }
        return;
      }

      if (d.type === 'LINGO_PROTO_RELAY') {
        var sanitized = sanitizeRelayPayload(d.payload);
        if (!sanitized) return;
        if (!isProtoRoot && delegate) {
          postToDelegate({ type: 'LINGO_PROTO_RELAY', slug: slug, v: PROTOCOL, payload: sanitized });
          return;
        }
        if (isProtoRoot && isEmbed && window.parent !== window && parentTarget) {
          window.parent.postMessage(sanitized, parentTarget);
        }
      }
    });
    try { Object.defineProperty(window, '__LINGO_OVERLAY_LISTENING__', { value: true, writable: false, configurable: false }); } catch (e) {}
    broadcastParentReadyToChildren();
  }

  sendHelloToParent = function() {
    if (!window.parent || window.parent === window || typeof window.parent.postMessage !== 'function') return;
    if (!myNonce) myNonce = makeNonce();
    try {
      window.parent.postMessage({ type: 'LINGO_PROTO_HELLO', slug: slug, v: PROTOCOL, nonce: myNonce }, '*');
    } catch (e) {}
  };

  installLinkInterceptor();

  // Lightweight Cmd/Ctrl+J relay for nested child frames
  if (typeof window.addEventListener === 'function') {
    window.addEventListener('keydown', function(ev) {
      if (isProtoRoot || !delegate) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key && ev.key.toLowerCase() === 'j') {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        postToDelegate({
          type: 'LINGO_PROTO_RELAY',
          slug: slug,
          v: PROTOCOL,
          payload: { type: 'LINGO_OPEN_REVIEW' }
        });
      }
    });
  }

  // Same-origin nested child frame: bail out before mounting any duplicate UI/observers
  if (sameOriginChild) return;

  // Opaque-origin nested frame: optimistically mount as root, but probe parent via postMessage
  // (also wakes immediately if parent finishes booting later and broadcasts LINGO_PROTO_PARENT_READY)
  if (!isTopFrame && isProtoRoot && opaqueOrigin && window.parent && typeof window.parent.postMessage === 'function') {
    sendHelloToParent();
    if (!isProtoRoot) return;
    [80, 200, 500, 1200].forEach(function(delay) {
      helloTimers.push(setTimeout(function() {
        if (!isProtoRoot) return;
        sendHelloToParent();
      }, delay));
    });
    helloTimers.push(setTimeout(function() {
      helloSettled = true;
    }, 1500));
  }

  if (!opaqueOrigin && !visitorToken && typeof document.addEventListener === 'function') {
    var prefetched = Object.create(null), prefetchCount = 0, hoverTimer;
    function prefetchAnchor(ev) {
      var el = ev.target && ev.target.nodeType === 1 ? ev.target : (ev.target && ev.target.parentElement);
      return !ovState.pinMode && el && el.closest('a[href]');
    }
    function prefetchDocument(ev) {
      var connection = window.navigator && window.navigator.connection;
      if (prefetchCount >= 12 || (connection && (connection.saveData || /2g/i.test(connection.effectiveType || '')))) return;
      var anchor = prefetchAnchor(ev);
      if (!anchor || anchor.hasAttribute('download') || (anchor.getAttribute('target') || '').toLowerCase() === '_blank') return;
      var href = (anchor.getAttribute('href') || '').trim();
      if (!href || /^(?:#|mailto:|tel:|javascript:)/i.test(href)) return;
      var url;
      try { url = new URL(href, document.baseURI || window.location.href); } catch (error) { return; }
      if (url.origin !== window.location.origin || url.pathname === window.location.pathname || url.pathname.indexOf(projectPrefix) !== 0 || !/(?:\\.html?|\\/)$/i.test(url.pathname)) return;
      url.hash = '';
      if (prefetched[url.href]) return;
      prefetched[url.href] = true;
      prefetchCount++;
      var link = document.createElement('link');
      if (link.relList && typeof link.relList.supports === 'function' && link.relList.supports('prefetch') && document.head) {
        link.rel = 'prefetch'; link.as = 'document'; link.href = url.href;
        document.head.appendChild(link);
      } else if (nativeFetch) {
        nativeFetch(url.href, { credentials: 'same-origin', priority: 'low', headers: { 'X-Lingo-Prefetch': '1' } }).catch(function(){});
      }
    }
    var passiveCapture = { capture: true, passive: true };
    document.addEventListener('pointerover', function(ev) { clearTimeout(hoverTimer); if (!prefetchAnchor(ev)) return; hoverTimer = setTimeout(function() { prefetchDocument(ev); }, 40); }, passiveCapture);
    document.addEventListener('pointerout', function() { clearTimeout(hoverTimer); }, passiveCapture);
    document.addEventListener('focusin', prefetchDocument, passiveCapture);
    document.addEventListener('touchstart', prefetchDocument, passiveCapture);
  }
  var showPins = !isTopFrame || (!isClean && shareToolbar);

  // Heartbeat duration reporter for real external visits
  var heartbeatTimer = null;
  if (visitId && !isEmbed && isProtoRoot) {
    var activeSince = 0, visibleMillis = 0;
    var heartbeatUrl = '/p/' + encodeURIComponent(slug) + '/heartbeat';
    function report(final) {
      if (!isProtoRoot || isEmbed) return;
      var body = JSON.stringify({visitId: visitId, durationSec: Math.round((visibleMillis + (activeSince ? Date.now() - activeSince : 0)) / 1000)});
      if (final && !visitorToken && !opaqueOrigin && window.navigator && window.navigator.sendBeacon) {
        try { if (window.navigator.sendBeacon(heartbeatUrl, new Blob([body], {type:'application/json'}))) return; } catch (error) {}
      }
      visitorFetch(heartbeatUrl, {
        method: 'POST',
        keepalive: Boolean(final),
        headers: { 'Content-Type': 'application/json' },
        body: body
      }).catch(function(){});
    }
    function syncHeartbeat() {
      if (document.visibilityState === 'visible' && !heartbeatTimer) {
        activeSince = Date.now(); heartbeatTimer = setInterval(function(){ report(false); }, 30000);
      } else if (document.visibilityState !== 'visible' && heartbeatTimer) {
        visibleMillis += Date.now() - activeSince; activeSince = 0;
        clearInterval(heartbeatTimer); heartbeatTimer = null;
      }
    }
    addRootListener(document, 'visibilitychange', syncHeartbeat);
    addRootListener(window, 'pagehide', function(){ report(true); });
    syncHeartbeat();
  }

  // Notify parent workspace once route helpers initialize (see notifyParentRoute below)
  var lastNotifiedRouteKey = '';

  var host = document.createElement('lingo-guard-root');
  host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483646;display:block;';
  shadow = host.attachShadow({ mode: 'closed' });

  var reqManifest = null;
  var reqSwitch = null;
  var reqMenu = null;
  var reqMoreButton = null;
  var reqCurrent = null;
  var pinMode = false;
  var mobileFrame = false;
  var pins = [];

  var dateStr = new Date().toISOString().slice(0, 10);
  var wmSvg = encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="310" height="190">' +
    '<text x="20" y="95" fill="rgba(15,23,42,0.055)" font-family="-apple-system,sans-serif" font-size="13" font-weight="600" transform="rotate(-22 140 95)">' +
    watermarkText.replace(/[<>&"']/g, '') + ' · ' + dateStr +
    '</text></svg>'
  );

  var closeSvg = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12"/><path d="M18 6 6 18"/></svg>';

  var style = document.createElement('style');
  style.textContent = [
    '.wm { position:fixed; inset:0; pointer-events:none; background-image:url("data:image/svg+xml;utf8,' + wmSvg + '"); background-repeat:repeat; z-index:1; }',
    '.pin-layer { position:fixed; inset:0; pointer-events:none; z-index:2; }',
    '.pin-layer.active { pointer-events:none; background:rgba(16,185,129,0.02); }',
    '.pin-hover-box { position:fixed; display:none; pointer-events:none; z-index:2; border:1.5px solid #10B981; background:rgba(16,185,129,0.08); border-radius:8px; box-shadow:0 0 0 3px rgba(16,185,129,0.12); transition:left .08s ease-out, top .08s ease-out, width .08s ease-out, height .08s ease-out; }',
    '.pin-hover-tag { position:absolute; left:0; top:-24px; max-width:min(220px, calc(100vw - 24px)); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; padding:2px 8px; border-radius:99px; background:#0F172A; color:#FFFFFF; font:600 10.5px/18px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; box-shadow:0 6px 14px rgba(15,23,42,0.18); }',
    '.pin-dot { position:fixed; transform:translate(-50%,-50%); width:26px; height:26px; border-radius:99px; background:#10B981; color:#FFF; font:700 12px/26px -apple-system,sans-serif; text-align:center; box-shadow:0 6px 16px rgba(16,185,129,0.38); border:2px solid #FFF; pointer-events:auto; cursor:pointer; z-index:3; user-select:none; -webkit-tap-highlight-color:transparent; transition:opacity .16s ease, transform .18s cubic-bezier(0.22,1,0.36,1); }',
    '.pin-dot::after { content:""; position:absolute; inset:-8px; border-radius:99px; }',
    '.pin-dot.hidden-pin { opacity:0; pointer-events:none; visibility:hidden; }',
    '.pin-dot:hover, .pin-dot.focused, .pin-dot.tip-open { z-index:4; }',
    '.pin-dot.tip-open { box-shadow:0 0 0 6px rgba(16,185,129,0.22), 0 8px 20px rgba(16,185,129,0.42); }',
    '.pin-dot.focused { transform:translate(-50%,-50%) scale(1.18); box-shadow:0 0 0 8px rgba(16,185,129,0.28), 0 8px 20px rgba(16,185,129,0.45); }',
    '.pin-tip { display:none; position:absolute; left:32px; top:-4px; z-index:2; width:232px; max-width:calc(100vw - 64px); background:rgba(255,255,255,0.88); backdrop-filter:blur(22px); -webkit-backdrop-filter:blur(22px); color:#0F172A; padding:10px 12px; border-radius:14px; box-shadow:0 16px 36px rgba(15,23,42,0.15); border:1px solid rgba(255,255,255,0.85); font:400 12px/1.48 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; text-align:left; word-break:break-word; }',
    '.pin-dot.tip-left .pin-tip { left:auto; right:32px; }',
    '.pin-dot.tip-up .pin-tip { top:auto; bottom:-4px; }',
    '.pin-tip-anchor { margin-top:4px; font-size:10.5px; color:#059669; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.pin-dot:hover .pin-tip, .pin-dot.focused .pin-tip, .pin-dot.tip-open .pin-tip { display:block; }',
    '.pin-card-sheet { display:none; position:fixed; left:calc(12px + env(safe-area-inset-left)); right:calc(12px + env(safe-area-inset-right)); top:auto; bottom:calc(78px + env(safe-area-inset-bottom) + var(--lg-kb-offset, 0px)); z-index:6; pointer-events:auto; flex-direction:column; max-height:min(42vh, 300px); max-height:min(42dvh, 300px); background:rgba(255,255,255,0.86); backdrop-filter:blur(28px) saturate(190%); -webkit-backdrop-filter:blur(28px) saturate(190%); color:#0F172A; border-radius:18px; border:1px solid rgba(255,255,255,0.88); box-shadow:0 20px 48px -12px rgba(15,23,42,0.18), inset 0 1px 0 rgba(255,255,255,0.86); font-family:-apple-system,BlinkMacSystemFont,"Inter","PingFang SC",sans-serif; overflow:hidden; animation:lgOvFadeUp .2s cubic-bezier(0.22,1,0.36,1); }',
    '.pin-card-sheet.dock-hidden { bottom:calc(16px + env(safe-area-inset-bottom) + var(--lg-kb-offset, 0px)); }',
    '.pin-sheet-head { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:11px 12px 9px 14px; border-bottom:1px solid rgba(15,23,42,0.06); flex-shrink:0; }',
    '.pin-sheet-title { display:flex; align-items:center; gap:8px; min-width:0; }',
    '.pin-sheet-idx { display:inline-flex; align-items:center; justify-content:center; min-width:22px; height:22px; padding:0 6px; border-radius:99px; background:#10B981; color:#FFF; font-size:11px; font-weight:700; flex-shrink:0; }',
    '.pin-sheet-author { font-size:13px; color:#0F172A; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.pin-sheet-body { flex:1; overflow-y:auto; padding:10px 14px 13px; scrollbar-width:none; -ms-overflow-style:none; }',
    '.pin-sheet-content { font-size:13px; line-height:1.58; color:#334155; word-break:break-word; white-space:pre-wrap; }',
    '.composer-anchor { font-size:11px; color:#059669; font-weight:600; margin-bottom:7px; padding:3px 9px; border-radius:99px; background:rgba(16,185,129,0.1); display:inline-block; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.dock { position:fixed; top:calc(16px + env(safe-area-inset-top)); right:calc(20px + env(safe-area-inset-right)); box-sizing:border-box; pointer-events:auto; z-index:6; display:inline-flex; align-items:center; gap:4px; padding:4px 6px 4px 12px; border-radius:999px; background:rgba(255,255,255,0.58); backdrop-filter:blur(26px) saturate(190%); -webkit-backdrop-filter:blur(26px) saturate(190%); border:1px solid rgba(255,255,255,0.78); box-shadow:0 10px 30px -8px rgba(15,23,42,0.09), inset 0 1px 0 rgba(255,255,255,0.78); font-family:-apple-system,BlinkMacSystemFont,"Inter","PingFang SC",sans-serif; font-size:12px; color:#0F172A; max-width:calc(100vw - 32px - env(safe-area-inset-left) - env(safe-area-inset-right)); overflow-x:auto; overflow-y:hidden; scrollbar-width:none; -ms-overflow-style:none; }',
    '.req-switch { position:fixed; top:calc(16px + env(safe-area-inset-top)); left:calc(20px + env(safe-area-inset-left)); z-index:6; display:none; align-items:center; gap:5px; max-width:calc(100vw - 40px); padding:5px 7px 5px 11px; border:1px solid rgba(255,255,255,.82); border-radius:999px; background:rgba(255,255,255,.62); backdrop-filter:blur(26px) saturate(190%); -webkit-backdrop-filter:blur(26px) saturate(190%); box-shadow:0 10px 30px -8px rgba(15,23,42,.1); font:600 12px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; pointer-events:auto; }',
    '.req-switch.visible { display:flex; }',
    '.req-label { color:#64748B; padding-right:3px; white-space:nowrap; }',
    '.req-chip { height:27px; max-width:150px; padding:0 10px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; border:0; border-radius:999px; background:transparent; color:#334155; font:600 11px -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; cursor:pointer; }',
    '.req-chip.current { background:#0F172A; color:#FFF; }',
    '.req-menu { position:fixed; min-width:180px; max-width:calc(100vw - 16px); padding:6px; border-radius:14px; background:rgba(255,255,255,.9); box-shadow:0 16px 36px rgba(15,23,42,.16); border:1px solid rgba(255,255,255,.9); pointer-events:auto; }',
    '.req-menu .req-chip { display:block; width:100%; max-width:none; text-align:left; }',
    '@media (max-width:640px) { .req-switch { top:calc(56px + env(safe-area-inset-top)); left:10px; right:10px; max-width:none; overflow-x:auto; justify-content:flex-start; scrollbar-width:none; } .req-switch::-webkit-scrollbar { display:none; } }',
    '.dock::-webkit-scrollbar, .prd-list::-webkit-scrollbar, .ai-scroll::-webkit-scrollbar, .pin-sheet-body::-webkit-scrollbar { display:none; }',
    '.badge { display:inline-flex; align-items:center; gap:6px; font-weight:700; color:#0F172A; padding-right:8px; margin-right:2px; border-right:1px solid rgba(15,23,42,0.08); text-decoration:none; white-space:nowrap; }',
    '.badge-ver { font-size:10.5px; font-weight:700; padding:1px 7px; border-radius:99px; background:rgba(16,185,129,0.12); color:#059669; }',
    '.btn { height:29px; padding:0 11px; border-radius:99px; border:none; background:transparent; color:#334155; font-size:12px; font-weight:600; cursor:pointer; white-space:nowrap; transition:all .2s cubic-bezier(0.22,1,0.36,1); }',
    '.btn:hover { background:rgba(255,255,255,0.62); color:#0F172A; }',
    '.btn.on { background:#0F172A; color:#FFF; }',
    '.composer { position:fixed; z-index:6; pointer-events:auto; width:268px; box-sizing:border-box; background:rgba(255,255,255,0.62); backdrop-filter:blur(28px) saturate(190%); -webkit-backdrop-filter:blur(28px) saturate(190%); border:1px solid rgba(255,255,255,0.8); border-radius:18px; padding:13px; box-shadow:0 22px 50px -12px rgba(15,23,42,0.16), inset 0 1px 0 rgba(255,255,255,0.8); font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }',
    '.composer input, .composer textarea { width:100%; box-sizing:border-box; border:1px solid rgba(15,23,42,0.11); background:rgba(255,255,255,0.72); border-radius:10px; padding:8px 10px; font-size:12px; margin-bottom:8px; font-family:inherit; outline:none; }',
    '.composer input:focus, .composer textarea:focus { background:rgba(255,255,255,0.95); border-color:#10B981; }',
    '.composer-actions { display:flex; justify-content:flex-end; gap:6px; }',
    '.prd-drawer { position:fixed; top:calc(62px + env(safe-area-inset-top)); right:calc(20px + env(safe-area-inset-right)); width:min(360px, calc(100vw - 32px)); max-height:calc(100vh - 156px); max-height:calc(100dvh - 156px - env(safe-area-inset-top) - env(safe-area-inset-bottom)); border-radius:22px; background:rgba(255,255,255,0.56); backdrop-filter:blur(30px) saturate(190%); -webkit-backdrop-filter:blur(30px) saturate(190%); border:1px solid rgba(255,255,255,0.78); box-shadow:0 24px 60px -16px rgba(15,23,42,0.15), inset 0 1px 0 rgba(255,255,255,0.78); opacity:0; transform:translateY(-8px) scale(0.985); pointer-events:none; transition:all .26s cubic-bezier(0.22,1,0.36,1); display:flex; flex-direction:column; overflow:hidden; font-family:-apple-system,BlinkMacSystemFont,"Inter","PingFang SC",sans-serif; z-index:6; }',
    '.prd-drawer.open { opacity:1; transform:translateY(0) scale(1); pointer-events:auto; }',
    '.prd-head { display:flex; align-items:center; justify-content:space-between; padding:14px 16px 12px; border-bottom:1px solid rgba(15,23,42,0.06); flex-shrink:0; }',
    '.prd-head strong { font-size:13px; color:#0F172A; }',
    '.prd-close, .ai-close, .ai-bar-close, .pin-sheet-close { width:28px; height:28px; border-radius:99px; border:none; background:rgba(15,23,42,0.06); color:#334155; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; flex-shrink:0; transition:all .18s; }',
    '.prd-close:hover, .ai-close:hover, .ai-bar-close:hover, .pin-sheet-close:hover { background:rgba(15,23,42,0.12); color:#0F172A; }',
    '.prd-list { flex:1; overflow-y:auto; padding:12px 14px 16px; scrollbar-width:none; -ms-overflow-style:none; }',
    '.prd-item { padding:12px 13px; border:1px solid rgba(255,255,255,0.7); background:rgba(255,255,255,0.55); border-radius:14px; margin-bottom:9px; }',
    '.prd-item-top { display:flex; align-items:center; gap:8px; margin-bottom:5px; }',
    '.prd-code { font-size:10.5px; font-weight:700; color:#059669; background:rgba(16,185,129,0.12); padding:1px 7px; border-radius:99px; }',
    '.prd-title { font-size:12.5px; font-weight:700; color:#0F172A; }',
    '.prd-desc { font-size:11.5px; color:#334155; line-height:1.6; }',
    '.prd-page { margin-top:6px; font-size:11px; color:#059669; cursor:pointer; font-weight:600; display:inline-block; }',
    '.prd-page:hover { text-decoration:underline; }',
    '.prd-empty { font-size:12px; color:#64748B; padding:24px 8px; text-align:center; }',
    '@keyframes lgOvFadeUp { from { opacity:0; transform:translateY(8px) scale(0.985); } to { opacity:1; transform:translateY(0) scale(1); } }',
    /* Unified Bottom Floating Spotlight Bar — translucent frosted glass, hidden scrollbar */
    '.ai-backdrop { position:fixed; inset:0; z-index:5; display:none; background:transparent; pointer-events:auto; }',
    '.ai-backdrop.open { display:block; }',
    '.ai-think {font-size:12px;color:#526478;border-left:2px solid #a7d4c5;padding-left:9px;margin-bottom:6px}.ai-think summary {cursor:pointer;list-style:none}.ai-think summary::-webkit-details-marker {display:none}.ai-think summary::before {content:"";display:inline-block;width:5px;height:5px;margin:0 8px 1px 2px;border:solid currentColor;border-width:1.5px 1.5px 0 0;transform:rotate(45deg);transition:transform .18s}.ai-think[open] summary::before {transform:rotate(135deg)}.ai-think.active summary::before {color:#059669;animation:aiBreath 1.3s infinite alternate}@keyframes aiBreath{to{opacity:.25}}',
    '.ai-md {white-space:normal;overflow-wrap:anywhere}.ai-md pre,.ai-md table {display:block;overflow:auto}.ai-md pre {white-space:pre}.ai-md td,.ai-md th {padding:3px 7px;border:1px solid #dae4e1}.ai-md p {margin:.4em 0}.ai-msg .ai-md a {color:#047857}',
    '.ai-code-copy {padding:2px 10px;border-radius:999px;border:1px solid #dae4e1;background:rgba(255,255,255,.7);color:#334155;font:inherit;font-size:11px;cursor:pointer}.ai-code-copy:hover {color:#047857;border-color:#a7d4c5}',
    '.ai-spotlight-dock { position:fixed; bottom:calc(20px + env(safe-area-inset-bottom) + var(--lg-kb-offset, 0px)); left:0; right:0; margin:0 auto; width:min(620px, calc(100vw - 32px)); z-index:6; pointer-events:none; font-family:-apple-system,BlinkMacSystemFont,"Inter","SF Pro Text","PingFang SC","Hiragino Sans GB",sans-serif; transition:opacity .22s ease, transform .24s cubic-bezier(0.22,1,0.36,1); }',
    '.ai-spotlight-dock.hidden { opacity:0; visibility:hidden; pointer-events:none; transform:translateY(14px); }',
    '.ai-spotlight-dock.hidden, .ai-spotlight-dock.hidden * { pointer-events:none !important; }',
    '.dock.dock-badge-only { left:auto; padding:0; overflow:visible; transition:transform .18s; }',
    '.dock-badge-only:hover { transform:translateY(-2px); }',
    '.dock-badge-only .badge { padding:7px 11px; margin:0; border:0; border-radius:inherit; }',
    '.ai-reopen-pill { position:fixed; left:50%; transform:translateX(-50%); bottom:calc(12px + env(safe-area-inset-bottom)); z-index:6; pointer-events:auto; color:#334155; background:rgba(255,255,255,.94); border:1px solid #dbe4df; border-radius:999px; box-shadow:0 3px 12px #0f172a12; padding:7px 16px; cursor:pointer; font:600 12px system-ui,sans-serif; white-space:nowrap; touch-action:manipulation; }',
    '.ai-reopen-pill.hidden { display:none; }',
    '.ai-spotlight-dock svg { pointer-events:none; }',
    '.ai-drawer { display:none; margin-bottom:10px; border-radius:22px; background:rgba(255,255,255,0.88); backdrop-filter:blur(28px) saturate(180%); -webkit-backdrop-filter:blur(28px) saturate(180%); border:1px solid rgba(255,255,255,0.74); box-shadow:0 22px 54px -14px rgba(15,23,42,0.14), inset 0 1px 0 rgba(255,255,255,0.78); max-height:min(46vh, 380px); max-height:min(46dvh, 380px); overflow:hidden; flex-direction:column; animation:lgOvFadeUp .24s cubic-bezier(0.22,1,0.36,1); }',
    '.ai-drawer.open { display:flex; }',
    '.ai-drawer.open, .ai-form { pointer-events:auto; isolation:isolate; position:relative; }',
    '.ai-send, .ai-bar-close, .ai-close, .ai-chip, .ai-cite { position:relative; z-index:2; flex-shrink:0; touch-action:manipulation; }',
    '.ai-head { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:13px 14px 10px 18px; border-bottom:1px solid rgba(15,23,42,0.06); flex-shrink:0; }',
    '.ai-scroll { flex:1; overflow-y:auto; overscroll-behavior:contain; padding:12px 18px 16px; display:flex; flex-direction:column; gap:10px; scrollbar-width:none; -ms-overflow-style:none; }',
    '.ai-head-left { display:flex; align-items:center; gap:7px; min-width:0; }',
    '.ai-head-left strong { font-size:12.5px; color:#059669; white-space:nowrap; }',
    '.ai-scope { font-size:10.5px; font-weight:600; color:#475569; background:rgba(255,255,255,0.58); border:1px solid rgba(255,255,255,0.72); border-radius:99px; padding:2px 8px; max-width:210px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
    '.ai-spark { color:#059669; flex-shrink:0; display:inline-flex; }',
    '.ai-log { display:flex; flex-direction:column; gap:8px; }',
    '.ai-msg { font-size:13px; line-height:1.62; white-space:pre-wrap; word-break:break-word; }',
    '.ai-msg.user { align-self:flex-end; max-width:86%; padding:7px 12px; border-radius:14px; border-bottom-right-radius:4px; background:rgba(15,23,42,0.88); color:#FFFFFF; font-size:12.5px; }',
    '.ai-msg.bot { align-self:flex-start; color:#0F172A; }',
    '.ai-msg.thinking { color:#64748B; font-size:12.5px; }',
    '.ai-findings { background:rgba(255,255,255,0.52); border:1px solid rgba(255,255,255,0.72); border-radius:12px; padding:9px 12px; font-size:12px; color:#334155; line-height:1.55; }',
    '.ai-findings b { display:block; font-size:11px; color:#059669; margin-bottom:4px; }',
    '.ai-findings div { margin:2px 0; }',
    '.ai-cites { display:flex; flex-wrap:wrap; gap:6px; margin-top:2px; }',
    '.ai-cite { height:25px; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; padding:0 11px; border-radius:99px; border:1px solid rgba(255,255,255,0.78); background:rgba(255,255,255,0.56); color:#334155; font-size:11px; font-weight:550; cursor:pointer; transition:all .18s; }',
    '.ai-cite:hover { background:rgba(255,255,255,0.9); border-color:rgba(16,185,129,0.4); color:#059669; }',
    '.ai-cite-static { display:inline-flex; align-items:center; cursor:default; }',
    '.ai-cite-static:hover { background:rgba(255,255,255,0.56); border-color:rgba(255,255,255,0.78); color:#334155; }',
    '.ai-chips { display:flex; flex-wrap:wrap; gap:6px; }',
    '.ai-chip { height:auto; min-height:32px; padding:6px 12px; text-align:left; line-height:1.4; border-radius:16px; border:1px solid rgba(255,255,255,0.76); background:rgba(255,255,255,0.54); color:#1E293B; font-size:12px; font-weight:500; cursor:pointer; transition:all .18s; }',
    '.ai-chip:hover { background:rgba(255,255,255,0.92); border-color:rgba(15,23,42,0.16); color:#0F172A; }',
    '.ai-form { display:flex; align-items:center; gap:8px; height:48px; padding:0 7px 0 16px; border-radius:999px; background:rgba(255,255,255,0.86); backdrop-filter:blur(28px) saturate(180%); -webkit-backdrop-filter:blur(28px) saturate(180%); border:1px solid rgba(255,255,255,0.78); box-shadow:0 18px 44px -10px rgba(15,23,42,0.11), inset 0 1px 0 rgba(255,255,255,0.82); box-sizing:border-box; }',
    '.ai-input { flex:1; min-width:0; border:none; background:transparent; font-size:13px; color:#0F172A; outline:none; font-family:inherit; }',
    '.ai-input::placeholder { color:#64748B; }',
    '.ai-kbd { font-size:11px; font-weight:600; color:#64748B; padding:2px 7px; border-radius:6px; background:rgba(15,23,42,0.06); flex-shrink:0; }',
    '.ai-send { height:34px; padding:0 16px; border:none; border-radius:999px; background:#0F172A; color:#FFFFFF; font-size:12.5px; font-weight:600; cursor:pointer; white-space:nowrap; transition:background .18s; }',
    '.ai-send:hover { background:#1E293B; }',
    '.ai-send:disabled { opacity:0.5; cursor:default; }',
    '.ov-toast { position:fixed; top:calc(58px + env(safe-area-inset-top)); left:50%; transform:translateX(-50%); z-index:6; pointer-events:auto; max-width:calc(100vw - 24px); box-sizing:border-box; text-align:center; background:rgba(15,23,42,0.88); backdrop-filter:blur(16px); -webkit-backdrop-filter:blur(16px); color:#FFFFFF; padding:9px 18px; border-radius:22px; font-size:12.5px; line-height:1.45; font-weight:600; box-shadow:0 12px 30px rgba(15,23,42,0.2); font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif; }',
    '.pin-card-sheet, .composer, .ov-toast { z-index:7; }',
    '@media (hover: none) { .ai-kbd { display:none; } }',
    '@media (max-width: 639px) { #vpBtn { display:none; } }',
    '@media (max-width: 640px) {',
    '  .dock { display:flex; top:calc(10px + env(safe-area-inset-top)); left:calc(10px + env(safe-area-inset-left)); right:calc(10px + env(safe-area-inset-right)); max-width:calc(100vw - 20px - env(safe-area-inset-left) - env(safe-area-inset-right)); justify-content:space-between; gap:2px; padding:4px 6px 4px 10px; }',
    '  .badge { gap:4px; padding-right:6px; margin-right:0; font-size:11.5px; flex-shrink:0; }',
    '  .badge-ver { padding:1px 5px; font-size:10px; }',
    '  .btn { height:auto; min-height:32px; padding:0 9px; font-size:11.5px; flex-shrink:0; }',
    '  .pin-dot .pin-tip { display:none !important; }',
    '  .pin-card-sheet.open { display:flex; }',
    '  .composer { left:calc(12px + env(safe-area-inset-left)) !important; right:calc(12px + env(safe-area-inset-right)) !important; top:calc(62px + env(safe-area-inset-top)) !important; width:auto; }',
    '  .composer input, .composer textarea { font-size:16px; }',
    '  .composer .btn { min-height:36px; padding:0 14px; font-size:13px; }',
    '  .prd-drawer { left:calc(10px + env(safe-area-inset-left)); right:calc(10px + env(safe-area-inset-right)); width:auto; top:calc(56px + env(safe-area-inset-top)); max-height:calc(100vh - 130px); max-height:calc(100dvh - 130px - env(safe-area-inset-top) - env(safe-area-inset-bottom)); }',
    '  .ai-spotlight-dock { bottom:calc(10px + env(safe-area-inset-bottom) + var(--lg-kb-offset, 0px)); width:calc(100vw - 20px - env(safe-area-inset-left) - env(safe-area-inset-right)); }',
    '  .ai-head { padding:12px 12px 10px 14px; }',
    '  .ai-scroll { padding:10px 14px 14px; }',
    '  .ai-scope { max-width:110px; }',
    '  .ai-form { padding:0 6px 0 12px; gap:6px; }',
    '  .ai-input { font-size:16px; }',
    '  .ai-kbd { display:none; }',
    '  .ai-send { padding:0 13px; }',
    '  .prd-close, .ai-close, .ai-bar-close, .pin-sheet-close { width:34px; height:34px; }',
    '  .ai-reopen-pill { min-height:36px; padding:8px 18px; }',
    '}',
    '@media (max-width: 640px) { .has-req-switch.ov-toast { top:calc(100px + env(safe-area-inset-top)); } .has-req-switch.composer { top:calc(106px + env(safe-area-inset-top)) !important; transform:none; } .has-req-switch.prd-drawer { top:calc(106px + env(safe-area-inset-top)); } }',
    '@media (min-width:641px) and (max-width:960px) { .req-switch.visible { max-width:calc(100vw - 420px); overflow-x:auto; scrollbar-width:none; } .req-switch.visible::-webkit-scrollbar { display:none; } }',
    '@media (max-width: 420px) { .ai-head { gap:5px;padding-inline:10px; } .ai-head-left { gap:4px; } .ai-head-left strong { min-width:0;overflow:hidden;text-overflow:ellipsis; } .ai-head .ai-scope { min-width:0;max-width:72px; } .ai-head button { flex-shrink:0; } .ai-head .ai-chip { padding-inline:8px; } }',
    '@media (max-width: 360px) { .badge-ver { display:none; } .btn { padding:0 7px; font-size:11px; } }'
  ].join('\\n');
  shadow.appendChild(style);

  if (isProtoRoot && watermarkOn) {
    var wmDiv = document.createElement('div');
    wmDiv.className = 'wm';
    shadow.appendChild(wmDiv);
  }

  var pinLayer = document.createElement('div');
  pinLayer.className = 'pin-layer';
  shadow.appendChild(pinLayer);

  var hoverBox = document.createElement('div');
  hoverBox.className = 'pin-hover-box';
  var hoverTag = document.createElement('div');
  hoverTag.className = 'pin-hover-tag';
  hoverBox.appendChild(hoverTag);
  shadow.appendChild(hoverBox);

  var pinSheet = document.createElement('div');
  pinSheet.className = 'pin-card-sheet';
  var pinSheetHead = document.createElement('div');
  pinSheetHead.className = 'pin-sheet-head';
  var pinSheetTitle = document.createElement('div');
  pinSheetTitle.className = 'pin-sheet-title';
  var pinSheetIdx = document.createElement('span');
  pinSheetIdx.className = 'pin-sheet-idx';
  var pinSheetAuthor = document.createElement('strong');
  pinSheetAuthor.className = 'pin-sheet-author';
  pinSheetTitle.appendChild(pinSheetIdx);
  pinSheetTitle.appendChild(pinSheetAuthor);
  var pinSheetClose = document.createElement('button');
  pinSheetClose.type = 'button';
  pinSheetClose.className = 'pin-sheet-close';
  pinSheetClose.setAttribute('aria-label', '关闭');
  pinSheetClose.innerHTML = closeSvg;
  pinSheetHead.appendChild(pinSheetTitle);
  pinSheetHead.appendChild(pinSheetClose);
  var pinSheetBody = document.createElement('div');
  pinSheetBody.className = 'pin-sheet-body';
  var pinSheetContent = document.createElement('div');
  pinSheetContent.className = 'pin-sheet-content';
  var pinSheetAnchor = document.createElement('div');
  pinSheetAnchor.className = 'pin-tip-anchor';
  pinSheetBody.appendChild(pinSheetContent);
  pinSheetBody.appendChild(pinSheetAnchor);
  pinSheet.appendChild(pinSheetHead);
  pinSheet.appendChild(pinSheetBody);
  shadow.appendChild(pinSheet);

  var pinEntries = [];
  var pendingFocusPinId = params.get('locatePin') || '';
  var pendingFocusDeadline = pendingFocusPinId ? Date.now() + 8000 : 0;
  var rafScheduled = false;
  var domVersion = 1;
  var animTrackingUntil = 0;
  var animLoopRunning = false;
  var observedAnchors = typeof Set === 'function' ? new Set() : null;
  var anchorResizeObs = null;

  var GENERIC_ROOT_IDS = {
    root: 1, app: 1, __next: 1, __nuxt: 1, main: 1, page: 1, wrapper: 1, container: 1, content: 1
  };
  var STABLE_ATTRS = [
    'data-testid', 'data-test-id', 'data-cy', 'data-qa',
    'data-row-id', 'data-item-id', 'data-record-id', 'data-order-id',
    'data-id', 'data-key', 'data-node-id', 'name', 'aria-label'
  ];
  var ANCESTOR_IDENTITY_ATTRS = [
    'data-row-id', 'data-item-id', 'data-record-id', 'data-order-id',
    'data-id', 'data-key', 'data-testid', 'data-test-id', 'data-cy', 'data-qa', 'data-node-id'
  ];

  function finiteOr(val, fallback) {
    if (val === null || val === undefined || val === '') return fallback;
    var n = Number(val);
    return Number.isFinite(n) ? n : fallback;
  }

  function cssEscapeIdent(str) {
    var value = String(str);
    if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(value);
    var len = value.length;
    var out = '';
    var firstCodeUnit = len > 0 ? value.charCodeAt(0) : -1;
    for (var i = 0; i < len; i++) {
      var codeUnit = value.charCodeAt(i);
      if (codeUnit === 0x0000) {
        out += '\\uFFFD';
        continue;
      }
      if (
        (codeUnit >= 0x0001 && codeUnit <= 0x001f) ||
        codeUnit === 0x007f ||
        (i === 0 && codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
        (i === 1 && codeUnit >= 0x0030 && codeUnit <= 0x0039 && firstCodeUnit === 0x002d)
      ) {
        out += '\\\\' + codeUnit.toString(16) + ' ';
        continue;
      }
      if (i === 0 && len === 1 && codeUnit === 0x002d) {
        out += '\\\\' + value.charAt(i);
        continue;
      }
      if (
        codeUnit >= 0x0080 ||
        codeUnit === 0x002d ||
        codeUnit === 0x005f ||
        (codeUnit >= 0x0030 && codeUnit <= 0x0039) ||
        (codeUnit >= 0x0041 && codeUnit <= 0x005a) ||
        (codeUnit >= 0x0061 && codeUnit <= 0x007a)
      ) {
        out += value.charAt(i);
        continue;
      }
      out += '\\\\' + value.charAt(i);
    }
    return out;
  }

  function escapeAttrValue(val) {
    return String(val).replace(/["\\\\]/g, '\\\\$&');
  }

  function fnv1aHex(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function getRouteKey() {
    var rawPath = window.location.pathname || '';
    var rel = rawPath.indexOf(mountPrefix) === 0 ? rawPath.slice(mountPrefix.length) : pagePath;
    try { rel = decodeURIComponent(rel); } catch (e) {}
    if (!rel) rel = pagePath;
    var sp = new URLSearchParams(window.location.search);
    sp.delete('embed');
    sp.delete('v');
    sp.delete('vid');
    sp.delete('clean');
    sp.delete('locatePin');
    var entries = [];
    sp.forEach(function(v, k) { entries.push([k, v]); });
    entries.sort(function(a, b) {
      return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
    });
    var normSp = new URLSearchParams();
    for (var i = 0; i < entries.length; i++) normSp.append(entries[i][0], entries[i][1]);
    var q = normSp.toString();
    var h = window.location.hash || '';
    var full = rel + (q ? '?' + q : '') + h;
    if (full.length <= 960) return full;
    var shortRel = rel.length > 480 ? rel.slice(0, 480) : rel;
    return shortRel + '?__lh=' + fnv1aHex(rel + '?' + q + h);
  }

  function notifyParentRoute(force) {
    if (!isProtoRoot || !isEmbed || window.parent === window || !parentTarget) return;
    var rk = getRouteKey();
    if (!force && rk === lastNotifiedRouteKey) return;
    lastNotifiedRouteKey = rk;
    window.parent.postMessage(
      { type: 'LINGO_PAGE_LOADED', pagePath: pagePath, routeKey: rk, title: document.title },
      parentTarget
    );
  }
  notifyParentRoute(true);

  function normalizeLabel(text) {
    return String(text || '').replace(/\\s+/g, ' ').trim();
  }

  function stripNumericTokens(text) {
    return normalizeLabel(text).toLowerCase().replace(/[0-9]+/g, '#');
  }

  function getElementFingerprint(el) {
    if (!el || el === document.body || el === document.documentElement) return '';
    var aria = normalizeLabel(el.getAttribute && el.getAttribute('aria-label'));
    if (aria) return aria.slice(0, 64);
    var ph = normalizeLabel(el.getAttribute && el.getAttribute('placeholder'));
    if (ph) return ph.slice(0, 64);
    var title = normalizeLabel(el.getAttribute && el.getAttribute('title'));
    if (title) return title.slice(0, 64);
    var alt = normalizeLabel(el.getAttribute && el.getAttribute('alt'));
    if (alt) return alt.slice(0, 64);
    if (el.tagName === 'INPUT' && (el.type === 'submit' || el.type === 'button') && el.value) {
      return normalizeLabel(el.value).slice(0, 64);
    }
    var txt = normalizeLabel(el.innerText || el.textContent || '');
    if (txt.length > 0 && txt.length <= 90) return txt.slice(0, 64);
    if (txt.length > 90) {
      var heading = el.querySelector && el.querySelector('h1,h2,h3,h4,strong,th,label');
      if (heading) {
        var hTxt = normalizeLabel(heading.textContent || '');
        if (hTxt) return hTxt.slice(0, 64);
      }
    }
    return '';
  }

  function pickSemanticTarget(rawEl) {
    if (!rawEl || rawEl === host || rawEl === document.documentElement) return document.body;
    var el = rawEl;
    // Climb out of SVG internal nodes (<path>, <circle>, etc.)
    while (el && el !== document.body && el.namespaceURI === 'http://www.w3.org/2000/svg' && el.tagName.toLowerCase() !== 'svg') {
      el = el.parentElement;
    }
    if (!el || el === document.documentElement) return document.body;
    // Prefer nearest interactive / semantic functional control
    if (el.closest) {
      var interactive = el.closest('button,a,input,select,textarea,label,summary,[role="button"],[role="tab"],[role="menuitem"],[role="switch"],[role="checkbox"],[role="radio"]');
      if (interactive && interactive !== host) return interactive;
    }
    return el;
  }

  function isStableId(id) {
    if (!id || id.length > 80) return false;
    if (GENERIC_ROOT_IDS[id.toLowerCase()]) return false;
    if (/^(:r[0-9a-z]+:|radix-|mui-[0-9]{4,}|headlessui-)/i.test(id)) return false;
    return true;
  }

  function matchesUniquely(sel, el) {
    if (!sel || sel.length > 980) return false;
    try {
      var list = document.querySelectorAll(sel);
      return list.length === 1 && list[0] === el;
    } catch (e) {
      return false;
    }
  }

  function getUniqueStableToken(node, attrList) {
    if (!node || node.nodeType !== 1 || node === document.body || node === document.documentElement) return '';
    if (node.id && isStableId(node.id)) {
      var byId = '#' + cssEscapeIdent(node.id);
      if (matchesUniquely(byId, node)) return byId;
    }
    for (var i = 0; i < attrList.length; i++) {
      var attr = attrList[i];
      var val = node.getAttribute && node.getAttribute(attr);
      if (val && val.length <= 80) {
        var attrSel = node.tagName.toLowerCase() + '[' + attr + '="' + escapeAttrValue(val) + '"]';
        if (matchesUniquely(attrSel, node)) return attrSel;
      }
    }
    return '';
  }

  function buildStructuralSegment(cur) {
    var tag = cur.tagName.toLowerCase();
    var seg = tag;
    var clsList = [];
    if (cur.classList && cur.classList.length) {
      for (var c = 0; c < cur.classList.length && clsList.length < 2; c++) {
        var cls = cur.classList[c];
        if (!cls || /^(active|open|hover|focus|selected|disabled|show|hide|visible|hidden|is-|has-)/i.test(cls) || cls.length > 36) continue;
        clsList.push('.' + cssEscapeIdent(cls));
      }
    }
    if (clsList.length) seg += clsList.join('');
    var parent = cur.parentElement;
    if (parent) {
      var sameTag = 0;
      var indexOfTag = 0;
      for (var s = 0; s < parent.children.length; s++) {
        if (parent.children[s].tagName === cur.tagName) {
          sameTag++;
          if (parent.children[s] === cur) indexOfTag = sameTag;
        }
      }
      if (sameTag > 1) seg += ':nth-of-type(' + indexOfTag + ')';
    }
    return seg;
  }

  function buildStableSelector(el) {
    if (!el || el === document.body || el === document.documentElement) return 'body';

    // 1. Direct stable identity on the target control itself
    var direct = getUniqueStableToken(el, STABLE_ATTRS);
    if (direct) return direct;

    // 2. Scope inside the nearest business ancestor with a unique stable ID/data-* key
    //    (prevents list-row reordering from rebinding pins to a sibling row via :nth-of-type)
    var relParts = [];
    var anc = el.parentElement;
    var ancDepth = 0;
    relParts.unshift(buildStructuralSegment(el));
    while (anc && anc.nodeType === 1 && anc !== document.body && anc !== document.documentElement && ancDepth < 8) {
      var ancToken = getUniqueStableToken(anc, ANCESTOR_IDENTITY_ATTRS);
      if (ancToken) {
        var scoped = ancToken + ' > ' + relParts.join(' > ');
        if (matchesUniquely(scoped, el)) return scoped;
      }
      relParts.unshift(buildStructuralSegment(anc));
      anc = anc.parentElement;
      ancDepth++;
    }

    // 3. Structural path climbing towards body, validating exact uniqueness
    var parts = [];
    var cur = el;
    var depth = 0;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement && depth < 10) {
      if (cur === document.body) {
        parts.unshift('body');
        break;
      }
      if (cur.id) {
        var idSeg = '#' + cssEscapeIdent(cur.id);
        parts.unshift(idSeg);
        var joinedId = parts.join(' > ');
        if (matchesUniquely(joinedId, el)) return joinedId;
        break;
      }
      parts.unshift(buildStructuralSegment(cur));
      var candidate = parts.join(' > ');
      if (matchesUniquely(candidate, el)) return candidate;
      cur = cur.parentElement;
      depth++;
    }
    var finalSel = parts.join(' > ');
    return matchesUniquely(finalSel, el) ? finalSel : '';
  }

  function selectorHasStableIdentity(sel) {
    if (!sel) return false;
    for (var i = 0; i < STABLE_ATTRS.length; i++) {
      if (sel.indexOf('[' + STABLE_ATTRS[i] + '=') !== -1) return true;
    }
    // Check for a non-generic #id token in the selector
    var m = sel.match(/#([^\\s>+~.:\\[]+)/g);
    if (m) {
      for (var j = 0; j < m.length; j++) {
        var rawId = m[j].slice(1).replace(/\\\\/g, '');
        if (isStableId(rawId)) return true;
      }
    }
    return false;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    var rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    var styleObj = window.getComputedStyle(el);
    if (!styleObj || styleObj.display === 'none' || styleObj.visibility === 'hidden' || parseFloat(styleObj.opacity) <= 0.05) {
      return false;
    }
    var cur = el;
    while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
      if (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true') return false;
      cur = cur.parentElement;
    }
    return true;
  }

  function establishesFixedContainingBlock(st) {
    if (!st) return false;
    if (st.transform && st.transform !== 'none') return true;
    if (st.perspective && st.perspective !== 'none') return true;
    if (st.filter && st.filter !== 'none') return true;
    var bf = st.backdropFilter || st.webkitBackdropFilter;
    if (bf && bf !== 'none') return true;
    if (st.contain && /(paint|layout|strict|content)/.test(st.contain)) return true;
    if (st.willChange && /(transform|perspective|filter)/.test(st.willChange)) return true;
    return false;
  }

  function isPointClippedByAncestors(el, x, y) {
    if (!el || el === document.body || el === document.documentElement) return false;
    var elStyle = window.getComputedStyle(el);
    var seekingFixedCB = Boolean(elStyle && elStyle.position === 'fixed');
    var cur = el.parentElement;
    while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement) {
      var st = window.getComputedStyle(cur);
      if (st) {
        if (seekingFixedCB) {
          if (!establishesFixedContainingBlock(st)) {
            cur = cur.parentElement;
            continue;
          }
          // This ancestor is the fixed containing block; resume normal clipping checks from here up
          seekingFixedCB = false;
        }
        var ovX = st.overflowX || st.overflow;
        var ovY = st.overflowY || st.overflow;
        var clipsX = ovX === 'hidden' || ovX === 'auto' || ovX === 'scroll' || ovX === 'clip';
        var clipsY = ovY === 'hidden' || ovY === 'auto' || ovY === 'scroll' || ovY === 'clip';
        if (clipsX || clipsY) {
          var r = cur.getBoundingClientRect();
          if (clipsX && (x < r.left - 4 || x > r.right + 4)) return true;
          if (clipsY && (y < r.top - 4 || y > r.bottom + 4)) return true;
        }
        if (st.position === 'fixed') {
          seekingFixedCB = true;
        }
      }
      cur = cur.parentElement;
    }
    return false;
  }

  function textMatchesFingerprint(el, expectedText) {
    if (!expectedText) return true;
    var actual = getElementFingerprint(el);
    if (!actual) return true;
    var a = actual.toLowerCase();
    var b = expectedText.toLowerCase();
    if (a === b || a.indexOf(b) !== -1 || b.indexOf(a) !== -1) return true;
    // Allow dynamic counter drift (e.g. "待处理 (1)" -> "待处理 (2)") when base text matches
    var baseA = stripNumericTokens(actual);
    var baseB = stripNumericTokens(expectedText);
    if (baseA.replace(/[#\\s()（）\\[\\]]/g, '').length >= 2 && baseA === baseB) return true;
    return false;
  }

  function resolveAnchorElement(p, entry) {
    var curRoute = getRouteKey();
    var pinRoute = p.route_key || p.routeKey || '';
    if (pinRoute && pinRoute !== curRoute) return null;

    if (
      entry &&
      entry.cachedEl &&
      entry.cachedDomVersion === domVersion &&
      entry.cachedRouteKey === curRoute &&
      isElementVisible(entry.cachedEl)
    ) {
      return entry.cachedEl;
    }

    var sel = p.anchor_selector || p.anchorSelector || '';
    var expectedText = p.anchor_text || p.anchorText || '';
    var resolved = null;

    if (sel) {
      var candidates = [];
      try {
        var list = document.querySelectorAll(sel);
        for (var i = 0; i < list.length; i++) {
          if (isElementVisible(list[i])) candidates.push(list[i]);
        }
      } catch (e) {}

      if (candidates.length === 1) {
        if (selectorHasStableIdentity(sel) || !expectedText || textMatchesFingerprint(candidates[0], expectedText)) {
          resolved = candidates[0];
        }
      } else if (candidates.length > 1 && expectedText) {
        var matched = [];
        for (var j = 0; j < candidates.length; j++) {
          if (textMatchesFingerprint(candidates[j], expectedText)) matched.push(candidates[j]);
        }
        // Only bind when unambiguous
        if (matched.length === 1) resolved = matched[0];
      }
    }

    // Fallback: locate a UNIQUE visible semantic element with the text fingerprint
    if (!resolved && expectedText) {
      var fallbackNodes = document.querySelectorAll('button,a,input,select,textarea,h1,h2,h3,th,td,label,[role="button"],[role="tab"],.btn,.kpi,.card');
      var exactMatches = [];
      var lowerExpected = expectedText.toLowerCase();
      for (var k = 0; k < fallbackNodes.length; k++) {
        var node = fallbackNodes[k];
        if (!isElementVisible(node)) continue;
        var fp = getElementFingerprint(node);
        if (fp && fp.toLowerCase() === lowerExpected) exactMatches.push(node);
      }
      if (exactMatches.length === 1) {
        resolved = exactMatches[0];
      }
    }

    if (entry) {
      entry.cachedEl = resolved;
      entry.cachedDomVersion = domVersion;
      entry.cachedRouteKey = curRoute;
    }
    return resolved;
  }

  function hitTestUnderlying(clientX, clientY) {
    var prevLayerEvents = pinLayer.style.pointerEvents;
    pinLayer.style.pointerEvents = 'none';
    for (var i = 0; i < pinEntries.length; i++) {
      pinEntries[i].dot.style.pointerEvents = 'none';
    }
    var raw = document.elementFromPoint(clientX, clientY);
    pinLayer.style.pointerEvents = prevLayerEvents;
    for (var j = 0; j < pinEntries.length; j++) {
      if (!pinEntries[j].dot.classList.contains('hidden-pin')) {
        pinEntries[j].dot.style.pointerEvents = 'auto';
      }
    }
    return raw;
  }

  function isOccludedByHigherLayer(targetEl, x, y) {
    if (!targetEl || targetEl === document.body) return false;
    var cx = Math.max(0, Math.min(window.innerWidth - 1, x));
    var cy = Math.max(0, Math.min(window.innerHeight - 1, y));
    var stack = typeof document.elementsFromPoint === 'function'
      ? document.elementsFromPoint(cx, cy)
      : [document.elementFromPoint(cx, cy)];
    for (var i = 0; i < stack.length; i++) {
      var topEl = stack[i];
      if (!topEl || topEl === host || (host.contains && host.contains(topEl))) continue;
      var st = window.getComputedStyle(topEl);
      if (st && (st.visibility === 'hidden' || parseFloat(st.opacity) <= 0.02)) continue;
      if (topEl === targetEl || targetEl.contains(topEl) || topEl.contains(targetEl)) {
        return false;
      }
      // An unrelated visible element (modal, popover, drawer, sticky header, backdrop) is covering this point
      return true;
    }
    return false;
  }

  function syncObservedAnchors(activeEls) {
    if (!anchorResizeObs || !observedAnchors) return;
    observedAnchors.forEach(function(el) {
      if (activeEls.indexOf(el) === -1) {
        try { anchorResizeObs.unobserve(el); } catch (e) {}
        observedAnchors.delete(el);
      }
    });
    for (var i = 0; i < activeEls.length; i++) {
      var el = activeEls[i];
      if (el && !observedAnchors.has(el)) {
        try { anchorResizeObs.observe(el); observedAnchors.add(el); } catch (e) {}
      }
    }
  }

  var activePinId = '';
  var focusedPinSheetActive = false;
  var aiDockEl = null;

  function syncPinSheetDockOffset() {
    var hidden = !aiDockEl || aiDockEl.classList.contains('hidden');
    pinSheet.classList.toggle('dock-hidden', hidden);
  }

  function renderPinSheet(pin) {
    if (!pin) return;
    pinSheetIdx.textContent = '#' + String(pin.pin_index || pin.pinIndex || '');
    pinSheetAuthor.textContent = String(pin.author_name || pin.authorName || aiText('访客', 'Visitor'));
    pinSheetContent.textContent = String(pin.content || '');
    var anchorTxt = pin.anchor_text || pin.anchorText || '';
    if (anchorTxt) {
      pinSheetAnchor.textContent = aiText('锚定：', 'Anchored: ') + String(anchorTxt);
      pinSheetAnchor.style.display = 'block';
    } else {
      pinSheetAnchor.textContent = '';
      pinSheetAnchor.style.display = 'none';
    }
    syncPinSheetDockOffset();
    pinSheet.classList.add('open');
  }

  function closeActivePin() {
    activePinId = '';
    focusedPinSheetActive = false;
    for (var i = 0; i < pinEntries.length; i++) {
      pinEntries[i].dot.classList.remove('tip-open');
    }
    pinSheet.classList.remove('open');
  }

  function openPinTip(entry) {
    if (!entry) return;
    for (var i = 0; i < pinEntries.length; i++) {
      pinEntries[i].dot.classList.remove('tip-open');
    }
    activePinId = String(entry.pin.id || entry.pin.pin_index || entry.pin.pinIndex || '');
    focusedPinSheetActive = false;
    entry.dot.classList.add('tip-open');
    renderPinSheet(entry.pin);
  }

  pinSheetClose.addEventListener('click', function(e) {
    if (e && e.stopPropagation) e.stopPropagation();
    closeActivePin();
  });
  pinSheet.addEventListener('click', function(e) {
    if (e && e.stopPropagation) e.stopPropagation();
  });
  addRootListener(document, 'click', function() {
    if (activePinId) closeActivePin();
  });

  function repositionPins() {
    rafScheduled = false;
    if (!isProtoRoot) return;
    var vw = window.innerWidth;
    var vh = window.innerHeight;
    var activeAnchorEls = [];

    // Temporarily disable pointer events on pinLayer & dots so occlusion hit-tests prototype DOM cleanly
    var prevLayerEvents = pinLayer.style.pointerEvents;
    pinLayer.style.pointerEvents = 'none';
    for (var d = 0; d < pinEntries.length; d++) {
      pinEntries[d].dot.style.pointerEvents = 'none';
    }

    for (var i = 0; i < pinEntries.length; i++) {
      var entry = pinEntries[i];
      var p = entry.pin;
      var dot = entry.dot;
      var sel = p.anchor_selector || p.anchorSelector;
      var txt = p.anchor_text || p.anchorText;
      var x = 0;
      var y = 0;
      var visible = false;

      if (sel || txt) {
        var el = resolveAnchorElement(p, entry);
        if (el) {
          activeAnchorEls.push(el);
          var rect = el.getBoundingClientRect();
          var ox = finiteOr(p.anchor_offset_x, finiteOr(p.anchorOffsetX, 0.5));
          var oy = finiteOr(p.anchor_offset_y, finiteOr(p.anchorOffsetY, 0.5));
          x = rect.left + rect.width * ox;
          y = rect.top + rect.height * oy;
          var inViewport = x >= -12 && x <= vw + 12 && y >= -12 && y <= vh + 12;
          if (inViewport && !isPointClippedByAncestors(el, x, y) && !isOccludedByHigherLayer(el, x, y)) {
            visible = true;
          }
        }
      } else {
        // Legacy pin without DOM anchor: preserve historical viewport-percentage coordinate system
        var pinRoute = p.route_key || p.routeKey || '';
        if (!pinRoute || pinRoute === getRouteKey()) {
          var xp = finiteOr(p.x_percent, finiteOr(p.xPercent, 50));
          var yp = finiteOr(p.y_percent, finiteOr(p.yPercent, 50));
          x = (vw * xp) / 100;
          y = (vh * yp) / 100;
          visible = x >= -16 && x <= vw + 16 && y >= -16 && y <= vh + 16;
        }
      }

      if (visible) {
        dot.style.left = Math.round(x * 10) / 10 + 'px';
        dot.style.top = Math.round(y * 10) / 10 + 'px';
        dot.classList.toggle('tip-left', x > vw - 280);
        dot.classList.toggle('tip-up', y > vh - 160);
        dot.classList.remove('hidden-pin');
        dot.style.pointerEvents = 'auto';
      } else {
        dot.classList.add('hidden-pin');
        dot.style.pointerEvents = 'none';
        if (dot.classList.contains('tip-open')) {
          closeActivePin();
        }
      }
    }

    pinLayer.style.pointerEvents = prevLayerEvents;
    syncObservedAnchors(activeAnchorEls);
    tryFulfillPendingFocus();
  }

  function scheduleReposition() {
    if (rafScheduled) return;
    rafScheduled = true;
    window.requestAnimationFrame(repositionPins);
  }

  function startAnimationTracking(durationMs) {
    animTrackingUntil = Math.max(animTrackingUntil, Date.now() + (durationMs || 700));
    if (animLoopRunning) return;
    animLoopRunning = true;
    function tick() {
      repositionPins();
      if (Date.now() < animTrackingUntil) {
        window.requestAnimationFrame(tick);
      } else {
        animLoopRunning = false;
        scheduleReposition();
      }
    }
    window.requestAnimationFrame(tick);
  }

  function requestFocusPin(pinId) {
    if (!pinId) return;
    pendingFocusPinId = String(pinId);
    pendingFocusDeadline = Date.now() + 8000;
    tryFulfillPendingFocus();
  }

  function tryFulfillPendingFocus() {
    if (!pendingFocusPinId) return;
    if (Date.now() > pendingFocusDeadline) {
      pendingFocusPinId = '';
      return;
    }
    var targetEntry = null;
    for (var i = 0; i < pinEntries.length; i++) {
      if (pinEntries[i].pin.id === pendingFocusPinId) {
        targetEntry = pinEntries[i];
        break;
      }
    }
    if (!targetEntry) return;

    var p = targetEntry.pin;
    var pinRoute = p.route_key || p.routeKey || '';
    if (pinRoute && pinRoute !== getRouteKey()) return;

    var sel = p.anchor_selector || p.anchorSelector;
    var txt = p.anchor_text || p.anchorText;
    if (sel || txt) {
      var el = resolveAnchorElement(p, targetEntry);
      if (!el) return; // Target DOM node not mounted yet; keep waiting until MutationObserver fires
      pendingFocusPinId = '';
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
      }
      startAnimationTracking(750);
      setTimeout(function() {
        repositionPins();
        targetEntry.dot.classList.add('focused');
        focusedPinSheetActive = true;
        renderPinSheet(targetEntry.pin);
        setTimeout(function() {
          targetEntry.dot.classList.remove('focused');
          focusedPinSheetActive = false;
          if (!activePinId) pinSheet.classList.remove('open');
        }, 2400);
      }, 280);
    } else {
      pendingFocusPinId = '';
      targetEntry.dot.classList.add('focused');
      focusedPinSheetActive = true;
      renderPinSheet(targetEntry.pin);
      setTimeout(function() {
        targetEntry.dot.classList.remove('focused');
        focusedPinSheetActive = false;
        if (!activePinId) pinSheet.classList.remove('open');
      }, 2400);
    }
  }

  function renderPins() {
    if (!isProtoRoot || !showPins) return;
    var prevActivePinId = activePinId;
    pinLayer.innerHTML = '';
    pinEntries = [];
    domVersion++;
    var curRoute = getRouteKey();
    var reopenedEntry = null;
    pins.filter(function(p) {
      var pr = p.route_key || p.routeKey || '';
      return (p.page_path || p.pagePath) === pagePath || (pr && pr === curRoute);
    }).forEach(function(p) {
      var dot = document.createElement('div');
      dot.className = 'pin-dot hidden-pin';
      dot.textContent = String(p.pin_index || p.pinIndex);
      var tip = document.createElement('div');
      tip.className = 'pin-tip';
      var anchorTxt = p.anchor_text || p.anchorText || '';
      tip.innerHTML =
        '<strong>' + String(p.author_name || p.authorName || '').replace(/[<>&]/g, '') + '</strong>' +
        '<div style="margin-top:3px;color:#475569">' + String(p.content || '').replace(/[<>&]/g, '') + '</div>' +
        (anchorTxt ? '<div class="pin-tip-anchor">' + aiText('锚定：', 'Anchored: ') + String(anchorTxt).replace(/[<>&]/g, '') + '</div>' : '');
      tip.addEventListener('click', function(e) {
        if (e && e.stopPropagation) e.stopPropagation();
      });
      dot.appendChild(tip);
      pinLayer.appendChild(dot);
      var entry = { pin: p, dot: dot, cachedEl: null, cachedDomVersion: 0, cachedRouteKey: '' };
      dot.addEventListener('click', function(e) {
        if (e && e.stopPropagation) e.stopPropagation();
        if (dot.classList.contains('tip-open')) {
          closeActivePin();
        } else {
          openPinTip(entry);
        }
      });
      pinEntries.push(entry);
      var key = String(p.id || p.pin_index || p.pinIndex || '');
      if (prevActivePinId && key === prevActivePinId) {
        reopenedEntry = entry;
      }
    });
    observeBody();
    if (reopenedEntry) {
      openPinTip(reopenedEntry);
    } else if (prevActivePinId && !focusedPinSheetActive) {
      closeActivePin();
    }
    repositionPins();
  }

  function loadPins() {
    if (!projectId || !showPins || isHistorical) return;
    visitorFetch('/api/projects/' + projectId + '/public-pins')
      .then(function(r) { return r.ok ? r.json() : { pins: [] }; })
      .then(function(d) { pins = d.pins || []; renderPins(); })
      .catch(function(){});
  }

  function requirementForPage() {
    if (!reqManifest || !Array.isArray(reqManifest.requirements)) return null;
    var exact = reqManifest.requirements.filter(function(item) { return Array.isArray(item.pages) && item.pages.some(function(page) { return page.path === pagePath; }); });
    if (exact.length) return exact[0];
    return reqManifest.requirements.filter(function(item) { return item.folderPrefix && pagePath.indexOf(item.folderPrefix + '/') === 0; }).sort(function(a,b) { return (b.folderPrefix || '').length - (a.folderPrefix || '').length; })[0] || null;
  }

  function goRequirement(requirement) {
    if (!requirement || !requirement.entryPath) return;
    var query = new URLSearchParams(window.location.search);
    query.delete('locatePin'); query.delete('req');
    var entry = requirement.entryPath.split('/').map(function(part) { return encodeURIComponent(part); }).join('/');
    var suffix = query.toString() ? '?' + query.toString() : '';
    window.location.href = mountPrefix + entry + suffix;
  }

  function updateRequirementAvoidance(active) {
    [prdDrawer, activeComposer].forEach(function(node) {
      if (node) node.classList.toggle('has-req-switch', active);
    });
    Array.prototype.forEach.call(shadow.querySelectorAll('.ov-toast'), function(node) {
      node.classList.toggle('has-req-switch', active);
    });
  }

  function closeReqMenu() {
    if (reqMenu) reqMenu.remove();
    reqMenu = null;
  }

  addRootListener(document, 'click', function() { closeReqMenu(); });
  addRootListener(window, 'resize', function() { positionReqMenu(); });

  function positionReqMenu() {
    if (!reqMenu || !reqMoreButton) return;
    var anchor = reqMoreButton.getBoundingClientRect();
    var menuWidth = reqMenu.offsetWidth || 180;
    var menuHeight = reqMenu.offsetHeight || 48;
    var left = Math.max(8, Math.min(anchor.left, window.innerWidth - menuWidth - 8));
    var top = anchor.bottom + 8;
    if (top + menuHeight > window.innerHeight - 8) top = Math.max(8, anchor.top - menuHeight - 8);
    reqMenu.style.left = Math.round(left) + 'px';
    reqMenu.style.top = Math.round(top) + 'px';
  }

  function stopRequirementMenuEvents(panel) {
    ['pointerdown', 'mousedown', 'touchstart', 'click'].forEach(function(type) {
      panel.addEventListener(type, function(event) { event.stopPropagation(); });
    });
  }

  function renderReqSwitch() {
    if (!reqSwitch || !reqManifest || !Array.isArray(reqManifest.requirements) || reqManifest.requirements.length < 2) {
      closeReqMenu();
      if (reqSwitch) {
        reqSwitch.textContent = '';
        reqSwitch.classList.remove('visible');
      }
      reqMoreButton = null;
      updateRequirementAvoidance(false);
      return;
    }
    closeReqMenu();
    reqMoreButton = null;
    reqSwitch.textContent = '';
    reqSwitch.classList.add('visible');
    var label = document.createElement('span'); label.className = 'req-label'; label.textContent = lang === 'zh' ? '需求' : 'Reqs'; reqSwitch.appendChild(label);
    reqCurrent = requirementForPage();
    var items = reqManifest.requirements;
    var visible = items.length > 3 ? items.slice(0, 2) : items;
    visible.forEach(function(item) { var button = document.createElement('button'); button.type = 'button'; button.className = 'req-chip' + (reqCurrent && reqCurrent.id === item.id ? ' current' : ''); button.textContent = item.name; button.addEventListener('click', function() { goRequirement(item); }); reqSwitch.appendChild(button); });
    if (items.length > 3) {
      var more = document.createElement('button');
      reqMoreButton = more;
      more.type = 'button';
      more.className = 'req-chip' + (reqCurrent && items.slice(2).some(function(item) { return item.id === reqCurrent.id; }) ? ' current' : '');
      more.textContent = (lang === 'zh' ? '更多 ' : 'More ') + (items.length - 2);
      more.addEventListener('click', function(event) {
        event.stopPropagation();
        if (reqMenu) {
          closeReqMenu();
          return;
        }
        reqMenu = document.createElement('div');
        reqMenu.className = 'req-menu';
        items.slice(2).forEach(function(item) {
          var button = document.createElement('button');
          button.type = 'button';
          button.className = 'req-chip' + (reqCurrent && reqCurrent.id === item.id ? ' current' : '');
          button.textContent = item.name;
          button.addEventListener('click', function() { goRequirement(item); });
          reqMenu.appendChild(button);
        });
        shadow.appendChild(reqMenu);
        stopRequirementMenuEvents(reqMenu);
        positionReqMenu();
      });
      reqSwitch.appendChild(more);
    }
    updateRequirementAvoidance(true);
  }

  function loadManifest() {
    if (!projectId || isClean || isEmbed || !isTopFrame) return;
    visitorFetch('/api/projects/' + encodeURIComponent(projectId) + '/public-manifest').then(function(response) { return response.ok ? response.json() : null; }).then(function(manifest) { reqManifest = manifest; renderReqSwitch(); }).catch(function() { renderReqSwitch(); });
  }
  loadPins();

  function onRouteChange() {
    if (!isProtoRoot) return;
    domVersion++;
    notifyParentRoute(false);
    var curRoute = getRouteKey();
    var needsReindex = false;
    for (var i = 0; i < pins.length; i++) {
      var pr = pins[i].route_key || pins[i].routeKey || '';
      if (pr && pr === curRoute && (pins[i].page_path || pins[i].pagePath) !== pagePath) {
        needsReindex = true;
        break;
      }
    }
    if (needsReindex) {
      renderPins();
    } else {
      scheduleReposition();
    }
  }

  // Track scroll (capture phase catches nested scrollable containers!), resize, DOM mutations, CSS transitions, and SPA route transitions
  addRootListener(window, 'scroll', scheduleReposition, true);
  addRootListener(window, 'resize', function() {
    syncViewportLayout();
    scheduleReposition();
  });
  addRootListener(window, 'hashchange', onRouteChange);
  addRootListener(window, 'popstate', onRouteChange);

  function isMotionRelevantToPins(target) {
    if (!pinEntries.length || !target || target === host) return false;
    if (target === document.body || target === document.documentElement) return true;
    for (var i = 0; i < pinEntries.length; i++) {
      var el = pinEntries[i].cachedEl;
      if (el && (el === target || (target.contains && target.contains(el)) || (el.contains && el.contains(target)))) {
        return true;
      }
    }
    return false;
  }

  function onMotionStart(ev) {
    if (isMotionRelevantToPins(ev.target)) startAnimationTracking(900);
  }
  function onMotionEnd(ev) {
    if (isMotionRelevantToPins(ev.target)) scheduleReposition();
  }
  addRootListener(document, 'transitionrun', onMotionStart, true);
  addRootListener(document, 'transitionstart', onMotionStart, true);
  addRootListener(document, 'transitionend', onMotionEnd, true);
  addRootListener(document, 'transitioncancel', onMotionEnd, true);
  addRootListener(document, 'animationstart', onMotionStart, true);
  addRootListener(document, 'animationend', onMotionEnd, true);
  addRootListener(document, 'animationcancel', onMotionEnd, true);

  try {
    var origPush = history.pushState;
    var wrappedPush = function() {
      var r = origPush.apply(this, arguments);
      if (isProtoRoot) onRouteChange();
      return r;
    };
    history.pushState = wrappedPush;
    var origReplace = history.replaceState;
    var wrappedReplace = function() {
      var r = origReplace.apply(this, arguments);
      if (isProtoRoot) onRouteChange();
      return r;
    };
    history.replaceState = wrappedReplace;
    rootCleanups.push(function() {
      try {
        if (history.pushState === wrappedPush) history.pushState = origPush;
        if (history.replaceState === wrappedReplace) history.replaceState = origReplace;
      } catch (e) {}
    });
  } catch (e) {}

  var domObs = null;
  function observeBody() {
    if (!isProtoRoot) return;
    if (!pinEntries.length) {
      if (domObs) { domObs.disconnect(); domObs = null; }
      if (anchorResizeObs) { anchorResizeObs.disconnect(); anchorResizeObs = null; }
      if (observedAnchors) observedAnchors.clear();
      return;
    }
    if (!anchorResizeObs && typeof ResizeObserver === 'function' && document.body) {
      anchorResizeObs = new ResizeObserver(scheduleReposition);
      anchorResizeObs.observe(document.body);
    }
    if (!domObs && typeof MutationObserver === 'function' && document.body) {
      domObs = new MutationObserver(function() {
        domVersion++;
        scheduleReposition();
      });
      domObs.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'style', 'hidden', 'aria-hidden', 'open', 'data-state']
      });
    }
  }
  if (document.body) observeBody();
  else addRootListener(document, 'DOMContentLoaded', observeBody, {once:true});

  var hoverHideTimer = null;
  function hideHoverBox() {
    if (hoverHideTimer) { clearTimeout(hoverHideTimer); hoverHideTimer = null; }
    hoverBox.style.display = 'none';
  }

  function showHoverBoxForElement(target, autoHideMs) {
    if (!target || target === document.body || !target.getBoundingClientRect) {
      hideHoverBox();
      return;
    }
    var r = target.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) {
      hideHoverBox();
      return;
    }
    if (hoverHideTimer) { clearTimeout(hoverHideTimer); hoverHideTimer = null; }
    hoverBox.style.display = 'block';
    hoverBox.style.left = Math.max(0, r.left - 3) + 'px';
    hoverBox.style.top = Math.max(0, r.top - 3) + 'px';
    hoverBox.style.width = (r.width + 6) + 'px';
    hoverBox.style.height = (r.height + 6) + 'px';
    hoverTag.style.top = r.top < 28 ? (r.height + 8) + 'px' : '-24px';
    var fp = getElementFingerprint(target);
    hoverTag.textContent = aiText('锚定: ', 'Anchor: ') + (fp || target.tagName.toLowerCase());
    if (autoHideMs > 0) {
      hoverHideTimer = setTimeout(function() {
        hoverBox.style.display = 'none';
        hoverHideTimer = null;
      }, autoHideMs);
    }
  }

  // Live hover target ring when dropping a pin
  function isEventInsideHost(ev) {
    if (!ev) return false;
    if (ev.target === host || (host.contains && ev.target && host.contains(ev.target))) return true;
    if (typeof ev.composedPath === 'function') {
      var path = ev.composedPath();
      for (var i = 0; i < path.length; i++) {
        if (path[i] === host) return true;
      }
    }
    return false;
  }

  function isCompactViewport() {
    if (window.innerWidth < 640) return true;
    try {
      if (
        window.matchMedia &&
        window.matchMedia('(pointer: coarse)').matches &&
        window.screen &&
        window.screen.width > 0 &&
        window.screen.width <= 500
      ) {
        return true;
      }
    } catch (e) {}
    return false;
  }

  // Capture-phase prototype inspection: keeps native page & table scroll working even in pinMode!
  addRootListener(document, 'mousemove', function(e) {
    if (!pinMode) {
      hideHoverBox();
      return;
    }
    if (isEventInsideHost(e)) {
      hideHoverBox();
      return;
    }
    var raw = e.target && e.target.nodeType === 1 ? e.target : hitTestUnderlying(e.clientX, e.clientY);
    var target = pickSemanticTarget(raw);
    showHoverBoxForElement(target, 0);
  }, true);

  addRootListener(document, 'mouseleave', function() {
    hideHoverBox();
  });

  // Distinguish finger scroll (> 10px drag) from tap in pinMode without blocking native scroll
  var pinPointerDown = null;
  addRootListener(document, 'pointerdown', function(e) {
    if (!pinMode || isEventInsideHost(e)) return;
    pinPointerDown = { x: e.clientX, y: e.clientY, pointerType: e.pointerType || 'mouse', moved: false };
  }, true);
  addRootListener(document, 'pointermove', function(e) {
    if (!pinPointerDown) return;
    var dx = e.clientX - pinPointerDown.x;
    var dy = e.clientY - pinPointerDown.y;
    if (dx * dx + dy * dy > 100) pinPointerDown.moved = true;
  }, true);
  addRootListener(document, 'pointercancel', function() {
    pinPointerDown = null;
  }, true);

  var activeComposer = null;
  addRootListener(document, 'click', function(e) {
    if (!pinMode || isEventInsideHost(e)) return;

    var isTouchDrop = isCompactViewport();
    if (pinPointerDown) {
      var dx = e.clientX - pinPointerDown.x;
      var dy = e.clientY - pinPointerDown.y;
      var wasDrag = pinPointerDown.moved || (dx * dx + dy * dy > 100);
      if (pinPointerDown.pointerType === 'touch' || pinPointerDown.pointerType === 'pen') {
        isTouchDrop = true;
      }
      pinPointerDown = null;
      if (wasDrag) return;
    }

    // Confirmed tap in pinMode: intercept prototype link/button navigation and drop anchored composer
    if (typeof e.preventDefault === 'function') e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();

    closeActivePin();
    var rawTarget = e.target && e.target.nodeType === 1 && e.target !== host ? e.target : hitTestUnderlying(e.clientX, e.clientY);
    var anchorEl = pickSemanticTarget(rawTarget);
    if (isTouchDrop && anchorEl && anchorEl !== document.body) {
      showHoverBoxForElement(anchorEl, 1200);
    } else {
      hideHoverBox();
    }

    var anchorRect = anchorEl && anchorEl.getBoundingClientRect ? anchorEl.getBoundingClientRect() : null;
    var anchorSelector = buildStableSelector(anchorEl);
    var anchorText = getElementFingerprint(anchorEl);
    var anchorOffsetX = anchorRect && anchorRect.width > 0
      ? Math.max(0, Math.min(1, Math.round(((e.clientX - anchorRect.left) / anchorRect.width) * 1000) / 1000))
      : 0.5;
    var anchorOffsetY = anchorRect && anchorRect.height > 0
      ? Math.max(0, Math.min(1, Math.round(((e.clientY - anchorRect.top) / anchorRect.height) * 1000) / 1000))
      : 0.5;
    var routeKey = getRouteKey();

    var xPct = Math.round((e.clientX / Math.max(1, window.innerWidth)) * 1000) / 10;
    var yPct = Math.round((e.clientY / Math.max(1, window.innerHeight)) * 1000) / 10;

    if (activeComposer) activeComposer.remove();
    var comp = document.createElement('div');
    comp.className = 'composer';
    if (reqSwitch && reqSwitch.classList.contains('visible')) comp.classList.add('has-req-switch');
    if (!isCompactViewport()) {
      var maxLeft = Math.max(12, window.innerWidth - 284);
      var maxTop = Math.max(12, window.innerHeight - 220);
      comp.style.left = Math.max(12, Math.min(maxLeft, e.clientX)) + 'px';
      comp.style.top = Math.max(12, Math.min(maxTop, e.clientY)) + 'px';
    }
    var anchorPreview = (anchorText || anchorSelector || 'page').replace(/[<>&]/g, '');
    comp.innerHTML =
      '<div class="composer-anchor">' + aiText('锚定组件：', 'Anchored: ') + anchorPreview + '</div>' +
      '<input id="lgAuthor" placeholder="' + (lang === 'zh' ? '你的称呼（选填）' : 'Your name (optional)') + '" />' +
      '<textarea id="lgContent" rows="2" placeholder="' + (lang === 'zh' ? '输入针对此组件的修改批注…' : 'Leave feedback on this element...') + '"></textarea>' +
      '<div class="composer-actions">' +
      '<button type="button" class="btn" id="lgCancel">' + (lang === 'zh' ? '取消' : 'Cancel') + '</button>' +
      '<button type="button" class="btn on" id="lgSave">' + (lang === 'zh' ? '提交批注' : 'Post Pin') + '</button>' +
      '</div>';
    comp.addEventListener('click', function(ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
    });
    shadow.appendChild(comp);
    activeComposer = comp;

    comp.querySelector('#lgCancel').onclick = function() { comp.remove(); activeComposer = null; hideHoverBox(); };
    comp.querySelector('#lgSave').onclick = function() {
      var content = comp.querySelector('#lgContent').value.trim();
      var authorName = comp.querySelector('#lgAuthor').value.trim();
      if (!content) return;
      visitorFetch('/api/projects/' + projectId + '/pins', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pagePath: pagePath,
          xPercent: xPct,
          yPercent: yPct,
          anchorSelector: anchorSelector || null,
          anchorOffsetX: anchorSelector ? anchorOffsetX : null,
          anchorOffsetY: anchorSelector ? anchorOffsetY : null,
          anchorText: anchorText || null,
          routeKey: routeKey || null,
          content: content,
          authorName: authorName
        })
      })
      .then(function(r) { return r.json().then(function(body) { return { ok: r.ok, body: body }; }); })
      .then(function(res) {
        if (res.ok && res.body && res.body.pin) {
          pins.push(res.body.pin);
          renderPins();
          showOverlayToast(aiText('已锚定组件并推送至作者评审收件箱', 'Anchored & pushed to owner review inbox.'));
          if (isEmbed && window.parent !== window && parentTarget) {
            window.parent.postMessage({ type: 'LINGO_PIN_CREATED' }, parentTarget);
          }
          comp.remove();
          activeComposer = null;
          setPinMode(false);
        } else {
          showOverlayToast((res.body && res.body.message) || aiText('提交失败，请重试', 'Failed to save pin'));
        }
      })
      .catch(function() {
        showOverlayToast(aiText('网络异常，请重试', 'Network error, please retry'));
      });
    };
  }, true);

  function setPinMode(next) {
    pinMode = Boolean(next);
    ovState.pinMode = pinMode;
    pinLayer.classList.toggle('active', pinMode);
    if (document.documentElement && document.documentElement.style) {
      document.documentElement.style.cursor = pinMode ? 'crosshair' : '';
    }
    if (pinMode) {
      closeActivePin();
      if (aiDrawer) setAiDrawer(false);
    } else {
      hideHoverBox();
      pinPointerDown = null;
      if (activeComposer) {
        activeComposer.remove();
        activeComposer = null;
      }
    }
    if (pinBtn) pinBtn.classList.toggle('on', pinMode);
  }

  function setMobileViewport(next) {
    mobileFrame = Boolean(next);
    if (mobileFrame) {
      document.documentElement.style.background = '#EEF2F6';
      document.body.style.maxWidth = '390px';
      document.body.style.margin = '24px auto';
      document.body.style.minHeight = '780px';
      document.body.style.borderRadius = '36px';
      document.body.style.boxShadow = '0 24px 60px rgba(15,23,42,0.14), 0 0 0 10px #1E293B';
      document.body.style.overflowX = 'hidden';
    } else {
      document.documentElement.style.background = '';
      document.body.style.maxWidth = '';
      document.body.style.margin = '';
      document.body.style.minHeight = '';
      document.body.style.borderRadius = '';
      document.body.style.boxShadow = '';
      document.body.style.overflowX = '';
    }
    if (vpBtn) vpBtn.classList.toggle('on', mobileFrame);
    scheduleReposition();
    setTimeout(scheduleReposition, 280);
  }

  function toggleMobileViewport() {
    if (isCompactViewport()) {
      if (mobileFrame) setMobileViewport(false);
      return;
    }
    setMobileViewport(!mobileFrame);
  }

  function syncViewportLayout() {
    var narrow = isCompactViewport();
    if (vpBtn) vpBtn.style.display = narrow ? 'none' : '';
    if (narrow && mobileFrame) {
      setMobileViewport(false);
    }
  }

  function syncVisualViewport() {
    var vv = window.visualViewport;
    if (!vv) return;
    var scale = typeof vv.scale === 'number' ? vv.scale : 1;
    var rawKb = scale > 1.05 ? 0 : Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    var kbOffset = rawKb > 60 ? rawKb : 0;
    if (aiDockEl && aiDockEl.style && typeof aiDockEl.style.setProperty === 'function') {
      aiDockEl.style.setProperty('--lg-kb-offset', kbOffset + 'px');
      if (aiDrawer) {
        if (kbOffset > 0) {
          var avail = Math.max(120, Math.floor(vv.height - 126));
          aiDrawer.style.maxHeight = Math.min(380, avail) + 'px';
        } else {
          aiDrawer.style.maxHeight = '';
        }
      }
    }
    if (pinSheet && pinSheet.style && typeof pinSheet.style.setProperty === 'function') {
      pinSheet.style.setProperty('--lg-kb-offset', kbOffset + 'px');
    }
  }

  if (window.visualViewport && typeof window.visualViewport.addEventListener === 'function') {
    addRootListener(window.visualViewport, 'resize', syncVisualViewport);
    addRootListener(window.visualViewport, 'scroll', syncVisualViewport);
  }

  addRootListener(window, 'keydown', function(ev) {
    if (ev.key === 'Escape') {
      closeActivePin();
      if (prdDrawer) setPrdDrawer(false);
      closeReqMenu();
      if (activeComposer) {
        activeComposer.remove();
        activeComposer = null;
        hideHoverBox();
      }
    }
  });

  var pinBtn = null;
  var vpBtn = null;
  var prdBtn = null;
  var prdDrawer = null;
  var prdRules = [];
  var prdTitle = '';
  var prdMarkdown = {};
  var prdLoaded = false;

  function prdText(zh, en) { return lang === 'zh' ? zh : en; }

  function renderPrdDrawer() {
    if (!prdDrawer) return;
    var headTitle = prdDrawer.querySelector('.prd-head strong');
    if (headTitle) headTitle.textContent = prdText('产品需求规范', 'Product Requirements');
    var list = prdDrawer.querySelector('.prd-list');
    if (!list) return;
    if (!prdLoaded) {
      list.innerHTML = '<div class="prd-empty">' + prdText('加载产品规范中...', 'Loading spec...') + '</div>';
      return;
    }
    if (prdMarkdown[lang]) {
      renderAiMarkdown(list,prdMarkdown[lang]);
      return;
    }
    if (!prdRules.length) {
      list.innerHTML = '<div class="prd-empty">' + prdText('该原型尚未生成 PRD 规范', 'No PRD spec generated yet') + '</div>';
      return;
    }
    list.innerHTML = prdRules.map(function(rule) {
      var title = lang === 'zh'
        ? (rule.titleZh || rule.titleEn || '')
        : (rule.titleEn || rule.titleZh || '');
      var desc = lang === 'zh'
        ? (rule.descZh || rule.descEn || '')
        : (rule.descEn || rule.descZh || '');
      return '<div class="prd-item">' +
        '<div class="prd-item-top"><span class="prd-code">' + String(rule.code || '').replace(/[<>&]/g, '') + '</span>' +
        '<span class="prd-title">' + String(title).replace(/[<>&]/g, '') + '</span></div>' +
        '<div class="prd-desc"></div>' +
        '<span class="prd-page" data-page="' + String(rule.sourcePage || '').replace(/["<>&]/g, '') + '">' +
        prdText('定位原型页面', 'Inspect page') + '</span></div>';
    }).join('');
    Array.prototype.forEach.call(list.querySelectorAll('.prd-desc'),function(el,index) {
      var rule = prdRules[index];
      renderAiMarkdown(el,prdText(rule.descZh || rule.descEn,rule.descEn || rule.descZh) || '');
    });
    Array.prototype.forEach.call(list.querySelectorAll('.prd-page'), function(el) {
      el.addEventListener('click', function() {
        var page = el.getAttribute('data-page');
        if (page) window.location.href = mountPrefix + page;
      });
    });
  }

  function loadPrdSpec() {
    if (!projectId || prdLoaded) return;
    visitorFetch('/api/projects/' + projectId + '/public-prd')
      .then(function(r) { return r.ok ? r.json() : { rules: [] }; })
      .then(function(d) {
        prdRules = d.rules || [];
        prdTitle = d.title || '';
        prdMarkdown = {zh:d.markdownZh,en:d.markdownEn};
        prdLoaded = true;
        renderPrdDrawer();
      })
      .catch(function() {
        prdLoaded = true;
        renderPrdDrawer();
      });
  }

  function setPrdDrawer(open) {
    if (!prdDrawer) return;
    prdDrawer.classList.toggle('open', open);
    if (prdBtn) prdBtn.classList.toggle('on', open);
    if (open) {
      closeActivePin();
      if (aiDrawer) setAiDrawer(false);
      loadPrdSpec();
    }
  }

  var aiBtn = null;
  var aiDrawer = null;
  var aiBackdrop = null;
  var aiScroll = null;
  var aiLog = null;
  var aiInput = null;
  var aiSendBtn = null;
  var aiChips = null;
  var aiBusy = false;
  var aiStarted = false;
  var ovToastTimer = null;

  function aiText(zh, en) { return lang === 'zh' ? zh : en; }

  function showOverlayToast(text) {
    if (!shadow) return;
    var existing = shadow.querySelector('.ov-toast');
    if (existing) existing.remove();
    var el = document.createElement('div');
    el.className = 'ov-toast';
    if (reqSwitch && reqSwitch.classList.contains('visible')) el.classList.add('has-req-switch');
    el.textContent = text;
    shadow.appendChild(el);
    if (ovToastTimer) clearTimeout(ovToastTimer);
    ovToastTimer = setTimeout(function() { el.remove(); }, 2800);
  }

  function aiRow(role, text) {
    var el = document.createElement('div');
    el.className = 'ai-msg ' + role;
    el.textContent = text;
    if (aiLog) {
      aiLog.appendChild(el);
      if (aiScroll) aiScroll.scrollTop = aiScroll.scrollHeight;
    }
    return el;
  }

  function aiFindingsBlock(findings) {
    if (!Array.isArray(findings) || findings.length === 0 || !aiLog) return;
    var box = document.createElement('div');
    box.className = 'ai-findings';
    var title = document.createElement('b');
    title.textContent = aiText('评审发现', 'Review findings');
    box.appendChild(title);
    findings.forEach(function(finding) {
      var item = document.createElement('div');
      item.textContent = '· ' + (lang === 'zh' ? (finding.zh || finding.en || '') : (finding.en || finding.zh || ''));
      box.appendChild(item);
    });
    aiLog.appendChild(box);
    if (aiScroll) aiScroll.scrollTop = aiScroll.scrollHeight;
  }

  function aiCitations(citations) {
    if (!Array.isArray(citations) || citations.length === 0 || !aiLog) return;
    var row = document.createElement('div');
    row.className = 'ai-cites';
    citations.forEach(function(citation) {
      var canNavigate = Boolean(citation.pagePath || (citation.ruleCode && shareToolbar));
      var el = document.createElement(canNavigate ? 'button' : 'span');
      if (canNavigate) el.type = 'button';
      el.className = canNavigate ? 'ai-cite' : 'ai-cite ai-cite-static';
      el.textContent = citation.label;
      if (canNavigate) {
        el.addEventListener('click', function() {
          if (citation.pagePath && citation.pagePath !== pagePath) {
            window.location.href = mountPrefix + encodeURI(citation.pagePath);
          } else if (citation.ruleCode && shareToolbar) {
            setPrdDrawer(true);
          } else if (citation.pagePath) {
            showOverlayToast(aiText('已在当前页面', 'Already on this page'));
          }
        });
      }
      row.appendChild(el);
    });
    aiLog.appendChild(row);
    if (aiScroll) aiScroll.scrollTop = aiScroll.scrollHeight;
  }

  ${String.raw`
  var aiHistory = [], aiController = null;
  function aiElement(parent, tag, value) {
    var element = document.createElement(tag);
    if (value !== undefined) element.textContent = value;
    parent.appendChild(element);
    return element;
  }
  function aiInline(parent, text) {
    var tokens = /(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*|__[^_\n]+__|\*[^*\n]+\*|\[[^\]\n]+\]\([^\s)]+\))/g;
    var start = 0, match;
    while ((match = tokens.exec(text))) {
      if (match.index > start) aiElement(parent, 'span', text.slice(start, match.index));
      var token = match[0];
      if (token[0] === '[') {
        var link = /^\[([^\]]+)\]\((.+)\)$/.exec(token);
        if (/^https?:\/\//i.test(link[2])) {
          var anchor = aiElement(parent, 'a', link[1]);
          anchor.href = link[2]; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer';
        } else aiElement(parent, 'span', link[1]);
      } else if (token.charCodeAt(0) === 96) aiElement(parent, 'code', token.slice(1,-1));
      else if (token[0] === token[1]) aiElement(parent, 'strong', token.slice(2,-2));
      else aiElement(parent, 'em', token.slice(1,-1));
      start = tokens.lastIndex;
    }
    if (start < text.length) aiElement(parent,'span',text.slice(start));
  }
  function renderAiMarkdown(parent, value) {
    parent.textContent = '';
    var lines = value.split(/\r?\n/), list = null, listType = '';
    var cells = function(line) { return line.trim().replace(/^\||\|$/g,'').split('|').map(function(cell) { return cell.trim(); }); };
    function tableRow(table, line, tag) {
      var row = aiElement(table, 'tr');
      cells(line).forEach(function(cell) { aiInline(aiElement(row,tag),cell); });
    }
    for (var index = 0; index < lines.length; index++) {
      var line = lines[index], entry = /^\s*([-*+] |\d+[.)] )(.*)$/.exec(line);
      if (entry) {
        var type = /^\d/.test(entry[1]) ? 'ol' : 'ul';
        if (!list || type !== listType) list = aiElement(parent,type);
        listType = type; aiInline(aiElement(list,'li'),entry[2]); continue;
      }
      list = null;
      if (/^\s*(\x60{3}|~{3})/.test(line)) {
        var fence = line.trim().slice(0,3), code = [];
        while (++index < lines.length && lines[index].trim().slice(0,3) !== fence) code.push(lines[index]);
        var block = aiElement(aiElement(parent,'pre'),'code',code.join('\n'));
        var copy = aiElement(parent,'button',aiText('复制','Copy')); copy.type = 'button'; copy.className = 'ai-code-copy';
        copy.onclick = (function(node) { return function() { if (navigator.clipboard) navigator.clipboard.writeText(node.textContent).catch(function() {}); }; })(block);
      } else if (line.includes('|') && lines[index+1] && lines[index+1].includes('-') && cells(lines[index+1]).every(function(cell) { return /^:?-{3,}:?$/.test(cell); })) {
        var table = aiElement(parent,'table'); tableRow(table,line,'th'); index++;
        while (index+1 < lines.length && lines[index+1].includes('|')) tableRow(table,lines[++index],'td');
      } else if (/^#{1,6}\s/.test(line)) {
        var heading = /^(#{1,6})\s+(.*)$/.exec(line); aiInline(aiElement(parent,'h'+heading[1].length),heading[2]);
      } else if (/^>/.test(line)) aiInline(aiElement(parent,'blockquote'),line.replace(/^>\s?/,''));
      else if (line.trim()) aiInline(aiElement(parent,'p'),line);
    }
  }
  async function consumeAiSse(response, receive) {
    var pending = '', event = '', data = [], done = false;
    function line(raw) {
      raw = raw.replace(/\r$/,'');
      if (raw.startsWith('event:')) event = raw.slice(6).trim();
      else if (raw.startsWith('data:')) data.push(raw[5] === ' ' ? raw.slice(6) : raw.slice(5));
      else if (!raw) {
        if (data.length) { receive(event, JSON.parse(data.join('\n'))); if (event === 'done') done = true; }
        event = ''; data = [];
      }
    }
    function parse(chunk) {
      pending += chunk;
      var newline;
      while ((newline = pending.indexOf('\n')) >= 0) { line(pending.slice(0,newline)); pending = pending.slice(newline+1); }
    }
    if (response.body && response.body.getReader && typeof TextDecoder !== 'undefined') {
      var reader = response.body.getReader(), decoder = new TextDecoder('utf-8');
      try {
        for (;;) { var chunk = await reader.read(); if (chunk.done) break; parse(decoder.decode(chunk.value,{stream:true})); }
        parse(decoder.decode());
      } finally { reader.releaseLock(); }
    } else parse(await response.text());
    if (pending) line(pending); line('');
    if (!done) throw new Error(aiText('连接中断','Connection interrupted'));
  }
  async function aiSend(question) {
    if (aiBusy || !question) return;
    setAiDrawer(true);
    aiBusy = true;
    var controller = aiController = new AbortController();
    aiSendBtn.textContent = aiText('停止生成','Stop');
    if (aiChips) aiChips.style.display = 'none';
    aiRow('user', question);
    if (aiInput) aiInput.value = '';
    var row = aiRow('bot',''), body = aiElement(row,'div',aiText('正在查阅原型…','Checking the prototype…'));
    body.className = 'ai-md';
    var answer = '', reasoning = '', failure = '', details, summary, thought, timer, collapseTimer, started, elapsed, manual = false, frame = 0;
    function tick() { summary.textContent = aiText('正在深度思考 ','Thinking ') + ((Date.now()-started)/1000).toFixed(1) + 's…'; }
    function finishThinking(autoCollapse) {
      if (!details || elapsed !== undefined) return;
      clearInterval(timer); elapsed = ((Date.now()-started)/1000).toFixed(1); details.classList.remove('active');
      summary.textContent = aiText('已深度思考 ','Thought for ') + elapsed + 's';
      if (autoCollapse) collapseTimer = setTimeout(function() {
        if (controller === aiController && !manual) details.open = false;
      },400);
    }
    function paint() {
      frame = 0;
      if (controller !== aiController) return;
      renderAiMarkdown(body,answer);
      if (thought) thought.textContent = reasoning;
      aiScroll.scrollTop = aiScroll.scrollHeight;
    }
    function queuePaint() { if (!frame) frame = requestAnimationFrame(paint); }
    function receive(event, data) {
      if (controller !== aiController || controller.signal.aborted) return;
      if (event === 'step') {
        var progress = aiElement(row,'div',(data.label || '') + (data.target ? ' · ' + data.target : ''));
        progress.className = 'ai-step'; row.insertBefore(progress,body);
      } else if (event === 'thinking' && typeof data.text === 'string') {
        if (!details) {
          details = document.createElement('details'); details.className = 'ai-think active'; details.open = true; row.insertBefore(details,body);
          summary = aiElement(details,'summary'); thought = aiElement(details,'div'); started = Date.now(); tick(); timer = setInterval(tick,100);
          summary.addEventListener('click',function() { manual = true; });
        }
        reasoning += data.text; queuePaint();
      } else if (event === 'delta' && typeof data.text === 'string') { answer += data.text; if (answer.trim()) finishThinking(true); queuePaint(); }
      else if (event === 'done') {
        if (typeof data.answer === 'string') answer = data.answer;
        queuePaint(); aiFindingsBlock(data.findings); aiCitations(data.citations);
        if (data.meta && data.meta.interrupted) aiRow('bot',aiText('回答已中断','Answer interrupted'));
      } else if (event === 'error') throw new Error(data.message || aiText('回答失败','Unable to answer'));
    }
    function renderAiJson(data) { (data.steps || []).forEach(function(step) { receive('step',step); }); if (data.thinking) receive('thinking',{text:data.thinking}); receive('done',data); }
    try {
      var streaming = typeof ReadableStream !== 'undefined' && typeof TextDecoder !== 'undefined';
      var response = await visitorFetch('/api/projects/' + projectId + '/ai/ask', {method:'POST',signal:controller.signal,
        headers:{'Content-Type':'application/json','Accept':streaming ? 'text/event-stream' : 'application/json'},
        body:JSON.stringify({question:question,lang:lang,pagePath:pagePath,history:aiHistory,stream:streaming})});
      if (!response.ok) {
        var error = await response.json().catch(function() { return {}; });
        throw new Error(error && (error.message || error.error) || aiText('暂时无法获取回答，请稍后重试。','Unable to get an answer right now. Please try again.'));
      }
      if ((response.headers.get('content-type') || '').toLowerCase().includes('text/event-stream')) await consumeAiSse(response,receive);
      else renderAiJson(await response.json());
    } catch (error) {
      failure = error.message || aiText('网络异常','Network error');
    } finally {
      clearInterval(timer);
      if (frame) cancelAnimationFrame(frame);
      clearTimeout(collapseTimer);
      if (controller === aiController) {
        if (controller.signal.aborted) failure = aiText('已停止生成','Generation stopped');
        finishThinking(false);
        paint();
        if (answer.trim()) {
          if (details && !manual) details.open = false;
          if (failure) aiRow('bot',failure);
          aiHistory = aiHistory.concat([{role:'user',content:question},{role:'assistant',content:answer}]).slice(-12);
        } else {
          if (details && reasoning) details.open = true;
          body.textContent = failure || aiText('模型未生成最终回答。','The model did not provide a final answer.');
        }
        aiScroll.scrollTop = aiScroll.scrollHeight;
        aiController = null; aiBusy = false; aiSendBtn.textContent = aiText('问原型','Ask');
      }
    }
  }
  `}

  function renderAiChips() {
    if (!aiChips) return;
    aiChips.textContent = '';
    var questions = lang === 'zh'
      ? ['当前页面的核心逻辑和 PRD 规则是什么？', '主要按钮点击后会触发什么流程？', '有哪些异常或空状态兜底规则？']
      : ['What are the core rules on this page?', 'What happens after clicking the main buttons?', 'What error or empty states are handled?'];
    questions.forEach(function(q) {
      var chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'ai-chip';
      chip.textContent = q;
      chip.addEventListener('click', function() { aiSend(q); });
      aiChips.appendChild(chip);
    });
  }

  function setAiDrawer(open) {
    if (!aiDrawer) return;
    aiDrawer.classList.toggle('open', open);
    aiBackdrop.classList.toggle('open', open);
    if (open) {
      closeActivePin();
      if (prdDrawer) setPrdDrawer(false);
      if (!aiStarted) {
        aiStarted = true;
        renderAiChips();
      }
    } else {
      try { aiInput.blur(); } catch (e) {}
    }
  }

  function mountToolbar(dock) {
    dock.insertAdjacentHTML('beforeend',
      '<button type="button" class="btn" id="vpBtn">' + prdText('手机视图', 'Mobile') + '</button>' +
      '<button type="button" class="btn" id="pinBtn">' + prdText('定点批注', 'Drop Pin') + '</button>' +
      '<button type="button" class="btn" id="prdBtn">' + prdText('PRD 规范', 'PRD Spec') + '</button>' +
      (shareAiChat ? '<button type="button" class="btn on" id="aiToggleBtn">' + prdText('问原型', 'Ask AI') + '</button>' : '') +
      '<button type="button" class="btn" id="lgBtn">' + prdText('EN', '中') + '</button>');
    reqSwitch = document.createElement('div');
    reqSwitch.className = 'req-switch';
    shadow.appendChild(reqSwitch);
    loadManifest();

    vpBtn = dock.querySelector('#vpBtn');
    pinBtn = dock.querySelector('#pinBtn');
    prdBtn = dock.querySelector('#prdBtn');
    aiBtn = dock.querySelector('#aiToggleBtn');
    var lgBtn = dock.querySelector('#lgBtn');

    syncViewportLayout();
    vpBtn.onclick = toggleMobileViewport;
    pinBtn.onclick = function() { setPinMode(!pinMode); };
    lgBtn.onclick = function() {
      lang = lang === 'zh' ? 'en' : 'zh';
      vpBtn.textContent = prdText('手机视图', 'Mobile');
      pinBtn.textContent = prdText('定点批注', 'Drop Pin');
      prdBtn.textContent = prdText('PRD 规范', 'PRD Spec');
      if (aiBtn) aiBtn.textContent = prdText('问原型', 'Ask AI');
      if (aiInput) {
        aiInput.placeholder = prdText('提问当前原型或 PRD 逻辑…', 'Ask about this prototype or PRD logic...');
      }
      if (aiSendBtn) aiSendBtn.textContent = aiBusy ? prdText('停止生成','Stop') : prdText('问原型', 'Ask');
      var clearChatButton = aiDrawer && aiDrawer.querySelector('#aiClear');
      if (clearChatButton) clearChatButton.textContent = prdText('清空会话','Clear chat');
      if (aiDrawer) {
        var aiTitleEl = aiDrawer.querySelector('#aiTitle');
        var aiScopeEl = aiDrawer.querySelector('#aiScope');
        if (aiTitleEl) aiTitleEl.textContent = prdText('原型与 PRD 问答', 'Prototype & PRD Q&A');
        if (aiScopeEl) aiScopeEl.textContent = prdText('当前页面: ', 'Page: ') + pagePath;
        renderAiChips();
      }
      lgBtn.textContent = prdText('EN', '中');
      renderPrdDrawer();
      renderPins();
      renderReqSwitch();
    };

    prdDrawer = document.createElement('div');
    prdDrawer.className = 'prd-drawer';
    prdDrawer.innerHTML =
      '<div class="prd-head"><strong>' + prdText('产品需求规范', 'Product Requirements') + '</strong>' +
      '<button type="button" class="prd-close" id="prdClose" aria-label="关闭">' + closeSvg + '</button></div>' +
      '<div class="prd-list"></div>';
    shadow.appendChild(prdDrawer);

    prdBtn.onclick = function() {
      setPrdDrawer(!prdDrawer.classList.contains('open'));
    };
    prdDrawer.querySelector('#prdClose').onclick = function() { setPrdDrawer(false); };
  }

  function mountAiBar() {
    var sparkSvg = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.5 14 9l5.5 2-5.5 2-2 5.5-2-5.5-5.5-2L10 9l2-5.5z"/></svg>';
    aiBackdrop = document.createElement('div');
    aiBackdrop.className = 'ai-backdrop';
    aiBackdrop.id = 'aiBackdrop';
    shadow.appendChild(aiBackdrop);
    var aiDock = document.createElement('div');
    aiDock.className = 'ai-spotlight-dock';
    aiDock.innerHTML =
      '<div class="ai-drawer" id="aiDrawer">' +
      '<div class="ai-head">' +
      '<div class="ai-head-left"><span class="ai-spark">' + sparkSvg + '</span>' +
      '<strong id="aiTitle">' + prdText('原型与 PRD 问答', 'Prototype & PRD Q&A') + '</strong>' +
      '<span class="ai-scope" id="aiScope">' + prdText('当前页面: ', 'Page: ') + pagePath.replace(/[<>&]/g, '') + '</span></div>' +
      '<button type="button" class="ai-chip" id="aiClear">' + prdText('清空会话','Clear chat') + '</button>' +
      '<button type="button" class="ai-close" id="aiClose" title="' + prdText('收起对话', 'Close') + '" aria-label="关闭">' + closeSvg + '</button>' +
      '</div>' +
      '<div class="ai-scroll" id="aiScroll">' +
      '<div class="ai-log" id="aiLog"></div>' +
      '<div class="ai-chips" id="aiChips"></div>' +
      '</div>' +
      '</div>' +
      '<form class="ai-form" id="aiForm">' +
      '<span class="ai-spark">' + sparkSvg + '</span>' +
      '<input class="ai-input" id="aiInput" maxlength="500" placeholder="' + prdText('提问当前原型或 PRD 逻辑…', 'Ask about this prototype or PRD logic...') + '" />' +
      '<span class="ai-kbd">⌘J</span>' +
      '<button type="submit" class="ai-send" id="aiSend">' + prdText('问原型', 'Ask') + '</button>' +
      '<button type="button" class="ai-bar-close" id="aiBarClose" title="' + prdText('隐藏提问栏', 'Hide ask bar') + '" aria-label="隐藏提问栏">' + closeSvg + '</button>' +
      '</form>';
    shadow.appendChild(aiDock);
    aiDockEl = aiDock;

    aiDrawer = aiDock.querySelector('#aiDrawer');
    aiScroll = aiDock.querySelector('#aiScroll');
    aiLog = aiDock.querySelector('#aiLog');
    aiInput = aiDock.querySelector('#aiInput');
    aiSendBtn = aiDock.querySelector('#aiSend');
    aiChips = aiDock.querySelector('#aiChips');
    var aiForm = aiDock.querySelector('#aiForm');
    aiSendBtn.addEventListener('click',function(event) { if (aiController) { event.preventDefault(); aiController.abort(); } });
    aiDock.querySelector('#aiClear').onclick = function() {
      var controller = aiController;
      aiController = null;
      if (controller) controller.abort();
      aiBusy = false; aiHistory = []; aiLog.textContent = ''; aiChips.style.display = ''; aiInput.value = '';
      aiSendBtn.textContent = aiText('问原型','Ask');
    };

    var reopenBtn = null;
    if (!shareToolbar) {
      reopenBtn = document.createElement('button');
      reopenBtn.type = 'button';
      reopenBtn.id = 'aiReopenBtn';
      reopenBtn.className = 'ai-reopen-pill hidden';
      reopenBtn.textContent = prdText('问原型', 'Ask AI');
      reopenBtn.onclick = function() { setAiBarVisible(true); setAiDrawer(true); if (aiInput) aiInput.focus(); };
      shadow.appendChild(reopenBtn);
    }

    ['pointerdown', 'mousedown', 'touchstart', 'click'].forEach(function(type) {
      [aiDrawer, aiForm, reopenBtn].forEach(function(panel) {
        if (panel) panel.addEventListener(type, function(e) { e.stopPropagation(); });
      });
      aiBackdrop.addEventListener(type, function(e) {
        e.preventDefault();
        e.stopPropagation();
        if (type === 'click') setAiDrawer(false);
      }, { passive: false });
    });
    aiBackdrop.addEventListener('touchend', function(e) {
      e.preventDefault();
      e.stopPropagation();
      setAiDrawer(false);
    }, { passive: false });

    syncVisualViewport();

    function setAiBarVisible(visible) {
      aiDock.classList.toggle('hidden', !visible);
      if (aiBtn) aiBtn.classList.toggle('on', visible);
      if (reopenBtn) reopenBtn.classList.toggle('hidden', visible);
      if (!visible) setAiDrawer(false);
      syncPinSheetDockOffset();
    }

    if (aiBtn) aiBtn.onclick = function() {
      var isHidden = aiDock.classList.contains('hidden');
      if (isHidden) {
        setAiBarVisible(true);
        setAiDrawer(true);
        if (aiInput) aiInput.focus();
      } else {
        setAiBarVisible(false);
      }
    };

    aiDock.querySelector('#aiBarClose').onclick = function() {
      setAiBarVisible(false);
    };

    aiInput.addEventListener('focus', function() { setAiDrawer(true); });
    aiInput.addEventListener('click', function() { setAiDrawer(true); });
    aiDock.querySelector('#aiClose').onclick = function() { setAiDrawer(false); };
    aiForm.addEventListener('submit', function(e) {
      e.preventDefault();
      var q = (aiInput.value || '').trim();
      if (!q) { setAiDrawer(true); return; }
      aiSend(q);
    });

    addRootListener(window, 'keydown', function(ev) {
      if (!isProtoRoot) return;
      if ((ev.metaKey || ev.ctrlKey) && ev.key && ev.key.toLowerCase() === 'j') {
        ev.preventDefault();
        setAiBarVisible(true);
        setAiDrawer(true);
        if (aiInput) aiInput.focus();
      } else if (ev.key === 'Escape') {
        setAiDrawer(false);
      }
    });
  }
  if (isProtoRoot && forcedBrand && !isClean && (!isTopFrame || isEmbed)) {
    var brand = document.createElement('div');
    brand.className = 'dock'; brand.textContent = 'Lingo AI'; shadow.appendChild(brand);
  }
  if (isProtoRoot && isTopFrame && !isClean && !isEmbed) {
    var gemSvg = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 2.2 19.8 8.4 17 19.6 12 22 7 19.6 4.2 8.4 12 2.2Z" fill="#10B981"/><path d="M12 2.2 16.2 9.4 12 13.8 7.8 9.4 12 2.2Z" fill="#A7F3D0" fill-opacity="0.85"/></svg>';
    var dock = document.createElement('div');
    dock.className = shareToolbar ? 'dock' : 'dock dock-badge-only';
    var homeHref = hasParentOrigin ? parentOrigin + '/' : '/';
    dock.innerHTML = '<a class="badge" href="' + homeHref.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') + '" target="_blank" rel="noopener noreferrer">' + gemSvg +
      (shareToolbar ? '<span>Lingo</span><span class="badge-ver">v' + version + '</span>' : '<span>' + prdText('灵果 AI','Lingo AI') + '</span>') + '</a>';
    shadow.appendChild(dock);
    if (shareToolbar) mountToolbar(dock);
    if (shareAiChat) mountAiBar();
    ['pointerdown','mousedown','touchstart','click'].forEach(function(type) {
      [dock, prdDrawer, reqSwitch].forEach(function(panel) {
        if (panel) panel.addEventListener(type, function(event) { event.stopPropagation(); });
      });
    });
  } else {
    if (isProtoRoot && isEmbed && window.parent !== window && parentTarget) {
      addRootListener(window, 'keydown', function(ev) {
        if (!isProtoRoot || !isEmbed) return;
        if ((ev.metaKey || ev.ctrlKey) && ev.key && ev.key.toLowerCase() === 'j') {
          ev.preventDefault();
          window.parent.postMessage({ type: 'LINGO_OPEN_REVIEW' }, parentTarget);
        }
      });
    }
  }

  syncPinSheetDockOffset();
  addRootListener(window, 'message', function(ev) {
    if (!isProtoRoot || !isEmbed || window.parent === window) return;
    if (ev.source !== window.parent || !(ev.origin === parentOrigin && parentOrigin || !opaqueOrigin && ev.origin === window.location.origin)) return;
    if (!ev.data || typeof ev.data !== 'object') return;
    if (ev.data.type === 'LINGO_SET_PIN_MODE' && typeof ev.data.enabled === 'boolean') {
      setPinMode(ev.data.enabled);
    } else if (ev.data.type === 'LINGO_RELOAD_PINS') {
      loadPins();
    } else if (ev.data.type === 'LINGO_FOCUS_PIN' && typeof ev.data.pinId === 'string' && ev.data.pinId) {
      requestFocusPin(ev.data.pinId);
    }
  });

  function mountHost() {
    if (!isProtoRoot) return;
    if (!document.documentElement.contains(host)) {
      document.documentElement.appendChild(host);
    }
  }
  mountHost();

  // Anti-tamper MutationObserver keeps watermark & host intact
  var guardObserver = null;
  var repairTimer = null;
  if (isProtoRoot && (watermarkOn || forcedBrand)) {
    var guardedStyle = 'all:initial!important;position:fixed!important;inset:0!important;transform:none!important;clip-path:none!important;filter:none!important;z-index:2147483646!important;display:block!important;visibility:visible!important;opacity:1!important;pointer-events:none!important;';
    host.style.cssText = guardedStyle;
    guardedStyle = host.style.cssText;
    function repairHost() {
      if (!isProtoRoot) return;
      if (host.parentNode !== document.documentElement) document.documentElement.appendChild(host);
      if (host.hasAttribute('hidden')) host.removeAttribute('hidden');
      if (host.hasAttribute('class')) host.removeAttribute('class');
      if (host.style.cssText !== guardedStyle) host.style.cssText = guardedStyle;
    }
    guardObserver = new MutationObserver(repairHost);
    guardObserver.observe(document.documentElement, { childList: true });
    guardObserver.observe(host, { attributes: true, attributeFilter: ['style','class','hidden'] });
    repairTimer = setInterval(function() {
      if (!isProtoRoot || document.hidden) return;
      repairHost();
      var css = window.getComputedStyle(host);
      if (css.display !== 'block' || css.visibility !== 'visible' || css.opacity !== '1' || css.position !== 'fixed' ||
          css.transform !== 'none' || css.clipPath !== 'none' || css.filter !== 'none' || css.zIndex !== '2147483646' ||
          [css.top,css.right,css.bottom,css.left].some(function(edge) { return edge !== '0px'; })) host.style.cssText = guardedStyle;
    }, Math.min(60000, Math.max(200, guardIntervalMs)));
  }

  rootUiCleanup = function() {
    if (repairTimer && typeof clearInterval === 'function') { clearInterval(repairTimer); repairTimer = null; }
    if (guardObserver && typeof guardObserver.disconnect === 'function') { guardObserver.disconnect(); guardObserver = null; }
    if (domObs && typeof domObs.disconnect === 'function') { domObs.disconnect(); domObs = null; }
    if (anchorResizeObs && typeof anchorResizeObs.disconnect === 'function') { anchorResizeObs.disconnect(); anchorResizeObs = null; }
    if (observedAnchors) observedAnchors.clear();
    if (heartbeatTimer && typeof clearInterval === 'function') { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    if (ovToastTimer) { clearTimeout(ovToastTimer); ovToastTimer = null; }
    if (hoverHideTimer) { clearTimeout(hoverHideTimer); hoverHideTimer = null; }
    while (rootCleanups.length) {
      var fn = rootCleanups.pop();
      try { if (typeof fn === 'function') fn(); } catch (e) {}
    }
    setPinMode(false);
    if (host && host.parentNode && typeof host.parentNode.removeChild === 'function') {
      host.parentNode.removeChild(host);
    } else if (host && typeof host.remove === 'function') {
      host.remove();
    }
    shadow = null;
  };
  if (!isProtoRoot) teardownRootUi();
})();`;

function overlayBuffer(): Buffer {
  if (__dirname.includes(`${path.sep}dist${path.sep}`)) {
    try { return fs.readFileSync(path.resolve(__dirname, '../gateway/overlay.min.js')); } catch {}
  }
  try {
    const code = require('esbuild').transformSync(OVERLAY_SCRIPT_SOURCE, { charset: 'utf8', supported: { 'template-literal': false }, legalComments: 'none' }).code;
    return Buffer.from(code.replace(/^ +/gm, ''));
  } catch { return Buffer.from(OVERLAY_SCRIPT_SOURCE); }
}
const OVERLAY_SCRIPT_BUFFER = overlayBuffer();
const OVERLAY_SCRIPT_GZIP = zlib.gzipSync(OVERLAY_SCRIPT_BUFFER, { level: 9 });
const OVERLAY_SCRIPT_BR = zlib.brotliCompressSync(OVERLAY_SCRIPT_BUFFER, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 8 } });
export const OVERLAY_SCRIPT_HASH = crypto.createHash('sha256').update(OVERLAY_SCRIPT_BUFFER).digest('hex').slice(0, 12);
const OVERLAY_ETAG_RAW = `"${OVERLAY_SCRIPT_HASH}"`;
const OVERLAY_ETAG_GZIP = `"${OVERLAY_SCRIPT_HASH}-gz"`;
const OVERLAY_ETAG_BR = `"${OVERLAY_SCRIPT_HASH}-br"`;

gatewayRouter.get('/__lingo_overlay.js', (req, res) => {
  res.locals.skipCompression = true;
  const versioned = typeof req.query.v === 'string' && req.query.v === OVERLAY_SCRIPT_HASH;
  const encoding = negotiateEncoding(req.get('Accept-Encoding'));
  res.vary('Accept-Encoding');
  if (!encoding) return res.status(406).end();
  const etag = encoding === 'br' ? OVERLAY_ETAG_BR : encoding === 'gzip' ? OVERLAY_ETAG_GZIP : OVERLAY_ETAG_RAW;
  const body = encoding === 'br' ? OVERLAY_SCRIPT_BR : encoding === 'gzip' ? OVERLAY_SCRIPT_GZIP : OVERLAY_SCRIPT_BUFFER;
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', versioned ? 'public, max-age=31536000, immutable' : 'no-cache');
  if (etagMatches(req.headers['if-none-match'], etag)) {
    return res.status(304).end();
  }
  if (encoding !== 'identity') {
    res.setHeader('Content-Encoding', encoding);
  }
  res.setHeader('Content-Length', String(body.length));
  return res.end(req.method === 'HEAD' ? undefined : body);
});

// 5. Safe Static Prototype Asset Streaming + HTML Overlay Injection: GET /s/:slug/*
gatewayRouter.get('/s/:slug/*', async (req, res) => {
  const project = await findActiveProject(req.params.slug);
  if (!project) {
    return res.status(404).send('Prototype not found');
  }
  if (!projectGate(req,res,project)) return;
  if (!res.locals.safePreview && project.expires_at && Date.now() > project.expires_at) {
    return res.status(410).send('Share link expired');
  }
  if (!res.locals.safePreview && !hasValidGateCookie(req, project)) {
    return res.redirect(302, `/p/${project.slug}`);
  }

  const wildcard = String((req.params as any)[0] || '');
  const mount = wildcard.match(/^__v([1-9]\d*)(?:\/([\s\S]*))?$/);
  const servedVersion = mount ? Number(mount[1]) : project.current_version;
  const verRow = await dbVersionRow(project, servedVersion);
  if (!verRow) {
    return res.status(404).send('Version assets missing');
  }

  const innerPath = (mount ? mount[2] : wildcard) || '';
  const wildcardPath = innerPath || verRow.entry_file || 'index.html';
  if (!isFileSafeRelativePath(wildcardPath.replace(/\/$/, ''))) return res.status(403).send('Forbidden path');
  const resolvedRoot = path.resolve(verRow.storage_dir);
  const targetFile = path.resolve(resolvedRoot, wildcardPath);
  if (!targetFile.startsWith(resolvedRoot + path.sep)) return res.status(403).send('Forbidden path');

  if (isIsolatedPreviewOrigin() && !res.locals.isIsolatedPublic && !res.locals.safePreview && !project.passcode_enabled) {
    return res.set('Cache-Control','no-store').redirect(302,`${httpOrigin(CONFIG.PREVIEW_ORIGIN)}${req.originalUrl}`);
  }
  res.locals.servedVersion = servedVersion;
  res.locals.versionedMount = !!mount;
  const mountPrefix = `/s/${encodeURIComponent(project.slug)}/__v${servedVersion}/`;
  const queryAt = req.originalUrl.indexOf('?');
  const querySuffix = queryAt >= 0 ? req.originalUrl.slice(queryAt) : '';
  if ((mount && !innerPath) || (!mount && res.locals.isIsolatedPublic)) {
    return res.set('Cache-Control','no-store').redirect(302,mountPrefix + wildcardPath.split('/').map(encodeURIComponent).join('/') + querySuffix);
  }

  const stat = await fs.promises.stat(targetFile).catch(() => null);
  if (stat?.isFile()) {
    return servePrototypeFile(res, targetFile, resolvedRoot, project, { stat });
  }

  if (stat?.isDirectory()) {
    const indexCandidate = path.join(targetFile, 'index.html');
    if ((await fs.promises.stat(indexCandidate).catch(() => null))?.isFile()) {
      if (!req.path.endsWith('/')) {
        return res.set('Cache-Control','no-store').redirect(302, `${req.path}/${querySuffix}`);
      }
      return servePrototypeFile(res, indexCandidate, resolvedRoot, project);
    }
  }

  // SPA History routing compatibility: `/s/:slug/orders/123` has no file on
  // disk. Serve the closest ancestor index.html (or the configured entry
  // file) with a <base> tag so relative `/assets` chunks still resolve after
  // a hard refresh. Asset-like requests (with an extension) keep their 404.
  if (!path.extname(wildcardPath)) {
    const fallback = await findSpaIndexFallback(resolvedRoot, wildcardPath, verRow.entry_file || 'index.html');
    if (fallback) {
      return servePrototypeFile(res, fallback.filePath, resolvedRoot, project, {
        baseHref: (mount ? mountPrefix : `/s/${encodeURIComponent(project.slug)}/`) + (fallback.baseRelDir ? fallback.baseRelDir.split('/').map(encodeURIComponent).join('/') + '/' : '')
      });
    }
  }

  return res.status(404).send('Asset not found');
});

/**
 * Root-absolute asset fallback for Vite/React/Vue bundles and runtime fetches
 * that still request `/assets/...` from the site root. The Referer header tells
 * us which hosted prototype issued the request.
 */
gatewayRouter.get(
  /^\/(?!admin(?:\/|$)|api(?:\/|$)|mcp(?:\/|$)|mcp-guide(?:\/|$)|skill\.md(?:$|[?#])|s(?:\/|$)|p(?:\/|$)|__lingo_overlay\.js(?:$|[?#])).*/i,
  async (req, res, next) => {
    const referer = req.get('referer');
    if (!referer) return next();

    let refererPath = '';
    try {
      const source = new URL(referer);
      if (normalizeHost(source.host) !== normalizeHost(req.get('host'))) return next();
      refererPath = decodeURIComponent(source.pathname);
    } catch {
      return next();
    }
    const match = refererPath.match(/^\/s\/([^/]+)\/(?:__v([1-9]\d*)\/)?(.*)$/);
    if (!match) return next();

    const project = await findActiveProject(match[1]);
    if (!project) return next();
    if (!projectGate(req,res,project,true)) return;
    if (!res.locals.safePreview && project.expires_at && Date.now() > project.expires_at) return next();
    if (!res.locals.safePreview && !hasValidGateCookie(req, project)) {
      return res.status(403).send('Forbidden');
    }

    res.locals.isRefererFallback = true;
    res.locals.servedVersion = match[2] ? Number(match[2]) : project.current_version;
    const verRow = await dbVersionRow(project,res.locals.servedVersion);
    if (!verRow) return next();

    let relPath = '';
    try {
      relPath = decodeURIComponent(req.path).replace(/^\/+/, '');
    } catch {
      return next();
    }
    if (!isFileSafeRelativePath(relPath)) return next();

    const resolvedRoot = path.resolve(verRow.storage_dir);
    const targetFile = path.resolve(resolvedRoot, relPath);
    if (!targetFile.startsWith(resolvedRoot + path.sep)) return next();
    const stat = await fs.promises.stat(targetFile).catch(() => null);
    if (!stat?.isFile()) return next();

    return servePrototypeFile(res, targetFile, resolvedRoot, project, { stat });
  }
);

async function findActiveProject(slug: string): Promise<any | null> {
  const db = await getDb();
  return resolveProjectBySlug(db, slug);
}

async function dbVersionRow(project: any, version = project.current_version): Promise<any | null> {
  if (!Number.isSafeInteger(version)) return null;
  const db = await getDb();
  return resolveProjectVersion(db, project, version);
}

async function findSpaIndexFallback(
  rootDir: string,
  requestPath: string,
  entryFile: string
): Promise<{ filePath: string; baseRelDir: string } | null> {
  const segments = requestPath.split('/').filter(Boolean);
  // Strip the trailing "route file" segment, then walk up toward the root.
  if (segments.length > 0) segments.pop();
  while (segments.length >= 0) {
    const dirRel = segments.join('/');
    const candidate = path.resolve(rootDir, dirRel, 'index.html');
    if (candidate.startsWith(rootDir + path.sep) && (await fs.promises.stat(candidate).catch(() => null))?.isFile()) {
      return { filePath: candidate, baseRelDir: dirRel };
    }
    if (segments.length === 0) break;
    segments.pop();
  }
  const entryPath = path.resolve(rootDir, entryFile);
  if (entryPath.startsWith(rootDir + path.sep) && (await fs.promises.stat(entryPath).catch(() => null))?.isFile()) {
    return { filePath: entryPath, baseRelDir: path.posix.dirname(entryFile) === '.' ? '' : path.posix.dirname(entryFile) };
  }
  return null;
}

async function servePrototypeFile(
  res: Response,
  filePath: string,
  rootDir: string,
  project: any,
  options: { baseHref?: string; stat?: fs.Stats } = {}
) {
  const [contained, snapshot, stat] = await Promise.all([relativeRealPath(filePath, rootDir), getConfigSnapshot(), options.stat ?? fs.promises.stat(filePath).catch(() => null)]);
  if (!stat?.isFile()) return res.status(404).end();
  if (!contained) return res.status(403).end();
  applySandboxHeaders(res, filePath, snapshot, project?.slug);

  const relPage = path.relative(rootDir, filePath).replace(/\\/g, '/');
  const key = `${filePath}\0${stat.mtimeMs}\0${stat.size}\0${relPage}`;

  if (/\.(html|htm)$/i.test(filePath)) {
    if (res.req.query.clean === '1' && !res.locals.safePreview) await attachOptionalUser(res.req as AuthedRequest, res, () => {});
    const rewrite = async () => {
      const rewritten = rewritePrototypeHtml(await fs.promises.readFile(filePath, 'utf8'), relPage);
      if (!res.locals.safePreview) return rewritten;
      const document = load(rewritten);
      document('meta[http-equiv]').filter((_,meta) => document(meta).attr('http-equiv')?.trim().toLowerCase()==='refresh').remove();
      document('style').each((_, el) => {
        const cssBody = document(el).html();
        if (cssBody) document(el).html(rewritePrototypeCss(cssBody, relPage));
      });
      document('[style]').each((_, el) => {
        const inlineCss = document(el).attr('style');
        if (inlineCss && inlineCss.includes('/')) document(el).attr('style', rewritePrototypeCss(inlineCss, relPage));
      });
      document('a[href], area[href]').each((_, el) => {
        const href = (document(el).attr('href') || '').trim();
        if (/^(?:https?:|\/\/|javascript:|vbscript:|data:|\/(?:admin|api|mcp|p|s)(?:\/|$|\?|#))/i.test(href)) {
          document(el).removeAttr('href');
        }
      });
      return document.html();
    };

    const quota = await getUserEffectiveQuota(project.owner_id);
    const cleanPolicy = String(snapshot.values['preview.clean_param_policy']);
    const guardInterval = Math.min(60000, Math.max(200, Number(snapshot.values['preview.watermark_guard_interval_ms']) || 1000));
    const owner = (res.req as AuthedRequest).user?.id === project.owner_id || res.req.cookies?.[`lingo_owner_${project.id}`] === signVisitorPasscodeCookie(project.id,`owner:${project.passcode}`);
    const canHide = !quota.brandBadgeForced && quota.hideBadgeAllowed && (project.hide_brand_badge || res.req.query.clean === '1' && (['any','always'].includes(cleanPolicy) || ['authors_only','owner_only'].includes(cleanPolicy) && owner || cleanPolicy === 'pro_only' && quota.planCode !== 'free'));
    const requestHost = res.req.get('host');
    const parentOrigin = httpOrigin(CONFIG.APP_ORIGIN) || (requestHost ? httpOrigin(`${res.req.protocol}://${requestHost}`) : '');
    const visitorCapToken = project.passcode_enabled ? signVisitorCapabilityToken(project.id, project.passcode) : '';
    const safeJson = (val: unknown) => JSON.stringify(val).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
    const shareToolbar = project.share_toolbar_enabled !== false;
    const shareAiChat = project.share_ai_chat_enabled !== false;
    const bootPayload = {
      shareToolbar, shareAiChat,
      projectId: String(project.id),
      slug: String(project.slug),
      version: String(res.locals.servedVersion),
      historical: res.locals.servedVersion !== project.current_version,
      pagePath: relPage,
      parentOrigin,
      clean: Boolean(canHide),
      forcedBrand: Boolean(quota.brandBadgeForced),
      watermark: Boolean(project.watermark_enabled),
      watermarkText: String(project.watermark_text || 'Lingo AI'),
      guardInterval
    };
    const inlineBootScript = visitorCapToken
      ? ''
      : `<script>(function(){var s=document.currentScript;try{var cfg=Object.assign(${safeJson(bootPayload)},{nativeFetch:typeof window.fetch==='function'?window.fetch.bind(window):null});Object.defineProperty(window,'__lingoOverlayBoot',{value:Object.freeze(cfg),writable:false,configurable:false,enumerable:false});}catch(e){}try{Object.defineProperty(window,'__LINGO_OVERLAY_MOUNTED__',{value:true,writable:false,configurable:false});}catch(e){}try{Object.defineProperty(window,'__LINGO_PROTO_SLUG__',{value:${safeJson(String(project.slug))},writable:false,configurable:false});}catch(e){}try{Object.defineProperty(window,'__LINGO_OVERLAY_VERSION__',{value:${safeJson(OVERLAY_PROTOCOL_VERSION)},writable:false,configurable:false});}catch(e){}if(s&&s.parentNode)s.parentNode.removeChild(s);})();</script>`;
    const overlayAttrs = visitorCapToken
      ? ` onerror="this.removeAttribute('data-visitor-token')"`
      : ' defer';
    const injectedTag = res.locals.safePreview ? '' : `${inlineBootScript}<script${overlayAttrs} src="/__lingo_overlay.js?v=${OVERLAY_SCRIPT_HASH}" data-visitor-token="${visitorCapToken}" data-parent-origin="${escapeHtml(parentOrigin)}" data-clean="${canHide ? 1 : 0}" data-forced-brand="${quota.brandBadgeForced ? 1 : 0}" data-project-id="${escapeHtml(
      project.id
    )}" data-lingo-slug="${escapeHtml(project.slug)}" data-version="${
      res.locals.servedVersion
    }" data-historical="${bootPayload.historical ? 1 : 0}" data-page="${escapeHtml(relPage)}" data-share-toolbar="${shareToolbar ? '1' : '0'}" data-share-ai-chat="${shareAiChat ? '1' : '0'}" data-watermark="${
      project.watermark_enabled ? '1' : '0'
    }" data-watermark-text="${escapeHtml(bootPayload.watermarkText)}" data-guard-interval="${guardInterval}"></script>`;

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    const fingerprint = crypto.createHash('sha256').update(injectedTag).update('\0').update(options.baseHref || '').digest('hex');
    return sendTextAsset(res, `${key}\0${fingerprint}\0${res.locals.safePreview ? 1 : 0}`, async () => {
      let html = await rewrite();
      if (!/<meta[^>]+name\s*=\s*["']viewport["']/i.test(html)) html = injectIntoHtmlHead(html, '<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">');
      if (options.baseHref) html = injectIntoHtmlHead(html, `<base href="${escapeHtml(options.baseHref)}">`);
      return Buffer.from(injectIntoHtmlHead(html, injectedTag));
    });
  }

  if (/\.css$/i.test(filePath)) {
    res.setHeader('Content-Type', 'text/css; charset=utf-8');
    return sendTextAsset(res, key, async () => Buffer.from(rewritePrototypeCss(await fs.promises.readFile(filePath, 'utf8'), relPage)));
  }

  if (res.locals.protectedAsset || res.locals.safePreview) return res.sendFile(filePath, { etag: false, lastModified: false });
  let derivative = null;
  if (CONFIG.DERIVATIVES_ENABLED && /\.(?:png|jpe?g)$/i.test(filePath) && stat.size > 65536) {
    res.vary('Accept');
    if (res.req.get('Accept')?.toLowerCase().split(',').some(media => media.split(';')[0].trim() === 'image/webp') && res.req.accepts('image/webp')) {
      derivative = await webpDerivative(filePath, stat);
    }
  }
  const delivered = derivative?.file ?? filePath;
  if (derivative) res.type('image/webp').set('ETag', derivative.etag);
  if (CONFIG.NGINX_ACCEL_PREFIX.startsWith('/') && /^public\b/i.test(String(res.getHeader('Cache-Control'))) && !/no-store/i.test(String(res.getHeader('Cache-Control'))) && !/\.xhtml$/i.test(filePath)) {
    const root = derivative ? path.join(CONFIG.DATA_DIR, 'derivatives') : CONFIG.STORAGE_DIR;
    const relative = await relativeRealPath(delivered, root);
    if (relative && !relative.split(path.sep).some(part => part.startsWith('.'))) {
      const prefix = derivative ? '/__accel_derived' : CONFIG.NGINX_ACCEL_PREFIX;
      const etag = derivative?.etag ?? `W/"${stat.size.toString(16)}-${stat.mtime.getTime().toString(16)}"`;
      res.type(path.extname(delivered)).set('ETag', etag);
      if (/\.(?:html?|css|m?js|json|svg|xml|txt|wasm|csv|map)$/i.test(delivered)) res.vary('Accept-Encoding');
      res.locals.skipCompression = true;
      if (etagMatches(res.req.get('If-None-Match'), etag)) return res.status(304).end();
      return res.set('X-Accel-Redirect', `${prefix}/${relative.split(path.sep).map(encodeURIComponent).join('/')}`).end();
    }
  }
  return res.sendFile(delivered);
}
