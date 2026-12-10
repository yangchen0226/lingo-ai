import fs from 'node:fs';
import { getCloud } from './edition';
import path from 'node:path';
import type { PrdRule } from './aiService';
import type { PrototypeEvidence } from './prototypeEvidence';
export { extractRichPrototypeEvidence } from './prototypeEvidence';

export const PRD_SKILL_NAME = 'prd-writer';
export const PRD_SKILL_VERSION = '1.0.0';
export function loadPrdSkill() {
  const directory = [path.join(__dirname,'skills',PRD_SKILL_NAME),path.resolve(__dirname,'../../server/skills',PRD_SKILL_NAME)].find(dir => fs.existsSync(path.join(dir,'SKILL.md')));
  if (!directory) throw new Error('Missing prd-writer skill assets');
  const base = {name:PRD_SKILL_NAME,version:PRD_SKILL_VERSION,instructions:fs.readFileSync(path.join(directory,'SKILL.md'),'utf8'),template:fs.readFileSync(path.join(directory,'references/prd-template.md'),'utf8')};
  return getCloud()?.prdSkill?.(base) ?? base;
}

const PAGE_FIELD_LIMITS: Record<string, number> = {
  path: 240,
  title: 200,
  summary: 600,
  headings: 600,
  navigation: 700,
  fields: 2800,
  actions: 900,
  tables: 1800,
  dialogs: 900,
  statuses: 600,
  interactions: 2000,
  sourceFiles: 500
};

function formatPageEvidence(page: PrototypeEvidence['pages'][number], maxPageChars: number): string {
  const parts: string[] = [];
  let used = 0;
  for (const [key, value] of Object.entries(page)) {
    if (Array.isArray(value) && value.length === 0) continue;
    if (typeof value === 'string' && !value.trim()) continue;
    const cap = PAGE_FIELD_LIMITS[key] ?? 400;
    const serialized = JSON.stringify(value).slice(0, cap);
    const line = `${key}: ${serialized}`;
    if (used + line.length > maxPageChars && parts.length > 1) break;
    parts.push(line);
    used += line.length + 1;
  }
  return parts.join('\n');
}

export function prdPrompt(projectName:string, evidence:PrototypeEvidence) {
  const skill = loadPrdSkill();
  const pageCount = Math.max(1, evidence.pages.length);
  const perPageCap = Math.max(1800, Math.min(9000, Math.floor(24000 / pageCount)));
  const user = [
    `Project: ${projectName}`,
    `Requirements: ${JSON.stringify(evidence.requirements.map(req => [req.name,req.entryPath,req.pagePaths.slice(0,24)])).slice(0,2800)}`,
    `Edges: ${JSON.stringify(evidence.edges).slice(0,3200)}`,
    `SyncedPins: ${JSON.stringify(evidence.syncedPins.map(pin => [pin.pin_index,pin.page_path,pin.content.slice(0,300)])).slice(0,2800)}`,
    ...evidence.pages.map(page => formatPageEvidence(page, perPageCap))
  ].join('\n\n').slice(0, 32000);
  return [{role:'system' as const,content:`${skill.instructions}\n${skill.template}\n仅输出完整 Markdown PRD。每章以 ## 中文标题 | English title 开始，正文使用高质量中文工程规格（严格引用具体页面路径、字段表、状态机与 Given/When/Then 验收条件）。每章末用独立行 <!-- en --> 附 1-2 句简明英文摘要（不要逐行重复翻译中文长表格，确保整份文档结构完整、不被截断）。已归档批注的原文与决议仅放在独立评审章节。`},{role:'user' as const,content:user}];
}

export function parsePrdMarkdown(markdown:string, paths:string[]): PrdRule[] {
  const sections:PrdRule[] = [];
  let fenced = '', title = '', lines:string[] = [];
  const flush = () => {
    const [zh,en] = lines.join('\n').split(/^\s*<!-- en -->\s*$/im);
    const descZh = zh.trim().slice(0,8000);
    if (!title || !descZh) return;
    const [titleZh,titleEn] = title.split(/\s+\|\s+/);
    const code = String(sections.length+1).padStart(2,'0');
    sections.push({id:`rule-${code}`,code,titleZh,titleEn:titleEn || titleZh,descZh,descEn:en?.trim().slice(0,8000) || descZh,sourcePage:paths.find(file => (title + descZh).includes(file)) || paths[0] || 'index.html',tag:/异常|边界|并发/.test(title) ? 'edge' : 'core'});
  };
  for (const line of markdown.split(/\r?\n/)) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/)?.[1];
    if (marker && (!fenced || marker.startsWith(fenced))) fenced = fenced ? '' : marker;
    if (!fenced && /^##\s+\S/.test(line)) { flush(); title = line.replace(/^##\s+/,'').trim(); lines=[]; }
    else lines.push(line);
  }
  flush();
  return sections.slice(0,80);
}

export function rulesMarkdown(title:string,rules:PrdRule[],lang:'zh'|'en'='zh') {
  return [`# ${title}`,...rules.map(rule => `## ${lang==='zh' ? rule.titleZh : rule.titleEn}\n\n${lang==='zh' ? rule.descZh : rule.descEn}`)].join('\n\n').slice(0,120000);
}

const cell = (value:string) => value.replace(/\|/g,'\\|').replace(/\s+/g,' ').slice(0,240);
const table = (headers:string[],rows:string[][]) => [headers,headers.map(()=>'---'),...rows].map(row => `| ${row.map(cell).join(' | ')} |`).join('\n');

export function buildDeterministicFullPrd(name:string,evidence:PrototypeEvidence) {
  const {pages,requirements,edges} = evidence;
  const entry = pages[0]?.path || 'index.html';
  const rules:PrdRule[] = [];
  const add = (titleZh:string,titleEn:string,descZh:string,descEn:string,sourcePage=entry,tag:PrdRule['tag']='core') => {
    const code=String(rules.length+1).padStart(2,'0');
    rules.push({id:`rule-${code}`,code,titleZh,titleEn,descZh:descZh.slice(0,8000),descEn:descEn.slice(0,8000),sourcePage,tag});
  };
  add('问题与交付范围','Problem and scope',`项目「${name}」包含 ${pages.length} 个已分析页面。用户从 \`${entry}\` 开始，完成以下独立任务。业务目标、使用人群规模和上线指标需由需求负责人确认。\n\n${table(['任务','入口','页面数'],requirements.map(req => [req.name,req.entryPath,String(req.pageCount)]))}`,`The prototype contains ${pages.length} inspected views, starting at ${entry}. Confirm the business objective and release metrics with the product owner.`);
  add('用户角色与权限','Users and permissions',table(['角色','任务与可见范围','发布前检查'],[['原型用户',`访问 ${entry} 并使用可见控件`,'核对业务角色与服务端数据范围'],['评审人','定位页面并提交意见','确认意见是否已形成决议'],['需求负责人','确认规则及验收口径','验证拒绝访问时数据保持不变']]),`Prototype users enter at ${entry}. Validate server authorization for each business role before release.`);
  add('需求树与页面流转','Information architecture and flows',table(['起点','触发条件','目标','类别'],edges.map(edge => [edge.from,edge.label || '触发条件待确认',edge.to,edge.kind]))+ (edges.length ? '' : '\n\n未观察到跨页面跳转。需确认入口页是否为任务终点。'),edges.map(edge => `${edge.from} → ${edge.to} (${edge.label || edge.kind})`).join('\n') || `Confirm whether ${entry} is a terminal page.`);
  for (const page of pages) {
    const sections = [['布局',page.headings],['导航',page.navigation],['可执行操作',page.actions],['确认框与抽屉',page.dialogs],['状态标记',page.statuses],['脚本线索',page.interactions],['脚本与样式文件',page.sourceFiles]] as const;
    const data = sections.filter(([,values])=>values.length).map(([heading,values])=>`### ${heading}\n${values.map(value=>`- ${value}`).join('\n')}`);
    if (page.fields.length) data.push(`### 字段字典与校验\n${table(['字段、控件与约束','验收动作'],page.fields.map(field=>[field,/required/.test(field)?'留空提交并验证浏览器阻止提交':'核对可选值、初值与输入回显']))}`);
    if (page.tables.length) data.push(`### 表头与样例行\n${page.tables.map(value=>`\n${value}`).join('\n')}`);
    add(`${page.title} · 页面规格`,`${page.title} · Functional specification`,[`来源：\`${page.path}\``,page.summary,...data].filter(Boolean).join('\n\n'),[`Source: ${page.path}`,page.summary,`Controls: ${page.actions.join(', ')}`,`Fields: ${page.fields.join(', ')}`,`Sample rows: ${page.tables.join('\n')}`].join('\n\n'),page.path);
  }
  const transitions=pages.flatMap(page=>page.actions.slice(0,4).map(action=>[page.path,action,page.statuses.join(' / ') || '状态值待确认',page.dialogs.length ? '核对确认与取消分支' : '核对操作结果与返回路径']));
  add('业务规则与状态转换','Business states and transitions',table(['页面','事件','可见状态','验证点'],transitions),transitions.map(row=>row.join(' → ')).join('\n') || 'Confirm task completion states.');
  add('异常、并发与非功能约束','Failure recovery and non-functional requirements',`以下为待验证的工程要求。\n\n${table(['触发','预期不变量','验证方法'],[['列表无数据','保留筛选入口','在空数据集上重复打开列表'],['双击或并发提交','同一业务动作最多生效一次','比较两次请求前后的最终记录'],['网络失败','保留输入并允许重试','恢复连接后核对原输入'],['键盘浏览','焦点可见且可返回','遍历页面操作与弹层']])}`,`Proposed checks for ${entry}: preserve input on retry, prevent duplicate effects, verify keyboard focus and empty datasets. Confirm latency targets with the owner.`,entry,'edge');
  add('验收场景与未决问题','Acceptance scenarios and open questions',table(['优先级','Given','When','Then'],[...edges.filter(edge=>edge.kind==='flow').map(edge=>['P0',`已打开 ${edge.from}`,edge.label || '激活导航',`展示 ${edge.to}`]),...pages.map(page=>['P0',`可访问 ${page.path}`,'打开页面',`可见 ${page.headings[0] || page.title}`])])+ '\n\n- [ ] 确认服务端权限和真实数据契约。\n- [ ] 记录失败恢复与并发测试结果。',pages.map(page=>`Given access to ${page.path}, when opening it, then ${page.headings[0] || page.title} is visible.`).join('\n'));
  for (const pin of evidence.syncedPins.slice(0,Math.max(0,80-rules.length))) {
    const code=String(rules.length+1).padStart(2,'0');
    rules.push({id:`rule-pin-${pin.id}`,code,titleZh:`评审决议 #${pin.pin_index}`,titleEn:`Review decision #${pin.pin_index}`,descZh:pin.content,descEn:pin.content,sourcePage:pin.page_path,tag:'review_sync'});
  }
  return {rules,markdownZh:rulesMarkdown(name,rules),markdownEn:rulesMarkdown(name,rules,'en'),generatedBy:'local_rules',tokenCost:0};
}
