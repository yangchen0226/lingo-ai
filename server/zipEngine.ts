import fs from 'fs';
import path from 'path';
import AdmZip from 'adm-zip';
import * as cheerio from 'cheerio';
import { Tokenizer } from 'htmlparser2';
import { randomUUID } from 'crypto';
import { CONFIG } from './config';
import { checkDeadline, directory, extractEntry, sha256File } from './zipStream';
import { getConfigValue } from './configService';
import { getDb } from './db';
import { deriveRequirements, GENERIC_FOLDER_NAMES } from './requirements';


const ALLOWED_EXTENSIONS = new Set([
  '.html', '.htm', '.css', '.js', '.mjs', '.cjs', '.json',
  '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.txt', '.md', '.xml', '.pdf', '.mp4', '.webm', '.mp3', '.wav', '.map'
]);

const BLOCKED_SEGMENTS = new Set(['__MACOSX', '.git', '.svn', 'node_modules']);
const ENTRY_NAMES = new Set(['index.html', 'index.htm', 'start.html', 'home.html', 'main.html']);

export interface PanoramaNode {
  id: string;
  path: string;
  title: string;
  kind: 'entry' | 'page' | 'modal' | 'ai_edge';
  buttons: string[];
  inputs: string[];
  hasModal: boolean;
}

export interface PanoramaEdge {
  from: string;
  to: string;
  label?: string;
  kind: 'flow' | 'edge_case';
}

export interface PageDomDigest {
  path: string;
  title: string;
  headings: string[];
  buttons: string[];
  inputs: string[];
  tableHeaders: string[];
  linksTo: string[];
  textSnippet: string;
}

export interface SkipReport {
  skippedFiles: {path:string;reason:string}[]; skippedCount:number; skippedTruncated:boolean; ignoredCount:number;
}
export function skipReport({skippedFiles=[],skippedCount=0,skippedTruncated=false,ignoredCount=0}:Partial<SkipReport>={}):SkipReport {
  return {skippedFiles,skippedCount,skippedTruncated,ignoredCount};
}
export interface ExtractedPackageInfo extends SkipReport {
  archiveSha256: string;
  riskScore: number;
  scanStatus: 'clean' | 'flagged';
  scanDetail: string[];
  entryFile: string;
  fileCount: number;
  totalBytes: number;
  panorama: {
    nodes: PanoramaNode[];
    edges: PanoramaEdge[];
    requirements: import('./requirements').PanoramaRequirement[];
  };
  domDigest: PageDomDigest[];
}

/**
 * Unwraps single nested root folders if user zipped a wrapper folder (e.g. my-proto/index.html -> index.html)
 */
function unwrapNestedSingleFolder(destDir: string) {
  for (let depth = 0; depth < 3; depth++) {
    const items = fs.readdirSync(destDir);
    if (items.length === 1 && !/^[.]|[:\\/\x00-\x1f]/.test(items[0])) {
      const onlyPath = path.join(destDir, items[0]);
      if (fs.lstatSync(onlyPath).isDirectory()) {
        const subItems = fs.readdirSync(onlyPath);
        const tempMoveDir = `${destDir}__unwrap_${depth}`;
        fs.renameSync(onlyPath, tempMoveDir);
        for (const sub of subItems) {
          fs.renameSync(path.join(tempMoveDir, sub), path.join(destDir, sub));
        }
        fs.rmdirSync(tempMoveDir);
        continue;
      }
    }
    break;
  }
}

function collectAllFiles(dir: string, baseDir = dir): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectAllFiles(full, baseDir));
    } else if (entry.isFile()) {
      results.push(path.relative(baseDir, full).replace(/\\/g, '/'));
    }
  }
  return results;
}

function pickEntryHtml(htmlFiles: string[]): string {
  const priorityNames = ['index.html', 'index.htm', 'start.html', 'home.html', 'main.html'];
  // Sort shallowest first
  const sorted = [...htmlFiles].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  for (const pName of priorityNames) {
    const exactRoot = sorted.find(f => f.toLowerCase() === pName);
    if (exactRoot) return exactRoot;
  }
  for (const pName of priorityNames) {
    const nestedMatch = sorted.find(f => path.basename(f).toLowerCase() === pName);
    if (nestedMatch) return nestedMatch;
  }
  return sorted[0];
}

export async function extractAndAnalyzeUpload(
  fileBuffer: Buffer,
  originalFilename: string,
  destDir: string
): Promise<ExtractedPackageInfo> {
  const ingest = path.join(CONFIG.STORAGE_DIR,'.ingest');
  await fs.promises.mkdir(ingest,{recursive:true,mode:0o700});
  const tmp = path.join(ingest,randomUUID());
  try {
    await fs.promises.writeFile(tmp,fileBuffer,{flag:'wx',mode:0o600});
    return await extractAndAnalyzeFile(tmp,originalFilename,destDir);
  } finally { await fs.promises.rm(tmp,{force:true}); }
}

export async function extractAndAnalyzeFile(filePath:string, originalFilename:string, destDir:string):Promise<ExtractedPackageInfo> {
  const deadline = Date.now()+await getConfigValue<number>('upload.parse_timeout_ms');
  const archiveSha256 = await sha256File(filePath,deadline);
  const archiveBytes = (await fs.promises.stat(filePath)).size;
  const report = skipReport(), limit = await getConfigValue<number>('upload.skipped_report_limit');
  const db = await getDb();
  const blacklist = await db.query<{kind:string;value:string}>(`SELECT kind,value FROM risk_blacklists WHERE expires_at IS NULL OR expires_at > ?`, [Date.now()]);
  if (blacklist.some(item => item.kind === 'hash' && item.value.toLowerCase() === archiveSha256)) throw new Error('ARCHIVE_HASH_BLOCKED');
  const [single, total, ratio, depth, length, maxFiles, allowed, blocked, pages, elements, keywords, domains,blockedFilenames] = await Promise.all([
    getConfigValue<number>('upload.max_single_file_bytes'), getConfigValue<number>('upload.max_unzipped_bytes'), getConfigValue<number>('upload.max_compression_ratio'),
    getConfigValue<number>('upload.max_path_depth'), getConfigValue<number>('upload.max_path_length'), getConfigValue<number>('upload.max_zip_files'),
    getConfigValue<string[]>('upload.allowed_extensions'), getConfigValue<string[]>('upload.blocked_segments'), getConfigValue<number>('upload.parse_max_html_pages'),
    getConfigValue<Record<string,number>>('upload.parse_max_elements_per_page'), getConfigValue<string[]>('safety.blacklist_keywords'), getConfigValue<string[]>('safety.blacklist_domains'), getConfigValue<string[]>('upload.blocked_filenames')
  ]);
  const extensions = new Set((allowed ?? [...ALLOWED_EXTENSIONS]).map(ext => ext.toLowerCase()));
  const segments = new Set([...BLOCKED_SEGMENTS, ...blocked].map(segment => segment.toLowerCase()));
  const patterns=blockedFilenames.map(pattern => pattern.toLowerCase());
  const blockedName=(name:string) => patterns.some(pattern => path.posix.matchesGlob(path.posix.basename(name).toLowerCase(),pattern));
  if (blockedName(originalFilename)) throw new Error('UPLOAD_FILENAME_BLOCKED');
  const scanDetail = new Set<string>();
  const words = [...keywords, ...blacklist.filter(item => item.kind === 'keyword').map(item => item.value)].filter(Boolean).map(word => word.toLowerCase());
  const hosts = new Set([...domains, ...blacklist.filter(item => item.kind === 'domain').map(item => item.value)].map(host => host.toLowerCase()));
  function scan(text:string) {
    if (words.some(word => text.includes(word))) scanDetail.add('blacklisted_keyword');
    if (/coinhive|cryptonight|stratum\+tcp|webminepool/.test(text)) scanDetail.add('mining_signature');
    for (const match of text.matchAll(/(?:https?:)?\/\/([a-z0-9.-]{1,253})/g)) {
      const parts = match[1].split('.');
      if (parts.some((_, index) => hosts.has(parts.slice(index).join('.')))) scanDetail.add('blacklisted_domain');
      if (/^\d+\.\d+\.\d+\.\d+$/.test(match[1])) scanDetail.add('external_ip_link');
    }
  }
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  fs.mkdirSync(destDir);
  try {
  const lowerName = originalFilename.toLowerCase();
  let totalBytes = 0;
  let fileCount = 0;

  if (lowerName.endsWith('.html') || lowerName.endsWith('.htm')) {
    if (!extensions.has(path.extname(lowerName))) throw new Error('UNSUPPORTED_FORMAT');
    if (archiveBytes > Math.min(single, total)) {
      throw new Error('FILE_TOO_LARGE');
    }
    await fs.promises.copyFile(filePath,path.join(destDir,'index.html'),fs.constants.COPYFILE_EXCL);
    totalBytes = archiveBytes;
    fileCount = 1;
  } else if (lowerName.endsWith('.zip')) {
    const file=await fs.promises.open(filePath,'r');
    try {
      const archive=await directory(file,archiveBytes,Math.max(16000,maxFiles*8),deadline);
      const seen=new Set<string>(), directories=new Set<string>();
      let declared=0;
      for(const entry of archive.entries) {
        checkDeadline(deadline);
        const name=entry.name.replace(/\\/g,'/'), key=name.toLowerCase(), parts=key.split('/'), base=parts.at(-1)!;
        const type=(entry.attr>>>16)&0o170000;
        if(name.endsWith('/') || type===0o040000 || parts.includes('__macosx') || /^(?:\._|~\$|\.~lock\..*#$|\.ds_store$|thumbs\.db$|desktop\.ini$|ehthumbs\.db$)/i.test(base)) { report.ignoredCount++; continue; }
        if(/[\0:]/.test(name) || parts.some(part=>!part || part==='.' || part==='..')) throw new Error('ARCHIVE_PATH_TRAVERSAL');
        if(type===0o120000) throw new Error('ARCHIVE_SYMLINK');
        if(entry.flags&1 || ![0,8].includes(entry.method)) throw new Error('INVALID_ARCHIVE');
        const parents=parts.length<=depth && Buffer.byteLength(name)<=length ? parts.slice(0,-1).map((_,index)=>parts.slice(0,index+1).join('/')) : [];
        const reason=parts.some(part=>segments.has(part))?'blocked_dir':blockedName(base)?'blocked_filename':parts.some(part=>part.startsWith('.') && part!=='.well-known')?'hidden_path':
          !extensions.has(path.posix.extname(base))?'blocked_extension':Buffer.byteLength(name)>length?'path_too_long':parts.length>depth?'path_too_deep':
          seen.has(key)||directories.has(key)||parents.some(parent=>seen.has(parent))?'duplicate_path':null;
        if(reason) { report.skippedCount++; if(report.skippedFiles.length<limit) report.skippedFiles.push({path:name,reason}); else report.skippedTruncated=true; continue; }
        declared+=entry.size;
        if(entry.size>single || declared>total) throw new Error('ARCHIVE_UNZIPPED_TOO_LARGE');
        if((entry.size>65536 && entry.size>ratio*Math.max(1,entry.compressed)) || (declared>2**20 && declared>ratio*archiveBytes)) throw new Error('ARCHIVE_COMPRESSION_RATIO');
        seen.add(key); parents.forEach(parent=>directories.add(parent));
        if(++fileCount>maxFiles) throw new Error('TOO_MANY_FILES_IN_ARCHIVE');
        const target=path.resolve(destDir,name);
        if(!target.startsWith(path.resolve(destDir)+path.sep)) throw new Error('ARCHIVE_PATH_TRAVERSAL');
        await fs.promises.mkdir(path.dirname(target),{recursive:true});
        await extractEntry(file,entry,archive.offset,target,deadline);
        totalBytes+=entry.size;
      }
    } finally { await file.close(); }

    if (fileCount === 0) {
      fs.rmSync(destDir, { recursive: true, force: true });
      throw new Error('NO_VALID_STATIC_FILES');
    }
    unwrapNestedSingleFolder(destDir);
  } else {
    throw new Error('UNSUPPORTED_FORMAT');
  }

  const overlap=words.reduce((max,word)=>Math.max(max,word.length),270);
  for(const name of collectAllFiles(destDir).filter(name=>/\.(?:html?|[cm]?js)$/i.test(name))) {
    let carry='';
    for await(const chunk of fs.createReadStream(path.join(destDir,name),{encoding:'utf8',highWaterMark:65536})) {
      checkDeadline(deadline);
      const text=carry+chunk.toLowerCase(); scan(text); carry=text.slice(-overlap);
    }
  }
  const analysis = analyzeHtmlPages(destDir, pages, single, elements,deadline);
  checkDeadline(deadline);

  return {
    archiveSha256, riskScore: Math.min(100, scanDetail.size * 65), scanStatus: scanDetail.size ? 'flagged' : 'clean', scanDetail: [...scanDetail],
    fileCount,
    totalBytes,
    ...analysis,...report
  };
  } catch (error) {
    fs.rmSync(destDir, { recursive: true, force: true });
    throw error;
  }
}

export const extractAndAnalyzeZip = extractAndAnalyzeUpload;

type PackageAnalysis = Pick<ExtractedPackageInfo, 'entryFile' | 'panorama' | 'domDigest'>;

export async function reanalyzeExtractedDir(destDir: string): Promise<PackageAnalysis> {
  const realRoot = analysisRoot(destDir);
  const [pages, single, elements] = await Promise.all([
    getConfigValue<number>('upload.parse_max_html_pages'), getConfigValue<number>('upload.max_single_file_bytes'),
    getConfigValue<Record<string,number>>('upload.parse_max_elements_per_page')
  ]);
  return analyzeHtmlPages(realRoot, pages, single, elements);
}

function analysisRoot(destDir: string): string {
  try {
    if (fs.lstatSync(destDir).isDirectory()) return fs.realpathSync(destDir);
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code || '')) throw error;
  }
  throw new Error('NO_HTML_ENTRY_FOUND');
}

function resolveLocalFile(rawHref: string, relPath: string, files: Set<string>): string | null {
  let cleanHref = rawHref.split(/[?#]/, 1)[0];
  try { cleanHref = decodeURIComponent(cleanHref); } catch { /* keep literal percent signs */ }
  cleanHref = cleanHref.replace(/\\/g, '/').trim();
  if (!cleanHref || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(cleanHref)) return null;
  if (cleanHref.startsWith('/') && cleanHref.split('/').some(segment => segment === '..')) return null;
  const normalized = path.posix
    .normalize(cleanHref.startsWith('/') ? cleanHref : path.posix.join(path.posix.dirname(relPath), cleanHref))
    .replace(/^\/+/, '');
  return normalized !== '..' && !normalized.startsWith('../') && files.has(normalized) ? normalized : null;
}

export function resolveHtmlTarget(rawHref: string, relPath: string, htmlSet: Set<string>): string | null {
  const target = resolveLocalFile(rawHref, relPath, htmlSet);
  return target !== relPath ? target : null;
}

export function collectLinkTargets(rawHtml: string, relPath: string, htmlSet: Set<string>): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const raw of pageNavigation(rawHtml, relPath, 8000).links.keys()) {
    const target = resolveHtmlTarget(raw, relPath, htmlSet);
    if (!target) continue;
    const values = result.get(target) ?? [];
    values.push(raw);
    result.set(target, values);
  }
  return result;
}

function safeReadFilePrefix(realRoot: string, relPath: string, byteLimit: number): string {
  let fd: number | undefined;
  try {
    const candidate = path.resolve(realRoot, relPath);
    if (!candidate.startsWith(realRoot + path.sep)) return '';
    const resolved = fs.realpathSync(candidate);
    if (!resolved.startsWith(realRoot + path.sep) || candidate !== resolved) return '';
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return '';
    const prefix = Buffer.alloc(Math.min(byteLimit, stat.size));
    let offset = 0;
    while (offset < prefix.length) {
      const bytes = fs.readSync(fd, prefix, offset, prefix.length - offset, null);
      if (!bytes) break;
      offset += bytes;
    }
    return prefix.toString('utf8', 0, offset);
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function forEachScript(raw: string, visit: (src: string | undefined, body: string) => void) {
  let script = false;
  let noscript = false;
  let src: string | undefined;
  let type = '';
  let attribute = '';
  let value = '';
  let executable = false;
  const ignore = () => {};
  const parser = new Tokenizer({ decodeEntities: true }, {
    onopentagname(start, end) {
      const name = raw.slice(start, end).toLowerCase();
      if (name === 'noscript') noscript = true;
      script = !noscript && name === 'script';
      src = undefined;
      type = '';
    },
    onattribname(start, end) { attribute = script ? raw.slice(start, end).toLowerCase() : ''; value = ''; },
    onattribdata(start, end) { if (attribute === 'src' || attribute === 'type') value += raw.slice(start, end); },
    onattribentity(code) { if (attribute === 'src' || attribute === 'type') value += String.fromCodePoint(code); },
    onattribend() { if (attribute === 'src') src = value; if (attribute === 'type') type = value; },
    onopentagend() {
      const mime = type.split(';', 1)[0].trim();
      executable = script && (!mime || /^(?:module|(?:text|application)\/javascript)$/i.test(mime));
      if (executable && src !== undefined) visit(src, '');
    },
    ontext(start, end) { if (executable && src === undefined) visit(undefined, raw.slice(start, end)); },
    onclosetag(start, end) { executable = false; if (raw.slice(start, end).toLowerCase() === 'noscript') noscript = false; },
    onselfclosingtag() { if (script) this.onopentagend(0); executable = false; },
    onend: ignore, ontextentity: ignore, oncomment: ignore, oncdata: ignore, ondeclaration: ignore, onprocessinginstruction: ignore
  });
  parser.write(raw);
  parser.end();
}

export function extractLocalScriptRefs(rawHtml: string, htmlRelPath: string, fileSet: Set<string>): string[] {
  const refs = new Set<string>();
  forEachScript(rawHtml, src => { if (src) addScriptRef(src, htmlRelPath, fileSet, refs); });
  return [...refs];
}

function addScriptRef(src: string, owner: string, files: Set<string>, refs: Set<string>) {
  const file = resolveLocalFile(src, owner, files);
  if (file && /\.[cm]?js$/i.test(file)) refs.add(file);
}

type LinkMap = Map<string, Set<string>>;

function addLink(links: LinkMap, href: string, label = '') {
  const labels = links.get(href) ?? new Set<string>();
  if (label && labels.size < 2) labels.add(label);
  links.set(href, labels);
}

function scanMarkupLiteral(markup: string, links: LinkMap) {
  if (!/\b(?:href|data-target)\s*=/i.test(markup)) return;
  if (/^\s*(?:href|data-href|data-target)\s*=/i.test(markup)) markup = '<a ' + markup;
  if (!markup.includes('<')) return;
  let targets: string[] = [];
  let labelText = '';
  let tag = '';
  const finish = () => {
    const label = Array.from(labelText.replace(/\x00/g, '').replace(/\s+/g, ' ').trim()).slice(0, 24).join('');
    for (const href of targets) addLink(links, href, /[\p{L}\p{N}]/u.test(label) ? label : '');
    targets = [];
    labelText = '';
  };
  let openingTag = '';
  let hasTarget = false;
  let navAttribute = false;
  let attributeValue = '';
  const ignore = () => {};
  const parser = new Tokenizer({ decodeEntities: true }, {
    onopentagname(start, end) { openingTag = markup.slice(start, end).toLowerCase(); hasTarget = false; },
    onattribname(start, end) { navAttribute = /^(?:href|data-href|data-target)$/i.test(markup.slice(start, end)); attributeValue = ''; },
    onattribdata(start, end) { if (navAttribute) attributeValue += markup.slice(start, end); },
    onattribentity(code) { if (navAttribute) attributeValue += String.fromCodePoint(code); },
    onattribend() {
      if (!navAttribute || !attributeValue) return;
      if (!hasTarget) { finish(); tag = openingTag; hasTarget = true; }
      targets.push(attributeValue);
    },
    ontext(start, end) { if (targets.length && labelText.length < 128) labelText += markup.slice(start, Math.min(end, start + 128 - labelText.length)); },
    ontextentity(code) { if (targets.length && labelText.length < 128) labelText += String.fromCodePoint(code); },
    onclosetag(start, end) { if (markup.slice(start, end).toLowerCase() === tag) finish(); },
    onend: finish, onselfclosingtag() { if (hasTarget) finish(); }, onopentagend: ignore, oncomment: ignore,
    oncdata: ignore, ondeclaration: ignore, onprocessinginstruction: ignore
  });
  parser.write(markup);
  parser.end();
}

const regexPredecessors = new Set('( [ { , ; : ? = == === != !== + - * / % ! & | ^ ~ < > ${ => return case throw typeof void delete in instanceof new of await yield else do'.split(' '));
const ignoredCalls = new Set(['querySelector', 'querySelectorAll', 'matches', 'closest', 'endsWith', 'includes', 'indexOf']);
const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t', f: '\f', v: '\v', '0': '\0' };

function scanNavigationScript(source: string) {
  const unguardedLinks: LinkMap = new Map();
  const guardedLinks = new Map<string, LinkMap>();
  const scopeGuards: Array<string | null> = [null];
  const currentLinks = () => {
    const guard = scopeGuards.at(-1);
    if (!guard) return unguardedLinks;
    if (!guardedLinks.has(guard)) guardedLinks.set(guard, new Map());
    return guardedLinks.get(guard)!;
  };
  const ignoredArgs: boolean[] = [];
  const history: string[] = [];
  const record = (token: string) => {
    history.push(token);
    if (history.length > 32) history.shift();
  };
  const last = (offset = 1) => history[history.length - offset];
  const ignoredContext = () => ignoredArgs.at(-1) || ['==', '===', '!=', '!==', 'case'].includes(last()) ||
    (['download', '"download"'].includes(last(2)) && [':', '='].includes(last())) ||
    (last() === '=' && last(2) === ']' && last(3) === '"download"') ||
    (last() === ',' && last(2) === '"download"' && last(3) === '(' && last(4) === 'setAttribute');
  const comparisonAhead = /\s*(?:==|!=)/y;
  let fragments: string[] = [];
  const flush = () => {
    if (fragments.length) scanMarkupLiteral(fragments.join(''), currentLinks());
    fragments = [];
  };
  function literal(text: string, ignored: boolean, continuation: boolean) {
    if (!continuation) flush();
    comparisonAhead.lastIndex = cursor;
    if (ignored || comparisonAhead.test(source)) return;
    const value = text.trim();
    if (/^[^\s<>"'`?#\x00]+\.html?(?:[?#][^\s<>"'`]*)?$/i.test(value)) addLink(currentLinks(), value);
    if (fragments.length || value.includes('<') || /^(?:href|data-href|data-target)\s*=/i.test(value)) fragments.push(text);
  }
  const word = /[\w$]+/y;
  const templates: { parts: string[]; braces: number; ignored: boolean; continuation: boolean }[] = [];
  let cursor = 0;
  while (cursor < source.length) {
    const current = source[cursor];
    const template = templates.at(-1);
    const templateText = template && template.braces === 0;
    if (templateText || current === '"' || current === "'") {
      const quote = templateText ? '`' : current;
      if (!templateText) cursor++;
      let text = '';
      let interpolation = false;
      while (cursor < source.length) {
        const char = source[cursor++];
        if (char === quote) break;
        if (!templateText && (char === '\n' || char === '\r')) break;
        if (char === '\\' && cursor < source.length) {
          const escaped = source[cursor++];
          if (escaped === '\r' && source[cursor] === '\n') cursor++;
          if (escaped !== '\r' && escaped !== '\n') text += escapes[escaped] ?? escaped;
          continue;
        }
        if (templateText && char === '$' && source[cursor] === '{') {
          cursor++;
          template.braces = 1;
          template.parts.push(text, '\x00');
          interpolation = true;
          record('${');
          break;
        }
        text += char;
      }
      if (interpolation) continue;
      if (templateText) {
        templates.pop();
        template.parts.push(text);
        literal(template.parts.join(''), template.ignored, template.continuation);
      } else {
        literal(text, ignoredContext(), last() === '+');
      }
      record(text.length <= 128 ? JSON.stringify(text) : 'literal');
      continue;
    }
    cursor++;
    if (/\s/.test(current)) continue;
    if (current === '/' && source[cursor] === '/') {
      while (cursor < source.length && !/[\r\n\u2028\u2029]/.test(source[cursor])) cursor++;
      continue;
    }
    if (current === '/' && source[cursor] === '*') {
      const end = source.indexOf('*/', cursor + 1);
      cursor = end < 0 ? source.length : end + 2;
      continue;
    }
    if (current === '/' && (!history.length || regexPredecessors.has(last()))) {
      let inClass = false;
      while (cursor < source.length) {
        const char = source[cursor++];
        if (char === '\r' || char === '\n') break;
        if (char === '\\') { if (cursor < source.length) cursor++; continue; }
        if (char === '[') inClass = true;
        if (char === ']') inClass = false;
        if (char === '/' && !inClass) {
          while (cursor < source.length && /[a-z]/.test(source[cursor])) cursor++;
          break;
        }
      }
      record('regex');
      continue;
    }
    if (current === '`') {
      templates.push({ parts: [], braces: 0, ignored: ignoredContext(), continuation: last() === '+' });
      continue;
    }
    if (current === '{') {
      flush();
      if (template) template.braces++;
      scopeGuards.push(scopeGuards.at(-1) ?? null);
    } else if (current === '}') {
      if (template && --template.braces === 0) { record('}'); continue; }
      flush();
      if (scopeGuards.length > 1) scopeGuards.pop();
    }
    let token = current;
    if (/[\w$]/.test(current)) {
      word.lastIndex = cursor - 1;
      token = word.exec(source)![0];
      cursor = word.lastIndex;
    } else if ((current === '?' && source[cursor] === '.') || (current === '=' && source[cursor] === '>') ||
               (['+', '-'].includes(current) && source[cursor] === current)) {
      token += source[cursor++];
    } else if ((current === '=' || current === '!') && source[cursor] === '=') {
      token += source[cursor++];
      if (source[cursor] === '=') token += source[cursor++];
    }
    if (token === '(') ignoredArgs.push(Boolean(ignoredArgs.at(-1) || ignoredCalls.has(last()) || (last() === '?.' && ignoredCalls.has(last(2)))));
    if (token === ')') ignoredArgs.pop();
    if (token === 'return') {
      const guard = history.join(' ').match(/(?:^| )if \( (?:[\w$]+ \??\. )*(?:dataset \??\. page|getAttribute (?:\?\. )?\( "data-page" \)) !==? "([\w-]+)" \)( \{)?$/);
      if (guard) {
        flush();
        const key = guard[1].toLowerCase();
        scopeGuards[scopeGuards.length - 1] = key;
        if (guard[2]) scopeGuards[scopeGuards.length - 2] = key;
      }
    }
    if (token === ';') flush();
    record(token.length <= 128 ? token : 'identifier');
  }
  flush();
  return { unguardedLinks, guardedLinks };
}

function extractOnclickTargets(handler: string): string[] {
  return [...handler.matchAll(/["']([^"'<>?#]+\.html?(?:[?#][^"'<>]*)?)["']/gi)].map(match => match[1]);
}

function boundedMarkup(raw: string, maxNodes: number) {
  let count = 0;
  for (const tag of raw.matchAll(/</g)) {
    if (++count > maxNodes) return raw.slice(0, tag.index);
  }
  return raw;
}

function pageNavigation(raw: string, owner: string, maxNodes: number, files?: Set<string>) {
  const $ = cheerio.load(boundedMarkup(raw, maxNodes));
  const stem = path.posix.parse(owner).name;
  const keys = new Set([stem, $('body').attr('data-page') || ''].map(key => key.trim().toLowerCase()).filter(Boolean));
  const title = $('title').first().text().trim() || stem;
  const refs = new Set<string>();
  const links: LinkMap = new Map();
  forEachScript(raw, (src, source) => {
    if (src !== undefined) {
      if (src && files) addScriptRef(src, owner, files, refs);
      return;
    }
    const script = scanNavigationScript(source);
    for (const candidates of [script.unguardedLinks, ...[...keys].map(key => script.guardedLinks.get(key))]) {
      if (!candidates) continue;
      for (const [href, labels] of candidates) {
        addLink(links, href);
        for (const label of labels) addLink(links, href, label);
      }
    }
  });
  $('script, style, noscript').remove();
  $('a[href], [data-href], [data-target], [onclick]').each((_, element) => {
    const node = $(element);
    const label = (node.text().trim() || node.attr('title') || node.attr('aria-label') || node.attr('value') || '').replace(/\s+/g, ' ').slice(0, 24);
    const targets = ['href', 'data-href', 'data-target'].map(attr => node.attr(attr));
    for (const href of [...targets, ...extractOnclickTargets(node.attr('onclick') || '')]) {
      if (href) addLink(links, href, label);
    }
  });
  return { links, refs, keys, title };
}

function folderKey(file: string) {
  const top = file.includes('/') ? file.split('/', 1)[0] : '';
  return top && !GENERIC_FOLDER_NAMES.has(top.toLowerCase()) ? top : '';
}

function buildNavigationGraph(realRoot: string, files: string[], htmlFiles: string[], single: number, htmlLimit: number, maxNodes: number, deadline:number) {
  const fileSet = new Set(files);
  const htmlSet = new Set(htmlFiles);
  const links = new Map<string, LinkMap>();
  const owners = new Map<string, Set<string>>();
  const pageKeys = new Map<string, Set<string>>();
  const nodes: PanoramaNode[] = [];
  const folderPages = new Map<string, Set<string>>();
  const assign = (owner: string, candidates: LinkMap, group?: Set<string>, preview?: PanoramaEdge[]) => {
    const targets = links.get(owner)!;
    for (const [href, labels] of candidates) {
      const target = resolveHtmlTarget(href, owner, htmlSet);
      if (!target || (group && !group.has(target))) continue;
      if (preview) { preview.push({ from: owner, to: target, kind: 'flow' }); continue; }
      addLink(targets, target);
      for (const label of labels) addLink(targets, target, label);
    }
  };
  for (const owner of htmlFiles) {
    checkDeadline(deadline);
    const raw = safeReadFilePrefix(realRoot, owner, htmlLimit);
    const page = pageNavigation(raw, owner, maxNodes, fileSet);
    const folder = folderKey(owner);
    if (!folderPages.has(folder)) folderPages.set(folder, new Set());
    folderPages.get(folder)!.add(owner);
    nodes.push({ id: owner, path: owner, title: page.title, kind: 'page', buttons: [], inputs: [], hasModal: false });
    pageKeys.set(owner, page.keys);
    links.set(owner, new Map());
    for (const file of page.refs) {
      const pages = owners.get(file) ?? new Set<string>();
      pages.add(owner);
      owners.set(file, pages);
    }
    assign(owner, page.links);
  }
  let entryFile = pickEntryHtml(htmlFiles);
  const shells: { group: Set<string>; allowed: Set<string>; candidates: LinkMap }[] = [];
  const priority = (pages: Set<string>) => Number(pages.has(entryFile)) + Number(pages.size > 1);
  const orderedScripts = [...owners].sort(([, left], [, right]) => priority(right) - priority(left) || right.size - left.size);
  for (const [file, pages] of orderedScripts.slice(0, 64)) {
    checkDeadline(deadline);
    const script = scanNavigationScript(safeReadFilePrefix(realRoot, file, Math.min(single, 256 * 1024)));
    const groups = new Map<string, Set<string>>();
    for (const owner of pages) {
      for (const key of pageKeys.get(owner)!) {
        const guarded = script.guardedLinks.get(key);
        if (guarded) assign(owner, guarded);
      }
      const folder = folderKey(owner);
      if (!groups.has(folder)) groups.set(folder, new Set());
      groups.get(folder)!.add(owner);
    }
    const domainSize = groups.size === 1 ? folderPages.get(groups.keys().next().value!)!.size : htmlFiles.length;
    const threshold = Math.max(2, Math.floor(domainSize * 0.45));
    if (pages.size <= threshold) {
      for (const owner of pages) assign(owner, script.unguardedLinks);
    } else {
      for (const [folder, group] of groups) shells.push({ group, allowed: folderPages.get(folder)!, candidates: script.unguardedLinks });
    }
  }
  const assignShells = (entry: string, preview?: PanoramaEdge[]) => {
    for (const { group, allowed, candidates } of shells) {
      const members = [...group].sort();
      const named = members.filter(owner => ENTRY_NAMES.has(path.posix.basename(owner).toLowerCase()));
      const hub = group.has(entry) ? entry : named.sort((left, right) => left.split('/').length - right.split('/').length)[0] ?? members[0];
      assign(hub, candidates, allowed, preview);
    }
  };
  const flowEdges = (): PanoramaEdge[] => [...links].flatMap(([from, targets]) => [...targets.keys()].map(to => ({ from, to, kind: 'flow' as const })));
  if (!htmlFiles.some(file => ENTRY_NAMES.has(path.posix.basename(file).toLowerCase()))) {
    const edges = flowEdges();
    if (!edges.length) assignShells('', edges);
    entryFile = deriveRequirements({ nodes, edges }, '')[0]?.entryPath || entryFile;
  }
  assignShells(entryFile);
  return { nodes, links, entryFile, flowEdges };
}

function analyzeHtmlPages(destDir: string, pages:number, single:number, elements:Record<string,number>,deadline=Infinity): PackageAnalysis {
  const realRoot = analysisRoot(destDir);
  const files = collectAllFiles(realRoot).sort();
  const htmlFiles = files.filter(file => /\.html?$/i.test(file));
  if (!htmlFiles.length) throw new Error('NO_HTML_ENTRY_FOUND');
  const htmlLimit = Math.min(single, elements.maxBytes ?? 2**20);
  const maxNodes = elements.maxNodes ?? 8000;
  const graph = buildNavigationGraph(realRoot, files, htmlFiles, single, htmlLimit, maxNodes,deadline);
  const { entryFile } = graph;
  let selectedFiles: string[];
  if (htmlFiles.length <= pages) {
    selectedFiles = htmlFiles;
  } else {
    const candidates = deriveRequirements({ nodes: graph.nodes, edges: graph.flowEdges() }, entryFile);
    const chosen = new Set<string>();
    const orderedGroups = candidates.slice(0, pages);
    for (const requirement of orderedGroups) chosen.add(requirement.entryPath);
    let remaining = Math.max(0, pages - chosen.size);
    let cursor = 0;
    while (remaining > 0 && orderedGroups.length) {
      const requirement = orderedGroups[cursor % orderedGroups.length];
      const next = requirement.pagePaths.find(pagePath => !chosen.has(pagePath));
      if (next) { chosen.add(next); remaining--; }
      cursor++;
      if (cursor > pages * Math.max(1, orderedGroups.length) * 2) break;
    }
    chosen.add(entryFile);
    selectedFiles = htmlFiles.filter(file => chosen.has(file));
    if (selectedFiles.length > pages) selectedFiles = [entryFile, ...selectedFiles.filter(file => file !== entryFile)].slice(0, pages);
  }
  const cappedHtml = [entryFile, ...selectedFiles.filter(file => file !== entryFile)].slice(0, pages);
  // Keep the entry view first so PRD synthesis anchors on the real entry page
  // instead of whichever file the archive happened to list first.
  const orderedHtml = cappedHtml.includes(entryFile)
    ? [entryFile, ...cappedHtml.filter(file => file !== entryFile)]
    : cappedHtml;
  const htmlSet = new Set(cappedHtml);
  const digests: PageDomDigest[] = [];
  const nodes: PanoramaNode[] = [];
  const edges: PanoramaEdge[] = [];

  for (const relPath of orderedHtml) {
    checkDeadline(deadline);
    const raw = boundedMarkup(safeReadFilePrefix(realRoot, relPath, htmlLimit), maxNodes);
    const $ = cheerio.load(raw);
    $('script, style, noscript').remove();

    const rawTitle =
      $('title').first().text().trim() ||
      $('h1').first().text().trim() ||
      $('h2').first().text().trim() ||
      path.basename(relPath, path.extname(relPath));

    const headings = $('h1, h2, h3')
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean)
      .slice(0, elements.headings);

    const buttons = $('button, [role="button"], input[type="submit"], .btn')
      .map((_, el) => ($(el).text().trim() || $(el).attr('value') || '').trim())
      .get()
      .filter(Boolean)
      .slice(0, elements.buttons);

    const inputs = $('input, select, textarea')
      .map((_, el) => {
        const ph = $(el).attr('placeholder') || $(el).attr('name') || $(el).attr('aria-label') || $(el).attr('type') || '';
        return ph.trim();
      })
      .get()
      .filter(v => v && v !== 'hidden')
      .slice(0, elements.inputs);

    const tableHeaders = $('th')
      .map((_, el) => $(el).text().trim())
      .get()
      .filter(Boolean)
      .slice(0, elements.headers);

    const hasModal = $('[role="dialog"], .modal, [class*="modal"], [id*="modal"], [class*="drawer"]').length > 0;

    const linkLabels = graph.links.get(relPath)!;
    const linksTo = [...linkLabels.keys()].filter(target => htmlSet.has(target));

    const textSnippet = $('body').text().replace(/\s+/g, ' ').trim().slice(0, 320);

    digests.push({
      path: relPath,
      title: rawTitle.slice(0, 48),
      headings,
      buttons,
      inputs,
      tableHeaders,
      linksTo,
      textSnippet
    });

    const isModalFile = /modal|dialog|confirm|drawer|popup/i.test(relPath) || (hasModal && relPath !== entryFile);
    nodes.push({
      id: relPath,
      path: relPath,
      title: rawTitle.slice(0, 40),
      kind: relPath === entryFile ? 'entry' : isModalFile ? 'modal' : 'page',
      buttons: buttons.slice(0, 4),
      inputs: inputs.slice(0, 4),
      hasModal
    });

    for (const target of linksTo) {
      const labels = [...(linkLabels.get(target) || [])];
      edges.push({
        from: relPath,
        to: target,
        kind: 'flow',
        ...(labels.length > 0 ? { label: labels.slice(0, 2).join(' / ') } : {})
      });
    }
  }

  // If single-page HTML or no explicit multi-page hrefs, synthesize logical states from DOM sections/modals
  if (nodes.length === 1 && digests[0]) {
    const root = digests[0];
    if (root.inputs.length > 0) {
      nodes.push({
        id: '__state_form',
        path: root.path,
        title: root.buttons[0] ? `${root.buttons[0]} · 交互态` : '表单校验与提交态',
        kind: 'modal',
        buttons: root.buttons.slice(0, 3),
        inputs: root.inputs.slice(0, 3),
        hasModal: true
      });
      edges.push({ from: root.path, to: '__state_form', kind: 'flow' });
    }
  }

  // Always add an intelligent AI Edge-Case guard node for completeness
  const anchorNode = nodes.find(n => n.id === entryFile) || nodes[0];
  if (anchorNode && nodes.length < 12) {
    const aiNodeId = '__ai_edge_guard';
    nodes.push({
      id: aiNodeId,
      path: anchorNode.path,
      title: '空状态与超限拦截 (AI 补全)',
      kind: 'ai_edge',
      buttons: ['重置筛选', '二次确认'],
      inputs: [],
      hasModal: true
    });
    edges.push({ from: anchorNode.id, to: aiNodeId, kind: 'edge_case' });
  }

  return { entryFile, panorama: { nodes, edges, requirements: deriveRequirements({ nodes, edges }, entryFile) }, domDigest: digests };
}

/**
 * Generates a realistic 3-page interactive CRM HTML Zip buffer for 1-click sample trials
 */
export function buildSamplePrototypeZip(): Buffer {
  const zip = new AdmZip();

  zip.addFile(
    'index.html',
    Buffer.from(
      `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>客户公海池 · CRM 中台原型</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, "PingFang SC", sans-serif; margin: 0; min-height: 100vh; min-height: 100dvh; background: #F8FAFC; color: #0F172A; padding: 28px; }
  .wrap { max-width: 880px; width: 100%; margin: 0 auto; background: #FFF; border: 1px solid #E2E8F0; border-radius: 16px; padding: 24px; box-shadow: 0 8px 24px rgba(15,23,42,0.04); }
  .top { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; padding-bottom: 16px; border-bottom: 1px solid #F1F5F9; }
  h1 { font-size: 18px; margin: 0; }
  .actions { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; max-width: 100%; }
  .search { height: 34px; border: 1px solid #CBD5E1; border-radius: 8px; padding: 0 12px; font-size: 13px; min-width: 0; max-width: 100%; }
  .btn { height: 34px; padding: 0 14px; border-radius: 8px; border: none; background: #10B981; color: #FFF; font-weight: 600; font-size: 13px; cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; justify-content: center; white-space: nowrap; max-width: 100%; }
  .btn-sec { background: #F1F5F9; color: #334155; }
  .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin: 18px 0; }
  .kpi { background: #F8FAFC; border: 1px solid #F1F5F9; border-radius: 12px; padding: 14px; min-width: 0; }
  .kpi span { font-size: 12px; color: #64748B; }
  .kpi strong { display: block; font-size: 22px; margin-top: 4px; }
  .table-wrap { width: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; scrollbar-width: none; -ms-overflow-style: none; }
  .table-wrap::-webkit-scrollbar { display: none; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 12px 10px; border-bottom: 1px solid #F1F5F9; white-space: nowrap; }
  th { color: #64748B; font-weight: 500; }
  .tag-warn { background: #FEF3C7; color: #B45309; padding: 2px 8px; border-radius: 99px; font-size: 11px; }
  @media (max-width: 640px) {
    body { padding: calc(64px + env(safe-area-inset-top)) 12px calc(84px + env(safe-area-inset-bottom)); }
    .wrap { padding: 16px; border-radius: 14px; }
    .top { flex-direction: column; align-items: stretch; }
    .actions { width: 100%; gap: 8px; }
    .search { width: 100%; height: 40px; font-size: 16px; }
    .btn { flex: 1 1 auto; min-height: 38px; padding: 0 12px; font-size: 12.5px; }
    .kpis { grid-template-columns: 1fr; gap: 8px; margin: 14px 0; }
    .kpi { display: flex; align-items: center; justify-content: space-between; padding: 12px 14px; }
    .kpi strong { margin-top: 0; font-size: 18px; }
    table { min-width: 460px; }
  }
</style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <h1>客户公海池管理</h1>
      <div class="actions">
        <input class="search" placeholder="搜索企业名称或负责人手机号" />
        <a class="btn btn-sec" href="detail.html">查看线索详情</a>
        <a class="btn" href="confirm-modal.html">批量分配 (已选 52 条)</a>
      </div>
    </div>
    <div class="kpis">
      <div class="kpi"><span>公海待认领线索</span><strong>1,284</strong></div>
      <div class="kpi"><span>4h 内临期回收预警</span><strong style="color:#D97706">39</strong></div>
      <div class="kpi"><span>本周转化签约率</span><strong style="color:#059669">24.8%</strong></div>
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>企业客户名称</th><th>线索来源</th><th>意向等级</th><th>保护期倒计时</th></tr></thead>
        <tbody>
          <tr><td>星辰智造科技有限公司</td><td>官网留资</td><td>A级高潜</td><td><span class="tag-warn">剩 2 小时自动回收</span></td></tr>
          <tr><td>云端未来新零售集团</td><td>行业峰会</td><td>A级高潜</td><td>剩 18 小时</td></tr>
          <tr><td>极光精密半导体有限公司</td><td>渠道转介绍</td><td>B级跟进</td><td>剩 3 天</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</body>
</html>`,
      'utf8'
    )
  );

  zip.addFile(
    'detail.html',
    Buffer.from(
      `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>线索 360° 详情抽屉</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, "PingFang SC", sans-serif; margin: 0; min-height: 100vh; min-height: 100dvh; background: #F8FAFC; color: #0F172A; padding: 28px; }
  .card { width: 100%; max-width: 680px; margin: 0 auto; background: #FFF; padding: 24px; border-radius: 16px; border: 1px solid #E2E8F0; }
  a { color: #059669; text-decoration: none; font-size: 13px; display: inline-block; }
  h2 { font-size: 20px; line-height: 1.4; word-break: break-word; }
  .claim-btn { padding: 10px 16px; border-radius: 8px; border: none; background: #0F172A; color: #FFF; font-size: 13.5px; font-weight: 600; cursor: pointer; max-width: 100%; }
  @media (max-width: 640px) {
    body { padding: calc(64px + env(safe-area-inset-top)) 14px calc(84px + env(safe-area-inset-bottom)); }
    .card { padding: 18px; border-radius: 14px; }
    h2 { font-size: 17.5px; }
    .claim-btn { width: 100%; min-height: 42px; }
  }
</style>
</head>
<body><div class="card"><a href="index.html">← 返回客户公海池</a><h2>星辰智造科技有限公司 · 360° 档案</h2><p style="color:#64748B;font-size:14px;line-height:1.6;">跟进记录、联系人职级与历史报价单预览。</p><button class="claim-btn">立即认领至私海</button></div></body></html>`,
      'utf8'
    )
  );

  zip.addFile(
    'confirm-modal.html',
    Buffer.from(
      `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
<title>超 50 条批量分配主管确认弹窗</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, "PingFang SC", sans-serif; background: #F1F5F9; display: flex; align-items: center; justify-content: center; min-height: 100vh; min-height: 100dvh; margin: 0; padding: calc(16px + env(safe-area-inset-top)) 16px calc(16px + env(safe-area-inset-bottom)); }
  .modal { width: min(420px, calc(100vw - 32px)); box-sizing: border-box; background: #FFF; padding: 26px; border-radius: 18px; box-shadow: 0 20px 50px rgba(15,23,42,0.12); border: 1px solid #E2E8F0; }
  .remark { width: 100%; height: 36px; padding: 0 10px; border: 1px solid #CBD5E1; border-radius: 8px; box-sizing: border-box; font-size: 13px; }
  .btns { display: flex; justify-content: flex-end; gap: 10px; margin-top: 20px; flex-wrap: wrap; }
  a, button { padding: 8px 16px; border-radius: 8px; font-size: 13px; text-decoration: none; cursor: pointer; text-align: center; }
  @media (max-width: 440px) {
    .modal { padding: 22px 18px; border-radius: 16px; }
    .remark { height: 42px; font-size: 16px; }
    .btns { flex-direction: column-reverse; gap: 8px; }
    a, button { width: 100%; padding: 11px 16px; font-size: 14px; }
  }
</style>
</head>
<body><div class="modal" role="dialog"><h3>批量分配风控确认</h3><p style="color:#475569;font-size:13.5px;line-height:1.6;">当前单次勾选了 <b>52 条</b> 客户线索（超过单次直发阈值 50 条），提交后将推送销售主管审批，是否确认？</p><input class="remark" placeholder="填写分配备注原因（选填）" /><div class="btns"><a href="index.html" style="background:#F1F5F9;color:#334155;">取消返回</a><a href="index.html" style="background:#10B981;color:#FFF;font-weight:600;">确认提交审批</a></div></div></body></html>`,
      'utf8'
    )
  );

  return zip.toBuffer();
}
