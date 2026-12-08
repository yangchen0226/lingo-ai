import fs from 'node:fs';
import path from 'node:path';
import { load } from 'cheerio';
import type { PageDomDigest } from './zipEngine';
import type { ReviewPinRecord } from './aiService';
import type { PanoramaGraphWithRequirements } from './requirements';

const sourceType = /\.(?:html?|xhtml|[cm]?js|css|json)$/i;
export function readPrototypeFile(rootDir: string, relative: string) {
  if (!rootDir || !relative || /[\x00-\x1f\\]/.test(relative) || path.isAbsolute(relative) || relative.split('/').some(part => part === '..' || part.startsWith('.')) || !sourceType.test(relative)) throw new Error('Invalid prototype source path');
  const root = fs.realpathSync(rootDir);
  const file = fs.realpathSync(path.join(root, relative));
  if (!file.startsWith(root + path.sep) || path.extname(file).toLowerCase() !== path.extname(relative).toLowerCase()) throw new Error('Invalid prototype source path');
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Unsupported prototype source');
  const buffer = fs.readFileSync(file);
  if (buffer.includes(0)) throw new Error('Binary source');
  return new TextDecoder('utf-8', {fatal:true}).decode(buffer);
}

const clean = (value: string) => value.replace(/\s+/g,' ').trim().slice(0,240);
const unique = (values: string[], limit = 24) => [...new Set(values.map(clean).filter(Boolean))].slice(0,limit);

function jsClues(script: string) {
  const groups = [
    /\b(?:function\s+[\w$]+|(?:let|const|var)\s+[\w$]+|addEventListener\(\s*['"][\w:-]+['"])/g,
    /(?:\bfetch\(|\baxios\.\w+\(|location(?:\.href|\.hash)?\s*=|pushState\()[^;\n]{1,100}/g,
    /(?:\bif\s*\([^\n;]{1,100}|\b[\w$]+\.(?:checkValidity|reportValidity|test)\([^)]{0,70}\))/g,
    /(?:[{,]\s*['"]?[\w$-]+['"]?\s*:)/g
  ];
  return groups.flatMap(regex => unique(Array.from(script.matchAll(regex), match => match[0]),10));
}

function inspectPage(page: PageDomDigest, storageDir?: string | null) {
  let html = '';
  try { if (storageDir) html = readPrototypeFile(storageDir,page.path); } catch {}
  const $ = load(html);
  const texts = (selector:string) => unique($(selector).slice(0,48).map((_,element) => $(element).text()).get());
  const refs:string[] = [];
  const scripts:string[] = [];
  $('script,link[rel=stylesheet]').slice(0,24).each((_,element) => {
    const src = $(element).attr('src') || $(element).attr('href');
    if (!src) { scripts.push($(element).text().slice(0,32000)); return; }
    if (/^(?:[a-z]+:|\/\/)/i.test(src)) return;
    const relative = path.posix.normalize(path.posix.join(src.startsWith('/') ? '' : path.posix.dirname(page.path),src.replace(/^\//,'').split(/[?#]/)[0]));
    try {
      const source = readPrototypeFile(storageDir || '',relative);
      refs.push(relative);
      if (/\.[cm]?js$/i.test(relative)) scripts.push(source.slice(0,48000));
    } catch {}
  });
  const fields = $('input,select,textarea').slice(0,32).map((_,element) => {
    const field = $(element);
    const attrs = ['name','id','type','placeholder','required','pattern','min','max','maxlength','value'].filter(key => field.attr(key)!==undefined).map(key => `${key}=${field.attr(key) || 'true'}`);
    const label = $('label').filter((_,label) => !!field.attr('id') && $(label).attr('for')===field.attr('id')).first().text() || field.closest('label').text();
    return clean([label,element.tagName,...attrs,...field.find('option').slice(0,12).map((_,option) => `${$(option).text()} (${ $(option).attr('value') ?? $(option).text() })`).get()].join(' '));
  }).get();
  const tables = $('table').slice(0,5).map((_,element) => $(element).find('tr').slice(0,4).map((_,row) => $(row).find('th,td').slice(0,12).map((_,cell) => clean($(cell).text())).get().join(' | ')).get().join('\n')).get();
  return {path:page.path,title:clean(page.title),headings:unique([...texts('h1,h2,h3,h4,h5,h6'),...page.headings]),
    navigation:texts('nav a,[role=tab],.tabs a'),fields:fields.length ? fields : unique(page.inputs),
    actions:unique([...texts('button,[role=button],a[href]'),...page.buttons]),tables:tables.length ? tables : unique(page.tableHeaders),
    dialogs:texts('dialog,[role=dialog],.modal,.drawer'),statuses:texts('[role=status],.status,.badge'),
    interactions:unique([...$('[onclick],[onchange],[onsubmit]').slice(0,24).map((_,element) => Object.entries(element.attribs).filter(([key]) => key.startsWith('on')).map(([key,value]) => `${key}: ${value}`).join(', ')).get(),...jsClues(scripts.join('\n').slice(0,192000))],48),sourceFiles:unique(refs),summary:clean(page.textSnippet)};
}

export function extractRichPrototypeEvidence(storageDir:string | null | undefined, panorama:PanoramaGraphWithRequirements, domDigest:PageDomDigest[], syncedPins:ReviewPinRecord[]) {
  return {pages:domDigest.slice(0,24).map(page => inspectPage(page,storageDir)),edges:panorama.edges.slice(0,160),requirements:panorama.requirements.slice(0,64),syncedPins:syncedPins.slice(0,80)};
}
export type PrototypeEvidence = ReturnType<typeof extractRichPrototypeEvidence>;
