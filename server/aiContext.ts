import fs from 'node:fs/promises';
import path from 'node:path';
import { load } from 'cheerio';
import type { PageDomDigest, PanoramaEdge } from './zipEngine';
import type { PanoramaRequirement } from './requirements';
import type { PrdRule, ReviewPinRecord } from './aiService';

export function estimateTokens(text: string) {
  let units = 0;
  for (const char of text) units += char.codePointAt(0)! >= 0x2e80 ? 8 : 3;
  return Math.ceil(units / 12);
}

export function clipChars(text: string, max: number) {
  if (max <= 0) return '';
  if (text.length <= max) return text;
  let count = 0, end = 0;
  for (const char of text) {
    end += char.length;
    if (++count >= max) break;
  }
  return text.slice(0, end);
}

export function tokenBudget(value: unknown) {
  return Math.max(1000, Math.min(120000, Math.floor(Number(value) || 12000)));
}

export type ToolCall = {id:string;type:'function';function:{name:string;arguments:string}};
export type ChatMessage = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; tool_calls?:ToolCall[]; tool_call_id?:string; name?:string; reasoning_content?:string };
export const messageTokens = (messages: ChatMessage[]) => messages.reduce((sum, message) => sum + estimateTokens(message.content + (message.reasoning_content || '') + (message.tool_calls ? JSON.stringify(message.tool_calls) : '')) + 4, 0);

export function sanitizeHistory(raw: unknown): ChatMessage[] {
  if (!Array.isArray(raw)) return [];
  const messages: ChatMessage[] = [];
  const start = Math.max(0, raw.length - 100);
  for (let index = raw.length - 1; index >= start && messages.length < 12; index--) {
    const item = raw[index];
    if ((item?.role === 'user' || item?.role === 'assistant') && typeof item.content === 'string') {
      const content = clipChars(item.content.trim(), 2000);
      if (content) messages.push({ role: item.role, content });
    }
  }
  return messages.reverse();
}

export async function readFocusPageHtml(storageDir: string | null | undefined, relPath: string): Promise<string | null> {
  if (!storageDir || !relPath || relPath.includes('..') || /[\0\\]/.test(relPath) || path.isAbsolute(relPath) || !/\.(?:html?|xhtml)$/i.test(relPath)) return null;
  try {
    const root = await fs.realpath(storageDir);
    const filename = await fs.realpath(path.resolve(root, relPath));
    if (!filename.startsWith(root + path.sep) || !/\.(?:html?|xhtml)$/i.test(filename)) return null;
    const stat = await fs.stat(filename);
    if (!stat.isFile() || stat.size > 1_500_000) return null;
    return await fs.readFile(filename, 'utf8');
  } catch { return null; }
}

const compact = (text: string, max = 180) => clipChars(text.replace(/\s+/g, ' ').trim(), max);
function semanticPage(html: string) {
  const $ = load(html);
  $('script,style,noscript,svg').remove();
  const buttons = 'button,[role=button],input[type=submit],input[type=button],a.btn';
  const text = (selector: string, limit: number) => [...new Set($(selector).map((_, element) => compact($(element).text())).get().filter(Boolean))].slice(0, limit);
  const labelMap = new Map($('label[for]').toArray().map(label => [$(label).attr('for'), compact($(label).text())]));
  const buttonLabel = (element: {text():string; attr(name:string):string | undefined}) => compact(element.text() || element.attr('aria-label') || element.attr('value') || '');
  const fields = $('input:not([type=hidden]):not([type=submit]):not([type=button]),select,textarea').map((_, element) => {
    const control = $(element);
    const label = labelMap.get(control.attr('id')) || control.closest('label').clone().children().remove().end().text() || control.attr('placeholder') || control.attr('aria-label') || control.attr('name') || '';
    const options = control.find('option').slice(0, 8).map((_, option) => compact($(option).text(), 80)).get();
    return compact(label) + (options.length ? ` [${options.join(' / ')}]` : '');
  }).get().filter(Boolean).slice(0, 30);
  const tables = $('table').slice(0, 2).toArray().map(table => {
    const rows = $(table).find('tr').toArray();
    const header = rows.find(row => $(row).find('th').length) ?? rows[0];
    return [header, ...rows.filter(row => row !== header).slice(0, 2)].filter(Boolean).map(row => $(row).children('td,th').map((_, cell) => compact($(cell).text(), 100)).get().join(' | '));
  });
  const dialogs = $('[role=dialog],.modal,.dialog,dialog').slice(0, 6).toArray().map(element => ({
    title: compact($(element).attr('aria-label') || $(element).find('h1,h2,h3,h4,h5,h6,.modal-title,.dialog-title,[role=heading]').first().text()),
    buttons: $(element).find(buttons).slice(0, 12).map((_, button) => buttonLabel($(button))).get()
  }));
  const facts = { title: text('title', 1)[0] ?? '', headings: text('h1,h2,h3,h4,h5,h6', 12), sections: text('[role=tab],.tab-item,.nav-tabs a,.card-title,.panel-title,.section-title', 16), fields,
    buttons: [...new Set($(buttons).map((_, element) => buttonLabel($(element))).get().filter(Boolean))].slice(0, 24), tables, dialogs };
  $('p,div,section,article,li,td,th,tr,br,h1,h2,h3,h4,h5,h6,option,button,label').append(' ');
  const bodyText = () => compact($('body').text(), 4000);
  const original = bodyText();
  $('nav,header,footer').remove();
  const body = bodyText();
  return { ...facts, body: [...body].length < 80 ? original : body };
}

interface ContextInput {
  currentPagePath: string; entryFile?: string; question: string; lang: 'en' | 'zh'; mode?: 'ask' | 'review'; storageDir?: string | null;
  domDigest: PageDomDigest[]; prdRules: PrdRule[]; pins: ReviewPinRecord[]; panorama: {edges: PanoramaEdge[]}; history?: unknown;
}

export async function reviewMessages(input: ContextInput, requirements: PanoramaRequirement[], system: string, budget: number): Promise<ChatMessage[]> {
  const { domDigest, pins, prdRules } = input;
  const focusPath = input.currentPagePath || input.entryFile || domDigest[0]?.path || 'index.html';
  const focus = domDigest.find(page => page.path === focusPath) ?? {path:focusPath,title:focusPath,headings:[],inputs:[],buttons:[],tableHeaders:[],textSnippet:''};
  const question = clipChars(input.question, 500);
  const normalized = question.toLowerCase();
  const other = domDigest.filter(page => page !== focus).map(page => ({page, score: Math.max(0, ...[page.title ?? '', page.path.replace(/\.[^.]+$/, ''), path.parse(page.path).name].filter(name => name.length >= 2 && normalized.includes(name.toLowerCase())).map(name => name.length))})).sort((left, right) => right.score - left.score)[0];
  const selected = [focus, ...(other?.score ? [other.page] : [])].filter(Boolean);
  const details = await Promise.all(selected.map(async page => {
    const html = await readFocusPageHtml(input.storageDir, page.path);
    return html !== null ? {path: page.path, ...semanticPage(html)} : {path: page.path, source: '(DOM 摘要)', title: page.title ?? '', headings: page.headings, fields: page.inputs, buttons: page.buttons, tableHeaders: page.tableHeaders, body: page.textSnippet || ''};
  }));
  const requirementByPath = new Map(requirements.flatMap(requirement => requirement.pagePaths.map(page => [page, requirement] as const)));
  const current = requirementByPath.get(focus?.path);
  const edges = input.panorama.edges.filter(edge => edge.kind === 'flow' && current && requirementByPath.get(edge.from) === current && requirementByPath.get(edge.to) === current);
  const neighbors = new Set(edges.flatMap(edge => edge.from === focus?.path ? [edge.to] : edge.to === focus?.path ? [edge.from] : []));
  const rank = (page: PageDomDigest) => Number(requirementByPath.get(page.path) === current) + Number(neighbors.has(page.path));
  const index = domDigest.filter(page => !selected.includes(page)).sort((left, right) => rank(right) - rank(left)).slice(0, 120).map(page => `- ${page.path} | ${compact(page.title ?? '')} | ${requirementByPath.get(page.path)?.name || ''} | ${compact(page.buttons.slice(0, 4).join(' / '))}`);
  const rules = [...prdRules].sort((left, right) => Number(right.sourcePage === focus?.path) - Number(left.sourcePage === focus?.path)).slice(0, 60).map(rule => {
    const title = input.lang === 'en' ? rule.titleEn : rule.titleZh;
    return input.mode === 'review' || rule.sourcePage === focus?.path ? {code: rule.code, title, description: input.lang === 'en' ? rule.descEn : rule.descZh, sourcePage: rule.sourcePage, tag: rule.tag} : {code: rule.code, title};
  });
  const selectedPins = [...pins].sort((left, right) => Number(right.page_path === focus?.path) - Number(left.page_path === focus?.path)).slice(0, 20).map(pin => ({pinIndex: pin.pin_index, pagePath: pin.page_path, anchorText: pin.anchor_text, anchorSelector: clipChars(pin.anchor_selector ?? '', 120), routeKey: clipChars(pin.route_key ?? '', 120), aiVerdict: pin.ai_verdict, aiReasonZh: clipChars(pin.ai_reason_zh ?? '', 240), status: pin.status, content: clipChars(pin.content, 200)}));
  const briefs = requirements.map(({id, name, entryPath, pageCount}) => ({id, name, entryPath, pageCount}));
  const start: ChatMessage = {role: 'system', content: system};
  const user = (context: unknown): ChatMessage => ({role: 'user', content: `Context:\n${JSON.stringify(context)}\n\nQuestion: ${question}`});
  const history = sanitizeHistory(input.history);
  const available = budget - messageTokens([start, user({})]);
  while (history.length && messageTokens(history) > available * 0.3) history.shift();
  const prefix = [start, ...history];
  for (const [body, ruleCount, pinCount, indexCount, edgeCount] of [[4000,60,20,120,40],[2000,30,12,60,20],[1000,15,6,30,20]]) {
    const context = {currentPagePath: focus?.path, pages: details.map(page => ({...page, body: clipChars(page.body, body)})), prdRules: rules.slice(0, ruleCount), pins: selectedPins.slice(0, pinCount), pageIndex: index.slice(0, indexCount), transitions: edges.slice(0, edgeCount).map(edge => `${edge.from} → ${edge.to}${edge.label ? `（${edge.label}）` : ''}`), requirements: briefs};
    const messages = [...prefix, user(context)];
    if (messageTokens(messages) <= budget) return messages;
    if (body === 1000) {
      const reduced: Record<string, unknown> = {currentPagePath: compact(focus.path, 255)};
      while (prefix.length > 1 && messageTokens([...prefix,user(reduced)]) > budget) prefix.splice(1,1);
      const pages = context.pages.map(page => ({path:page.path,title:compact(page.title || '',80),source:'source' in page ? page.source : undefined,fields:page.fields.slice(0,3).map(field => compact(field,60)),buttons:page.buttons.slice(0,3).map(button => compact(button,60)),body:clipChars(page.body,250)}));
      for (const [key, list] of Object.entries({pages, prdRules: context.prdRules, pins: context.pins, requirements: briefs, transitions: context.transitions, pageIndex: context.pageIndex})) {
        const accepted: unknown[] = [];
        for (const item of list) {
          accepted.push(item);
          if (messageTokens([...prefix, user({...reduced,[key]:accepted})]) > budget) { accepted.pop(); break; }
        }
        if (accepted.length) reduced[key] = accepted;
      }
      return [...prefix, user(reduced)];
    }
  }
  throw new Error('Invalid review budget');
}
