import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { DbAdapter, DbSession } from './db';
import type { PageDomDigest } from './zipEngine';
import type { PrdRule, ReviewPinRecord } from './aiService';
import { ensurePanorama } from './requirements';
import { packJson, unpackJson } from './jsonColumn';
import { extractRichPrototypeEvidence, readPrototypeFile } from './prototypeEvidence';
import { parsePrdMarkdown, rulesMarkdown } from './prdSkill';

interface WikiInputs {projectName:string; entryFile:string; storageDir?:string; panorama:unknown; domDigest:PageDomDigest[]; prdRules:PrdRule[]; pins:ReviewPinRecord[]}
interface WikiPage {slug:string; kind:string; title:string; summary:string; contentMd:string; links:string[]; sourceRefs:string[]; updatedAt:number}
const wikiLink = (slug:string) => `[[${slug}]]`;
export function wikiSlug(kind:string,id:string) {
  const safe = id.replace(/[^\p{L}\p{N}._/-]/gu,'-');
  const suffix = safe===id && safe.length<140 ? safe : `${safe.slice(0,120)}-${createHash('sha256').update(id).digest('hex').slice(0,12)}`;
  return `${kind}/${suffix}`;
}

function sourceList(dir?:string) {
  const files:string[]=[];
  function walk(relative:string,depth:number) {
    if (!dir || depth>10 || files.length>=80) return;
    for (const item of fs.readdirSync(path.join(dir,relative),{withFileTypes:true})) {
      if (item.name.startsWith('.') || item.isSymbolicLink()) continue;
      const name=path.posix.join(relative,item.name);
      if (item.isDirectory()) walk(name,depth+1);
      else if (item.isFile() && /\.(?:[cm]?js|css|json)$/i.test(name)) files.push(name);
      if (files.length>=80) break;
    }
  }
  if (dir && fs.existsSync(dir)) walk('',0);
  return files;
}

function buildPages(inputs:WikiInputs):WikiPage[] {
  const graph=ensurePanorama(inputs.panorama,inputs.entryFile);
  const evidence=extractRichPrototypeEvidence(inputs.storageDir,graph,inputs.domDigest,[]);
  const result:WikiPage[]=[];
  const stamp=Date.now();
  const add=(slug:string,kind:string,title:string,summary:string,body:string,refs:string[]=[]) => {
    const contentMd=body.slice(0,24000);
    result.push({slug,kind,title:title.slice(0,240),summary:summary.slice(0,240),contentMd,links:[...new Set(Array.from(contentMd.matchAll(/\[\[([^\]\n]{1,160})\]\]/g),match=>match[1]))],sourceRefs:refs,updatedAt:stamp});
  };
  const pageLink=(file:string)=>wikiLink(wikiSlug('page',file));
  const validPaths=new Set(inputs.domDigest.map(page=>page.path));
  const flows=graph.edges.filter(edge=>validPaths.has(edge.from) && validPaths.has(edge.to));
  const flowText=(edge:typeof flows[number])=>`${pageLink(edge.from)} → ${pageLink(edge.to)} · ${edge.label || edge.kind}`;
  const chapter=(rule:PrdRule)=>wikiSlug('prd',rule.id);
  for (const req of graph.requirements) add(wikiSlug('req',req.id),'requirement',req.name,req.entryPath,[...req.pagePaths.map(pageLink),...flows.filter(edge=>req.pagePaths.includes(edge.from)).map(flowText)].join('\n'),[req.entryPath]);
  for (const digest of inputs.domDigest) {
    const page=evidence.pages.find(page=>page.path===digest.path);
    const requirement=graph.requirements.find(req=>req.pagePaths.includes(digest.path));
    const sections=page ? Object.entries(page).filter(([key,value])=>!['path','title','summary'].includes(key) && Array.isArray(value) && value.length).map(([key,value])=>`### ${key}\n${(value as string[]).join('\n')}`) : [digest.headings.join(' / '),digest.inputs.join(' / '),digest.buttons.join(' / ')];
    const relatedPins=inputs.pins.filter(pin=>pin.page_path===digest.path);
    add(wikiSlug('page',digest.path),'page',digest.title,digest.headings[0] || digest.title,[digest.path,requirement ? wikiLink(wikiSlug('req',requirement.id)) : '',digest.textSnippet.slice(0,400),...sections,...flows.filter(edge=>edge.from===digest.path || edge.to===digest.path).map(flowText),...inputs.prdRules.filter(rule=>rule.sourcePage===digest.path).map(rule=>wikiLink(chapter(rule))),...(relatedPins.length ? [`[[pins]] ${relatedPins.map(pin=>`#${pin.pin_index}`).join(', ')}`] : [])].join('\n\n'),[digest.path,...(page?.sourceFiles || [])]);
  }
  for (const rule of inputs.prdRules) add(chapter(rule),'prd',`${rule.code} · ${rule.titleZh}`,rule.titleZh,`${validPaths.has(rule.sourcePage)?pageLink(rule.sourcePage):rule.sourcePage}\n\n${rule.descZh}`, [rule.sourcePage]);
  const grouped=new Map<string,string[]>();
  for (const pin of inputs.pins) {
    const heading=`${validPaths.has(pin.page_path)?pageLink(pin.page_path):pin.page_path} · ${pin.status}`;
    grouped.set(heading,[...(grouped.get(heading)||[]),`- #${pin.pin_index} ${pin.content}`]);
  }
  add('pins','pins','评审批注 · Review pins',`${inputs.pins.length} visible pins`,[...grouped].map(([heading,lines])=>`### ${heading}\n${lines.join('\n')}`).join('\n\n') || 'No visible review pins.');
  const directory=(kind:string,max:number)=>result.filter(page=>page.kind===kind).map(page=>`${wikiLink(page.slug)} ${page.title.slice(0,40)}`).join('\n').slice(0,max).replace(/\[\[[^\]]*$/,'');
  add('index','index',inputs.projectName,`${inputs.domDigest.length} pages · ${graph.requirements.length} requirements`,[inputs.projectName,`Requirements\n${directory('requirement',600)}`,`Pages\n${directory('page',1400)}`,`PRD\n${directory('prd',700)}`,`Sources\n${sourceList(inputs.storageDir).join(', ').slice(0,350)}`,`[[pins]] · ${inputs.pins.length} review pins`].join('\n\n'));
  return result;
}

async function loadInputs(db:DbSession,id:string,version:number):Promise<WikiInputs|null> {
  const row=await db.get(`SELECT p.name,v.* FROM project_versions v JOIN projects p ON p.id=v.project_id WHERE project_id=? AND version_num=? AND is_purged=FALSE`,[id,version]);
  if (!row) return null;
  const prd=await db.get('SELECT title,rules_json,markdown_zh,generated_by FROM prd_documents WHERE project_id=? AND based_on_version=?',[id,version]);
  const pins=await db.query<ReviewPinRecord>('SELECT * FROM review_pins WHERE project_id=? AND is_hidden=FALSE AND deleted_at IS NULL ORDER BY pin_index',[id]);
  const ids=new Set(pins.map(pin=>`rule-pin-${pin.id}`));
  const allRules = unpackJson<PrdRule[]>(prd?.rules_json,[]);
  const domDigest = unpackJson<PageDomDigest[]>(row.dom_digest_json,[]);
  const existingRules = allRules.filter(rule => !rule.id.startsWith('rule-pin-') || ids.has(rule.id));
  let rules = existingRules;
  if (prd?.generated_by === 'manual' && prd.markdown_zh && existingRules.length === allRules.length && prd.markdown_zh !== rulesMarkdown(prd.title, existingRules)) {
    const parsed = parsePrdMarkdown(prd.markdown_zh, domDigest.map(page => page.path));
    if (parsed.length) {
      const pinRules = existingRules.filter(rule => rule.id.startsWith('rule-pin-'));
      rules = [
        ...parsed.map(section => ({ ...section, id: `markdown-${section.id}`, code: `MD-${section.code}`, manual: true })),
        ...pinRules
      ];
    } else {
      rules = [
        { id: 'markdown', code: 'MD', titleZh: prd.title, titleEn: prd.title, descZh: prd.markdown_zh.slice(0, 8000), descEn: '', sourcePage: row.entry_file, tag: 'core', manual: true },
        ...existingRules.filter(rule => rule.id.startsWith('rule-pin-'))
      ];
    }
  }
  return {projectName:row.name,entryFile:row.entry_file,storageDir:row.storage_dir,panorama:unpackJson(row.panorama_json,{}),domDigest,prdRules:rules,pins};
}

export async function compileProjectWiki(db:DbAdapter,projectId:string,versionNum:number,inputs?:WikiInputs) {
  return db.transaction(async session=>{
    const project = await session.get(`SELECT current_version FROM projects WHERE id=? AND status<>'deleted' AND deleted_at IS NULL${db.engine==='postgres' ? ' FOR UPDATE' : ''}`,[projectId]);
    if (Number(project?.current_version) !== versionNum) return [];
    const source=inputs ?? await loadInputs(session,projectId,versionNum);
    if (!source) return [];
    const deduped = new Map<string, WikiPage>();
    for (const page of buildPages(source)) deduped.set(page.slug, page);
    const pages = [...deduped.values()];
    await session.run('DELETE FROM project_wiki_pages WHERE project_id=? AND version_num=?',[projectId,versionNum]);
    for (const page of pages) await session.run('INSERT INTO project_wiki_pages(project_id,version_num,slug,kind,title,summary,content_md,links_json,source_refs_json,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)',[projectId,versionNum,page.slug,page.kind,page.title,page.summary,page.contentMd,packJson(page.links),JSON.stringify(page.sourceRefs),page.updatedAt]);
    return pages;
  });
}
const where=' FROM project_wiki_pages WHERE project_id=? AND version_num=?';
function decode(row:Record<string,any>):WikiPage { return {slug:row.slug,kind:row.kind,title:row.title,summary:row.summary,contentMd:row.content_md,links:unpackJson(row.links_json,[]),sourceRefs:JSON.parse(row.source_refs_json),updatedAt:Number(row.updated_at)}; }
export async function readWikiPage(db:DbSession,id:string,version:number,slug:string) {
  const row=await db.get('SELECT *'+where+' AND slug=?',[id,version,slug]);
  return row ? decode(row) : null;
}
export async function ensureProjectWiki(db:DbAdapter,id:string,version:number,inputs?:WikiInputs) {
  let index=await readWikiPage(db,id,version,'index');
  if (!index) index=(await compileProjectWiki(db,id,version,inputs)).find(page=>page.slug==='index') || null;
  return index;
}
export async function wikiDirectory(db:DbSession,id:string,version:number) {
  return (await db.query('SELECT slug,title,kind,summary,links_json,updated_at'+where+' ORDER BY slug',[id,version])).map(row=>({slug:row.slug,title:row.title,kind:row.kind,summary:row.summary,links:unpackJson<string[]>(row.links_json,[]),updatedAt:Number(row.updated_at)}));
}
export async function listWikiLinks(db:DbSession,id:string,version:number,slug:string) {
  const page=await readWikiPage(db,id,version,slug);
  const incoming=(await wikiDirectory(db,id,version)).filter(item=>item.links.includes(slug)).map(item=>item.slug);
  return {outgoing:page?.links || [],incoming,sourceRefs:page?.sourceRefs || []};
}
function tokens(text:string) {
  const terms:string[]=[];
  for (const match of text.toLowerCase().match(/[\p{Script=Han}]+|[\p{L}\p{N}_-]+/gu) || []) {
    if (/\p{Script=Han}/u.test(match) && match.length>1) for(let index=1;index<match.length;index++) terms.push(match.slice(index-1,index+1));
    else terms.push(match);
  }
  return terms;
}
export async function searchWiki(db:DbSession,id:string,version:number,query:string,kind?:string) {
  const rows=await db.query('SELECT slug,kind,title,summary,content_md'+where+(kind?' AND kind=?':''),[id,version,...(kind?[kind]:[])]);
  const words=[...new Set(tokens(query.slice(0,500)))];
  const documents=rows.map(row=>{const counts=new Map<string,number>();const bag=tokens(`${row.title} ${row.title} ${row.summary} ${row.content_md}`);for(const token of bag) counts.set(token,1+(counts.get(token)||0));return {row,counts,length:bag.length};});
  const avg=documents.reduce((sum,doc)=>sum+doc.length,0)/(documents.length || 1) || 1;
  const weights=words.map(word=>({word,idf:Math.log(1+(documents.length-documents.filter(doc=>doc.counts.has(word)).length+0.5)/(documents.filter(doc=>doc.counts.has(word)).length+0.5))}));
  return documents.map(({row,counts,length})=>{
    const score=weights.reduce((sum,{word,idf})=>{const frequency=counts.get(word)||0;return sum+idf*frequency*2.2/(frequency+1.2*(0.25+0.75*length/avg));},0);
    const position=words.map(word=>row.content_md.toLowerCase().indexOf(word)).find(index=>index>=0) || 0;
    return {slug:String(row.slug),kind:String(row.kind),title:String(row.title),summary:String(row.summary),snippet:String(row.content_md).slice(Math.max(0,position-65),Math.max(0,position)+190),score};
  }).filter(hit=>hit.score>0).sort((left,right)=>right.score-left.score || left.slug.localeCompare(right.slug)).slice(0,6);
}

export function readSourceSnippet(storageDir:string,filePath:string,opts:{grep?:string;startLine?:number;endLine?:number}={}) {
  const lines=readPrototypeFile(storageDir,filePath).split(/\r?\n/);
  const match=opts.grep ? lines.findIndex(line=>line.toLowerCase().includes(opts.grep!.toLowerCase())) : -1;
  if (opts.grep && match<0) return '';
  const start=opts.grep ? Math.max(0,match-3) : Math.max(0,Math.floor(opts.startLine || 1)-1);
  const end=opts.grep ? match+4 : Math.min(start+120,Math.floor(opts.endLine || start+120));
  const bytes=Buffer.from(lines.slice(start,end).map((line,index)=>`${start+index+1}: ${line}`).join('\n'));
  return new TextDecoder().decode(bytes.subarray(0,8192),{stream:true});
}
