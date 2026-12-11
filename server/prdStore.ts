import { getConfigValue } from './configService';
import { packJson, unpackJson } from './jsonColumn';
import type { DbAdapter,DbSession } from './db';
import { generateFullPrd, type PrdRule, type ReviewPinRecord } from './aiService';
import { PRD_SKILL_NAME,PRD_SKILL_VERSION,rulesMarkdown } from './prdSkill';
import { compileProjectWiki } from './wikiEngine';
import type { PageDomDigest } from './zipEngine';

type Document=Awaited<ReturnType<typeof generateFullPrd>>;
export async function savePrd(db:DbSession,id:string,version:number,title:string,doc:Document,promptVersion:string) {
  await db.run(`INSERT INTO prd_documents(project_id,based_on_version,title,rules_json,markdown_zh,markdown_en,skill_name,skill_version,prompt_version,token_cost,generated_by,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET based_on_version=excluded.based_on_version,title=excluded.title,rules_json=excluded.rules_json,markdown_zh=excluded.markdown_zh,markdown_en=excluded.markdown_en,skill_name=excluded.skill_name,skill_version=excluded.skill_version,prompt_version=excluded.prompt_version,token_cost=excluded.token_cost,generated_by=excluded.generated_by,updated_at=excluded.updated_at`,[id,version,title,packJson(doc.rules),doc.markdownZh,doc.markdownEn,PRD_SKILL_NAME,PRD_SKILL_VERSION,promptVersion,doc.tokenCost,doc.generatedBy,Date.now()]);
}

export async function regeneratePrdPreservingManual(
  db:DbAdapter,
  project:Record<string,any>,
  version:number,
  versionRow?:Record<string,any>|null,
  options?: { forceOverwriteManualMarkdown?: boolean }
) {
  const row=versionRow ?? await db.get('SELECT dom_digest_json,entry_file,panorama_json,storage_dir FROM project_versions WHERE project_id=? AND version_num=?',[project.id,version]);
  if (!row) throw new Error('VERSION_NOT_FOUND');
  const pins=await db.query<ReviewPinRecord>("SELECT * FROM review_pins WHERE project_id=? AND is_hidden=FALSE AND deleted_at IS NULL AND status='synced' ORDER BY pin_index",[project.id]);
  const digest=unpackJson<PageDomDigest[]>(row.dom_digest_json,[]);
  digest.sort((left,right)=>Number(right.path===row.entry_file)-Number(left.path===row.entry_file));
  const doc=await generateFullPrd(project.name,digest,pins,{projectId:project.id,userId:project.owner_id,storageDir:row.storage_dir,panorama:row.panorama_json});
  const promptVersion=await getConfigValue<string>('ai.prompt_version');
  await db.transaction(async session=>{
    const active=await session.get(`SELECT current_version FROM projects WHERE id=?${db.engine==='postgres'?' FOR UPDATE':''}`,[project.id]);
    if (Number(active?.current_version)!==version) return;
    const existing=await session.get('SELECT title,rules_json,markdown_zh,markdown_en,generated_by FROM prd_documents WHERE project_id=?',[project.id]);
    const existingRules=unpackJson<PrdRule[]>(existing?.rules_json,[]);
    const manual=existingRules.filter(rule=>rule.manual);
    const title=existing?.title || `${project.name} · PRD`;
    const manualIds=new Map(manual.map(rule=>[rule.id,rule]));
    doc.rules=doc.rules.map(rule=>{const override=manualIds.get(rule.id);manualIds.delete(rule.id);return override || rule;}).concat([...manualIds.values()]);
    if (!options?.forceOverwriteManualMarkdown && existing?.generated_by === 'manual' && existing?.markdown_zh?.trim()) {
      let keptZh = String(existing.markdown_zh);
      for (const pin of pins) {
        const marker = `#${pin.pin_index}`;
        if (!keptZh.includes(marker)) {
          keptZh = `${keptZh.trim()}\n\n## 评审决议 #${pin.pin_index}\n\n${pin.content}`;
        }
      }
      doc.markdownZh = keptZh.slice(0, 120000);
      doc.markdownEn = existing.markdown_en?.trim() ? String(existing.markdown_en).slice(0, 120000) : rulesMarkdown(title, doc.rules, 'en');
      doc.generatedBy = 'manual';
    } else if (manual.length) {
      doc.markdownZh=rulesMarkdown(title,doc.rules);
      doc.markdownEn=rulesMarkdown(title,doc.rules,'en');
    }
    await savePrd(session,project.id,version,title,doc,promptVersion);
  });
  await compileProjectWiki(db,project.id,version);
  return doc.rules.length;
}
