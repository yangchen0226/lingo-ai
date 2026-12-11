import assert from 'assert';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'fs';
import http from 'node:http';
import os from 'node:os';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import path from 'path';
import vm from 'vm';
import AdmZip from 'adm-zip';
import { load } from 'cheerio';
import initSqlJs from 'sql.js';
import type { McpKitManifest } from './mcpKit';

async function requirementRegression() {
  const { deriveRequirements } = await import('./requirements');
  const { buildDeterministicPrdRules, buildReviewFindings } = await import('./aiService');
  const node = (path: string, title = path) => ({ id: path, path, title, kind: path.endsWith('index.html') ? 'entry' as const : 'page' as const, buttons: [], inputs: [], hasModal: false });
  const pair = (paths: string[], edges: Array<[string, string]> = []) => deriveRequirements({ nodes: paths.map(path => node(path)), edges: edges.map(([from, to]) => ({ from, to, kind: 'flow' as const })) }, paths.includes('index.html') ? 'index.html' : paths[0]);
  const separated = pair(['需求A_订单中心/index.html', '需求A_订单中心/detail.html', '需求B_审批流/index.html', '需求B_审批流/modal.html']);
  assert.strictEqual(separated.length, 2);
  assert.deepStrictEqual(separated.map(item => item.folderPrefix).sort(), ['需求A_订单中心', '需求B_审批流']);
  assert.strictEqual(separated.filter(item => item.isPrimary).length, 1);
  assert.deepStrictEqual(pair(['crm.html', 'oa.html']).map(item => item.pageCount).sort(), [1, 1]);
  assert.deepStrictEqual(pair(['pages/crm.html', 'pages/oa.html']).map(item => item.pageCount).sort(), [1, 1]);
  assert.strictEqual(pair(['a/index.html', 'b/index.html'], [['a/index.html', 'b/index.html']]).length, 1);
  assert.strictEqual(pair(['index.html', 'pages/detail.html'], [['pages/detail.html', 'index.html']])[0].edgeCount, 1);
  const requirements = pair(['a/index.html', 'a/detail.html', 'b/index.html', 'b/detail.html'], [['a/index.html', 'a/detail.html'], ['b/index.html', 'b/detail.html']]);
  const reviewEdges = [['a/index.html', 'a/detail.html'], ['b/index.html', 'b/detail.html']].map(([from, to]) => ({ from, to, kind: 'flow' as const }));
  const findings = buildReviewFindings({ nodes: ['a/index.html', 'a/detail.html', 'b/index.html', 'b/detail.html'].map(path => node(path)), edges: reviewEdges }, ['a/index.html', 'a/detail.html', 'b/index.html', 'b/detail.html'].map(path => ({ path, title: path, headings: [], buttons: [], inputs: [], tableHeaders: [], linksTo: [], textSnippet: '' })), [], [], 20);
  assert.ok(requirements.every(item => item.pageCount === 2));
  assert.ok(!findings.some(item => /孤立|reachable from/.test(item.zh + item.en)));

  const singleRequirement = {
    nodes: ['index.html', 'detail.html', 'orphan.html'].map(path => node(path)),
    edges: [{ from: 'index.html', to: 'detail.html', kind: 'flow' as const }],
    requirements: [{ id: 'req-main', name: '主流程', entryPath: 'index.html', pagePaths: ['index.html', 'detail.html', 'orphan.html'], pages: ['index.html', 'detail.html', 'orphan.html'].map(path => ({ path, title: path, isEntry: path === 'index.html', depth: path === 'index.html' ? 0 : 1 })), pageCount: 3, edgeCount: 1, isPrimary: true }]
  };
  const isolatedFindings = buildReviewFindings(singleRequirement, ['index.html', 'detail.html', 'orphan.html'].map(path => ({ path, title: path, headings: [], buttons: [], inputs: [], tableHeaders: [], linksTo: [], textSnippet: '' })), [], [], 20);
  assert.ok(isolatedFindings.some(item => /孤立|unreachable/.test(item.zh + item.en)));

  const digest = ['a/index.html', 'a/detail.html', 'b/index.html', 'b/detail.html'].map(path => ({ path, title: path, headings: [], buttons: [], inputs: [], tableHeaders: [], linksTo: [], textSnippet: '' }));
  const prdRules = buildDeterministicPrdRules('多需求回归', digest, [], requirements);
  assert.ok(prdRules.some(rule => rule.code === '01'));
  assert.ok(prdRules.some(rule => rule.code === '02'));
  assert.ok(prdRules.some(rule => rule.code === '03'));
  assert.ok(requirements.every(requirement => prdRules.some(rule => rule.sourcePage === requirement.entryPath)));
}

async function zipRegression() {
  const { extractAndAnalyzeUpload, reanalyzeExtractedDir, resolveHtmlTarget } = await import('./zipEngine');
  const zipDir = path.join(testDataDir, 'zip-regression');
  fs.rmSync(zipDir, { recursive: true, force: true });
  fs.mkdirSync(zipDir, { recursive: true });
  const run = async (zip: AdmZip, name: string) => {
    const dest = path.join(zipDir, name);
    return extractAndAnalyzeUpload(zip.toBuffer(), `${name}.zip`, dest);
  };
  try {
    const links = new AdmZip();
    links.addFile('index.html', Buffer.from(`<!doctype html><title>首页</title><a href="/detail.html">详情</a><button onclick="location.href='detail.html'">打开</button><script>location.href='script.html'</script><style>url('style.html')</style><!-- <a href="comment.html"> --`));
    links.addFile('detail.html', Buffer.from('<!doctype html><title>详情</title>'));
    const linkInfo = await run(links, 'links');
    assert.strictEqual(linkInfo.scanStatus, 'clean');
    assert.ok(linkInfo.panorama.edges.some(edge => edge.from === 'index.html' && edge.to === 'detail.html'));
    assert.deepStrictEqual(linkInfo.domDigest.find(page => page.path === 'index.html')?.linksTo, ['detail.html']);
    assert.strictEqual(resolveHtmlTarget('/../index.html', 'detail.html', new Set(['index.html', 'detail.html'])), null);

    const rendered = new AdmZip();
    const add = (name: string, source: string) => rendered.addFile(name, Buffer.from(source));
    const refs = (...names: string[]) => names.map(name => `<script src="${name}"></script>`).join('');
    const nav = ['workbench', 'agents', 'application-center', 'knowledge', 'chat', 'settings'];
    const scripts: Record<string, string[]> = {
      index: ['assets/summon.js'], chat: ['assets/summon.js'], workbench: ['assets/dashboard.js'],
      agents: ['assets/dashboard.js', 'deprecated.js', '../outside.js', '/%2e%2e/assets/bad.js', 'assets/symlink.js', 'alias/bad.js'],
      'application-center': ['/assets/%63enter.mjs?v=3#build'], 'application-run': ['assets\\run.cjs'],
      knowledge: [], settings: [], 'rsi-report': []
    };
    for (const [name, local] of Object.entries(scripts)) {
      const inline = name === 'knowledge' ? `<script type="module">location.href = 'agents.html#list';</script>` : '';
      const ignored = ['application/json', 'application/ld+json', 'importmap', 'text/template', 'text/html'].map(type => `<script type="${type}">"application-run.html"</script>`).join('');
      add(`${name}.html`, `<body data-page="${name}">${refs('assets/app.js', ...local)}${inline}${ignored}<!-- ${refs('assets/bad.js')} --></body>`);
    }
    add('assets/app.js', `const nav = ${JSON.stringify(nav.map(name => name + '.html'))};`);
    add('assets/dashboard.js', `function render(){ if (document.body.dataset.page !== 'workbench') return; location.href='rsi-report.html?' + Date.now(); }`);
    add('assets/summon.js', `location.href = 'application-center.html#summon';`);
    add('assets/center.mjs', `location.href = 'application-run.html?app=' + id;`);
    add('assets/run.cjs', `const card='<a class="' + color() + '" href="application-center.html"><span>返回应用中心</span></a>';
      const next = \`<a data-target="knowledge.html?id=\${format({id: \`\${key}\`})}"><span>管理资料库权限</span></a>\`;
      const source = 'https://example.org/test.html'; // 'agents.html'
      /* 与「智能体 (agents.html)」彻底分离；'agents.html' */
      querySelectorAll('.nav-item[href="workbench.html"]');
      button.download = 'settings.html'; const config = { download: 'chat.html' }; if (current === 'index.html') render();`);
    add('assets/bad.js', `location.href='application-run.html';`);
    const shell = await run(rendered, 'rendered');
    assert.strictEqual(shell.panorama.requirements.length, 1);
    assert.strictEqual(shell.panorama.requirements[0].pageCount, 9);
    const flows = shell.panorama.edges.filter(edge => edge.kind === 'flow');
    const expected: Record<string, string[]> = {
      index: nav, workbench: ['rsi-report'], chat: ['application-center'], 'application-center': ['application-run'],
      'application-run': ['application-center', 'knowledge'], knowledge: ['agents']
    };
    for (const name of Object.keys(scripts)) {
      const targets = (expected[name] || []).map(target => `${target}.html`).sort();
      assert.deepStrictEqual(flows.filter(edge => edge.from === `${name}.html`).map(edge => edge.to).sort(), targets, name);
      assert.deepStrictEqual(shell.domDigest.find(page => page.path === `${name}.html`)?.linksTo.slice().sort(), targets);
    }
    assert.deepStrictEqual(flows.filter(edge => edge.from === 'application-run.html').map(edge => edge.label).sort(), ['管理资料库权限', '返回应用中心'].sort());
    const renderedDir = path.join(zipDir, 'rendered');
    fs.writeFileSync(path.join(zipDir, 'outside.js'), `location.href='application-run.html'`);
    fs.symlinkSync(path.join(zipDir, 'outside.js'), path.join(renderedDir, 'assets/symlink.js'));
    fs.symlinkSync(path.join(renderedDir, 'assets'), path.join(renderedDir, 'alias'));
    assert.deepStrictEqual(await reanalyzeExtractedDir(renderedDir), { entryFile: shell.entryFile, panorama: shell.panorama, domDigest: shell.domDigest });

    const fixture = (files: Record<string, string>, name: string) => {
      const zip = new AdmZip();
      for (const [file, contents] of Object.entries(files)) zip.addFile(file, Buffer.from(contents));
      return run(zip, name);
    };
    const targets = (info: typeof shell, owner: string) => info.panorama.edges
      .filter(edge => edge.from === owner && edge.kind === 'flow').map(edge => edge.to).sort();
    const regexes = await fixture({
      'index.html': refs('inline.js'), 'chat.html': '', 'settings.html': '',
      'inline.js': String.raw`const escape=s=>s.replace(/[&<>"']/g,encode).replace(/'/g,'');const url=/https?:\/\//;const comment=/\/\*/;` +
        "const text=`${x.replace(/}/g, '')}`;const broken='unfinished\r\nconst brokenAgain=\"unfinished\n" +
        `const card='<a href="chat.html">进入对话</a>';location.href='settings.html';`
    }, 'regexes');
    assert.deepStrictEqual(targets(regexes, 'index.html'), ['chat.html', 'settings.html']);
    assert.strictEqual(regexes.panorama.edges.find(edge => edge.to === 'chat.html')?.label, '进入对话');

    const entryScript = refs('super-bear-entry.js');
    const sharedEntry = await fixture({
      'index.html': entryScript, 'chat.html': entryScript, 'browse.html': '', 'orders.html': '', 'chat-only.html': '',
      'super-bear-entry.js': `location.href='browse.html'; function chat(){ if (document.body.dataset.page !== 'chat') return;
        location.href='chat-only.html'; } location.href='orders.html';`
    }, 'shared-entry');
    assert.deepStrictEqual(targets(sharedEntry, 'index.html'), ['browse.html', 'orders.html']);
    assert.deepStrictEqual(targets(sharedEntry, 'chat.html'), ['browse.html', 'chat-only.html', 'orders.html']);

    const guarded = await fixture({
      'index.html': refs('app.js'), 'desk.html': `<body data-page="WorkBench">${refs('app.js')}</body>`,
      'Agents.html': refs('app.js'), 'detail.html': '', 'area.html': '', 'list.html': '',
      'app.js': String.raw`function desk(){if(document?.body?.dataset?.page != 'WORKBENCH'){return false;}
        if(ready){html='<a\nhref="detail.html">\n查看详情\n</a>';}}
        function agents(){if(body?.getAttribute?.('data-page') !== 'agents')return;
        html='<area href="area.html" />后续文本';} const home='list.html';`
    }, 'guarded-shell');
    assert.deepStrictEqual(targets(guarded, 'index.html'), ['list.html']);
    assert.deepStrictEqual(targets(guarded, 'desk.html'), ['detail.html']);
    assert.deepStrictEqual(targets(guarded, 'Agents.html'), ['area.html']);
    assert.strictEqual(guarded.panorama.edges.find(edge => edge.to === 'detail.html')?.label, '查看详情');
    assert.strictEqual(guarded.panorama.edges.find(edge => edge.to === 'area.html')?.label, undefined);

    const generic = await fixture({
      'index.html': refs('/assets/app.js'), 'pages/a.html': refs('/assets/app.js'), 'pages/b.html': refs('/assets/app.js'),
      'login.html': '', 'assets/app.js': `const links=['pages/a.html','pages/b.html','login.html'];`
    }, 'generic-shell');
    assert.strictEqual(generic.panorama.requirements.length, 1);
    assert.deepStrictEqual(targets(generic, 'index.html'), ['login.html', 'pages/a.html', 'pages/b.html']);
    assert.deepStrictEqual(targets(generic, 'pages/a.html'), []);
    assert.deepStrictEqual(targets(generic, 'pages/b.html'), []);

    const syntax = await fixture({
      'source.html': '<p></p>'.repeat(8100) + `<a href="hidden.html">超限</a>
        <script type="module" src="syntax.mjs"></script><script src="outside-parent/private.js"></script>
        <script type="text/javascript; charset=utf-8">location.href='mime.html';</script>
        <script type="">location.href='empty-type.html';</script>`,
      'syntax.mjs': `const [href = 'index.html'] = arr; [location.href = 'detail.html'] = arr;
        if ('settings.html' === current) report(); setAttribute('download', 'settings.html');
        const config={"download":'settings.html'}; querySelectorAll('[href="' + 'workbench.html' + '"]');
        switch(current){case 'workbench.html':break;} current.endsWith('settings.html');
        list.includes('settings.html'); list.indexOf('workbench.html');`,
      'index.html': '', 'detail.html': '', 'mime.html': '', 'empty-type.html': '', 'settings.html': '', 'workbench.html': '', 'hidden.html': ''
    }, 'syntax');
    assert.deepStrictEqual(targets(syntax, 'source.html'), ['detail.html', 'empty-type.html', 'index.html', 'mime.html']);
    const syntaxDir = path.join(zipDir, 'syntax');
    const emptyDir = path.join(zipDir, 'empty');
    fs.mkdirSync(emptyDir);
    for (const invalid of [path.join(zipDir, 'missing'), path.join(syntaxDir, 'source.html'), emptyDir]) {
      await assert.rejects(() => reanalyzeExtractedDir(invalid), { message: 'NO_HTML_ENTRY_FOUND' });
    }
    fs.writeFileSync(path.join(emptyDir, 'private.js'), `location.href='hidden.html';`);
    fs.writeFileSync(path.join(emptyDir, 'private.html'), 'outside the package');
    fs.symlinkSync(emptyDir, path.join(syntaxDir, 'outside-parent'));
    assert.deepStrictEqual((await reanalyzeExtractedDir(syntaxDir)).panorama, syntax.panorama);

    const domains = ['orders', 'approval', 'billing'];
    const domainFiles: Record<string, string> = {};
    for (const domain of domains) {
      for (const page of ['index', 'one', 'two', 'three']) domainFiles[`${domain}/${page}.html`] = refs('shell.js');
      domainFiles[`${domain}/shell.js`] = `const nav=['index.html','one.html','two.html','three.html'];`;
    }
    const scopedShells = await fixture(domainFiles, 'folder-threshold');
    assert.deepStrictEqual(scopedShells.panorama.requirements.map(group => group.folderPrefix).sort(), domains.slice().sort());
    for (const domain of domains) {
      assert.deepStrictEqual(targets(scopedShells, `${domain}/index.html`), ['one', 'three', 'two'].map(page => `${domain}/${page}.html`));
      for (const page of ['one', 'two', 'three']) assert.deepStrictEqual(targets(scopedShells, `${domain}/${page}.html`), []);
    }

    const inferred = await fixture({
      'a.html': refs('app.js'), 'b.html': refs('app.js'), 'start-here.html': `<a href="b.html">B</a>${refs('app.js')}`,
      'app.js': `const links=['start-here.html','a.html','b.html'];`
    }, 'inferred-entry');
    assert.strictEqual(inferred.entryFile, 'start-here.html');

    const limitsDir = path.join(zipDir, 'script-limits');
    fs.mkdirSync(limitsDir);
    const localFiles = Array.from({ length: 65 }, (_, index) => `script-${index}.js`);
    fs.writeFileSync(path.join(limitsDir, 'index.html'), refs(...localFiles));
    for (const page of ['first', 'last', 'overflow']) fs.writeFileSync(path.join(limitsDir, `${page}.html`), '<title>limits</title>');
    for (const [index, file] of localFiles.entries()) {
      let source = '';
      if (index === 0) source = `location.href='first.html';`.padEnd(256 * 1024, ' ') + `location.href='overflow.html'`;
      if (index === 63) source = `location.href='last.html'`;
      if (index === 64) source = `location.href='overflow.html'`;
      fs.writeFileSync(path.join(limitsDir, file), source);
    }
    const limited = await reanalyzeExtractedDir(limitsDir);
    assert.deepStrictEqual(limited.domDigest.find(page => page.path === 'index.html')?.linksTo, ['first.html', 'last.html']);

    fs.writeFileSync(path.join(limitsDir, 'a.html'), refs(...localFiles));
    fs.writeFileSync(path.join(limitsDir, 'b.html'), refs(localFiles[64]));
    fs.writeFileSync(path.join(limitsDir, 'index.html'), refs('entry-only.js'));
    fs.writeFileSync(path.join(limitsDir, 'entry-only.js'), `location.href='last.html';`);
    const prioritized = await reanalyzeExtractedDir(limitsDir);
    const linksFrom = (owner: string) => prioritized.domDigest.find(page => page.path === owner)?.linksTo.slice().sort();
    assert.deepStrictEqual(linksFrom('index.html'), ['last.html'], 'retain the entry script');
    assert.deepStrictEqual(linksFrom('b.html'), ['overflow.html'], 'retain the shared script');
    assert.deepStrictEqual(linksFrom('a.html'), ['first.html', 'overflow.html'], 'retain earliest remaining script references');

    const divided = new AdmZip();
    const folders = ['order-center', 'approval-flow'];
    for (const folder of folders) {
      divided.addFile(`${folder}/index.html`, Buffer.from(refs('../common.js')));
      divided.addFile(`${folder}/detail.html`, Buffer.from(refs('../common.js', 'detail.js')));
      divided.addFile(`${folder}/detail.js`, Buffer.from(`location.href='index.html'`));
    }
    divided.addFile('common.js', Buffer.from(`const nav = ['detail.html', '/approval-flow/detail.html', '/order-center/detail.html'];`));
    const dividedInfo = await run(divided, 'divided');
    assert.deepStrictEqual(dividedInfo.panorama.requirements.map(group => group.folderPrefix).sort(), folders.slice().sort());
    assert.deepStrictEqual(dividedInfo.panorama.edges.filter(edge => edge.kind === 'flow').map(edge => [edge.from, edge.to]).sort(),
      folders.flatMap(folder => [[`${folder}/index.html`, `${folder}/detail.html`], [`${folder}/detail.html`, `${folder}/index.html`]]).sort());

    const budgeted = new AdmZip();
    for (const series of ['left', 'right']) {
      for (let index = 0; index < 14; index++) {
        const name = (position: number) => `${series}-${String(13-position).padStart(2, '0')}.html`;
        budgeted.addFile(name(index), Buffer.from(index === 13 ? '' : refs(`${series}-${index}.js`)));
        if (index < 13) budgeted.addFile(`${series}-${index}.js`, Buffer.from(`location.href='${name(index+1)}'`));
      }
    }
    const budgetInfo = await run(budgeted, 'budgeted');
    assert.strictEqual(budgetInfo.entryFile, 'left-13.html');
    assert.deepStrictEqual(budgetInfo.panorama.requirements.map(group => [group.entryPath, group.pageCount]), [['left-13.html', 12], ['right-13.html', 12]]);

    const modalZip = new AdmZip();
    modalZip.addFile('app/index.html', Buffer.from('<title>应用入口</title><a href="detail.html">详情</a>'));
    modalZip.addFile('app/detail.html', Buffer.from('<title>详情</title>'));
    modalZip.addFile('payment-confirm/index.html', Buffer.from('<title>支付确认</title>'));
    modalZip.addFile('confirm-modal.html', Buffer.from('<title>确认弹窗</title>'));
    modalZip.addFile('delete-dialog.html', Buffer.from('<title>删除弹窗</title>'));
    const modalInfo = await run(modalZip, 'modals');
    const modalPaths = modalInfo.panorama.nodes.filter(node => !node.id.startsWith('__')).map(node => node.path);
    assert.deepStrictEqual(new Set(modalPaths), new Set(['app/index.html', 'app/detail.html', 'payment-confirm/index.html', 'confirm-modal.html', 'delete-dialog.html']));
    assert.ok(modalInfo.panorama.requirements.some(requirement => requirement.pagePaths.includes('payment-confirm/index.html')));

    const chain = new AdmZip();
    chain.addFile('list.html', Buffer.from('<title>列表</title><a href="detail.html">详情</a>'));
    chain.addFile('detail.html', Buffer.from('<title>详情</title><a href="edit.html">编辑</a>'));
    chain.addFile('edit.html', Buffer.from('<title>编辑</title>'));
    const chainInfo = await run(chain, 'chain');
    assert.strictEqual(chainInfo.entryFile, 'list.html');
    const chainReq = chainInfo.panorama.requirements.find(requirement => requirement.pagePaths.includes('list.html'))!;
    assert.deepStrictEqual(chainReq.pages.map(page => page.path), ['list.html', 'detail.html', 'edit.html']);
    assert.deepStrictEqual(chainReq.pages.map(page => page.depth), [0, 1, 2]);

    const large = new AdmZip();
    for (const [folder, prefix] of [['one', 'a'], ['two', 'b']] as const) {
      for (let index = 0; index < 14; index++) {
        const next = index < 13 ? `${prefix}${index + 1}.html` : `${prefix}0.html`;
        large.addFile(`${folder}/${prefix}${index}.html`, Buffer.from(`<title>${folder} ${index}</title><a href="${next}">next</a>`));
      }
    }
    const largeInfo = await run(large, 'large');
    assert.strictEqual(largeInfo.scanStatus, 'clean');
    assert.ok(!largeInfo.scanDetail.includes('requirements_truncated'));
    assert.ok(largeInfo.panorama.requirements.some(requirement => requirement.folderPrefix === 'one'));
    assert.ok(largeInfo.panorama.requirements.some(requirement => requirement.folderPrefix === 'two'));
    assert.ok(largeInfo.panorama.requirements.every(requirement => requirement.pageCount >= 10));
  } finally {
    fs.rmSync(zipDir, { recursive: true, force: true });
  }
}

const testDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingo-data-e2e-'));
process.env.DATA_DIR = testDataDir;
process.env.DATABASE_URL = '';
// Force the deterministic review engine so triage / Q&A tests never depend on
// (or bill) a real LLM endpoint.
process.env.LLM_API_KEY = '';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function parseTestSse(text:string) {
  return text.trim().split(/\r?\n\r?\n/).filter(frame => frame.startsWith('event:')).map(frame => {
    const [event, data] = frame.split(/\r?\n/);
    return {event:event.slice(7),data:JSON.parse(data.slice(6))};
  });
}

async function contextAndQuotaTests(baseUrl:string, projectId:string, cookie:string) {
  const {estimateTokens,clipChars,readFocusPageHtml,sanitizeHistory,reviewMessages,messageTokens} = await import('./aiContext');
  assert.strictEqual(estimateTokens('中文测'),2);
  assert.strictEqual(estimateTokens('abcde'),2);
  const {ThinkSplitter} = await import('./aiStream');
  for (const tag of ['think','THINKING']) {
    const sample = `前<${tag}>分析</${tag}>后`;
    for (let split = 0; split <= sample.length; split++) {
      const splitter = new ThinkSplitter();
      const parts = [splitter.push(sample.slice(0,split)),splitter.push(sample.slice(split)),splitter.flush()];
      assert.strictEqual(parts.map(item=>item.content).join(''),'前后');
      assert.strictEqual(parts.map(item=>item.thinking).join(''),'分析');
    }
  }
  for (const [sample,content,thinking] of [
    ['a < b','a < b',''],
    ['当阈值满足 x<t','当阈值满足 x<t',''],
    ['表头标签 <th','表头标签 <th',''],
    ['正文 <thi','正文 <thi',''],
    ['正文<think>分析 <t','正文','分析 <t'],
    ['正文<think>分析</THINK','正文','分析']
  ]) {
    const splitter = new ThinkSplitter();
    const parts = [...Array.from(sample, char => splitter.push(char)),splitter.flush()];
    assert.deepStrictEqual({content:parts.map(part => part.content).join(''),thinking:parts.map(part => part.thinking).join('')},{content,thinking});
    assert.deepStrictEqual(splitter.push('正文'),{content:'正文',thinking:''});
  }
  assert.strictEqual(clipChars('𠀀'.repeat(4001),4000),'𠀀'.repeat(4000));
  const many = Array.from({length:14},(_,index) => ({role:'user',content:String(index)}));
  assert.deepStrictEqual(sanitizeHistory([...many,{role:'system',content:'X'},{role:'user',content:{}},{role:'assistant',content:' '}]),many.slice(-12));
  assert.deepStrictEqual(sanitizeHistory([many[0],...Array(100).fill(null)]),[]);
  const dir = path.join(testDataDir,'review-context');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir,'focus.html'),'<label for="field">真实字段</label><select id="field"><option>选项</option></select><table><tr><th>费用</th></tr><tr><td>付款样例</td></tr></table><script>INVISIBLE</script>'+'字'.repeat(12000));
  fs.writeFileSync(path.join(dir,'other.htm'),'<h2>真实详情</h2>');
  fs.writeFileSync(path.join(dir,'unused.html'),'<p>SHOULD_NOT_LOAD</p>');
  assert.match((await readFocusPageHtml(dir,'focus.html'))!,/真实字段/);
  assert.strictEqual(await readFocusPageHtml(dir,'../../etc/passwd'),null);
  fs.symlinkSync(path.join(testDataDir,'lingo.sqlite'),path.join(dir,'outside.html'));
  assert.strictEqual(await readFocusPageHtml(dir,'outside.html'),null);
  fs.writeFileSync(path.join(dir,'inside.txt'),'<p>NOT_HTML</p>');
  fs.symlinkSync('inside.txt',path.join(dir,'inside.html'));
  assert.strictEqual(await readFocusPageHtml(dir,'inside.html'),null);
  const params = {currentPagePath:'focus.html',question:'查看详情',lang:'zh' as const,storageDir:dir,panorama:{edges:[]},prdRules:[],history:many,
    domDigest:['focus.html','other.htm','unused.html'].map((path,index) => ({path,title:['焦点','查看详情','其他'][index],buttons:[],inputs:[],headings:[],linksTo:[],tableHeaders:[],textSnippet:''})),
    pins:[{id:'pin',pin_index:1,author_name:'author',content:'批注',status:'open',page_path:'focus.html',anchor_text:'真实锚点',ai_verdict:'valid',anchor_selector:'选'.repeat(121),route_key:'路'.repeat(121),ai_reason_zh:'理'.repeat(241)}]};
  const messages = await reviewMessages(params,[],'system',12000);
  const prompt = messages.at(-1)!.content;
  for (const word of ['真实字段','选项','付款样例','真实详情','"anchorText":"真实锚点"','"aiVerdict":"valid"']) assert.ok(prompt.includes(word));
  const [pin] = JSON.parse(prompt.split('\n\nQuestion:')[0].slice(9)).pins;
  assert.strictEqual(pin.anchorSelector,'选'.repeat(120));
  assert.strictEqual(pin.routeKey,'路'.repeat(120));
  assert.strictEqual(pin.aiReasonZh,'理'.repeat(240));
  assert.doesNotMatch(prompt,/SHOULD_NOT_LOAD|INVISIBLE|�/);
  const small = await reviewMessages(params,[],'system',1000);
  assert.ok(messageTokens(small)<=1000);
  JSON.parse(small.at(-1)!.content.split('\n\nQuestion:')[0].slice(9));

  const {CONFIG} = await import('./config');
  const db = await (await import('./db')).getDb();
  const owner = await db.get('SELECT owner_id FROM projects WHERE id=?',[projectId]);
  assert.strictEqual((await (await import('./quotaService')).getUserEffectiveQuota(owner!.owner_id)).aiTokensPerDay,20000);
  const projectVersion = await db.get('SELECT storage_dir,entry_file FROM project_versions WHERE project_id=? ORDER BY version_num DESC LIMIT 1',[projectId]);
  const fixture = path.join(projectVersion!.storage_dir,projectVersion!.entry_file);
  const originalHtml = fs.readFileSync(fixture);
  const {objectPath} = await import('./storage/cas');
  const fixtureHash = (await import('crypto')).createHash('sha256').update(originalHtml).digest('hex');
  const originalLink = `${fixture}.fixture-original`;
  const fixtureTmp = `${fixture}.fixture-tmp`;
  if (CONFIG.CAS_DEDUP_ENABLED) {
    const object = fs.statSync(objectPath(fixtureHash));
    const published = fs.statSync(fixture);
    assert.deepStrictEqual([published.dev,published.ino],[object.dev,object.ino]);
  }
  fs.linkSync(fixture,originalLink);
  const originalFetch = global.fetch;
  const oldKey = CONFIG.LLM_API_KEY;
  const captured:any[] = [];
  try {
    fs.writeFileSync(fixtureTmp,'<title>额度回归</title><main>'+'额度'.repeat(2000)+'</main>');
    fs.renameSync(fixtureTmp,fixture);
    if (CONFIG.CAS_DEDUP_ENABLED) assert.deepStrictEqual(fs.readFileSync(objectPath(fixtureHash)),originalHtml);
    CONFIG.LLM_API_KEY = 'isolated-test-key';
    global.fetch = async (url,options) => {
      if (String(url).startsWith(baseUrl+'/')) return originalFetch(url,options);
      assert.strictEqual(String(url), CONFIG.LLM_BASE_URL.replace(/\/$/,'')+'/chat/completions');
      const payload = JSON.parse(String(options?.body));
      captured.push(payload.messages);
      return Response.json({choices:[{message:{reasoning_content:'判定',content:'<think>核对</think>答案'}}]});
    };
    for (let round=0;round<2;round++) {
      const response = await fetch(`${baseUrl}/api/projects/${projectId}/ai/ask`,{method:'POST',headers:{'Content-Type':'application/json',Cookie:cookie,'X-Forwarded-For':'192.0.2.230'},body:JSON.stringify({question:'比较两个页面的规则',history:round ? [{role:'user',content:'上个问题'},{role:'assistant',content:'上个答案'}] : []})});
      const reply = await response.json() as any;
      assert.strictEqual(reply.answer,'答案'); assert.strictEqual(reply.thinking,'判定核对'); assert.deepStrictEqual(reply.findings,[]);
    }
    assert.deepStrictEqual(captured[1].map((message:any) => message.role),['system','user','assistant','user']);
    assert.ok(captured[0][0].content.includes('Wiki index'));
    assert.ok(!JSON.stringify(captured[0]).includes('额度'.repeat(100)));
    assert.ok(!await db.get("SELECT id FROM ai_usage_logs WHERE project_id=? AND error_code='TOKEN_QUOTA'",[projectId]));
    const {generateFullPrd}=await import('./aiService');
    const {ensurePanorama}=await import('./requirements');
    global.fetch=async (_url,options)=>{
      const payload=JSON.parse(String(options?.body));
      assert.ok(payload.max_tokens>=6144 && payload.max_tokens<=16384);
      assert.equal(payload.response_format,undefined);
      assert.match(payload.messages[0].content,/Given/);
      assert.match(payload.messages[1].content,/付款样例/);
      return Response.json({usage:{prompt_tokens:410,completion_tokens:90},choices:[{finish_reason:'stop',message:{content:'# 工程规格\n\n## 字段校验 | Field validation\n\n来源 focus.html：选择付款选项。\n\n<!-- en -->\n\nSelect the payment option.\n\n## 验收 | Acceptance\n\nGiven 付款数据 When 打开页面 Then 显示付款样例。\n\n<!-- en -->\n\nGiven data, when opening the view, then a payment row is visible.'}}]});
    };
    const full=await generateFullPrd('测试原型',params.domDigest,[],{storageDir:dir,panorama:ensurePanorama({},'focus.html')});
    assert.strictEqual(full.tokenCost,500);
    assert.strictEqual(full.rules[0].titleEn,'Field validation');
    assert.strictEqual(full.rules[0].sourcePage,'focus.html');
    assert.match(full.markdownEn,/Select the payment option/);
    assert.doesNotMatch(full.markdownZh,/<!-- en -->|Select the payment option/);
    assert.match(full.markdownZh,/## 验收/);
  } finally {
    global.fetch = originalFetch; CONFIG.LLM_API_KEY = oldKey;
    fs.rmSync(fixtureTmp,{force:true});
    fs.renameSync(originalLink,fixture);
    fs.rmSync(originalLink,{force:true});
  }
}

async function getProjectDetail(baseUrl: string, projectId: string, cookie: string) {
  const res = await fetch(`${baseUrl}/api/projects/${projectId}`, { headers: { Cookie: cookie } });
  assert.strictEqual(res.status, 200);
  return ((await res.json()) as any).project;
}

async function waitForPinTriage(
  baseUrl: string,
  projectId: string,
  pinId: string,
  cookie: string,
  maxMs = 5000
): Promise<{ project: any; pin: any } | null> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < maxMs) {
    const project = await getProjectDetail(baseUrl, projectId, cookie);
    const pin = project.pins.find((p: any) => p.id === pinId);
    if (pin && pin.aiAnalyzedAt) return { project, pin };
    await sleep(120);
  }
  return null;
}

async function verifyLegacyUserMigration() {
  const { SqliteAdapter } = await import('./db');
  const SQL = await initSqlJs();
  const legacy = new SQL.Database();
  const file = path.join(testDataDir, 'legacy', 'lingo.sqlite');
  const historical = {
    id: 'legacy-user', phone: '13800138000', email: ' Legacy@Example.com ', password_hash: 'legacy-hash',
    nickname: 'Legacy', plan: 'pro', is_verified: 1, preferred_lang: 'en', created_at: 100, last_login_at: 200,
    role: 'user', status: 'banned_temp', ban_reason: 'test', banned_until: 300, token_version: 7,
    plan_code: 'pro', plan_expires_at: 400, quota_overrides_json: '{"maxProjects":25}', kyc_status: 'verified',
    admin_note: 'historical note', last_login_ip_masked: '192.0.2.*', deleted_at: 500
  };
  legacy.run(`CREATE TABLE users (
    id VARCHAR(36) PRIMARY KEY, phone VARCHAR(24) UNIQUE NOT NULL, email VARCHAR(120) UNIQUE,
    password_hash TEXT, nickname VARCHAR(64) NOT NULL, plan VARCHAR(16) NOT NULL,
    is_verified INTEGER NOT NULL, preferred_lang VARCHAR(8) NOT NULL, created_at BIGINT NOT NULL, last_login_at BIGINT NOT NULL,
    role TEXT, status TEXT, ban_reason TEXT, banned_until BIGINT, token_version INTEGER, plan_code TEXT,
    plan_expires_at BIGINT, quota_overrides_json TEXT, kyc_status TEXT, admin_note TEXT, last_login_ip_masked TEXT, deleted_at BIGINT
  )`);
  const keys = Object.keys(historical);
  legacy.run(`INSERT INTO users (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`, Object.values(historical));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, legacy.export());
  legacy.close();

  const insert = 'INSERT INTO users (id, phone, email, nickname, created_at, last_login_at) VALUES (?, NULL, ?, ?, 1, 1)';
  for (const run of [1, 2]) {
    const adapter = new SqliteAdapter(file);
    await adapter.init();
    try {
      assert.deepStrictEqual(await adapter.get('SELECT * FROM users WHERE id = ?', [historical.id]), {
        ...historical, email: 'legacy@example.com', is_verified: true
      });
      const columns = await adapter.query('PRAGMA table_info(users)');
      assert.strictEqual(columns.find(column => column.name === 'phone')?.notnull, 0);
      if (run === 1) {
        await adapter.run(insert, ['new-user', 'new@example.com', 'New']);
        await assert.rejects(adapter.run(insert, ['duplicate', 'LEGACY@example.com', 'Duplicate']), /idx_users_email_lower/);
      }
      assert.deepStrictEqual(await adapter.get('SELECT phone FROM users WHERE id = ?', ['new-user']), { phone: null });
    } finally {
      await adapter.close();
    }
  }
}

async function directUploadRegression(base:string) {
  const {getDb}=await import('./db'), db=await getDb();
  const {signAuthToken}=await import('./auth'), {hashToken}=await import('./pat');
  const {flushCache}=await import('./configService');
  const owner=crypto.randomUUID(), patId=crypto.randomUUID(), pat='lgp_'+crypto.randomBytes(36).toString('base64url');
  await db.run('INSERT INTO users(id,nickname,created_at,last_login_at) VALUES(?,?,?,?)',[owner,'Upload test',Date.now(),Date.now()]);
  await db.run('INSERT INTO user_api_tokens(id,user_id,name,token_prefix,token_hash,created_at) VALUES(?,?,?,?,?,?)',[patId,owner,'Upload test',pat.slice(0,10),hashToken(pat),Date.now()]);
  const bearer=(key:string)=>({Authorization:`Bearer ${key}`});
  async function prepare(args:Record<string,unknown>={},key=pat) {
    const response=await fetch(`${base}/mcp`,{method:'POST',headers:{...bearer(key),'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'lingo_prepare_upload',arguments:args}})});
    const reply=await response.json() as any;
    assert.ok(reply.result,JSON.stringify(reply)); return reply.result.structuredContent;
  }
  const zip=new AdmZip(); zip.addFile('首页复刻版/index.html',Buffer.from('<title>上传测试</title>'));
  for(const name of ['.DS_Store','__MACOSX/sidecar','.~lock.test#','report.docx','x.py','x.command','.claude/launch.json','node_modules/x.js','.env','INDEX.HTML','empty.css']) zip.addFile(`首页复刻版/${name}`,Buffer.alloc(0));
  zip.addFile('首页复刻版/random.png',crypto.randomBytes(3*2**20));
  const bytes=zip.toBuffer();
  for(let cursor=bytes.readUInt32LE(bytes.length-6);bytes.readUInt32LE(cursor)===0x02014b50;) {
    bytes.writeUInt16LE(8,cursor+8);bytes.writeUInt16LE(8,bytes.readUInt32LE(cursor+42)+6);
    cursor+=46+bytes.readUInt16LE(cursor+28)+bytes.readUInt16LE(cursor+30)+bytes.readUInt16LE(cursor+32);
  }
  const upload=(key:string,body:any=bytes,headers:Record<string,string>={'Content-Type':'application/zip'})=>fetch(`${base}/api/mcp/upload`,{method:'POST',headers:{...bearer(key),...headers},body});
  const verify=async(response:Response,status=200,code?:string)=>{const result=await response.json() as any;assert.strictEqual(response.status,status,JSON.stringify(result));if(code) assert.strictEqual(result.error,code);return result;};
  assert.strictEqual((await prepare({filename:'bad.txt'})).error,'INVALID_ARGUMENTS');
  assert.strictEqual((await prepare({sizeBytes:4*2**30})).error,'PACKAGE_TOO_LARGE');
  const first=await prepare({commitTitle:'Ticket upload',shareToolbarEnabled:false,shareAiChatEnabled:false,sizeBytes:bytes.length});
  assert.match(first.uploadId,/^lup_[\w-]{43}$/); assert.strictEqual(first.uploadUrl,`${base}/api/mcp/upload`);
  const responses=await Promise.all([upload(first.uploadId),upload(first.uploadId)]);
  await verify(responses.find(response=>response.status===409)!,409,'UPLOAD_TICKET_USED');
  const created=await verify(responses.find(response=>response.status===200)!);
  assert.deepStrictEqual([created.commitTitle,created.sourceChannel,created.parentVersionNum],['Ticket upload','mcp',null]);
  assert.strictEqual(created.entryFile.toLowerCase(),'index.html'); assert.strictEqual(created.ignoredCount,3);assert.strictEqual(created.skippedCount,7);
  assert.deepStrictEqual(new Set(created.skippedFiles.map((file:any)=>file.reason)),new Set(['blocked_dir','blocked_filename','hidden_path','blocked_extension','duplicate_path']));
  assert.deepStrictEqual([created.shareToolbarEnabled,created.shareAiChatEnabled],[false,false]);
  const {__maxChunkBytes,decodeEntryName}=await import('./zipStream');assert.ok(__maxChunkBytes>0 && __maxChunkBytes<=65536);
  assert.strictEqual(decodeEntryName(Buffer.from('cad7d2b32e68746d6c','hex'),0),'首页.html');
  const target={projectId:created.projectId};
  const second=await prepare({...target,shareToolbarEnabled:true,shareAiChatEnabled:true});
  const form=new FormData();form.append('file',new Blob(['<title>Update</title>']),'update.htm');
  const updated=await verify(await upload(second.uploadId,form,{}));
  assert.deepStrictEqual([updated.version,updated.isNewProject,updated.shareToolbarEnabled,updated.shareAiChatEnabled],[2,false,true,true]);
  const third=await prepare({slug:created.slug,filename:'page.html'});
  // Omitted Content-Type (curl default application/x-www-form-urlencoded) >100KB returns 415 without burning the ticket
  await verify(await upload(third.uploadId,Buffer.alloc(150*1024,0x61),{'Content-Type':'application/x-www-form-urlencoded'}),415,'UNSUPPORTED_MEDIA_TYPE');
  const {CONFIG_REGISTRY}=await import('./configRegistry');
  const {getConfigValue}=await import('./configService');
  assert.strictEqual(CONFIG_REGISTRY.filter(c=>c.key==='upload.parse_timeout_ms').length,1);
  assert.strictEqual(await getConfigValue<number>('upload.parse_timeout_ms'),60000);
  const preserved=await verify(await upload(third.uploadId,Buffer.from('<title>Third</title>')));
  assert.deepStrictEqual([preserved.shareUrl,preserved.version,preserved.shareToolbarEnabled,preserved.shareAiChatEnabled],[created.shareUrl,3,true,true]);
  const expired=await prepare(target);await db.run('UPDATE mcp_upload_tickets SET expires_at=0 WHERE token_hash=?',[hashToken(expired.uploadId)]);
  await verify(await upload(expired.uploadId,'x'),410,'UPLOAD_TICKET_EXPIRED');await verify(await upload('lup_unknown','x'),404,'UPLOAD_TICKET_NOT_FOUND');
  await verify(await upload(pat,'x'),403,'PAT_PATH_FORBIDDEN');
  const small=await prepare(target);await db.run('UPDATE mcp_upload_tickets SET max_bytes=1 WHERE token_hash=?',[hashToken(small.uploadId)]);
  const chunks=new ReadableStream({start(controller){controller.enqueue(Buffer.from('a'));controller.enqueue(Buffer.from('b'));controller.close();}});
  await verify(await fetch(`${base}/api/mcp/upload`,{method:'POST',headers:{...bearer(small.uploadId),'Content-Type':'application/octet-stream'},body:chunks,duplex:'half'} as any),413,'PACKAGE_TOO_LARGE');
  const paused=await prepare(target);
  await db.run("INSERT INTO system_configs(config_key,value_text,value_type,updated_at) VALUES('site.maintenance_enabled','true','boolean',?)",[Date.now()]);flushCache();
  try {await verify(await upload(paused.uploadId,'x'),503,'MAINTENANCE');assert.strictEqual((await prepare(target)).error,'MAINTENANCE');}
  finally {await db.run("DELETE FROM system_configs WHERE config_key='site.maintenance_enabled'");flushCache();}
  const revoked=await prepare(target), jwtTicket=await prepare(target,signAuthToken(owner));
  await db.run('UPDATE user_api_tokens SET revoked_at=? WHERE id=?',[Date.now(),patId]);
  await verify(await upload(revoked.uploadId,'x'),401,'UPLOAD_TICKET_REVOKED');
  await db.run('UPDATE users SET token_version=token_version+1 WHERE id=?',[owner]);
  await verify(await upload(jwtTicket.uploadId,'x'),401,'UPLOAD_TICKET_REVOKED');
  assert.deepStrictEqual(fs.readdirSync(path.join(testDataDir,'storage','.ingest')),[]);
  const {extractAndAnalyzeUpload}=await import('./zipEngine');
  const fixture=new AdmZip();fixture.addFile('root/index.html',Buffer.from('<title>Static</title>'));
  const extract=(data:Buffer)=>extractAndAnalyzeUpload(data,'fixture.zip',path.join(testDataDir,crypto.randomUUID()));
  const gb=Buffer.from(fixture.toBuffer()), central=gb.readUInt32LE(gb.length-6);
  gb.writeUInt16LE(0,central+8);gb.writeUInt16LE(0,6);
  Buffer.from('cad7d2b3','hex').copy(gb,central+46);Buffer.from('cad7d2b3','hex').copy(gb,30);
  assert.strictEqual((await extract(gb)).entryFile,'index.html');
  const legacy=fixture.toBuffer(), end=legacy.length-22, extra=Buffer.alloc(28), wide=Buffer.alloc(56), locator=Buffer.alloc(20), footer=Buffer.from(legacy.subarray(end));
  const descriptor=Buffer.from(legacy.subarray(central,end));extra.writeUInt16LE(1);extra.writeUInt16LE(24,2);
  for(const [index,field] of [24,20,42].entries()){extra.writeBigUInt64LE(BigInt(descriptor.readUInt32LE(field)),4+8*index);descriptor.writeUInt32LE(0xffffffff,field);}
  const extraAt=46+descriptor.readUInt16LE(28);descriptor.writeUInt16LE(descriptor.readUInt16LE(30)+extra.length,30);
  wide.writeUInt32LE(0x06064b50);wide.writeBigUInt64LE(44n,4);wide.writeBigUInt64LE(1n,24);wide.writeBigUInt64LE(1n,32);wide.writeBigUInt64LE(BigInt(descriptor.length+extra.length),40);wide.writeBigUInt64LE(BigInt(central),48);
  locator.writeUInt32LE(0x07064b50);locator.writeBigUInt64LE(BigInt(end+extra.length),8);locator.writeUInt32LE(1,16);footer.fill(255,8,20);
  assert.strictEqual((await extract(Buffer.concat([legacy.subarray(0,central),descriptor.subarray(0,extraAt),extra,descriptor.subarray(extraAt),wide,locator,footer]))).entryFile,'index.html');
  for(const [code,change] of [
    ['ARCHIVE_PATH_TRAVERSAL',(data:Buffer,at:number)=>data.write('../x',at+46)],
    ['ARCHIVE_SYMLINK',(data:Buffer,at:number)=>data.writeUInt32LE(0xa0000000,at+38)],
    ['INVALID_ARCHIVE',(data:Buffer,at:number)=>data.writeUInt16LE(1,at+8)]
  ] as const) {const data=Buffer.from(fixture.toBuffer());change(data,data.readUInt32LE(data.length-6));await assert.rejects(extract(data),new RegExp(code));}
  const skipped=new AdmZip();skipped.addFile('report.docx',Buffer.from('x'));await assert.rejects(extract(skipped.toBuffer()),/NO_VALID_STATIC_FILES/);
  const ratio=new AdmZip();ratio.addFile('page.html',Buffer.alloc(70000));await assert.rejects(extract(ratio.toBuffer()),/ARCHIVE_COMPRESSION_RATIO/);
  await db.run("INSERT INTO system_configs(config_key,value_text,value_type,updated_at) VALUES('upload.max_zip_files','10','number',?)",[Date.now()]);flushCache();
  try {for(let index=0;index<10;index++) fixture.addFile(`${index}.css`,Buffer.alloc(0));await assert.rejects(extract(fixture.toBuffer()),/TOO_MANY_FILES_IN_ARCHIVE/);}
  finally {await db.run("DELETE FROM system_configs WHERE config_key='upload.max_zip_files'");flushCache();}
  console.log('  ✓ Direct raw/multipart uploads, ticket lifecycle, ZIP decoding, skip report, chunk bounds and rejection policies');
}

async function runE2E() {
  fs.rmSync(testDataDir, { recursive: true, force: true });
  const { createApp } = await import('./index');
  const { getDb } = await import('./db');

  const app = await createApp();
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  console.log(`[E2E] Server started at ${baseUrl}`);

  try {
    await verifyLegacyUserMigration();
    // 1. Health check
    const healthRes = await fetch(`${baseUrl}/api/health`);
    const health = (await healthRes.json()) as any;
    assert.strictEqual(health.ok, true);
    assert.strictEqual(health.dbEngine, 'sqlite');
    await requirementRegression();
    await zipRegression();
    await directUploadRegression(baseUrl);
    if (fs.existsSync(path.resolve(process.cwd(), 'dist/client/index.html'))) {
      const spaHome = await fetch(`${baseUrl}/`);
      assert.strictEqual(spaHome.status, 200);
      assert.strictEqual(spaHome.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
      const spaAdmin = await fetch(`${baseUrl}/admin/overview`);
      assert.strictEqual(spaAdmin.status, 200);
      assert.strictEqual(spaAdmin.headers.get('cache-control'), 'no-cache, no-store, must-revalidate');
      const missingChunk = await fetch(`${baseUrl}/assets/OverviewPage-stale000.js`);
      assert.strictEqual(missingChunk.status, 404);
      assert.strictEqual(missingChunk.headers.get('cache-control'), 'no-store');
    }
    console.log('  ✓ 1. Health check & SQLite persistence initialized');

    // 2. Unauthenticated user uploads a .zip package -> receives stagingToken
    const zipV1 = new AdmZip();
    zipV1.addFile(
      'index.html',
      Buffer.from(
        `<!DOCTYPE html><html><head><title>订单履约台 v1</title></head><body><h1>订单中心</h1><input placeholder="输入订单号"/><a href="modal.html"><button>批量发货 (超50单确认)</button></a></body></html>`
      )
    );
    zipV1.addFile(
      'modal.html',
      Buffer.from(
        `<!DOCTYPE html><html><head><title>发货二次确认弹窗</title></head><body><div role="dialog"><button>确认发货</button></div></body></html>`
      )
    );

    const fd1 = new FormData();
    fd1.append('file', new Blob([zipV1.toBuffer()]), 'order-center-v1.zip');
    const stageRes = await fetch(`${baseUrl}/api/upload`, { method: 'POST', body: fd1 });
    assert.strictEqual(stageRes.status, 200);
    const stageData = (await stageRes.json()) as any;
    assert.strictEqual(stageData.requiresAuth, true);
    assert.ok(stageData.stagingToken, 'stagingToken should be issued for guest upload');
    assert.strictEqual(stageData.summary.pageCount, 2);
    assert.deepStrictEqual(stageData.skippedFiles,[]);
    assert.deepStrictEqual(fs.readdirSync(path.join(testDataDir,'storage','.ingest')),[]);
    console.log('  ✓ 2. Guest .zip upload staged safely -> triggers Lingo AI Main Login flow');

    const userEmail = 'owner@example.com';
    const initialPassword = 'initialPassword2026';
    const newPassword = 'lingoPassword2026';
    const postAuth = (route: string, body: Record<string, unknown>, cookie?: string) => fetch(`${baseUrl}/api/auth/${route}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
      body: JSON.stringify(body)
    });
    const register = (email: string, password: string, stagingToken?: string) => postAuth('register', { email, password, stagingToken });
    const registrationDb = await getDb();
    const { flushCache } = await import('./configService');
    await registrationDb.run(`INSERT INTO system_configs (config_key, value_text, value_type, updated_at)
      VALUES ('site.registration_enabled', 'false', 'boolean', ?)`, [Date.now()]);
    flushCache();
    try {
      const registrationDisabled = await register(userEmail, initialPassword);
      assert.strictEqual(registrationDisabled.status, 403);
      assert.strictEqual(((await registrationDisabled.json()) as any).error, 'REGISTRATION_DISABLED');
    } finally {
      await registrationDb.run("DELETE FROM system_configs WHERE config_key = 'site.registration_enabled'");
      flushCache();
    }
    const invalidEmail = await register('not-an-email', initialPassword);
    assert.strictEqual(invalidEmail.status, 400);
    assert.strictEqual(((await invalidEmail.json()) as any).error, 'INVALID_EMAIL');
    for (const route of ['password-login', 'register']) {
      const result = await postAuth(route, { email: { toString: null }, password: 'secret' });
      assert.strictEqual(result.status, 400);
    }
    assert.strictEqual((await fetch(`${baseUrl}/api/health`)).status, 200);
    for (const password of ['short', 'x'.repeat(129), { toString: null }]) {
      const response = await postAuth('register', { email: userEmail, password });
      assert.strictEqual(response.status, 400);
      assert.strictEqual(((await response.json()) as any).error, 'WEAK_PASSWORD');
    }
    const race = await Promise.all(['Race@Example.com', 'race@example.com'].map(email => postAuth('register', {
      email, password: initialPassword, role: 'admin', plan: 'pro', stagingToken: { toString: null }
    })));
    assert.deepStrictEqual(race.map(response => response.status).sort(), [201, 409]);
    assert.strictEqual(((await race.find(response => response.status === 409)!.json()) as any).error, 'EMAIL_EXISTS');
    const raceData = (await race.find(response => response.status === 201)!.json()) as any;
    assert.strictEqual(raceData.user.plan, 'free');
    assert.strictEqual(raceData.claimError, null);
    assert.deepStrictEqual(await registrationDb.get('SELECT role, plan FROM users WHERE id = ?', [raceData.user.id]), { role: 'user', plan: 'free' });
    for (const attempt of Array.from({ length: 8 }, (_, index) => index + 1)) {
      const result = await postAuth('password/set', { password: newPassword }, `lingo_session=${raceData.token}`);
      assert.strictEqual(result.status, attempt === 8 ? 429 : 401);
      assert.strictEqual(((await result.json()) as any).error, attempt === 8 ? 'LOGIN_LOCKED' : 'WRONG_CURRENT_PASSWORD');
    }
    assert.strictEqual((await postAuth('password/set', { password: newPassword, currentPassword: initialPassword }, `lingo_session=${raceData.token}`)).status, 429);
    const loginRes = await register(`  ${userEmail.toUpperCase()}  `, initialPassword, stageData.stagingToken);
    assert.strictEqual(loginRes.status, 201);
    const duplicateEmail = await register(userEmail.toUpperCase(), initialPassword);
    assert.strictEqual(duplicateEmail.status, 409);
    assert.strictEqual(((await duplicateEmail.json()) as any).error, 'EMAIL_EXISTS');
    const setCookies = loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : [loginRes.headers.get('set-cookie') || ''];
    let sessionCookie = setCookies.map(c => c.split(';')[0]).join('; ');
    assert.ok(setCookies.some(c => c.includes('Path=/api')), 'Session cookie must be scoped to Path=/api');

    const loginData = (await loginRes.json()) as any;
    assert.strictEqual(loginData.user.email, userEmail);
    assert.strictEqual(loginData.user.emailMasked, 'ow***@example.com');
    assert.strictEqual(loginData.user.phone, null);
    assert.strictEqual(loginData.user.phoneMasked, '');
    assert.strictEqual(loginData.user.isVerified, true);
    assert.strictEqual(loginData.user.hasPassword, true);
    assert.ok(!Object.hasOwn(loginData.user, 'password_hash'));
    assert.strictEqual(loginData.user.preferredLang, 'zh');
    assert.strictEqual(loginData.claimError, null);
    assert.ok(loginData.claimedProject, 'Staged prototype must be auto-claimed upon registration');
    const project = loginData.claimedProject;
    assert.strictEqual(project.isOwner, true);
    const me = await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: sessionCookie } });
    assert.strictEqual(me.status, 200);
    const meUser = ((await me.json()) as any).user;
    assert.strictEqual(meUser.hasPassword, true);
    assert.ok(!Object.hasOwn(meUser, 'password_hash'));
    assert.strictEqual(project.watermarkText, 'owner · ow***@example.com');
    assert.strictEqual(project.currentVersion, 1);
    assert.ok(project.panorama.nodes.length >= 3);
    assert.ok(project.prd.rules.length >= 3);
    assert.strictEqual(project.prd.skillName,'prd-writer');
    assert.strictEqual(project.prd.skillVersion,'1.0.0');
    assert.match(project.prd.markdownZh,/## .*页面规格/);
    assert.match(project.prd.markdownZh,/Given.*When.*Then/);
    const skill=(await import('./prdSkill')).loadPrdSkill();
    assert.match(skill.instructions,/权限矩阵/); assert.match(skill.template,/P0/);
    const wikiResponse=await fetch(`${baseUrl}/api/projects/${project.id}/wiki`,{headers:{Cookie:sessionCookie}});
    const wiki=await wikiResponse.json() as any;
    assert.strictEqual(wikiResponse.status,200);
    assert.deepStrictEqual(new Set(wiki.pages.map((page:any)=>page.kind)),new Set(['index','requirement','page','prd','pins']));
    const {readSourceSnippet,searchWiki}=await import('./wikiEngine');
    const wikiDb=await getDb();
    assert.ok((await searchWiki(wikiDb,project.id,1,'页面规格','prd')).length);
    const sourceDir=(await wikiDb.get('SELECT storage_dir FROM project_versions WHERE project_id=? AND version_num=1',[project.id]))!.storage_dir;
    assert.throws(()=>readSourceSnippet(sourceDir,'../index.html'));
    assert.ok(readSourceSnippet(sourceDir,project.entryFile,{startLine:1,endLine:2}).startsWith('1:'));

    const projectListRes = await fetch(`${baseUrl}/api/projects`, { headers: { Cookie: sessionCookie } });
    assert.strictEqual(projectListRes.status, 200);
    const projectList = (await projectListRes.json()) as any;
    const projectSummary = projectList.projects.find((item: any) => item.id === project.id);
    assert.ok(projectSummary);
    const realPageCount = new Set(project.panorama.nodes.filter((n: any) => n.kind !== 'ai_edge' && !String(n.id).startsWith('__')).map((n: any) => n.path)).size;
    assert.deepStrictEqual([projectSummary.versionCount,projectSummary.pageCount,projectSummary.latestCommitTitle,projectSummary.latestSourceChannel,projectSummary.latestVersionAt],[1,realPageCount,'首次发布','web',project.versions[0].createdAt]);
    for (const item of [project, projectSummary]) {
      assert.strictEqual(item.shareToolbarEnabled, true);
      assert.strictEqual(item.shareAiChatEnabled, true);
    }
    await verifyShareOverlaySettings(baseUrl, project, sessionCookie);
    assert.strictEqual(projectSummary.requirementCount, projectSummary.requirements.length);
    assert.ok(projectSummary.requirements.every((item: any) => item.id && item.name && item.entryPath && item.pageCount >= 1));
    assert.ok(!Object.hasOwn(projectSummary, 'panorama_json'));

    const treeRes = await fetch(`${baseUrl}/api/projects/${project.id}/tree`, { headers: { Cookie: sessionCookie } });
    assert.strictEqual(treeRes.status, 200);
    const tree = (await treeRes.json()) as any;
    assert.deepStrictEqual(tree.requirements.map((item: any) => item.id), projectSummary.requirements.map((item: any) => item.id));
    assert.ok(tree.pages.every((page: any) => page.requirementId && Number.isInteger(page.openPins) && Number.isInteger(page.totalPins)));
    assert.strictEqual(tree.openPins, undefined);
    assert.strictEqual(tree.totalPins, undefined);
    assert.strictEqual((await fetch(`${baseUrl}/api/projects/${project.id}/tree`)).status, 401);
    assert.strictEqual((await fetch(`${baseUrl}/api/projects/${project.id}/tree`, { headers: { Cookie: `lingo_session=${raceData.token}` } })).status, 404);
    const legacyDb = await getDb();
    const legacyVersion = await legacyDb.get<any>('SELECT panorama_json FROM project_versions WHERE project_id=? AND version_num=?', [project.id, 1]);
    await legacyDb.run('UPDATE project_versions SET panorama_json=? WHERE project_id=? AND version_num=?', ['{"nodes":[{"id":"index.html","path":"index.html"}],', project.id, 1]);
    try {
      assert.strictEqual((await fetch(`${baseUrl}/api/projects`, { headers: { Cookie: sessionCookie } })).status, 200);
      assert.strictEqual((await fetch(`${baseUrl}/api/projects/${project.id}`, { headers: { Cookie: sessionCookie } })).status, 200);
      assert.strictEqual((await fetch(`${baseUrl}/api/projects/${project.id}/tree`, { headers: { Cookie: sessionCookie } })).status, 200);
      assert.strictEqual((await fetch(`${baseUrl}/api/projects/${project.id}/public-manifest`, { headers: { Cookie: sessionCookie } })).status, 200);
      assert.strictEqual((await legacyDb.get<any>('SELECT panorama_json FROM project_versions WHERE project_id=? AND version_num=?', [project.id, 1])).panorama_json, '{"nodes":[{"id":"index.html","path":"index.html"}],');
    } finally {
      await legacyDb.run('UPDATE project_versions SET panorama_json=? WHERE project_id=? AND version_num=?', [legacyVersion.panorama_json, project.id, 1]);
    }

    // Page relationship map: every parsed transition must carry the trigger
    // label (link/button text) and duplicate transitions must be merged so the
    // canvas can draw one labeled edge per page pair.
    const modalEdge = project.panorama.edges.find(
      (e: any) => e.from === 'index.html' && e.to === 'modal.html'
    );
    assert.ok(modalEdge, 'Panorama must contain the index -> modal.html transition');
    assert.ok(
      typeof modalEdge.label === 'string' && modalEdge.label.includes('批量发货'),
      'Panorama edges must carry the trigger label from the prototype link text'
    );
    assert.strictEqual(
      project.panorama.edges.filter(
        (e: any) => e.from === 'index.html' && e.to === 'modal.html'
      ).length,
      1,
      'Duplicate transitions must be merged into a single labeled edge'
    );
    console.log(`  ✓ 3. Email registration, validation, duplicate rejection & staging auto-claim succeeded (/p/${project.slug})`);

    // 4. Set Password & Verify Password Login (+ token_version bump & cookie refresh)
    const oldPrePwdCookie = sessionCookie;
    const wrongCurrentPwdRes = await fetch(`${baseUrl}/api/auth/password/set`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ currentPassword: 'incorrect-password', password: newPassword })
    });
    assert.strictEqual(wrongCurrentPwdRes.status, 401);
    assert.strictEqual(((await wrongCurrentPwdRes.json()) as any).error, 'WRONG_CURRENT_PASSWORD');
    const setPwdRes = await fetch(`${baseUrl}/api/auth/password/set`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ currentPassword: initialPassword, password: newPassword })
    });
    assert.strictEqual(setPwdRes.status, 200);
    const refreshedPwdCookies = setPwdRes.headers.getSetCookie
      ? setPwdRes.headers.getSetCookie()
      : [setPwdRes.headers.get('set-cookie') || ''];
    assert.ok(refreshedPwdCookies.some(c => c.includes('lingo_session=')));
    sessionCookie = refreshedPwdCookies.map(c => c.split(';')[0]).join('; ');
    const staleOldCookieRes = await fetch(`${baseUrl}/api/projects`, {
      headers: { Cookie: oldPrePwdCookie }
    });
    assert.strictEqual(staleOldCookieRes.status, 401, 'Old session cookie must be revoked after password change');

    const pwdLoginRes = await fetch(`${baseUrl}/api/auth/password-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: userEmail, password: newPassword })
    });
    assert.strictEqual(pwdLoginRes.status, 200);
    console.log('  ✓ 4. Password setup, old-session revocation & password authentication verified');

    // 5. Enable Passcode Gate -> External Visitor Gate Check -> Unlock -> Closed Shadow DOM Overlay Check
    const settingsRes = await fetch(`${baseUrl}/api/projects/${project.id}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ passcodeEnabled: true, passcode: '9527' })
    });
    assert.strictEqual(settingsRes.status, 200);

    // Visitor without cookie gets Passcode Gate HTML
    const gateRes = await fetch(`${baseUrl}/p/${project.slug}`, { redirect: 'manual' });
    assert.strictEqual(gateRes.status, 200);
    const gateHtml = await gateRes.text();
    assert.ok(gateHtml.includes('解锁并查看原型'), 'Visitor without cookie should see Passcode Gate');

    // Wrong passcode rejected
    const badUnlock = await fetch(`${baseUrl}/p/${project.slug}/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: '0000' })
    });
    assert.strictEqual(badUnlock.status, 403);

    // Correct passcode unlocks & sets visitor cookie
    const okUnlock = await fetch(`${baseUrl}/p/${project.slug}/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: '9527' })
    });
    assert.strictEqual(okUnlock.status, 200);
    const visitorCookies = okUnlock.headers.getSetCookie
      ? okUnlock.headers.getSetCookie().map(c => c.split(';')[0]).join('; ')
      : '';

    const protoHtmlRes = await fetch(`${baseUrl}/s/${project.slug}/index.html`, {
      headers: { Cookie: visitorCookies }
    });
    assert.strictEqual(protoHtmlRes.status, 200);
    assert.strictEqual(protoHtmlRes.headers.get('x-robots-tag'), 'noindex, nofollow');
    const protoHtml = await protoHtmlRes.text();
    assert.ok(protoHtml.includes('/__lingo_overlay.js'), 'Hosted HTML must inject Closed Shadow DOM overlay');
    console.log('  ✓ 5. Visitor Passcode Gate, Unlock Cookie & Closed Shadow DOM injection verified');

    // 6. Hot-Update v2 on same URL & Rollback to v1
    const zipV2 = new AdmZip();
    zipV2.addFile(
      'index.html',
      Buffer.from(`<!DOCTYPE html><html><head><title>订单履约台 v2</title></head><body><h1>订单中心 v2 新版</h1></body></html>`)
    );
    const fd2 = new FormData();
    zipV2.addFile('new.html',Buffer.from('<title>新增页</title>'));
    fd2.append('commitTitle','订单改版');
    fd2.append('changelog','发布订单改版\n更新页面导航');
    fd2.append('file', new Blob([zipV2.toBuffer()]), 'order-center-v2.zip');
    fd2.append('projectId', project.id);

    const v2Res = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { Cookie: sessionCookie },
      body: fd2
    });
    assert.strictEqual(v2Res.status, 200);
    const v2Data = (await v2Res.json()) as any;
    assert.strictEqual(v2Data.project.currentVersion, 2);
    assert.deepStrictEqual([v2Data.versionMeta.commitTitle,v2Data.versionMeta.changelog,v2Data.versionMeta.sourceChannel,v2Data.versionMeta.parentVersionNum],['订单改版','发布订单改版\n更新页面导航','web',1]);
    const historyUrl = `${baseUrl}/api/projects/${project.id}/versions`;
    const ownerHeaders = {Cookie:sessionCookie,'Content-Type':'application/json'};
    const history = async (suffix:string) => {
      const response = await fetch(`${historyUrl}/${suffix}`,{headers:ownerHeaders});
      assert.strictEqual(response.headers.get('cache-control'),'private, no-store');
      assert.strictEqual(response.status,200); return response.json() as Promise<any>;
    };
    const forward = (await history('2/diff')).diff;
    const statuses = (items:any[]) => Object.fromEntries(items.map(item => [item.path,item.status]));
    for (const items of [forward.files,forward.pages]) assert.deepStrictEqual(statuses(items),{'index.html':'modified','modal.html':'removed','new.html':'added'});
    assert.deepStrictEqual(forward.summary,{pagesAdded:1,pagesModified:1,pagesRemoved:1,filesAdded:1,filesModified:1,filesRemoved:1,bytesDelta:zipV2.getEntries().reduce((total,file)=>total+file.getData().length,0)-zipV1.getEntries().reduce((total,file)=>total+file.getData().length,0),totalFiles:2});
    assert.ok(forward.pages.every((page:any)=>page.requirementId && page.requirementTitle));
    const historical = await history('1/panorama');
    assert.deepStrictEqual([historical.versionNum,historical.entryFile,historical.domDigest],[1,project.entryFile,project.domDigest]);
    const invalidVersion = await fetch(`${historyUrl}/2147483648/diff`,{headers:ownerHeaders});
    assert.strictEqual(invalidVersion.status,400);
    assert.deepStrictEqual(await invalidVersion.json(),{error:'INVALID_VERSION'});
    const edit = await fetch(`${historyUrl}/2`,{method:'PATCH',headers:ownerHeaders,body:JSON.stringify({commitTitle:'修订标题',changelog:'修订说明\r\n第二行'})});
    assert.strictEqual(edit.status,200);
    assert.strictEqual(edit.headers.get('cache-control'),'private, no-store');
    const edited = ((await edit.json()) as any).version;
    assert.deepStrictEqual([edited.commitTitle,edited.changelog,edited.diffSummary],['修订标题','修订说明\n第二行',forward.summary]);
    await wikiDb.run('UPDATE project_versions SET file_manifest_json=NULL,diff_json=NULL,manifest_sha256=NULL,parent_version_num=NULL WHERE project_id=? AND version_num=2',[project.id]);
    const detail = await fetch(`${baseUrl}/api/projects/${project.id}`,{headers:ownerHeaders});
    assert.strictEqual(detail.status,200);
    const versions = ((await detail.json()) as any).project.versions;
    assert.strictEqual(versions[0].diffSummary,null);
    assert.ok(versions.find((version:any) => version.versionNum === 1)?.diffSummary);
    assert.deepStrictEqual(await wikiDb.get('SELECT diff_json FROM project_versions WHERE project_id=? AND version_num=1',[project.id]),{diff_json:null});
    await wikiDb.run("INSERT INTO system_configs(config_key,value_text,value_type,updated_at) VALUES('site.maintenance_enabled','true','boolean',?)",[Date.now()]);
    flushCache();
    try {
      assert.deepStrictEqual((await history('2/diff')).diff,forward);
      assert.deepStrictEqual(await wikiDb.get('SELECT file_manifest_json,diff_json,manifest_sha256,parent_version_num FROM project_versions WHERE project_id=? AND version_num=2',[project.id]),{file_manifest_json:null,diff_json:null,manifest_sha256:null,parent_version_num:null});
    } finally {
      await wikiDb.run("DELETE FROM system_configs WHERE config_key='site.maintenance_enabled'"); flushCache();
    }
    assert.deepStrictEqual((await history('2/diff')).diff,forward);
    const backfilled = await wikiDb.get('SELECT file_manifest_json,diff_json FROM project_versions WHERE project_id=? AND version_num=2',[project.id]);
    assert.ok(backfilled?.file_manifest_json && backfilled.diff_json);
    assert.strictEqual(v2Data.project.slug, project.slug, 'Hot update must preserve permanent slug');

    const badRollback = await fetch(`${baseUrl}/api/projects/${project.id}/rollback`,{method:'POST',headers:ownerHeaders,body:JSON.stringify({targetVersion:true})});
    assert.strictEqual(badRollback.status,400);
    assert.deepStrictEqual(await badRollback.json(),{error:'INVALID_VERSION'});
    const rbRes = await fetch(`${baseUrl}/api/projects/${project.id}/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ targetVersion: 1 })
    });
    assert.strictEqual(rbRes.status, 200);
    const rbData = (await rbRes.json()) as any;
    const revert = rbData.project.versions[0];
    assert.deepStrictEqual([rbData.project.currentVersion,rbData.rolledBackTo,rbData.newVersion,revert.sourceChannel,revert.parentVersionNum,revert.rollbackTargetVersion,revert.shortSha],[3,1,3,'rollback',2,1,project.versions[0].shortSha]);
    const restored = await fetch(`${baseUrl}/s/${project.slug}/index.html`,{headers:{Cookie:visitorCookies}});
    assert.strictEqual(restored.status,200); assert.match(await restored.text(),/订单履约台 v1/);
    const reverse = (await history('3/diff')).diff;
    assert.strictEqual(reverse.parentVersionNum,2);
    for (const items of [reverse.pages,reverse.files]) assert.deepStrictEqual(statuses(items),{'index.html':'modified','new.html':'removed','modal.html':'added'});
    assert.strictEqual(reverse.summary.bytesDelta,-forward.summary.bytesDelta);
    const originalParent = await wikiDb.get('SELECT file_manifest_json,dom_digest_json FROM project_versions WHERE project_id=? AND version_num=2',[project.id]);
    const currentDigest = await wikiDb.get('SELECT dom_digest_json FROM project_versions WHERE project_id=? AND version_num=3',[project.id]);
    try {
      await wikiDb.run('UPDATE project_versions SET diff_json=NULL,file_manifest_json=NULL,manifest_sha256=NULL WHERE project_id=? AND version_num=3',[project.id]);
      for (const incomplete of [null,JSON.stringify({entries:[],truncated:true,totalCount:2001})]) {
        await wikiDb.run('UPDATE project_versions SET is_purged=TRUE,file_manifest_json=?,dom_digest_json=? WHERE project_id=? AND version_num=2',[incomplete,currentDigest!.dom_digest_json,project.id]);
        const unavailable = (await history('3/diff')).diff;
        assert.deepStrictEqual([unavailable.purged,unavailable.baselineUnavailable,unavailable.files,unavailable.pages,unavailable.summary.filesAdded],[false,true,[],[],0]);
        const saved = await wikiDb.get('SELECT file_manifest_json,manifest_sha256,diff_json FROM project_versions WHERE project_id=? AND version_num=3',[project.id]);
        assert.ok(saved?.file_manifest_json && saved.manifest_sha256 && saved.diff_json === null);
      }
    } finally {
      await wikiDb.run('UPDATE project_versions SET is_purged=FALSE,file_manifest_json=?,dom_digest_json=? WHERE project_id=? AND version_num=2',[originalParent!.file_manifest_json,originalParent!.dom_digest_json,project.id]);
    }
    assert.deepStrictEqual((await history('3/diff')).diff,reverse);
    (await import('./rateLimit')).resetRateLimits();
    console.log('  ✓ 6. Timeline publish, metadata edit, historical panorama, lazy backfill and revert commit verified');

    // 7. External review pin -> AI triage -> owner inbox push -> sync into PRD,
    //    plus visitor-side AI review Q&A on prototype & PRD logic.
    const pinRes = await fetch(`${baseUrl}/api/projects/${project.id}/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: visitorCookies },
      body: JSON.stringify({
        pagePath: 'index.html',
        xPercent: 42.5,
        yPercent: 31.2,
        anchorSelector: 'a.btn',
        anchorOffsetX: 0.5,
        anchorOffsetY: 0.5,
        anchorText: '批量发货 (超50单确认)',
        routeKey: 'index.html',
        authorName: '研发负责人',
        content: '批量发货接口需要增加幂等 Token 防重放'
      })
    });
    assert.strictEqual(pinRes.status, 200);
    const pinData = (await pinRes.json()) as any;
    assert.strictEqual(pinData.pin.seenAt, null, 'Visitor pins must start unseen by the owner');
    assert.strictEqual(pinData.pin.anchorSelector, 'a.btn', 'Pin must persist DOM anchorSelector');
    assert.strictEqual(pinData.pin.anchorOffsetX, 0.5, 'Pin must persist anchorOffsetX');
    assert.strictEqual(pinData.pin.anchorOffsetY, 0.5, 'Pin must persist anchorOffsetY');
    assert.strictEqual(pinData.pin.anchorText, '批量发货 (超50单确认)', 'Pin must persist anchorText');
    assert.strictEqual(pinData.pin.routeKey, 'index.html', 'Pin must persist routeKey');

    const publicPinsRes = await fetch(`${baseUrl}/api/projects/${project.id}/public-pins`, {
      headers: { Cookie: visitorCookies }
    });
    assert.strictEqual(publicPinsRes.status, 200);
    const publicPinsBody = (await publicPinsRes.json()) as any;
    const publicPin = publicPinsBody.pins.find((p: any) => p.id === pinData.pin.id);
    assert.ok(publicPin, 'Public pins feed must include created visitor pin');
    assert.strictEqual(publicPin.anchor_selector, 'a.btn', 'Public pins must expose anchor_selector');
    assert.strictEqual(publicPin.anchor_text, '批量发货 (超50单确认)', 'Public pins must expose anchor_text');
    assert.strictEqual(publicPin.route_key, 'index.html', 'Public pins must expose route_key');

    const triaged = await waitForPinTriage(baseUrl, project.id, pinData.pin.id, sessionCookie);
    assert.ok(triaged, 'AI triage must complete for a visitor pin');
    assert.strictEqual(triaged!.pin.aiVerdict, 'valid', 'Concrete engineering feedback must be judged valid');
    assert.ok(/幂等/.test(triaged!.pin.aiPromptZh), 'Generated prompt must embed the actual feedback');
    assert.ok(triaged!.pin.aiPromptZh.includes('index.html'), 'Prompt must name the target page');
    assert.ok(triaged!.pin.aiPromptZh.includes('批量发货') && triaged!.pin.aiPromptZh.includes('a.btn'), 'Prompt must include the anchored component label and CSS selector');
    assert.ok(triaged!.pin.aiReasonZh.length > 8);
    assert.ok(triaged!.project.unreadPins >= 1, 'Project payload must expose unread pin count');

    // Manual owner re-analysis must preserve anchored element & selector context
    const reanalyzeRes = await fetch(
      `${baseUrl}/api/projects/${project.id}/pins/${pinData.pin.id}/analyze`,
      { method: 'POST', headers: { Cookie: sessionCookie } }
    );
    assert.strictEqual(reanalyzeRes.status, 200);
    const reanalyzed = (await reanalyzeRes.json()) as any;
    assert.ok(
      reanalyzed.pin.aiPromptZh.includes('批量发货') && reanalyzed.pin.aiPromptZh.includes('a.btn'),
      'Manual re-analysis must preserve anchored label and CSS selector'
    );

    // Null offsets must stay null (not coerce to 0), zero coordinates must stay 0,
    // and oversized anchorSelector / routeKey must return 400 INVALID_ANCHOR.
    const badSelRes = await fetch(`${baseUrl}/api/projects/${project.id}/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({
        pagePath: 'index.html',
        xPercent: 0,
        yPercent: 0,
        anchorSelector: 'div > '.repeat(220) + 'button',
        content: '超长选择器测试'
      })
    });
    assert.strictEqual(badSelRes.status, 400, 'Oversized anchorSelector must be rejected instead of silently truncated');
    assert.strictEqual(((await badSelRes.json()) as any).error, 'INVALID_ANCHOR');

    const badRouteRes = await fetch(`${baseUrl}/api/projects/${project.id}/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({
        pagePath: 'index.html',
        routeKey: 'index.html?' + 'q=1&'.repeat(300),
        content: '超长路由标识测试'
      })
    });
    assert.strictEqual(badRouteRes.status, 400, 'Oversized routeKey must be rejected instead of silently truncated');
    assert.strictEqual(((await badRouteRes.json()) as any).error, 'INVALID_ANCHOR');

    const nullOffsetRes = await fetch(`${baseUrl}/api/projects/${project.id}/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({
        pagePath: 'index.html',
        xPercent: 0,
        yPercent: 0,
        anchorOffsetX: null,
        anchorOffsetY: 0,
        content: '零坐标与空偏移校验：左上角状态标签对齐核验'
      })
    });
    assert.strictEqual(nullOffsetRes.status, 200);
    const nullOffsetPin = ((await nullOffsetRes.json()) as any).pin;
    assert.strictEqual(nullOffsetPin.xPercent, 0, 'xPercent=0 must not fall back to 50');
    assert.strictEqual(nullOffsetPin.yPercent, 0, 'yPercent=0 must not fall back to 50');
    assert.strictEqual(nullOffsetPin.anchorOffsetX, null, 'anchorOffsetX=null must stay null');
    assert.strictEqual(nullOffsetPin.anchorOffsetY, 0, 'anchorOffsetY=0 must stay 0');

    const listAfterPin = (await (
      await fetch(`${baseUrl}/api/projects`, { headers: { Cookie: sessionCookie } })
    ).json()) as any;
    assert.ok(
      listAfterPin.projects.find((p: any) => p.id === project.id).unreadPins >= 1,
      'Project list must surface the pending review push'
    );

    const visitorMarkSeen = await fetch(`${baseUrl}/api/projects/${project.id}/pins/mark-seen`, {
      method: 'POST',
      headers: { Cookie: visitorCookies }
    });
    assert.strictEqual(visitorMarkSeen.status, 401, 'Only the owner may acknowledge review pins');

    const markSeenRes = await fetch(`${baseUrl}/api/projects/${project.id}/pins/mark-seen`, {
      method: 'POST',
      headers: { Cookie: sessionCookie }
    });
    assert.strictEqual(markSeenRes.status, 200);
    const markSeenData = (await markSeenRes.json()) as any;
    assert.ok(markSeenData.marked >= 1);
    const afterSeen = await getProjectDetail(baseUrl, project.id, sessionCookie);
    assert.strictEqual(afterSeen.unreadPins, 0, 'Acknowledging the inbox clears the unread push');
    assert.ok(afterSeen.pins.find((p: any) => p.id === pinData.pin.id).seenAt > 0);

    // Duplicate + vague feedback must be classified before the owner acts on it.
    const dupPinRes = await fetch(`${baseUrl}/api/projects/${project.id}/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: visitorCookies },
      body: JSON.stringify({
        pagePath: 'index.html',
        xPercent: 44,
        yPercent: 33,
        authorName: '测试同学',
        content: '批量发货接口需要增加幂等 Token 防重放'
      })
    });
    const dupPinData = (await dupPinRes.json()) as any;
    const dupTriaged = await waitForPinTriage(baseUrl, project.id, dupPinData.pin.id, sessionCookie);
    assert.ok(dupTriaged);
    assert.strictEqual(dupTriaged!.pin.aiVerdict, 'duplicate', 'Repeated feedback must be flagged as duplicate');
    assert.ok(/#1/.test(dupTriaged!.pin.aiReasonZh), 'Duplicate verdict must reference the original pin');

    const vaguePinRes = await fetch(`${baseUrl}/api/projects/${project.id}/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: visitorCookies },
      body: JSON.stringify({
        pagePath: 'index.html',
        xPercent: 50,
        yPercent: 50,
        authorName: '业务方',
        content: '优化一下'
      })
    });
    const vaguePinData = (await vaguePinRes.json()) as any;
    const vagueTriaged = await waitForPinTriage(baseUrl, project.id, vaguePinData.pin.id, sessionCookie);
    assert.ok(vagueTriaged);
    assert.strictEqual(vagueTriaged!.pin.aiVerdict, 'unclear', 'Vague feedback must be marked as needing detail');

    // Pins created by the owner themselves are not pushed back as unread work.
    const ownerPinRes = await fetch(`${baseUrl}/api/projects/${project.id}/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({
        pagePath: 'index.html',
        xPercent: 60,
        yPercent: 40,
        content: '列表空状态需要展示引导文案'
      })
    });
    assert.strictEqual(ownerPinRes.status, 200);
    const ownerPinData = (await ownerPinRes.json()) as any;
    assert.ok(ownerPinData.pin.seenAt > 0, 'Owner-created pins must not notify the owner');

    const afterOwnerPin = await getProjectDetail(baseUrl, project.id, sessionCookie);
    assert.strictEqual(afterOwnerPin.unreadPins, 2, 'Visitor pins B and C remain unread until acknowledged');
    await fetch(`${baseUrl}/api/projects/${project.id}/pins/mark-seen`, {
      method: 'POST',
      headers: { Cookie: sessionCookie }
    });

    const syncPinRes = await fetch(`${baseUrl}/api/projects/${project.id}/pins/${pinData.pin.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ status: 'synced' })
    });
    assert.strictEqual(syncPinRes.status, 200);
    const syncedProj = ((await syncPinRes.json()) as any).project;
    assert.ok(
      syncedProj.prd.rules.some((r: any) => r.tag === 'review_sync'),
      'Synced review pin must automatically generate a PRD acceptance rule'
    );

    // External visitors ask the review question box on the share page.
    const aiZhRes = await fetch(`${baseUrl}/api/projects/${project.id}/ai/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: visitorCookies },
      body: JSON.stringify({
        question: '这个页面的交互逻辑和 PRD 一致吗？有没有缺漏？',
        lang: 'zh',
        pagePath: 'index.html'
      })
    });
    assert.strictEqual(aiZhRes.status, 200);
    const aiZh = (await aiZhRes.json()) as any;
    assert.ok(aiZh.answer.length > 15 && aiZh.citations.length > 0);
    assert.ok(Array.isArray(aiZh.findings), 'Review answers must expose logic findings');

    const aiEnRes = await fetch(`${baseUrl}/api/projects/${project.id}/ai/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: visitorCookies },
      body: JSON.stringify({
        question: 'Summarize active review pins and any logic gaps',
        lang: 'en',
        pagePath: 'index.html'
      })
    });
    assert.strictEqual(aiEnRes.status, 200);
    const aiEn = (await aiEnRes.json()) as any;
    assert.ok(aiEn.answer.length > 15);
    assert.ok(aiEn.answer.includes('幂等 Token') || aiEn.answer.toLowerCase().includes('pin'));

    const anonAsk = await fetch(`${baseUrl}/api/projects/${project.id}/ai/ask`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '这个页面逻辑一致吗？', lang: 'zh' })
    });
    assert.strictEqual(anonAsk.status, 403, 'Passcode-protected Q&A must stay behind the visitor gate');

    // Abuse protection for the public review question box.
    let askStatus = 0;
    for (let i = 0; i < 25; i++) {
      const r = await fetch(`${baseUrl}/api/projects/${project.id}/ai/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: visitorCookies },
        body: JSON.stringify({ question: `边界情况还有哪些 ${i}`, lang: 'zh' })
      });
      askStatus = r.status;
      if (r.status === 429) {
        const body = (await r.json()) as any;
        assert.ok(body.retryAfterSec > 0);
        break;
      }
    }
    assert.strictEqual(askStatus, 429, 'Visitor review Q&A must be rate limited');

    console.log('  ✓ 7. Review pin AI triage + owner inbox push + visitor AI review Q&A verified');

    // 8. Vite/React style package: root-absolute `/assets/...`, relative rewrite,
    //    CSS url() rewrite, Referer-based root asset fallback and SPA history fallback.
    const zipVite = new AdmZip();
    zipVite.addFile(
      'index.html',
      Buffer.from(
        `<!DOCTYPE html><html><head><title>Vite 打包原型</title>` +
          `<link rel="stylesheet" href="/assets/app.css"></head>` +
          `<body><div id="app"></div><script type="module" src="/assets/app.js"></script></body></html>`
      )
    );
    zipVite.addFile(
      'pages/detail.html',
      Buffer.from(
        `<!DOCTYPE html><html><head><title>嵌套子页面</title></head>` +
          `<body><a href="/index.html">返回</a><script src="/assets/app.js"></script></body></html>`
      )
    );
    zipVite.addFile('other/index.html', Buffer.from('<!DOCTYPE html><html><head><title>独立需求</title></head><body><h1>独立需求入口</h1></body></html>'));
    zipVite.addFile('assets/app.js', Buffer.from(`window.__LINGO_ASSET_LOADED__ = true;`));
    zipVite.addFile(
      'assets/app.css',
      Buffer.from(`body { background-image: url(/assets/bg.png); }\n` + '/* padding-css-cache-line */\n'.repeat(60))
    );
    zipVite.addFile('assets/index-Ab12Cd34.js', Buffer.from(`export const hashed = true;`));
    zipVite.addFile('assets/bg.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]));

    const fdVite = new FormData();
    fdVite.append('file', new Blob([zipVite.toBuffer()]), 'vite-dist.zip');
    const viteRes = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { Cookie: sessionCookie },
      body: fdVite
    });
    assert.strictEqual(viteRes.status, 200);
    const viteData = (await viteRes.json()) as any;
    const project2 = viteData.project;
    assert.strictEqual(project2.entryFile, 'index.html');
    assert.strictEqual(project2.isOwner, true);

    const manifestRes = await fetch(`${baseUrl}/api/projects/${project2.id}/public-manifest`, { headers: { Cookie: sessionCookie, Origin: 'null' } });
    assert.strictEqual(manifestRes.status, 200);
    assert.strictEqual(manifestRes.headers.get('cache-control'), 'no-store');
    const manifest = (await manifestRes.json()) as any;
    const nestedRequirement = manifest.requirements.find((item: any) => item.pages.some((page: any) => page.path === 'pages/detail.html'));
    assert.ok(nestedRequirement, 'Public manifest must expose the nested requirement');
    const targetRequirement = manifest.requirements.find((item: any) => item.entryPath !== project2.entryFile) || nestedRequirement;
    const reqDb = await getDb();
    const visitCountBeforeReq = Number((await reqDb.get('SELECT COUNT(*) AS count FROM visit_logs WHERE project_id=?', [project2.id]))?.count ?? 0);
    const reqRedirect = await fetch(`${baseUrl}/p/${project2.slug}?req=${encodeURIComponent(targetRequirement.id)}&vid=keep-me&__admin_preview_ticket=discard-me`, { redirect: 'manual' });
    assert.strictEqual(reqRedirect.status, 302);
    const reqLocation = new URL(reqRedirect.headers.get('location')!, baseUrl);
    assert.strictEqual(reqLocation.pathname, `/s/${project2.slug}/${targetRequirement.entryPath}`);
    assert.ok(reqLocation.searchParams.get('vid'));
    assert.strictEqual(reqLocation.searchParams.has('req'), false);
    assert.strictEqual(reqLocation.searchParams.has('__admin_preview_ticket'), false);
    const visitCountAfterReq = Number((await reqDb.get('SELECT COUNT(*) AS count FROM visit_logs WHERE project_id=?', [project2.id]))?.count ?? 0);
    assert.strictEqual(visitCountAfterReq, visitCountBeforeReq + 1);
    const invalidReqRedirect = await fetch(`${baseUrl}/p/${project2.slug}?req=missing-requirement`, { redirect: 'manual' });
    assert.strictEqual(invalidReqRedirect.status, 302);
    assert.ok(new URL(invalidReqRedirect.headers.get('location')!, baseUrl).pathname.endsWith('/index.html'));

    const viteHtmlRes = await fetch(`${baseUrl}/s/${project2.slug}/index.html`);
    assert.strictEqual(viteHtmlRes.status, 200);
    const viteHtml = await viteHtmlRes.text();
    assert.ok(
      viteHtml.includes('src="assets/app.js"'),
      'Root-absolute /assets must be rewritten to prototype-relative paths'
    );
    assert.ok(!viteHtml.includes('src="/assets/app.js"'), 'Absolute /assets must not remain');

    const nestedHtml = await (
      await fetch(`${baseUrl}/s/${project2.slug}/pages/detail.html`)
    ).text();
    assert.ok(
      nestedHtml.includes('src="../assets/app.js"'),
      'Nested pages must resolve root assets with the correct ../ depth'
    );
    assert.ok(nestedHtml.includes('href="../index.html"'), 'Nested root links must be rewritten');

    const cssRes = await fetch(`${baseUrl}/s/${project2.slug}/assets/app.css`, {
      headers: { 'Accept-Encoding': 'gzip' }
    });
    assert.strictEqual(cssRes.status, 200);
    const cssGzipEtag = cssRes.headers.get('etag');
    assert.ok(cssGzipEtag && cssGzipEtag.endsWith('-gz"'), 'Gzipped rewritten CSS must emit encoding-specific strong ETag');
    assert.match(cssRes.headers.get('vary') || '', /Accept-Encoding/i);
    const cssText = await cssRes.text();
    assert.ok(
      cssText.includes('url(../assets/bg.png)'),
      'CSS url(/...) must be rewritten relative to the stylesheet'
    );
    const cssIdentityRes = await fetch(`${baseUrl}/s/${project2.slug}/assets/app.css`, {
      headers: { 'Accept-Encoding': 'gzip;q=0, *;q=0.5' }
    });
    assert.strictEqual(cssIdentityRes.status, 200);
    assert.strictEqual(cssIdentityRes.headers.get('content-encoding'), null, 'Explicit gzip;q=0 must not return gzip even with *;q=0.5');
    const cssRawEtag = cssIdentityRes.headers.get('etag');
    assert.ok(cssRawEtag && cssRawEtag !== cssGzipEtag, 'Identity and gzip representations must have distinct strong ETags');
    const cssNotModified = await fetch(`${baseUrl}/s/${project2.slug}/assets/app.css`, {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': cssGzipEtag }
    });
    assert.strictEqual(cssNotModified.status, 304, 'Matching CSS ETag must return 304 Not Modified');
    const cssFakeWildcard = await fetch(`${baseUrl}/s/${project2.slug}/assets/app.css`, {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': '"quoted,*,etag"' }
    });
    assert.strictEqual(cssFakeWildcard.status, 200, 'Comma-delimited star inside quoted ETag must not trigger 304');

    const rootAssetRes = await fetch(`${baseUrl}/assets/app.js`, {
      headers: { Referer: `${baseUrl}/s/${project2.slug}/index.html` }
    });
    assert.strictEqual(rootAssetRes.status, 200);
    assert.ok((await rootAssetRes.text()).includes('__LINGO_ASSET_LOADED__'));

    const spaRes = await fetch(`${baseUrl}/s/${project2.slug}/orders/123`, { redirect: 'manual' });
    assert.strictEqual(spaRes.status, 200);
    const spaHtml = await spaRes.text();
    assert.ok(
      spaHtml.includes(`<base href="/s/${project2.slug}/">`),
      'SPA deep-link fallback must inject a base href so chunks resolve'
    );
    assert.ok(spaHtml.includes('/__lingo_overlay.js'));

    const missingAssetRes = await fetch(`${baseUrl}/s/${project2.slug}/orders/missing.css`);
    assert.strictEqual(missingAssetRes.status, 404);

    const hashedRes = await fetch(`${baseUrl}/s/${project2.slug}/assets/index-Ab12Cd34.js`);
    assert.ok((hashedRes.headers.get('cache-control') || '').includes('immutable'));
    const plainAssetRes = await fetch(`${baseUrl}/s/${project2.slug}/assets/app.js`);
    assert.ok((plainAssetRes.headers.get('cache-control') || '').includes('max-age=3600'));
    assert.strictEqual(plainAssetRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.ok(
      (plainAssetRes.headers.get('content-security-policy') || '').includes("frame-ancestors 'self'")
    );
    console.log('  ✓ 8. Root /assets rewrite, CSS rewrite, Referer fallback, SPA fallback & sandbox headers verified');

    // 9. Custom project name / slug / watermark + free-tier gate + reserved & duplicate slug protection.
    await contextAndQuotaTests(baseUrl,project2.id,sessionCookie);
    const freeSlugDenyRes = await fetch(`${baseUrl}/api/projects/${project2.id}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ slug: 'order-hub-e2e' })
    });
    assert.strictEqual(freeSlugDenyRes.status, 403, 'Free plan must deny custom slug by default');

    const { invalidateQuotaCache } = await import('./quotaService');
    const dbForQuota = await getDb();
    await dbForQuota.run(
      'UPDATE users SET quota_overrides_json = ? WHERE email = ?',
      [JSON.stringify({ customSlugAllowed: true }), userEmail]
    );
    invalidateQuotaCache();

    const reservedSlugRes = await fetch(`${baseUrl}/api/projects/${project2.id}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ slug: 'admin' })
    });
    assert.strictEqual(reservedSlugRes.status, 400, 'Reserved slug "admin" must be rejected');

    const settings2Res = await fetch(`${baseUrl}/api/projects/${project2.id}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({
        name: '订单履约台 · 自定义',
        slug: 'order-hub-e2e',
        watermarkText: 'Bob · 研发验收专用'
      })
    });
    assert.strictEqual(settings2Res.status, 200);
    const settings2 = ((await settings2Res.json()) as any).project;
    assert.strictEqual(settings2.slug, 'order-hub-e2e');
    assert.ok(settings2.shareUrl.endsWith('/p/order-hub-e2e'));
    assert.strictEqual(settings2.name, '订单履约台 · 自定义');
    assert.strictEqual(settings2.watermarkText, 'Bob · 研发验收专用');
    project2.slug = settings2.slug;

    const p2Entry = await fetch(`${baseUrl}/p/${project2.slug}`, { redirect: 'manual' });
    assert.strictEqual(p2Entry.status, 302);
    assert.ok((p2Entry.headers.get('location') || '').includes(`/s/${project2.slug}/`));

    const dupSlugRes = await fetch(`${baseUrl}/api/projects/${project.id}/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ slug: 'order-hub-e2e' })
    });
    assert.strictEqual(dupSlugRes.status, 409);
    console.log('  ✓ 9. Free-tier slug gate, reserved slug rejection, custom settings & duplicate slug protection verified');

    // 10. PRD manual inline edit, manual rule preservation on pin sync, public PRD feed.
    const detail2 = (await (await fetch(`${baseUrl}/api/projects/${project2.id}`, {
      headers: { Cookie: sessionCookie }
    })).json()) as any;
    const originalRules = detail2.project.prd.rules;
    const editedRules = originalRules.map((rule: any, idx: number) =>
      idx === 0
        ? {
            ...rule,
            titleZh: '手动微调后的视图规范',
            descZh: '产品经理手动补充：列表默认展示最近 30 天线索，且需支持一键导出。'
          }
        : rule
    );
    editedRules.push({
      id: 'rule-manual-extra',
      code: '99',
      titleZh: '人工新增验收项',
      titleEn: 'Manual acceptance item',
      descZh: '桌面端分辨率低于 1280px 时自动折叠右侧筛选面板。',
      descEn: 'Collapse the right filter panel below 1280px.',
      sourcePage: 'index.html',
      tag: 'core'
    });

    const prdPatchRes = await fetch(`${baseUrl}/api/projects/${project2.id}/prd`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ rules: editedRules, markdownZh:'# 手动编辑\n\n## 验收\n\n保留手工文档' })
    });
    assert.strictEqual(prdPatchRes.status, 200);
    const patchedProject = ((await prdPatchRes.json()) as any).project;
    assert.strictEqual(patchedProject.prd.rules[0].titleZh, '手动微调后的视图规范');
    assert.strictEqual(patchedProject.prd.rules[0].manual, true);
    assert.match(patchedProject.prd.markdownZh,/保留手工文档/);
    const manualWiki=await fetch(`${baseUrl}/api/projects/${project2.id}/wiki?slug=prd/markdown-rule-01`,{headers:{Cookie:sessionCookie}});
    assert.strictEqual(manualWiki.status,200);
    assert.match(((await manualWiki.json()) as any).contentMd,/保留手工文档/);
    const regenerated=await fetch(`${baseUrl}/api/projects/${project2.id}/prd/regenerate`,{method:'POST',headers:{Cookie:sessionCookie}});
    assert.strictEqual(regenerated.status,200);
    assert.ok(((await regenerated.json()) as any).project.prd.rules.some((rule:any)=>rule.id==='rule-manual-extra' && rule.manual));
    assert.ok(patchedProject.prd.rules.some((r: any) => r.id === 'rule-manual-extra'));

    const badPrdRes = await fetch(`${baseUrl}/api/projects/${project2.id}/prd`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ rules: [] })
    });
    assert.strictEqual(badPrdRes.status, 400);

    // Pin -> synced must regenerate auto rules but keep the manual ones.
    const pin2Res = await fetch(`${baseUrl}/api/projects/${project2.id}/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pagePath: 'index.html',
        xPercent: 20,
        yPercent: 30,
        authorName: '测试验收',
        content: '导出按钮需支持异步下载进度'
      })
    });
    assert.strictEqual(pin2Res.status, 200);
    const pin2 = ((await pin2Res.json()) as any).pin;
    const sync2Res = await fetch(`${baseUrl}/api/projects/${project2.id}/pins/${pin2.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ status: 'synced' })
    });
    assert.strictEqual(sync2Res.status, 200);
    const afterSync = ((await sync2Res.json()) as any).project;
    assert.ok(
      afterSync.prd.rules.some(
        (r: any) => r.id === 'rule-manual-extra' && r.manual === true
      ),
      'Manual PRD rules must survive pin-triggered regeneration'
    );
    assert.ok(afterSync.prd.rules.some((r: any) => r.tag === 'review_sync'));

    const publicPrdRes = await fetch(`${baseUrl}/api/projects/${project2.id}/public-prd`);
    assert.strictEqual(publicPrdRes.status, 200);
    const publicPrd = (await publicPrdRes.json()) as any;
    assert.ok(publicPrd.rules.length >= 4);
    console.log('  ✓ 10. PRD inline edit, manual-rule preservation & public PRD feed verified');

    // 11. Password login brute-force lock (per IP + account).
    let lastPwdStatus = 0;
    for (let i = 0; i < 8; i++) {
      const r = await fetch(`${baseUrl}/api/auth/password-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'ghost-pm@example.com', password: 'wrong-password-1' })
      });
      if (i < 7) {
        assert.strictEqual(r.status, 401);
        assert.strictEqual(((await r.json()) as any).error, 'WRONG_PASSWORD');
      }
      lastPwdStatus = r.status;
    }
    assert.strictEqual(lastPwdStatus, 429, 'Repeated password failures must lock the credential');
    const lockedPwdRes = await fetch(`${baseUrl}/api/auth/password-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: ' GHOST-PM@EXAMPLE.COM ', password: 'wrong-password-1' })
    });
    assert.strictEqual(lockedPwdRes.status, 429);
    const lockedPwdBody = (await lockedPwdRes.json()) as any;
    assert.ok(lockedPwdBody.retryAfterSec > 0);
    console.log('  ✓ 11. Password-login brute-force lock verified');

    // 12. Visitor passcode brute-force lock.
    let lastUnlockStatus = 0;
    let lastUnlockBody: any = {};
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${baseUrl}/p/${project.slug}/unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ passcode: `000${i}` })
      });
      lastUnlockStatus = r.status;
      lastUnlockBody = await r.json().catch(() => ({}));
    }
    assert.strictEqual(lastUnlockStatus, 429, '5 wrong passcodes must trigger the unlock cooldown');
    assert.ok(lastUnlockBody.retryAfterSec > 0);
    const lockedUnlockRes = await fetch(`${baseUrl}/p/${project.slug}/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: '9527' })
    });
    assert.strictEqual(lockedUnlockRes.status, 429, 'Locked gate must reject even the correct passcode');
    console.log('  ✓ 12. Visitor passcode brute-force cooldown verified');

    // 13. Structured error handling: malformed JSON, unknown API, corrupt archive.
    const badJsonRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"email":'
    });
    assert.strictEqual(badJsonRes.status, 400);
    assert.strictEqual(((await badJsonRes.json()) as any).error, 'INVALID_JSON');

    const api404 = await fetch(`${baseUrl}/api/definitely-not-a-route`);
    assert.strictEqual(api404.status, 404);
    assert.strictEqual(((await api404.json()) as any).error, 'API_NOT_FOUND');

    const badZip = new AdmZip();
    badZip.addFile('index.html', Buffer.from('<html><body>ok</body></html>'));
    const goodBuf = badZip.toBuffer();
    const corruptBuf = goodBuf.subarray(0, Math.floor(goodBuf.length / 2));
    const fdBad = new FormData();
    fdBad.append('file', new Blob([corruptBuf]), 'broken.zip');
    const badZipRes = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { Cookie: sessionCookie },
      body: fdBad
    });
    assert.strictEqual(badZipRes.status, 400);
    assert.deepStrictEqual(fs.readdirSync(path.join(testDataDir,'storage','.ingest')),[]);
    const badZipBody = (await badZipRes.json()) as any;
    assert.ok(badZipBody.error && badZipBody.message, 'Archive failures must return structured JSON');
    console.log('  ✓ 13. Malformed JSON, unknown API route & corrupt archive error handlers verified');

    // 14. Overlay script is syntactically valid JS and ships nested-frame dedup,
    //     the DOM-element + SPA-route anchoring engine, the visitor PRD drawer and
    //     the visitor AI review Q&A drawer.
    const overlayRes = await fetch(`${baseUrl}/__lingo_overlay.js`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.strictEqual(overlayRes.status, 200);
    assert.strictEqual(overlayRes.headers.get('cache-control'), 'no-cache');
    assert.strictEqual(overlayRes.headers.get('x-content-type-options'), 'nosniff');
    assert.match(overlayRes.headers.get('vary') || '', /Accept-Encoding/i);
    const overlayEtag = overlayRes.headers.get('etag');
    assert.ok(overlayEtag && overlayEtag.endsWith('-gz"'), 'Gzipped overlay script must emit encoding-specific strong ETag');
    const overlay304 = await fetch(`${baseUrl}/__lingo_overlay.js`, { headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': overlayEtag } });
    assert.strictEqual(overlay304.status, 304);
    const overlayVersionMatch = viteHtml.match(/\/__lingo_overlay\.js\?v=([a-f0-9]{12})/);
    assert.ok(overlayVersionMatch, 'Served prototype HTML must include version-hashed overlay script URL');
    const versionedOverlayRes = await fetch(`${baseUrl}/__lingo_overlay.js?v=${overlayVersionMatch[1]}`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.strictEqual(versionedOverlayRes.status, 200);
    assert.strictEqual(versionedOverlayRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    const staleOverlayRes = await fetch(`${baseUrl}/__lingo_overlay.js?v=stale0000000`);
    assert.strictEqual(staleOverlayRes.headers.get('cache-control'), 'no-cache');
    const overlayHead = await fetch(`${baseUrl}/__lingo_overlay.js?v=${overlayVersionMatch[1]}`, { method: 'HEAD', headers: { 'Accept-Encoding': 'br' } });
    const overlayBrGet = await fetch(`${baseUrl}/__lingo_overlay.js?v=${overlayVersionMatch[1]}`, { headers: { 'Accept-Encoding': 'br' } });
    assert.strictEqual(overlayHead.status, 200);
    assert.strictEqual(overlayHead.headers.get('content-encoding'), overlayBrGet.headers.get('content-encoding'), 'HEAD and GET must negotiate identical Content-Encoding for br-only clients');
    assert.strictEqual(overlayHead.headers.get('etag'), overlayBrGet.headers.get('etag'));
    assert.strictEqual(overlayHead.headers.get('content-length'), overlayBrGet.headers.get('content-length'));
    assert.strictEqual((await overlayHead.arrayBuffer()).byteLength, 0);
    const overlayJs = await overlayRes.text();
    new vm.Script(overlayJs, { filename: '__lingo_overlay.js' });
    assert.ok(overlayJs.includes('parentHasOverlay') || (overlayJs.includes('findProtoRoot') && overlayJs.includes('isSameProtoAncestor')), 'Overlay must dedupe nested iframes');
    assert.ok(overlayJs.includes('buildStableSelector'), 'Overlay must compute stable DOM anchor selectors');
    assert.ok(overlayJs.includes('resolveAnchorElement'), 'Overlay must resolve DOM anchors dynamically');
    assert.ok(overlayJs.includes('isPointClippedByAncestors'), 'Overlay must hide pins scrolled out of clipping containers');
    assert.ok(overlayJs.includes('isOccludedByHigherLayer'), 'Overlay must hide pins occluded by modal overlays');
    assert.ok(overlayJs.includes('getRouteKey'), 'Overlay must track SPA route & hash state');
    assert.ok(overlayJs.includes('LINGO_FOCUS_PIN'), 'Overlay must support scroll-to-anchor focus messages');
    assert.ok(overlayJs.includes('prd-drawer'), 'Overlay must ship the PRD drawer');
    assert.ok(overlayJs.includes('/public-prd'));
    assert.ok(overlayJs.includes('ai-drawer'), 'Overlay must ship the visitor prototype Q&A drawer');
    assert.ok(overlayJs.includes('/ai/ask'), 'Visitor Q&A drawer must call the ask endpoint');
    assert.ok(overlayJs.includes('问原型'), 'Overlay must label the visitor Q&A button as 问原型');
    assert.ok(overlayJs.includes('.req-switch {') && overlayJs.includes('display:none'), 'Requirement switch must stay hidden until a multi-requirement manifest loads');
    assert.ok(overlayJs.includes('.req-switch.visible { display:flex; }'), 'Requirement switch must become visible for two or more requirements');
    assert.ok(overlayJs.includes('closeReqMenu') && overlayJs.includes('positionReqMenu'), 'Requirement menu must support reset and viewport clamping');
    assert.ok(overlayJs.includes("button.textContent = item.name") || overlayJs.includes('button.textContent = item.name;'), 'Requirement names must be rendered as text');
    assert.ok(!overlayJs.includes("document.documentElement.classList.add('has-req-switch')"), 'Requirement avoidance must stay inside the Shadow DOM');
    assert.ok(overlayJs.includes('isClean || isEmbed || !isTopFrame'), 'Embed and clean modes must skip the public manifest request');
    assert.ok(
      overlayJs.includes(".pin-layer.active { pointer-events:none;"),
      'Active pin-layer must not block native prototype table/page scrolling'
    );
    console.log('  ✓ 14. Overlay syntax, DOM/SPA anchoring engine, nested-iframe dedup, PRD & visitor Q&A verified');

    // 15. Execute the served /__lingo_overlay.js inside a simulated browser DOM
    //     to verify runtime anchoring behavior across SPA route transitions,
    //     list row reordering, dynamic text changes, async focus mount, fixed
    //     clipping, modal occlusion, legacy zero coordinates, and origin checks.
    await verifyOverlayRuntimeBehavior(overlayJs);
    for (const toolbar of [false,true]) for (const chat of [false,true]) {
      await verifyOverlayRuntimeBehavior(overlayJs,false,false,{toolbar,chat});
    }
    await verifyOverlayRuntimeBehavior(overlayJs,false,false,{toolbar:true,chat:true,clean:true});
    console.log('  ✓ 15. Overlay runtime anchoring behavior (SPA, reorder, dynamic text, async focus, clipping, occlusion, origin) verified');

    // 16. Mobile viewport auto-injection on uploaded HTML lacking viewport meta
    //     + retired auth routes and email blacklist enforcement.
    const bareHtmlRes = await fetch(`${baseUrl}/s/${project.slug}/index.html`, {
      headers: { Cookie: visitorCookies }
    });
    assert.strictEqual(bareHtmlRes.status, 200);
    const bareHtmlText = await bareHtmlRes.text();
    assert.ok(
      /<meta[^>]+name="viewport"[^>]+viewport-fit=cover/i.test(bareHtmlText),
      'Served prototype HTML missing viewport meta must have mobile viewport injected'
    );

    for (const [method, endpoint] of [
      ['POST', 'sms/send'], ['POST', 'phone-login'], ['POST', 'qr/create'],
      ['GET', 'qr/mobile-confirm/retired'], ['POST', 'qr/mobile-confirm/retired'],
      ['POST', 'qr/confirm'], ['POST', 'qr/poll'], ['GET', 'qr/status']
    ]) {
      const retired = await fetch(`${baseUrl}/api/auth/${endpoint}`, { method });
      assert.strictEqual(retired.status, 404, `${method} /api/auth/${endpoint} must be retired`);
    }

    const riskDb = await getDb();
    const { invalidateRiskBlacklist, isRiskBlacklisted } = await import('./riskBlacklist');
    await riskDb.run(`INSERT INTO risk_blacklists (id, kind, value, severity, created_at)
      VALUES (?, 'email', ?, 'medium', ?)`, ['e2e-email-blacklist', ` ${userEmail.toUpperCase()} `, Date.now()]);
    invalidateRiskBlacklist();
    try {
      assert.strictEqual(await isRiskBlacklisted('phone', null), false);
      const blockedRegistration = await register(userEmail, initialPassword);
      assert.strictEqual(blockedRegistration.status, 403);
      assert.strictEqual(((await blockedRegistration.json()) as any).error, 'EMAIL_BLACKLISTED');
      const blockedLogin = await fetch(`${baseUrl}/api/auth/password-login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: userEmail, password: newPassword })
      });
      assert.strictEqual(blockedLogin.status, 403);
      assert.strictEqual(((await blockedLogin.json()) as any).error, 'EMAIL_BLACKLISTED');
    } finally {
      await riskDb.run('DELETE FROM risk_blacklists WHERE id = ?', ['e2e-email-blacklist']);
      invalidateRiskBlacklist();
    }
    console.log('  ✓ 16. Mobile viewport injection, retired auth routes & email blacklist verified');

    // 17. Admin Console Bootstrap Login + TOTP MFA Enrollment + Double-Submit Protection
    const { generateTotpCode } = await import('./totp');
    const { hashPasswordAsync } = await import('./auth');
    const { encryptTotpSecret } = await import('./adminAuth');

    const adminOriginHeaders = {
      Origin: baseUrl,
      'Content-Type': 'application/json'
    };

    // Unauthenticated /api/admin/v1/auth/me must return 401
    const adminUnauthMe = await fetch(`${baseUrl}/api/admin/v1/auth/me`, {
      headers: { Origin: baseUrl }
    });
    assert.strictEqual(adminUnauthMe.status, 401);

    // Bootstrap super_admin login -> requires MFA setup
    const adminLoginRes = await fetch(`${baseUrl}/api/admin/v1/auth/login`, {
      method: 'POST',
      headers: adminOriginHeaders,
      body: JSON.stringify({ username: 'admin', password: 'LingoAdmin2026!' })
    });
    assert.strictEqual(adminLoginRes.status, 200);
    const adminLoginEnv = (await adminLoginRes.json()) as any;
    assert.strictEqual(adminLoginEnv.code, 0);
    assert.strictEqual(adminLoginEnv.data.mfaSetupRequired, true);
    assert.ok(adminLoginEnv.data.challengeToken);
    assert.ok(adminLoginEnv.data.totpSetup?.secret);
    const adminTotpSecret: string = adminLoginEnv.data.totpSetup.secret;

    const totpCode = generateTotpCode(adminTotpSecret);
    const adminConfirmRes = await fetch(`${baseUrl}/api/admin/v1/auth/mfa/confirm`, {
      method: 'POST',
      headers: adminOriginHeaders,
      body: JSON.stringify({
        challengeToken: adminLoginEnv.data.challengeToken,
        code: totpCode
      })
    });
    assert.strictEqual(adminConfirmRes.status, 200);
    const adminCookie = (adminConfirmRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(adminCookie.startsWith('admin_session='), 'Admin login must set HttpOnly admin_session cookie');
    const adminConfirmEnv = (await adminConfirmRes.json()) as any;
    const adminToken: string = adminConfirmEnv.data.adminToken;
    assert.ok(adminToken, 'Admin login must return double-submit adminToken');
    const rawAdminJwt = adminCookie.slice('admin_session='.length);
    assert.notStrictEqual(adminToken, rawAdminJwt, 'X-Admin-Token CSRF value must be distinct from HttpOnly admin_session JWT');
    assert.strictEqual(adminConfirmEnv.data.recoveryCodes?.length, 10, 'MFA setup must issue 10 recovery codes');

    // Cookie-only without X-Admin-Token must be rejected on single-origin mode
    const cookieOnlyMe = await fetch(`${baseUrl}/api/admin/v1/auth/me`, {
      headers: { Origin: baseUrl, Cookie: adminCookie }
    });
    assert.strictEqual(cookieOnlyMe.status, 401, 'Cookie alone without X-Admin-Token must be rejected');

    const adminHeaders = (extra: Record<string, string> = {}) => ({
      Origin: baseUrl,
      'Content-Type': 'application/json',
      Cookie: adminCookie,
      'X-Admin-Token': adminToken,
      ...extra
    });

    const adminMeRes = await fetch(`${baseUrl}/api/admin/v1/auth/me`, {
      headers: adminHeaders()
    });
    assert.strictEqual(adminMeRes.status, 200);
    const adminMeEnv = (await adminMeRes.json()) as any;
    assert.strictEqual(adminMeEnv.data.admin.role, 'super_admin');
    assert.notStrictEqual(adminMeEnv.data.adminToken, rawAdminJwt, '/auth/me must never echo HttpOnly admin_session JWT');

    // RFC 6238 §5.2 anti-replay: immediately reusing the same TOTP code on /auth/stepup must return 401
    const replayStepRes = await fetch(`${baseUrl}/api/admin/v1/auth/stepup`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        password: 'LingoAdmin2026!',
        totpCode,
        action: 'audit:export'
      })
    });
    assert.strictEqual(replayStepRes.status, 401, 'Replaying same TOTP step must be rejected with 401');
    console.log('  ✓ 17. Admin bootstrap login, RFC 6238 TOTP MFA + anti-replay, 10 recovery codes & separated CSRF token verified');

    const db = await getDb();
    // Helper: request single-use Step-Up token (resetting last_totp_step in test DB to avoid 30s sleep between steps)
    async function getStepUpToken(action: string, resourceId?: string): Promise<string> {
      await db.run("UPDATE admin_users SET last_totp_step = NULL WHERE username = 'admin'");
      const stepRes = await fetch(`${baseUrl}/api/admin/v1/auth/stepup`, {
        method: 'POST',
        headers: adminHeaders(),
        body: JSON.stringify({
          password: 'LingoAdmin2026!',
          totpCode: generateTotpCode(adminTotpSecret),
          action,
          ...(resourceId ? { resourceId } : {})
        })
      });
      assert.strictEqual(stepRes.status, 200, `Step-up for ${action} must succeed`);
      const stepEnv = (await stepRes.json()) as any;
      assert.ok(stepEnv.data.stepUpToken);
      return stepEnv.data.stepUpToken;
    }

    // 18. RBAC enforcement (read-only auditor denied on write endpoints + denied audit entry)
    const auditorTotpSecret = 'JBSWY3DPEHPK3PXP';
    await db.run(
      `INSERT INTO admin_users (id, username, password_hash, role, totp_secret_enc, totp_enabled, status, created_at)
       VALUES (?, ?, ?, 'auditor', ?, ?, 'active', ?)`,
      [
        'admin-auditor-e2e',
        'auditor_e2e',
        await hashPasswordAsync('AuditorPass2026!'),
        encryptTotpSecret(auditorTotpSecret, 'admin-auditor-e2e'),
        true,
        Date.now()
      ]
    );
    const audLoginRes = await fetch(`${baseUrl}/api/admin/v1/auth/login`, {
      method: 'POST',
      headers: adminOriginHeaders,
      body: JSON.stringify({ username: 'auditor_e2e', password: 'AuditorPass2026!' })
    });
    assert.strictEqual(audLoginRes.status, 200);
    const audChallenge = ((await audLoginRes.json()) as any).data.challengeToken;
    const audVerifyRes = await fetch(`${baseUrl}/api/admin/v1/auth/mfa/verify`, {
      method: 'POST',
      headers: adminOriginHeaders,
      body: JSON.stringify({ challengeToken: audChallenge, code: generateTotpCode(auditorTotpSecret) })
    });
    assert.strictEqual(audVerifyRes.status, 200);
    const audCookie = (audVerifyRes.headers.get('set-cookie') || '').split(';')[0];
    const audToken = ((await audVerifyRes.json()) as any).data.adminToken;
    const audHeaders = {
      Origin: baseUrl,
      'Content-Type': 'application/json',
      Cookie: audCookie,
      'X-Admin-Token': audToken
    };

    const audReadAudit = await fetch(`${baseUrl}/api/admin/v1/audit`, { headers: audHeaders });
    assert.strictEqual(audReadAudit.status, 200, 'Auditor must be able to read audit logs');

    const audWriteDraft = await fetch(`${baseUrl}/api/admin/v1/configs/draft`, {
      method: 'POST',
      headers: audHeaders,
      body: JSON.stringify({ changes: { 'site.brand_name': '非法修改' }, reason: '测试越权修改配置草稿' })
    });
    assert.strictEqual(audWriteDraft.status, 403, 'Auditor must be denied config write with 403');
    const { mintAdminToken: mintSafetyToken } = await import('./adminAuth');
    const safetyId = 'admin-safety-e2e';
    await db.run(`INSERT INTO admin_users (id, username, password_hash, role, totp_enabled, status, created_at)
      VALUES (?, ?, ?, 'safety_moderator', TRUE, 'active', ?)`, [safetyId, safetyId, await hashPasswordAsync('SafetyPass2026!'), Date.now()]);
    const safetyToken = await mintSafetyToken({ id: safetyId, role: 'safety_moderator', token_version: 0 });
    const safetyHeaders = { ...adminOriginHeaders, Authorization: `Bearer ${safetyToken}` };
    const emailUserPath = `/users/${loginData.user.id}`;
    const adminRequest = (endpoint: string, method = 'GET', body?: Record<string, unknown>, headers = adminHeaders()) =>
      fetch(`${baseUrl}/api/admin/v1${endpoint}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    for (const [headers, expectedEmail] of [[adminHeaders(), userEmail], [safetyHeaders, null]] as const) {
      const listResponse = await adminRequest('/users', 'GET', undefined, headers);
      assert.strictEqual(listResponse.status, 200);
      const listedUser = ((await listResponse.json()) as any).data.items.find((item: any) => item.id === loginData.user.id);
      const detailResponse = await adminRequest(emailUserPath, 'GET', undefined, headers);
      assert.strictEqual(detailResponse.status, 200);
      for (const item of [listedUser, ((await detailResponse.json()) as any).data]) {
        assert.strictEqual(item.email, expectedEmail);
        assert.strictEqual(item.emailMasked, 'ow***@example.com');
        assert.strictEqual(item.phoneMasked, '');
      }
    }
    for (const [email, status, error] of [[null, 400, 'EMAIL_REQUIRED'], ['', 400, 'EMAIL_REQUIRED'],
      ['a@-example.com', 400, 'INVALID_EMAIL'], ['RACE@EXAMPLE.COM', 409, 'EMAIL_EXISTS']] as const) {
      const result = await adminRequest(emailUserPath, 'PATCH', { email });
      assert.strictEqual(result.status, status);
      assert.strictEqual(((await result.json()) as any).error, error);
    }
    const changed = await adminRequest(`/users/${raceData.user.id}`, 'PATCH', { email: ' Race-Updated@Example.com ' });
    assert.strictEqual(changed.status, 200);
    assert.strictEqual(((await changed.json()) as any).data.email, 'race-updated@example.com');

    await db.run(`INSERT INTO ai_usage_logs (id, user_id, task_type, status, created_at) VALUES (?, ?, 'qa', 'success', ?)`,
      ['e2e-email-cost', loginData.user.id, Date.now()]);
    const breakdown = await adminRequest('/cost/ai/breakdown');
    assert.strictEqual(breakdown.status, 200);
    const topUser = ((await breakdown.json()) as any).data.topUsers.find((item: any) => item.userId === loginData.user.id);
    assert.strictEqual(topUser.email, userEmail);
    assert.strictEqual(topUser.emailMasked, 'ow***@example.com');

    const invalidBlacklist = await adminRequest('/risk/blacklists', 'POST', { kind: 'email', value: 'a@example-.com' });
    assert.strictEqual(invalidBlacklist.status, 400);
    const validBlacklist = await adminRequest('/risk/blacklists', 'POST', { kind: 'email', value: ' BLOCKED@Example.com ' });
    assert.strictEqual(validBlacklist.status, 200);
    assert.strictEqual(((await validBlacklist.json()) as any).data.value, 'blocked@example.com');
    const rejected = await register('blocked@example.com', initialPassword);
    assert.strictEqual(rejected.status, 403);
    assert.strictEqual(((await rejected.json()) as any).error, 'EMAIL_BLACKLISTED');
    const bans = await adminRequest('/risk/bans');
    assert.strictEqual(bans.status, 200);
    assert.ok(((await bans.json()) as any).data.items.some((item: any) => item.subjectType === 'email' && item.subjectValue === 'blocked@example.com'));
    console.log('  ✓ 18. RBAC permission matrix enforced (auditor read allowed, write 403 denied)');

    const probeModel = (body: Record<string, unknown>, headers = adminHeaders()) => fetch(`${baseUrl}/api/admin/v1/ai/test-connection`, {
      method: 'POST', headers, body: JSON.stringify(body)
    });
    assert.strictEqual((await probeModel({}, audHeaders)).status, 403);
    for (const [target, localEngine] of [
      ['http://169.254.169.254/latest/meta-data', false], ['http://169.254.169.254', true],
      ['http://127.0.0.1:11434/v1', false], ['http://[::ffff:127.0.0.1]', false],
      ['http://[fe80::1]', true], ['http://[::]', true], ['http://224.0.0.1', true],
      ['http://192.168.1.1', true], ['http://name:pass@127.0.0.1', true]
    ] as const) {
      assert.strictEqual((await probeModel({baseUrl: target, localEngine})).status, 400, target);
    }
    const noKey = await probeModel({baseUrl: 'https://192.0.2.1/v1', apiKey: '****'});
    assert.strictEqual(noKey.status, 200);
    assert.deepStrictEqual(((await noKey.json()) as any).data, {
      model: 'deepseek-v4.1-flash', baseUrl: 'https://192.0.2.1/v1', ok: false, status: 0, latencyMs: 0,
      error: '未配置模型 API Key，请先填写或保存密钥后再测试'
    });
    const probeKey = 'e2e-connection-test-secret';
    const upstreamRequests: Array<{method?: string; path?: string; authorization?: string; body: unknown}> = [];
    const mockModel = http.createServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      upstreamRequests.push({method: request.method, path: request.url, authorization: request.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString())});
      const scenario = request.url?.split('/')[1];
      if (scenario === 'redirect') { response.writeHead(307,{Location:'/v1/chat/completions'}).end(); return; }
      const payload = JSON.stringify({choices: [{message: {content: `本地模型已连接 ${probeKey} ${'测'.repeat(100)}`}}]});
      const encoding = scenario === 'br' || scenario === 'deflate' ? scenario : 'gzip';
      response.writeHead(200, {'Content-Type':'application/json','Content-Encoding':encoding});
      if (scenario === 'wire-limit') response.end(gzipSync(Buffer.alloc(65537),{level:0}));
      else if (scenario === 'decoded-limit') response.end(gzipSync(Buffer.alloc(65537)));
      else response.end(encoding === 'br' ? brotliCompressSync(payload) : encoding === 'deflate' ? deflateSync(payload) : gzipSync(payload));
    });
    try {
      await new Promise<void>((resolve, reject) => mockModel.once('error', reject).listen(0, '127.0.0.1', resolve));
      const mockBase = `http://127.0.0.1:${(mockModel.address() as {port: number}).port}/v1`;
      const probeResponse = await probeModel({baseUrl: mockBase + '/', localEngine: true, apiKey: probeKey});
      assert.strictEqual(probeResponse.status, 200);
      const envelope = await probeResponse.json() as any;
      assert.strictEqual(envelope.code, 0);
      assert.strictEqual(envelope.message, 'ok');
      assert.strictEqual(envelope.data.ok, true);
      assert.strictEqual(envelope.data.status, 200);
      assert.strictEqual(envelope.data.baseUrl, mockBase);
      assert.ok(envelope.data.latencyMs >= 0);
      assert.ok(envelope.data.preview.includes('本地模型已连接'));
      assert.strictEqual(envelope.data.preview.length, 80);
      assert.ok(!JSON.stringify(envelope).includes(probeKey));
      assert.deepStrictEqual(upstreamRequests, [{method: 'POST', path: '/v1/chat/completions', authorization: `Bearer ${probeKey}`,
        body: {model: 'qwen2.5:7b', max_tokens: 32, temperature: 0, messages: [{role: 'user', content: 'Reply OK'}]}}]);
      const logs = await fetch(`${baseUrl}/api/admin/v1/audit?action=ai%3Atest_connection`, {headers: adminHeaders()});
      assert.strictEqual(logs.status, 200);
      const auditEntry = ((await logs.json()) as any).data.items.find((entry: any) => entry.requestId === envelope.request_id);
      assert.strictEqual(auditEntry?.action, 'ai:test_connection');
      assert.strictEqual(auditEntry.afterJson.ok, true);
      assert.ok(!JSON.stringify(auditEntry).includes(probeKey));
      process.env.LLM_API_KEY = 'e2e-saved-cloud-secret';
      try {
        const localProbe = await probeModel({localEngine: true, baseUrl: mockBase, apiKey: '****'});
        assert.strictEqual(((await localProbe.json()) as any).data.ok, true);
        assert.strictEqual(upstreamRequests.length, 2);
        assert.strictEqual(upstreamRequests[1].authorization, undefined, 'A local override must not receive stored cloud credentials');
        const changedOrigin = await probeModel({baseUrl: 'https://192.0.2.1/v1'});
        assert.strictEqual((await changedOrigin.json() as any).data.error, '服务地址已变更，请为此地址填写模型 API Key');
      } finally {
        process.env.LLM_API_KEY = '';
      }
      for (const scenario of ['br','deflate','wire-limit','decoded-limit','redirect']) {
        const before = upstreamRequests.length;
        const probe = await probeModel({localEngine:true,baseUrl:`${new URL(mockBase).origin}/${scenario}`});
        const {data} = await probe.json() as any;
        assert.strictEqual(data.ok,['br','deflate'].includes(scenario),scenario);
        if (scenario.endsWith('-limit')) assert.match(data.error,/65536/);
        if (scenario === 'redirect') assert.strictEqual(data.status,307);
        assert.strictEqual(upstreamRequests.length,before+1);
      }
      const {saveDraft,publishRevision} = await import('./configService');
      const {answerReviewQuestion} = await import('./aiService');
      const admin = await db.get('SELECT id FROM admin_users WHERE username=?',['admin']);
      const applyModelConfig = async (changes:Record<string,unknown>) => {
        const revision = await saveDraft(changes,admin!.id,'测试正式推理回退配置');
        assert.ok(revision);
        await publishRevision(revision.id,admin!.id,revision.fingerprint);
      };
      const ask = () => answerReviewQuestion({question:'测试',lang:'zh',currentPagePath:'/',projectName:'E2E',currentVersion:1,
        panorama:{nodes:[],edges:[]},domDigest:[],prdRules:[],pins:[]});
      const originalBase = (await import('./config')).CONFIG.LLM_BASE_URL;
      await applyModelConfig({'ai.llm_base_url':'https://provider.example/v1','ai.local_engine.enabled':true,
        'ai.local_engine.base_url':mockBase,'ai.local_engine.model':'e2e-local','ai.fallback_behavior':'error'});
      process.env.LLM_API_KEY = 'e2e-late-environment-key';
      try {
        const before = upstreamRequests.length;
        const answer = await ask();
        assert.ok(JSON.stringify(answer).includes('本地模型已连接'));
        assert.strictEqual(upstreamRequests.length,before+1);
        assert.strictEqual(upstreamRequests[before].authorization,undefined);
        assert.strictEqual((upstreamRequests[before].body as any).model,'e2e-local');
        assert.ok(await db.get("SELECT id FROM ai_usage_logs WHERE error_code='KEY_ORIGIN_MISMATCH'"));
        assert.ok(await db.get("SELECT id FROM ai_usage_logs WHERE provider='local_engine' AND model='e2e-local' AND status='success'"));
        await applyModelConfig({'ai.local_engine.base_url':`${new URL(mockBase).origin}/redirect`});
        await assert.rejects(ask,{code:'AI_UPSTREAM_UNAVAILABLE'});
        await applyModelConfig({'ai.fallback_behavior':'best_effort'});
        assert.ok(await ask());
      } finally {
        process.env.LLM_API_KEY = '';
        await applyModelConfig({'ai.llm_base_url':originalBase,'ai.local_engine.enabled':false,'ai.fallback_behavior':'local_engine',
          'ai.local_engine.base_url':'http://127.0.0.1:11434/v1','ai.local_engine.model':'qwen2.5:7b'});
      }
    } finally {
      await new Promise<void>(resolve => mockModel.close(() => resolve()));
    }
    console.log('  ✓ AI model connection enforces RBAC and SSRF restrictions, probes a local upstream and protects secrets');

    // 19. 12-Domain Config Center: 293 keys, secret masking, Draft -> Diff -> Step-Up Publish -> Hot Reload -> Rollback
    const cfgListRes = await fetch(`${baseUrl}/api/admin/v1/configs`, { headers: adminHeaders() });
    assert.strictEqual(cfgListRes.status, 200);
    const cfgListEnv = (await cfgListRes.json()) as any;
    assert.ok(cfgListEnv.data.items.length >= 285, `Expected >=285 config keys, got ${cfgListEnv.data.items.length}`);
    assert.strictEqual(cfgListEnv.data.domains.length, 12, 'Must expose all 12 configuration domains');

    const quickApply = (body:Record<string,unknown>,headers = adminHeaders()) => fetch(`${baseUrl}/api/admin/v1/configs/quick-apply`,{
      method:'POST',headers,body:JSON.stringify(body)
    });
    const readConfigs = async () => {
      const response = await fetch(`${baseUrl}/api/admin/v1/configs`,{headers:adminHeaders()});
      assert.strictEqual(response.status,200);
      return (await response.json() as any).data;
    };
    const quickChanges = {'ai.llm_model_default':'e2e-quick-model','site.brand_name':'快捷配置测试'};
    const quickKeys = Object.keys(quickChanges);
    assert.strictEqual((await quickApply({changes:quickChanges},audHeaders)).status,403);
    for (const body of [{changes:null},{changes:[]},{resetKeys:'site.brand_name'},{resetKeys:[2]},{resetKeys:['unknown.key']}]) {
      assert.strictEqual((await quickApply(body)).status,400);
    }
    const quickResponses = await Promise.all([quickApply({changes:quickChanges}),quickApply({changes:quickChanges})]);
    const quickResults = await Promise.all(quickResponses.map(async response => {
      assert.strictEqual(response.status,200);
      return (await response.json() as any).data;
    }));
    const quickVersion = cfgListEnv.data.currentVersion + 1;
    assert.deepStrictEqual(quickResults.map(result => result.changed).sort(),[false,true]);
    for (const result of quickResults) {
      assert.strictEqual(result.version,quickVersion);
      assert.strictEqual(result.status,'published');
      assert.deepStrictEqual(result.changedKeys.sort(),result.changed ? [...quickKeys].sort() : []);
    }
    const immediate = await readConfigs();
    for (const [key,value] of Object.entries(quickChanges)) {
      const item = immediate.items.find((entry:any) => entry.configKey === key);
      assert.strictEqual(item.value,value);
      assert.strictEqual(item.source,'db');
    }
    const resetResponse = await quickApply({resetKeys:quickKeys});
    assert.strictEqual(resetResponse.status,200);
    const resetEnvelope = await resetResponse.json() as any;
    assert.strictEqual(resetEnvelope.data.changed,true);
    assert.strictEqual(resetEnvelope.data.version,quickVersion+1);
    const resetState = await readConfigs();
    for (const key of quickKeys) assert.ok(['default','env'].includes(resetState.items.find((entry:any) => entry.configKey === key).source));
    const archived = await db.get('SELECT status FROM system_config_revisions WHERE version=?',[quickVersion]);
    assert.strictEqual(archived?.status,'superseded');
    const resetAudit = await db.get('SELECT * FROM admin_audit_logs WHERE request_id=?',[resetEnvelope.request_id]);
    assert.strictEqual(resetAudit?.action,'config:quick_apply');
    assert.match(resetAudit.operation_reason,/快捷生效配置/);
    assert.deepStrictEqual(JSON.parse(resetAudit.after_json).resets,quickKeys);

    const draftUrl = `${baseUrl}/api/admin/v1/configs/draft`;
    const testKey = 'e2e-quick-secret-value';
    const installed = await quickApply({changes:{'ai.llm_api_key':testKey}});
    assert.strictEqual(installed.status,200);
    const installedData = (await installed.json() as any).data;
    assert.strictEqual(installedData.status,'published');
    const stored = await db.get('SELECT value_text,value_enc FROM system_configs WHERE config_key=?',['ai.llm_api_key']);
    assert.strictEqual(stored?.value_text,null);
    assert.match(stored.value_enc,/^enc:v1:/);
    const peerId = 'quick-apply-admin';
    await db.run(`INSERT INTO admin_users(id,username,password_hash,role,totp_enabled,status,created_at)
      VALUES(?,?,?,'ops_admin',TRUE,'active',?)`,[peerId,'quick_apply_peer',await hashPasswordAsync('PeerPass2026!'),Date.now()]);
    const {mintAdminToken,computeAdminCsrfToken,mintStepUpToken} = await import('./adminAuth');
    const peerSession = async (role:'ops_admin'|'super_admin') => {
      const sid = (await import('node:crypto')).randomUUID();
      const peer = await db.get('SELECT token_version FROM admin_users WHERE id=?',[peerId]);
      const token = await mintAdminToken({id:peerId,role,token_version:peer!.token_version},sid);
      return adminHeaders({Cookie:`admin_session=${token}`,'X-Admin-Token':computeAdminCsrfToken(sid)});
    };
    try {
      const opsHeaders = await peerSession('ops_admin');
      const resetSecret = {resetKeys:['ai.llm_api_key']};
      assert.strictEqual((await quickApply(resetSecret,opsHeaders)).status,403);
      assert.strictEqual((await quickApply({changes:{'ai.llm_api_key':testKey}},opsHeaders)).status,403);
      await db.run("UPDATE admin_users SET role='super_admin' WHERE id=?",[peerId]);
      const pending = await quickApply(resetSecret);
      assert.strictEqual(pending.status,200);
      const pendingData = (await pending.json() as any).data;
      assert.strictEqual(pendingData.status,'pending_approval');
      assert.strictEqual(pendingData.version,installedData.version);
      assert.deepStrictEqual(pendingData.changedKeys,['ai.llm_api_key']);
      const beforeApproval = await readConfigs();
      assert.strictEqual(beforeApproval.items.find((item:any) => item.configKey === 'ai.llm_api_key').source,'db');
      assert.strictEqual((await quickApply(resetSecret)).status,409);
      const approve = await fetch(`${baseUrl}/api/admin/v1/approvals/${pendingData.approvalId}/decide`,{
        method:'POST',headers:{...await peerSession('super_admin'),'X-Stepup-Token':await mintStepUpToken(peerId,'approval:decide',pendingData.approvalId)},
        body:JSON.stringify({decision:'approve',reason:'独立复核并确认移除模型密钥覆盖值'})
      });
      assert.strictEqual(approve.status,200);
      const afterApproval = await readConfigs();
      assert.strictEqual(afterApproval.currentVersion,installedData.version+1);
      assert.strictEqual(afterApproval.activeDraft,null);
      assert.strictEqual(afterApproval.items.find((item:any) => item.configKey === 'ai.llm_api_key').source,'default');
      assert.ok(!JSON.stringify(await db.query("SELECT * FROM admin_audit_logs WHERE action='config:quick_apply'")).includes(testKey));
    } finally { await db.run("UPDATE admin_users SET status='disabled' WHERE id=?",[peerId]); }

    const editDraft = (changes:Record<string,unknown>,expectedFingerprint:string,removeKeys:string[]=[]) => fetch(draftUrl,{
      method:'POST',headers:adminHeaders(),body:JSON.stringify({changes,expectedFingerprint,removeKeys,reason:'验证共享草稿的并发一致性与云端配置校验'})
    });
    const publishDraft = async (id:string,expectedFingerprint:string) => fetch(`${baseUrl}/api/admin/v1/configs/revisions/${id}/publish`,{
      method:'POST',headers:adminHeaders({'X-Stepup-Token':await getStepUpToken('config:publish',id)}),
      body:JSON.stringify({expectedFingerprint,reason:'验证预览指纹与云端密钥的发布校验'})
    });
    process.env.LLM_API_KEY = 'e2e-existing-cloud-credential';
    try {
      const switched = await quickApply({changes:{'ai.llm_base_url':'https://provider.example/v1'}});
      assert.strictEqual(switched.status,400);
      assert.match((await switched.json() as any).message,/同一草稿中显式填写新的 API Key/);
      assert.strictEqual((await quickApply({changes:{'ai.llm_base_url':'https://provider.example/v1','ai.llm_api_key':process.env.LLM_API_KEY}})).status,400);
      const created = await editDraft({'ai.llm_base_url':'https://provider.example/v1'},'');
      assert.strictEqual(created.status,200);
      assert.strictEqual((await quickApply({changes:quickChanges})).status,409);
      const {data:{draft}} = await created.json() as any;
      assert.match(draft.fingerprint,/^[a-f0-9]{64}$/);
      const current = await fetch(draftUrl,{headers:adminHeaders()});
      assert.strictEqual((await current.json() as any).data.draft.fingerprint,draft.fingerprint);
      const diffResponse = await fetch(`${baseUrl}/api/admin/v1/configs/revisions/${draft.id}/diff`,{headers:adminHeaders()});
      const {data:preview} = await diffResponse.json() as any;
      assert.strictEqual(preview.fingerprint,draft.fingerprint);
      assert.match(preview.guardErrors[0],/同一草稿中显式填写新的 API Key/);
      const blocked = await publishDraft(draft.id,preview.fingerprint);
      assert.strictEqual(blocked.status,400);
      assert.strictEqual((await blocked.json() as any).message,preview.guardErrors[0]);
      assert.strictEqual((await editDraft({},'')).status,409);
      const updated = await editDraft({'ai.llm_api_key':'e2e-new-provider-credential'},draft.fingerprint);
      assert.strictEqual(updated.status,200);
      const {data:{draft:next}} = await updated.json() as any;
      assert.notStrictEqual(next.fingerprint,draft.fingerprint);
      assert.strictEqual((await editDraft({},draft.fingerprint)).status,409);
      const stale = await publishDraft(draft.id,preview.fingerprint);
      assert.strictEqual(stale.status,409);
      assert.match((await stale.json() as any).message,/重新预览 Diff/);
      const paired = await fetch(`${baseUrl}/api/admin/v1/configs/revisions/${draft.id}/diff`,{headers:adminHeaders()});
      assert.deepStrictEqual((await paired.json() as any).data.guardErrors,[]);
      const cleared = await editDraft({},next.fingerprint,['ai.llm_base_url','ai.llm_api_key']);
      assert.strictEqual((await cleared.json() as any).data.draft,null);
    } finally { process.env.LLM_API_KEY = ''; }

    const draftRes = await fetch(`${baseUrl}/api/admin/v1/configs/draft`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        changes: { 'site.brand_name': '灵果测试品牌', 'preview.pin_content_max_chars': 120 },
        reason: '端到端测试动态配置草稿与热更新发布流程'
      })
    });
    assert.strictEqual(draftRes.status, 200);
    const draftId = ((await draftRes.json()) as any).data.draft.id;
    assert.ok(draftId);

    const diffRes = await fetch(`${baseUrl}/api/admin/v1/configs/revisions/${draftId}/diff`, {
      headers: adminHeaders()
    });
    assert.strictEqual(diffRes.status, 200);
    const diffEnv = (await diffRes.json()) as any;
    assert.strictEqual(diffEnv.data.entries.length, 2);

    // Step-up publish with short reason (<10 chars) must fail with 400
    const shortReasonStep = await getStepUpToken('config:publish', draftId);
    const badPublishRes = await fetch(`${baseUrl}/api/admin/v1/configs/revisions/${draftId}/publish`, {
      method: 'POST',
      headers: adminHeaders({ 'X-Stepup-Token': shortReasonStep }),
      body: JSON.stringify({ reason: '太短' })
    });
    assert.strictEqual(badPublishRes.status, 400, 'Reason shorter than 10 chars must be rejected');

    const publishStep = await getStepUpToken('config:publish', draftId);
    const publishRes = await fetch(`${baseUrl}/api/admin/v1/configs/revisions/${draftId}/publish`, {
      method: 'POST',
      headers: adminHeaders({ 'X-Stepup-Token': publishStep }),
      body: JSON.stringify({ reason: '端到端测试确认发布两项非敏感业务配置变更' })
    });
    assert.strictEqual(publishRes.status, 200);
    const publishedVer = ((await publishRes.json()) as any).data.version;
    assert.ok(publishedVer >= 1);

    // Verify hot-reloaded pin.content_max_chars = 120 blocks oversized pin
    const longPinRes = await fetch(`${baseUrl}/api/projects/${project2.id}/pins`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pagePath: 'index.html',
        xPercent: 50,
        yPercent: 50,
        authorName: '测试员',
        content: '超'.repeat(150)
      })
    });
    assert.strictEqual(longPinRes.status, 400, 'Hot-reloaded pin.content_max_chars=120 must reject 150-char pin');

    // Rollback to default values via draft -> publish
    const rollbackDraftRes = await fetch(`${baseUrl}/api/admin/v1/configs/draft`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        changes: { 'site.brand_name': '灵果', 'preview.pin_content_max_chars': 1000 },
        reason: '恢复默认批注字数上限与品牌名称配置项'
      })
    });
    const rollbackDraftId = ((await rollbackDraftRes.json()) as any).data.draft.id;
    const rbStep = await getStepUpToken('config:publish', rollbackDraftId);
    const rbPubRes = await fetch(`${baseUrl}/api/admin/v1/configs/revisions/${rollbackDraftId}/publish`, {
      method: 'POST',
      headers: adminHeaders({ 'X-Stepup-Token': rbStep }),
      body: JSON.stringify({ reason: '确认恢复默认批注字数上限为两千字符配置' })
    });
    assert.strictEqual(rbPubRes.status, 200);

    const consistencyRes = await fetch(`${baseUrl}/api/admin/v1/configs/consistency`, {
      headers: adminHeaders()
    });
    assert.strictEqual(consistencyRes.status, 200);

    // Verify removeKeys reverting draft field auto-deletes empty draft
    const tmpDraftRes = await fetch(`${baseUrl}/api/admin/v1/configs/draft`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ changes: { 'site.brand_name': '临时名称' }, reason: '测试撤回草稿键自动清空机制' })
    });
    assert.strictEqual(tmpDraftRes.status, 200);
    const revertDraftRes = await fetch(`${baseUrl}/api/admin/v1/configs/draft`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ changes: {}, removeKeys: ['site.brand_name'], reason: '撤回已修改的临时品牌名称字段' })
    });
    assert.strictEqual(revertDraftRes.status, 200);
    assert.strictEqual(((await revertDraftRes.json()) as any).data.draft, null, 'Reverting all draft keys must auto-delete empty draft');
    console.log('  ✓ 19. Config quick apply, reset, secret approvals, RBAC, origin binding and Draft->Diff->Step-Up Publish verified');

    // 20. User Ban + Immediate token_version Invalidation + Unban
    const targetUserRow = await db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', [userEmail]);
    assert.ok(targetUserRow?.id);
    const banRes = await fetch(`${baseUrl}/api/admin/v1/users/${targetUserRow.id}/ban`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        type: 'temp',
        durationHours: 24,
        reason: '端到端安全测试临时封禁并吊销所有既有登录令牌',
        revokeSessions: true
      })
    });
    assert.strictEqual(banRes.status, 200);

    const meAfterBan = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: sessionCookie }
    });
    assert.ok(
      meAfterBan.status === 401 || meAfterBan.status === 403,
      `Banned user existing JWT must be rejected (401/403), got ${meAfterBan.status}`
    );

    const unbanRes = await fetch(`${baseUrl}/api/admin/v1/users/${targetUserRow.id}/unban`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ reason: '端到端安全测试验证完毕立即恢复测试账号' })
    });
    assert.strictEqual(unbanRes.status, 200);

    // Even after unban, the pre-ban JWT must STILL be invalid due to incremented token_version!
    const oldMeAfterUnban = (await (
      await fetch(`${baseUrl}/api/auth/me`, { headers: { Cookie: sessionCookie } })
    ).json()) as any;
    assert.strictEqual(oldMeAfterUnban.user, null, 'Pre-ban JWT must resolve to user:null after token_version bump');
    const oldProjectsAfterUnban = await fetch(`${baseUrl}/api/projects`, {
      headers: { Cookie: sessionCookie }
    });
    assert.strictEqual(oldProjectsAfterUnban.status, 401, 'Pre-ban JWT must be rejected (401) on protected routes');

    // Re-login after unban gets a fresh token matching incremented token_version
    const reloginRes = await fetch(`${baseUrl}/api/auth/password-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ account: userEmail, password: newPassword })
    });
    assert.strictEqual(reloginRes.status, 200);
    const refreshedCookie = (reloginRes.headers.get('set-cookie') || '').split(';')[0];
    const meAfterReloginRes = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Cookie: refreshedCookie }
    });
    assert.strictEqual(meAfterReloginRes.status, 200);
    const meAfterRelogin = (await meAfterReloginRes.json()) as any;
    assert.strictEqual(meAfterRelogin.user?.email, userEmail, 'Re-login after unban must mint JWT with incremented token_version');
    console.log('  ✓ 20. User ban, immediate token_version revocation, unban & fresh session mint verified');

    // 21. Public Report -> Atomic 451 Legal Takedown & Report Resolve -> Terminal Assign 409 -> Hidden Pin Filter -> Admin Safe Preview Ticket -> Appeal Approve -> Audit Chain Verify
    const pubReportRes = await fetch(`${baseUrl}/api/reports`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetType: 'project',
        targetId: project2.id,
        reasonCode: 'illegal_content',
        detail: '端到端测试提交内容合规举报工单',
        contact: 'qa@example.com'
      })
    });
    assert.strictEqual(pubReportRes.status, 201);
    const pubReportId = ((await pubReportRes.json()) as any).id;
    assert.ok(pubReportId);

    // Atomic 451 takedown + report close in ONE Step-Up call bound to reportId
    const takedownStep = await getStepUpToken('content:takedown_451', pubReportId);
    const takedownRes = await fetch(`${baseUrl}/api/admin/v1/reports/${pubReportId}/resolve`, {
      method: 'POST',
      headers: adminHeaders({ 'X-Stepup-Token': takedownStep }),
      body: JSON.stringify({
        decision: 'takedown_451',
        clauseCode: 'LEGAL-451-E2E',
        publicMessage: '该项目因合规审查已依法下架，如有异议请提交申诉。',
        resolution: '端到端合规处置测试原子执行 451 法律下架并结单',
        reason: '端到端合规处置测试原子执行 451 法律下架并结单'
      })
    });
    assert.strictEqual(takedownRes.status, 200, 'Atomic report 451 resolve must succeed');
    const takedownData = ((await takedownRes.json()) as any).data;
    assert.strictEqual(takedownData.report?.status, 'resolved', 'Report must be closed atomically with 451 takedown');

    // Terminal report cannot be re-assigned (must return 409)
    const reassignClosedRes = await fetch(`${baseUrl}/api/admin/v1/reports/${pubReportId}/assign`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ assigneeId: adminMeEnv.data.admin.id })
    });
    assert.strictEqual(reassignClosedRes.status, 409, 'Assigning a resolved report must return 409');

    const blocked451Res = await fetch(`${baseUrl}/s/${project2.slug}/index.html`);
    assert.strictEqual(blocked451Res.status, 451, 'Takedown project must return HTTP 451');
    const blocked451Html = await blocked451Res.text();
    assert.ok(blocked451Html.includes('451'), '451 page must clearly display legal takedown notice');

    // Admin Safe Preview Ticket bypasses takedown in strict read-only sandbox mode
    const ticketRes = await fetch(`${baseUrl}/api/admin/v1/projects/${project2.id}/safe-preview`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({})
    });
    assert.strictEqual(ticketRes.status, 200);
    const ticketData = ((await ticketRes.json()) as any).data;
    assert.ok(ticketData.ticket && ticketData.previewUrl);

    const safePreviewRes = await fetch(`${baseUrl}/s/${project2.slug}/index.html?__admin_preview_ticket=${encodeURIComponent(ticketData.ticket)}`);
    assert.strictEqual(safePreviewRes.status, 200, 'Valid admin safe-preview ticket must preview 451 project');
    const safeCsp = safePreviewRes.headers.get('content-security-policy') || '';
    assert.ok(safeCsp.includes("script-src 'none'"), 'Safe preview must enforce script-src none CSP');

    // Owner submits appeal -> Admin approves with Step-Up -> Project restored to 200
    const appealCreateRes = await fetch(`${baseUrl}/api/appeals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: refreshedCookie },
      body: JSON.stringify({
        projectId: project2.id,
        reason: '端到端测试已完成整改并提交合规证明材料申请恢复访问',
        contact: 'owner@example.com'
      })
    });
    assert.strictEqual(appealCreateRes.status, 201);
    const appealBody = (await appealCreateRes.json()) as any;
    const appealId = appealBody.id || appealBody.appeal?.id;
    assert.ok(appealId);

    const appealStep = await getStepUpToken('appeal:decide', appealId);
    const appealDecideRes = await fetch(`${baseUrl}/api/admin/v1/appeals/${appealId}/decide`, {
      method: 'POST',
      headers: adminHeaders({ 'X-Stepup-Token': appealStep }),
      body: JSON.stringify({
        decision: 'approve',
        note: '核实材料无误，准予恢复访问',
        reason: '端到端申诉审理通过并恢复项目正常在线访问'
      })
    });
    assert.strictEqual(appealDecideRes.status, 200);

    const restoredRes = await fetch(`${baseUrl}/s/${project2.slug}/index.html`);
    assert.strictEqual(restoredRes.status, 200, 'Approved appeal must restore project to HTTP 200');

    // Admin hidePin must immediately filter the pin out of /public-pins
    const beforePublicPins = ((await (
      await fetch(`${baseUrl}/api/projects/${project2.id}/public-pins`)
    ).json()) as any).pins || [];
    assert.ok(beforePublicPins.length >= 1, 'Expected at least 1 public pin on restored project');
    const targetPinId = beforePublicPins[0].id;
    const hidePinRes = await fetch(`${baseUrl}/api/admin/v1/pins/${targetPinId}/hide`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ hidden: true, reason: '端到端审核测试隐藏违规批注内容' })
    });
    assert.strictEqual(hidePinRes.status, 200);
    const afterPublicPins = ((await (
      await fetch(`${baseUrl}/api/projects/${project2.id}/public-pins`)
    ).json()) as any).pins || [];
    assert.ok(!afterPublicPins.some((p: any) => p.id === targetPinId), 'Hidden pin must be filtered from /public-pins');

    // Verify immutable SHA-256 audit hash chain integrity across all admin operations!
    const chainRes = await fetch(`${baseUrl}/api/admin/v1/audit/verify-chain`, {
      headers: adminHeaders()
    });
    assert.strictEqual(chainRes.status, 200);
    const chainData = ((await chainRes.json()) as any).data;
    assert.strictEqual(chainData.valid, true, 'Immutable SHA-256 audit hash chain must verify cleanly');
    assert.ok(chainData.checkedCount >= 8, `Expected >=8 audit entries checked, got ${chainData.checkedCount}`);
    console.log(`  ✓ 21. Report, 451 takedown, sandboxed safe-preview, appeal restore & SHA-256 audit chain (${chainData.checkedCount} entries) verified`);

    // 22. P0 Zip Security Guards + Ops Backup + Public Notices
    const deepZip = new AdmZip();
    deepZip.addFile('a/b/c/d/e/f/g/h/i/j/k/l/m/n/index.html', Buffer.from('<h1>too deep</h1>'));
    const deepFd = new FormData();
    deepFd.append('file', new Blob([deepZip.toBuffer()]), 'deep.zip');
    const deepRes = await fetch(`${baseUrl}/api/upload`, {
      method: 'POST',
      headers: { Cookie: refreshedCookie },
      body: deepFd
    });
    assert.strictEqual(deepRes.status, 400, 'Zip exceeding max path depth must be rejected');

    const backupRunRes = await fetch(`${baseUrl}/api/admin/v1/ops/backups`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({})
    });
    assert.strictEqual(backupRunRes.status, 200);
    const backupListRes = await fetch(`${baseUrl}/api/admin/v1/ops/backups`, { headers: adminHeaders() });
    assert.strictEqual(backupListRes.status, 200);
    assert.ok((((await backupListRes.json()) as any).data.items || []).length >= 1);

    const noticeCreateRes = await fetch(`${baseUrl}/api/admin/v1/notices`, {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({
        level: 'info',
        title: '系统升级公告',
        body: '管理后台全量上线',
        audience: 'all'
      })
    });
    assert.strictEqual(noticeCreateRes.status, 200);
    const pubNoticesRes = await fetch(`${baseUrl}/api/notices`);
    assert.strictEqual(pubNoticesRes.status, 200);
    const pubNotices = ((await pubNoticesRes.json()) as any).notices || [];
    assert.ok(pubNotices.some((n: any) => n.title === '系统升级公告'), 'Active notice must appear on GET /api/notices');
    console.log('  ✓ 22. P0 Zip depth guard, Ops backup creation & public system notices verified');

    const mockCalls:{model:string;authorization?:string;max_tokens:number;temperature:number}[] = [];
    const streamCalls:string[] = [];
    const wikiRequests:any[]=[];
    const modelSockets = new Set<http.IncomingMessage['socket']>();
    let scenario = '', upstreamClosed = () => {};
    const answer = '备选服务已根据当前页面回答问题。';
    const upstreams = [500,200].map(status=>http.createServer(async (req,res)=>{
      const chunks:Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const payload = JSON.parse(Buffer.concat(chunks).toString());
      if (payload.stream) {
        if (scenario==='wiki-tools' || scenario==='wiki-router') {
          wikiRequests.push(payload);
          if (scenario==='wiki-router' && payload.tools) {res.writeHead(422);return res.end();}
          const previous=payload.messages.filter((message:any)=>message.role==='tool').length;
          res.writeHead(200,{'Content-Type':'text/event-stream'});
          const emit=(delta:any)=>res.write(`data: ${JSON.stringify({choices:[{delta}]})}\n\n`);
          if (scenario==='wiki-tools' && previous<2) {
            const name=previous ? 'wiki_read_page' : 'wiki_search';
            const args=previous ? '{"slug":"page/index.html"}' : '{"query":"index.html"}';
            emit({reasoning_content:`查证${previous}`});
            emit({tool_calls:[{index:0,id:`call-${previous}`,function:{name,arguments:args.slice(0,5)}}]});
            emit({tool_calls:[{index:0,function:{arguments:args.slice(5)}}]});
          } else emit({content:'已核对 Wiki 证据。'});
          return res.end('data: [DONE]\n\n');
        }
        streamCalls.push(payload.model);
        modelSockets.add(req.socket);
        assert.strictEqual(req.headers.accept,'text/event-stream');
        assert.strictEqual(req.headers['accept-encoding'],'identity');
        if (scenario === 'timeout' && status === 500) return;
        if (scenario === 'json') {
          res.writeHead(200,{'Content-Type':'Application/JSON'});
          return res.end(JSON.stringify({choices:[{message:{reasoning:'只有思考',content:''}}]}));
        }
        res.writeHead(200,{'Content-Type':'text/event-stream'});
        const write = (delta:unknown) => res.write(`data: ${JSON.stringify({choices:[{delta}]})}\r\n\r\n`);
        if (scenario === 'interrupt' || scenario === 'abort') {
          write({content:'部分正文'});
          if (scenario === 'interrupt') setTimeout(() => res.destroy(),25);
          else res.once('close',upstreamClosed);
          return;
        }
        write({reasoning_content:'显式'});
        for (const text of ['<Th','InKing>标签','</THIN','KING>','中文','答案']) write({content:text});
        res.write('data: [DONE]\r\n\r\n');
        if (scenario === 'no-eof') { res.once('close',upstreamClosed); return; }
        setTimeout(() => res.end('data: ignored after DONE\r\n\r\n'),15);
        return;
      }
      mockCalls.push({...payload,authorization:req.headers.authorization});
      res.writeHead(status,{'Content-Type':'application/json'});
      res.end(JSON.stringify({choices:[{message:{content:answer}}]}));
    }));
    const aiAdmin = async (method:string,route:string,body?:unknown,status=200) => {
      const res = await fetch(`${baseUrl}/api/admin/v1/ai/${route}`,{method,headers:adminHeaders(),body:body===undefined?undefined:JSON.stringify(body)});
      const envelope = await res.json() as any;
      assert.strictEqual(res.status,status,envelope.message);
      assert.strictEqual(envelope.code,status===200?0:status);
      assert.ok(envelope.request_id);
      return envelope.data;
    };
    try {
      await Promise.all(upstreams.map(upstream=>new Promise<void>(resolve=>upstream.listen(0,'127.0.0.1',resolve))));
      const endpoints = upstreams.map(upstream=>`http://127.0.0.1:${(upstream.address() as {port:number}).port}/v1`);
      const initial = await aiAdmin('GET','scenes');
      assert.deepStrictEqual(initial.items.map((item:any)=>item.sceneKey),['pin_analyze','prd_generate','qa','owner_review']);
      assert.ok(initial.items.every((item:any)=>item.effectiveModel.source==='legacy_config'));
      const primary = await aiAdmin('POST','models',{name:'主模型',provider:'custom',baseUrl:endpoints[0],modelId:'e2e-primary',isLocal:true});
      const fallback = await aiAdmin('POST','models',{name:'备选模型',provider:'ollama',baseUrl:endpoints[1],modelId:'e2e-fallback',isLocal:true,maxTokens:256});
      assert.strictEqual(primary.isDefault,true);
      assert.strictEqual(fallback.hasApiKey,false);
      const probe = await aiAdmin('POST',`models/${fallback.id}/test`);
      assert.strictEqual(probe.ok,true);
      const tested = (await aiAdmin('GET','models')).items.find((item:any)=>item.id===fallback.id);
      assert.strictEqual(tested.lastTestStatus,'ok');
      assert.strictEqual(tested.lastTestLatencyMs,probe.latencyMs);
      assert.ok(tested.lastTestAt>0);
      const retargeted=await aiAdmin('PATCH',`models/${fallback.id}`,{baseUrl:endpoints[1]+'/changed'});
      for (const field of ['lastTestStatus','lastTestLatencyMs','lastTestError','lastTestAt']) assert.strictEqual(retargeted[field],null);
      await aiAdmin('POST','models',{name:'云模型',provider:'custom',baseUrl:'http://cloud.example/v1',modelId:'cloud'},400);
      assert.strictEqual((await probeModel({baseUrl:'http://cloud.example/v1'})).status,400);
      const cloudKey = 'e2e-cloud-origin-only';
      const cloud = await aiAdmin('POST','models',{name:'云模型',provider:'openai',baseUrl:'https://cloud.example/v1',modelId:'cloud',apiKey:cloudKey});
      const stored = await db.get('SELECT api_key_enc FROM ai_models WHERE id=?',[cloud.id]);
      assert.match(stored!.api_key_enc,/^enc:v1:/);
      assert.ok(!stored!.api_key_enc.includes(cloudKey));
      const creation=await db.get("SELECT after_json FROM admin_audit_logs WHERE action='ai:model_create' AND resource_id=?",[cloud.id]);
      assert.strictEqual(JSON.parse(creation!.after_json).single_admin_bypass_2p,true);
      assert.strictEqual(JSON.parse(creation!.after_json).result.keyChanged,true);
      assert.strictEqual(cloud.apiKeyMasked,'****only');
      await aiAdmin('PATCH',`models/${cloud.id}`,{isLocal:true},400);
      for (const apiKey of ['short','X'.repeat(513),'valid-secret\n']) await aiAdmin('PATCH',`models/${cloud.id}`,{apiKey},400);
      await db.run("UPDATE admin_users SET role='ops_admin',status='active' WHERE id=?",[peerId]);
      try {
        const opsHeaders=await peerSession('ops_admin');
        const protectedPatch=await fetch(`${baseUrl}/api/admin/v1/ai/models/${cloud.id}`,{method:'PATCH',headers:opsHeaders,body:JSON.stringify({baseUrl:'https://cloud.example/new'})});
        assert.strictEqual(protectedPatch.status,403);
        assert.strictEqual((await quickApply({changes:{'ai.local_engine.base_url':endpoints[0]}},opsHeaders)).status,403);
        await db.run("UPDATE admin_users SET role='super_admin' WHERE id=?",[peerId]);
        const approve=async (approvalId:string) => fetch(`${baseUrl}/api/admin/v1/approvals/${approvalId}/decide`,{
          method:'POST',headers:{...await peerSession('super_admin'),'X-Stepup-Token':await mintStepUpToken(peerId,'approval:decide',approvalId)},body:JSON.stringify({decision:'approve',reason:'第二位管理员独立复核模型变更'})});
        const replacement='e2e-rotated-model-credential';
        const rotated=await aiAdmin('PATCH',`models/${cloud.id}`,{apiKey:replacement});
        assert.strictEqual(rotated.status,'pending_approval');
        const pending=await db.get('SELECT payload_json FROM admin_approval_requests WHERE id=?',[rotated.approvalId]);
        const encrypted=JSON.parse(pending!.payload_json).apiKeyEnc;
        assert.match(encrypted,/^enc:v1:/);
        assert.ok(!pending!.payload_json.includes(replacement));
        for (const headers of [adminHeaders(),audHeaders]) {
          const response=await fetch(`${baseUrl}/api/admin/v1/approvals`,{headers});
          const list=await response.json() as any;
          assert.strictEqual(list.data.items.find((item:any)=>item.id===rotated.approvalId).payloadJson.hasApiKey,true);
          for (const secret of [replacement,encrypted,'apiKeyEnc']) assert.ok(!JSON.stringify(list).includes(secret));
        }
        const stale=await aiAdmin('PATCH',`models/${cloud.id}`,{clearApiKey:true});
        assert.strictEqual((await db.get('SELECT api_key_enc FROM ai_models WHERE id=?',[cloud.id]))!.api_key_enc,stored!.api_key_enc);
        assert.strictEqual((await approve(rotated.approvalId)).status,200);
        assert.strictEqual((await approve(stale.approvalId)).status,409);
        assert.strictEqual((await db.get('SELECT api_key_enc FROM ai_models WHERE id=?',[cloud.id]))!.api_key_enc,encrypted);
      } finally { await db.run("UPDATE admin_users SET status='disabled' WHERE id=?",[peerId]); }
      await aiAdmin('PATCH',`models/${cloud.id}`,{baseUrl:'https://changed.example/v1'},400);
      const cleared = await aiAdmin('PATCH',`models/${cloud.id}`,{baseUrl:'https://changed.example/v1',clearApiKey:true});
      assert.strictEqual(cleared.hasApiKey,false);
      const binding = await aiAdmin('PUT','scenes/qa',{mode:'model',primaryModelId:primary.id,fallbackModelId:fallback.id,temperature:0,maxTokens:512});
      assert.strictEqual(binding.effectiveModel.id,primary.id);
      const sceneAudit=await db.get("SELECT before_json,after_json FROM admin_audit_logs WHERE action='ai:scene_update' AND resource_id='qa' ORDER BY created_at DESC LIMIT 1");
      assert.strictEqual(JSON.parse(sceneAudit!.before_json).sceneKey,'qa');
      assert.strictEqual(JSON.parse(sceneAudit!.after_json).sceneKey,'qa');
      const ask = await fetch(`${baseUrl}/api/projects/${project2.id}/ai/ask`,{method:'POST',headers:{'Content-Type':'application/json',Cookie:refreshedCookie},body:JSON.stringify({question:'页面包含哪些交互？'})});
      assert.strictEqual(ask.status,200);
      assert.strictEqual((await ask.json() as any).answer,answer);
      assert.deepStrictEqual(mockCalls.map(call=>call.model),['e2e-fallback','e2e-primary','e2e-fallback']);
      assert.deepStrictEqual(mockCalls.map(call=>call.authorization),[undefined,undefined,undefined]);
      assert.strictEqual(mockCalls[2].temperature,0);
      assert.strictEqual(mockCalls[2].max_tokens,512);
      assert.deepStrictEqual(await db.query(`SELECT model,provider,status,error_code FROM ai_usage_logs WHERE project_id=? AND task_type='qa' AND model IN (?,?) ORDER BY model`,[project2.id,primary.modelId,fallback.modelId]),[
        {model:fallback.modelId,provider:'ollama',status:'success',error_code:null},{model:primary.modelId,provider:'custom',status:'fallback',error_code:'HTTP_500'}]);
      const askStream = (signal?:AbortSignal) => fetch(`${baseUrl}/api/projects/${project2.id}/ai/ask`,{method:'POST',signal,headers:{Cookie:refreshedCookie,'Content-Type':'application/json',Accept:'text/event-stream'},body:JSON.stringify({question:'请继续',stream:true})});
      const reviewStream = (focus:unknown) => fetch(`${baseUrl}/api/projects/${project2.id}/ai/review`,{method:'POST',signal:AbortSignal.timeout(2000),headers:{Cookie:refreshedCookie,'Content-Type':'application/json'},body:JSON.stringify({focus,stream:true})});
      const priorTimeout = process.env.AI_FIRST_TOKEN_TIMEOUT_MS;
      try {
        process.env.AI_FIRST_TOKEN_TIMEOUT_MS = '250';
        const streamed = await askStream();
        assert.match(streamed.headers.get('content-type')!,/^text\/event-stream/);
        assert.strictEqual(streamed.headers.get('content-encoding'),null);
        assert.strictEqual(streamed.headers.get('x-accel-buffering'),'no');
        const frames = parseTestSse(await streamed.text());
        assert.deepStrictEqual(frames.map(frame=>frame.event),['step','meta','thinking','thinking','delta','delta','done']);
        assert.strictEqual(frames.filter(frame=>frame.event==='thinking').map(frame=>frame.data.text).join(''),'显式标签');
        assert.strictEqual(frames.at(-1)!.data.answer,frames.filter(frame=>frame.event==='delta').map(frame=>frame.data.text).join(''));
        assert.strictEqual(frames.at(-1)!.data.answer,'中文答案');
        const reviewed = await reviewStream('检查主流程');
        assert.strictEqual(reviewed.status,200);
        assert.match(reviewed.headers.get('content-type')!,/^text\/event-stream/);
        const reviewFrames = parseTestSse(await reviewed.text());
        assert.deepStrictEqual(reviewFrames.map(frame=>frame.event),frames.map(frame=>frame.event));
        assert.strictEqual(reviewFrames.find(frame=>frame.event==='meta')!.data.model,primary.modelId);
        assert.strictEqual(reviewFrames.at(-1)!.data.answer,'中文答案');
        assert.strictEqual(modelSockets.size,1,'Consecutive streams should reuse the upstream socket');
        const invalidReview = await reviewStream(123);
        assert.strictEqual(invalidReview.status,400);
        assert.match(invalidReview.headers.get('content-type')!,/^application\/json/);
        assert.deepStrictEqual(await invalidReview.json(),{error:'INVALID_REVIEW_INPUT'});
        assert.deepStrictEqual(streamCalls,[primary.modelId,primary.modelId]);
        scenario = 'no-eof';
        const drainClosed = new Promise<void>(resolve => { upstreamClosed = resolve; });
        const drained = parseTestSse(await (await reviewStream('检查流结束')).text());
        assert.strictEqual(drained.at(-1)!.data.answer,'中文答案');
        assert.strictEqual(drained.at(-1)!.data.meta.interrupted,undefined);
        await Promise.race([drainClosed,sleep(1000).then(() => { throw new Error('Upstream did not close after DONE'); })]);
        scenario = 'timeout'; streamCalls.length = 0;
        const failover = parseTestSse(await (await askStream()).text());
        assert.deepStrictEqual(streamCalls,[primary.modelId,fallback.modelId]);
        assert.strictEqual(failover.find(frame=>frame.event==='meta')!.data.model,fallback.modelId);
        assert.deepStrictEqual(await db.get("SELECT status,error_code FROM ai_usage_logs WHERE project_id=? AND task_type='qa' AND model=? AND error_code='FIRST_TOKEN_TIMEOUT'",[project2.id,primary.modelId]),{status:'fallback',error_code:'FIRST_TOKEN_TIMEOUT'});
        scenario = 'interrupt'; streamCalls.length = 0;
        const partial = parseTestSse(await (await askStream()).text());
        assert.deepStrictEqual(streamCalls,[primary.modelId]);
        assert.strictEqual(partial.at(-1)!.data.meta.interrupted,true);
        assert.strictEqual(partial.at(-1)!.data.answer,'部分正文');
        assert.deepStrictEqual(await db.get("SELECT status,error_code FROM ai_usage_logs WHERE project_id=? AND task_type='qa' AND model=? AND error_code='STREAM_INTERRUPTED'",[project2.id,primary.modelId]),{status:'fallback',error_code:'STREAM_INTERRUPTED'});
        scenario = 'json';
        const json = parseTestSse(await (await askStream()).text());
        assert.deepStrictEqual(json.map(frame=>frame.event),['step','meta','thinking','done']);
        assert.strictEqual(json.at(-1)!.data.thinking,'只有思考');
        scenario = 'abort'; streamCalls.length = 0;
        const closed = new Promise<void>(resolve => { upstreamClosed = resolve; });
        const controller = new AbortController();
        const streaming = await askStream(controller.signal);
        const reader=streaming.body!.getReader();
        let received='';
        while(!received.includes('部分正文')) received+=new TextDecoder().decode((await reader.read()).value);
        controller.abort();
        await Promise.race([closed,sleep(1000).then(() => { throw new Error('Upstream did not cancel within 1s'); })]);
        let aborted;
        for (let attempt=0;attempt<30 && !aborted;attempt++) {
          aborted = await db.get("SELECT status,error_code FROM ai_usage_logs WHERE project_id=? AND task_type='qa' AND model=? AND error_code='CLIENT_ABORTED'",[project2.id,primary.modelId]);
          if (!aborted) await sleep(20);
        }
        assert.deepStrictEqual(aborted,{status:'aborted',error_code:'CLIENT_ABORTED'});
        assert.deepStrictEqual(streamCalls,[primary.modelId]);
      } finally { if (priorTimeout === undefined) delete process.env.AI_FIRST_TOKEN_TIMEOUT_MS; else process.env.AI_FIRST_TOKEN_TIMEOUT_MS = priorTimeout; }
      for (const mode of ['wiki-tools','wiki-router']) {
        scenario=mode;wikiRequests.length=0;
        const frames=parseTestSse(await (await reviewStream('核对 index.html')).text());
        const done=frames.at(-1)!.data;
        assert.strictEqual(done.answer,'已核对 Wiki 证据。');
        assert.deepStrictEqual(done.steps,frames.filter(frame=>frame.event==='step').map(frame=>frame.data));
        assert.ok(done.steps.some((step:any)=>step.type==='wiki_search'));
        assert.ok(done.steps.some((step:any)=>step.type==='wiki_read'));
        assert.ok(done.citations.some((citation:any)=>citation.pagePath==='index.html'));
        const initial=JSON.stringify(wikiRequests[0].messages);
        assert.ok(initial.includes('Wiki index') && !initial.includes('<html') && !initial.includes('保留手工文档'));
        assert.strictEqual(wikiRequests[0].tools.length,4);
        if (mode==='wiki-tools') {
          assert.strictEqual(wikiRequests.length,3);
          const assistant=wikiRequests[2].messages.filter((message:any)=>message.tool_calls);
          assert.deepStrictEqual(assistant.map((message:any)=>message.reasoning_content),['查证0','查证1']);
          assert.deepStrictEqual(wikiRequests[2].messages.filter((message:any)=>message.role==='tool').map((message:any)=>message.tool_call_id),['call-0','call-1']);
        } else {
          assert.strictEqual(wikiRequests.length,2);
          assert.strictEqual(wikiRequests[1].tools,undefined);
          assert.match(wikiRequests[1].messages.at(-1).content,/retrieved wiki pages/);
        }
      }
      scenario='';
      const conflict = await aiAdmin('DELETE',`models/${fallback.id}`,undefined,409);
      assert.deepStrictEqual(conflict.boundScenes,['qa']);
      const defaultConflict=await aiAdmin('DELETE',`models/${primary.id}`,undefined,409);
      assert.strictEqual(defaultConflict.boundScenes.length,4);
      await aiAdmin('PATCH',`models/${primary.id}`,{enabled:false});
      const fallbackScenes=(await aiAdmin('GET','scenes')).items;
      assert.strictEqual(fallbackScenes.find((item:any)=>item.sceneKey==='qa').effectiveModel.fallbackActive,true);
      assert.strictEqual(fallbackScenes.find((item:any)=>item.sceneKey==='pin_analyze').effectiveModel.source,'unconfigured');
      assert.deepStrictEqual((await aiAdmin('DELETE',`models/${fallback.id}`,{force:true})).clearedScenes,['qa']);
      const qa = (await aiAdmin('GET','scenes')).items.find((item:any)=>item.sceneKey==='qa');
      assert.strictEqual(qa.primaryModelId,primary.id);
      assert.strictEqual(qa.fallbackModelId,null);
      const local = await aiAdmin('PUT','scenes/qa',{mode:'local_rules',primaryModelId:primary.id,fallbackModelId:''});
      assert.deepStrictEqual(local.effectiveModel,{source:'local_rules',name:'本地规则引擎',modelId:'deterministic',provider:'local',enabled:true});
      assert.strictEqual(local.primaryModelId,null);
      const rulesAnswer = await fetch(`${baseUrl}/api/projects/${project2.id}/ai/ask`,{method:'POST',headers:{'Content-Type':'application/json',Cookie:refreshedCookie},body:JSON.stringify({question:'总结交互'})});
      assert.strictEqual(rulesAnswer.status,200);
      assert.notStrictEqual((await rulesAnswer.json() as any).answer,answer);
      assert.strictEqual(mockCalls.length,3);
      const {createBackup,restoreBackup}=await import('./opsService');
      const backup=await createBackup(adminMeEnv.data.admin.id);
      await aiAdmin('PATCH',`models/${cloud.id}`,{apiKey:'e2e-restore-original'});
      const keyedBackup=await createBackup(adminMeEnv.data.admin.id);
      await aiAdmin('PATCH',`models/${cloud.id}`,{clearApiKey:true});
      await aiAdmin('PUT','scenes/qa',{mode:'default',fallbackModelId:''});
      await restoreBackup(keyedBackup.id,adminMeEnv.data.admin.id);
      assert.strictEqual((await aiAdmin('GET','models')).items.find((item:any)=>item.id===cloud.id).apiKeyMasked,'****inal');
      assert.strictEqual((await aiAdmin('GET','scenes')).items.find((item:any)=>item.sceneKey==='qa').effectiveModel.source,'local_rules');
      await restoreBackup(backup.id,adminMeEnv.data.admin.id);
      assert.strictEqual((await aiAdmin('GET','models')).items.find((item:any)=>item.id===cloud.id).hasApiKey,false);
      console.log('  ✓ 23. Independent credentials, model probe, scene failover, usage logs, forced unbind & local rules verified');
    } finally {
      await Promise.all(upstreams.map(upstream=>new Promise<void>(resolve=>upstream.close(()=>resolve()))));
    }
    await verifySandboxVisitorAccess(baseUrl, project2, refreshedCookie, overlayJs);
    console.log('  ✓ 24. Production sandbox, visitor capability revocation, scoped CORS and overlay messaging verified');
    console.log('  ✓ Track A. Context, two-turn quota, SSE protocol, failover, cancellation and visitor streaming passed');
    await verifyRemoteMcp(baseUrl, adminMeEnv.data.admin.id);
    await verifyIsolatedPreview(baseUrl,adminHeaders(),overlayJs);
    console.log('  ✓ 30. Isolated public, private and safe previews, versioned cache, overlay messaging and prefetch verified');
    await verifySharePull(baseUrl,adminMeEnv.data.admin.id,adminHeaders());
    await verifyPanoramaLayouts(baseUrl,adminHeaders());
    console.log('  ✓ 32. Versioned panorama layout, drag authorization and admin user detail verified');
    console.log('\n🎉 ALL 32 E2E TESTS PASSED SUCCESSFULLY!');
  } finally {
    server.close();
    const db = await getDb();
    await db.close();
    fs.rmSync(testDataDir, { recursive: true, force: true });
  }
}

async function verifyPanoramaLayouts(base:string, adminHeaders:Record<string,string>) {
  const {getDb} = await import('./db');
  const {signAuthToken} = await import('./auth');
  const {publishPrototypeBuffer} = await import('./publishService');
  const {sanitizeCardOffsets} = await import('./requirements');
  const {periodStart} = await import('./aiService');
  const {getConfigValue} = await import('./configService');
  const invalid = {'page:bad\n':{x:1,y:2},'page:invalid':{x:Infinity,y:2},'req:wrong':{x:'1',y:2}};
  assert.strictEqual(sanitizeCardOffsets(invalid),undefined);
  assert.strictEqual(sanitizeCardOffsets(new Date()),undefined);
  const negZero = sanitizeCardOffsets({'page:a':{x:-0.4,y:10}});
  assert.ok(negZero && Object.is(negZero['page:a'].x, 0), 'sanitizeCardOffsets must normalize -0 to 0');
  const many = Object.fromEntries(Array.from({length:601},(_,index) => [`page:${index}`,{x:1,y:2}]));
  assert.strictEqual(Object.keys(sanitizeCardOffsets({...invalid,...many})!).length,500);
  const db = await getDb();
  const owner = crypto.randomUUID(), other = crypto.randomUUID();
  for (const id of [owner,other]) await db.run('INSERT INTO users(id,nickname,created_at,last_login_at) VALUES(?,?,?,?)',[id,'Layout tester',Date.now(),Date.now()]);
  const user = await db.get<any>('SELECT * FROM users WHERE id=?',[owner]);
  const publish = async (targetProjectId?:string) => {
    const zip = new AdmZip();
    zip.addFile('index.html',Buffer.from('<title>Layout</title><a href="default.html">Flow</a>'));
    zip.addFile('default.html',Buffer.from('<title>Default</title>'));
    if (!targetProjectId) zip.addFile('old/index.html',Buffer.from('<title>Old</title>'));
    const result = await publishPrototypeBuffer({user,targetProjectId,originalFilename:'layout.zip',buffer:zip.toBuffer()});
    assert.ok(!result.requiresAuth);
    return result.project.id as string;
  };
  const id = await publish(), projectUrl = `${base}/api/projects/${id}`, layoutUrl = `${projectUrl}/panorama-layout`;
  const cookie = `lingo_session=${signAuthToken(owner)}`;
  const json = {'Content-Type':'application/json'}, headers = {...json,Cookie:cookie};
  const patch = (body:unknown, auth:Record<string,string> = headers) => fetch(layoutUrl,{method:'PATCH',headers:auth,body:JSON.stringify(body)});
  const checked = async (response:Response, status=200) => {
    const payload = await response.json() as any;
    assert.strictEqual(response.status,status,JSON.stringify(payload));
    return payload;
  };
  const graph = async () => (await getProjectDetail(base,id,cookie)).panorama;
  const original = await graph();
  const mainKey = `req:${original.requirements.find((item:any) => item.isPrimary).id}`;
  const oldKey = `req:${original.requirements.find((item:any) => item.entryPath==='old/index.html').id}`;
  const retained = {'page:index.html':{x:2000,y:-2000},[mainKey]:{x:13,y:-9}};
  const expected = {...retained,'page:old/index.html':{x:-1,y:32},[oldKey]:{x:15,y:26}};
  const dirty = {...expected,'page:index.html':{x:9999,y:-9999},[mainKey]:{x:12.6,y:-9.4},'page:default.html':{x:0,y:0},
    'page:unknown':{x:1,y:2},'req:unknown':{x:1,y:2},['__proto__']:{x:1,y:2},constructor:{x:1,y:2},prototype:{x:1,y:2}};
  const saved = await patch({cardOffsets:dirty});
  assert.strictEqual(saved.headers.get('cache-control'),'no-store');
  assert.deepStrictEqual(await checked(saved),{ok:true,version:1,cardOffsets:expected,viewport:null});
  assert.deepStrictEqual(await graph(),{...original,cardOffsets:expected});
  const viewport={x:50000,y:-1.3,scale:0.15};
  assert.deepStrictEqual(await checked(await patch({viewport:{x:50001,y:-1.29,scale:0.02}})),{ok:true,version:1,cardOffsets:expected,viewport});
  assert.deepStrictEqual((await checked(await patch({viewport:null}))).cardOffsets,expected);
  assert.ok(!Object.hasOwn(await graph(),'viewport'));
  assert.deepStrictEqual((await checked(await patch({viewport,cardOffsets:expected}))).viewport,viewport);
  assert.strictEqual((await patch({viewport:{x:0,y:0,scale:'1'}})).status,400);
  for (const offsets of [null,undefined,[],false,many]) assert.strictEqual((await checked(await patch({cardOffsets:offsets}),400)).error,'INVALID_LAYOUT');
  for (const version of [0,1.5,'1',2147483648,Number.MAX_SAFE_INTEGER+1]) assert.strictEqual((await checked(await patch({cardOffsets:{},version}),400)).error,'INVALID_VERSION');
  assert.strictEqual((await checked(await patch({cardOffsets:{},version:99}),404)).error,'VERSION_NOT_FOUND');
  const treeRes = await checked(await fetch(`${projectUrl}/tree`,{headers:{Cookie:cookie}}));
  assert.ok(!Object.hasOwn(treeRes,'cardOffsets'));
  const manifestRes = await checked(await fetch(`${projectUrl}/public-manifest`));
  assert.ok(!Object.hasOwn(manifestRes,'cardOffsets'));

  const pat = (await checked(await fetch(`${base}/api/tokens`,{method:'POST',headers,body:JSON.stringify({name:'layout test'})}),201)).token;
  const key = (await checked(await fetch(`${projectUrl}/source-pull-key`,{method:'POST',headers}),201)).token;
  const reset = {cardOffsets:{}};
  assert.strictEqual((await patch(reset,json)).status,401);
  assert.strictEqual((await patch(reset,{...json,Authorization:`Bearer ${signAuthToken(other)}`})).status,404);
  assert.strictEqual((await fetch(`${projectUrl}/versions/1`,{method:'PATCH',headers:{...json,Authorization:`Bearer ${signAuthToken(other)}`},body:JSON.stringify({commitTitle:'Denied'})})).status,404);
  assert.strictEqual((await checked(await patch(reset,{...json,Authorization:`Bearer ${pat}`}),403)).error,'PAT_PATH_FORBIDDEN');
  assert.strictEqual((await patch(reset,{...json,Authorization:`Bearer ${key}`})).status,401);
  assert.strictEqual((await checked(await patch(reset,{...headers,Origin:'https://preview.example','Sec-Fetch-Site':'same-site'}),403)).error,'CSRF_ORIGIN_DENIED');
  assert.deepStrictEqual((await graph()).cardOffsets,expected);

  assert.strictEqual(await publish(id),id);
  assert.deepStrictEqual((await graph()).cardOffsets,retained);
  assert.deepStrictEqual((await graph()).viewport,viewport);
  assert.deepStrictEqual(await checked(await patch(reset)),{ok:true,version:2,cardOffsets:{},viewport});
  assert.ok(!Object.hasOwn(await graph(),'cardOffsets'));
  const rollback = await checked(await fetch(`${projectUrl}/rollback`,{method:'POST',headers,body:JSON.stringify({targetVersion:1})}));
  assert.deepStrictEqual(rollback.project.panorama,{...original,cardOffsets:expected,viewport});
  assert.deepStrictEqual(await checked(await patch({cardOffsets:retained,version:2})),{ok:true,version:2,cardOffsets:retained,viewport});
  assert.deepStrictEqual((await graph()).cardOffsets,expected);

  const userUrl = `${base}/api/admin/v1/users/${owner}`;
  await checked(await fetch(userUrl,{method:'PATCH',headers:adminHeaders,body:JSON.stringify({nickname:'Layout owner',reason:'Layout regression'})}));
  const tz = await getConfigValue<string>('site.timezone') || 'Asia/Shanghai';
  const now = Date.now();
  const today = periodStart(now, tz, false);
  const detail = async (hdrs:Record<string,string> = adminHeaders) => (await checked(await fetch(userUrl,{headers:hdrs}))).data;
  const baseline = (await detail()).aiTokensToday;
  for (const [userId,status,createdAt] of [
    [owner,'success',today],
    [owner,'success',today-1],
    [owner,'pending',now - 600_000],
    [other,'success',today]
  ] as const) {
    await db.run('INSERT INTO ai_usage_logs(id,user_id,task_type,status,prompt_tokens,completion_tokens,created_at) VALUES(?,?,?,?,?,?,?)',[crypto.randomUUID(),userId,'qa',status,19,3,createdAt]);
  }
  const hydrated = await detail();
  assert.strictEqual(hydrated.aiTokensToday,baseline+22,'aiTokensToday must respect site.timezone and exclude stale pending rows');
  assert.strictEqual(hydrated.recentAudits.length,1);
  const [log] = hydrated.recentAudits;
  assert.strictEqual(log.resourceId,owner);
  assert.strictEqual(log.action,'user:update');
  assert.strictEqual(log.operationReason,'Layout regression');
  assert.strictEqual(log.result,'success');
  assert.ok(log.actorUsername && log.actorAdminId && log.createdAt);

  // RBAC: safety_moderator lacks audit:read, so recentAudits must be empty
  const {mintAdminToken} = await import('./adminAuth');
  const modId = `mod-${crypto.randomUUID().slice(0,8)}`;
  await db.run(`INSERT INTO admin_users(id,username,password_hash,role,totp_enabled,status,created_at) VALUES(?,?,?,'safety_moderator',TRUE,'active',?)`,[modId,modId,'x',now]);
  const modJwt = await mintAdminToken({id:modId,role:'safety_moderator',token_version:0});
  const modDetail = await detail({Origin:base,Authorization:`Bearer ${modJwt}`});
  assert.deepStrictEqual(modDetail.recentAudits,[],'Role without audit:read must not receive admin_audit_logs in userDetail');
}

async function verifyRemoteMcp(base:string, adminId:string) {
  const {CONFIG} = await import('./config');
  const {getDb} = await import('./db');
  const {signAuthToken} = await import('./auth');
  const {flushCache} = await import('./configService');
  const {invalidateQuotaCache} = await import('./quotaService');
  const db = await getDb();
  const owner = crypto.randomUUID(), other = crypto.randomUUID();
  for (const id of [owner,other]) await db.run('INSERT INTO users(id,nickname,created_at,last_login_at) VALUES(?,?,?,?)',[id,'Remote tester',Date.now(),Date.now()]);
  const jwt = signAuthToken(owner), otherJwt = signAuthToken(other), cookie = {Cookie:`lingo_session=${jwt}`};
  const json = {'Content-Type':'application/json'};
  const mcp = `${base}/mcp`;
  const bearer = (token:string) => ({Authorization:`Bearer ${token}`});
  const tokens = (method:string, body?:unknown, suffix='', headers:Record<string,string>=cookie) => fetch(`${base}/api/tokens${suffix}`,{
    method,headers:{...json,...headers},body:body===undefined ? undefined : JSON.stringify(body)});
  const checked = async (response:Response,status=200) => {
    const body = await response.json() as any;
    assert.strictEqual(response.status,status,JSON.stringify(body)); return body;
  };
  const issued = await checked(await tokens('POST',{name:'  editor\u0000 ',expiresInDays:30}),201);
  const {token,tokenInfo} = issued;
  assert.match(token,/^lgp_[A-Za-z0-9_-]{48}$/);
  assert.strictEqual(tokenInfo.prefix,token.slice(0,10));
  assert.strictEqual(tokenInfo.name,'editor');
  const list = await checked(await tokens('GET'));
  assert.strictEqual(list.limit,10);
  assert.strictEqual(list.mcpUrl,mcp);
  assert.deepStrictEqual(list.tokens,[tokenInfo]);
  assert.ok(!JSON.stringify(list).includes(token) && !JSON.stringify(list).includes('token_hash'));
  assert.strictEqual((await db.get('SELECT token_hash FROM user_api_tokens WHERE id=?',[tokenInfo.id]))?.token_hash,crypto.createHash('sha256').update(token).digest('hex'));
  for (const [body,code] of [[{name:' '},'TOKEN_NAME_REQUIRED'],[{name:'test',expiresInDays:1},'INVALID_EXPIRY']] as const) assert.strictEqual((await checked(await tokens('POST',body),400)).error,code);
  const rpc = (method:string,params?:unknown) => ({jsonrpc:'2.0',id:1,method,params});
  const post = (body:unknown,credential=token) => fetch(mcp,{method:'POST',headers:{...json,...bearer(credential)},body:JSON.stringify(body)});
  const raw = (body:string,headers:Record<string,string>) => fetch(mcp,{method:'POST',headers:{...json,...headers},body});
  const unauth = await raw('{',{});
  assert.strictEqual(unauth.headers.get('www-authenticate'),'Bearer realm="lingo-ai"');
  assert.strictEqual((await checked(unauth,401)).error.code,-32001);
  const hello = await checked(await fetch(`${mcp}/`));
  assert.strictEqual(hello.transport,'streamable-http');
  for (const protocolVersion of [...hello.protocolVersions,'future']) {
    const response = await post(rpc('initialize',{protocolVersion}));
    assert.strictEqual(response.headers.get('x-lingo-mcp-version'),'2025-03-26');
    assert.strictEqual((await checked(response)).result.protocolVersion,protocolVersion==='future'?'2025-03-26':protocolVersion);
  }
  const used = async () => (await db.get('SELECT last_used_at FROM user_api_tokens WHERE id=?',[tokenInfo.id]))!.last_used_at;
  let firstUsed = await used();
  for (let attempt=0; firstUsed === null && attempt<20; attempt++) {
    await sleep(25);
    firstUsed = await used();
  }
  assert.ok(typeof firstUsed === 'number');
  assert.deepStrictEqual((await checked(await raw(JSON.stringify(rpc('ping')),{'X-Lingo-Token':token}))).result,{});
  assert.strictEqual(await used(),firstUsed);
  assert.deepStrictEqual((await checked(await post(rpc('ping'),jwt))).result,{});
  const notice = {jsonrpc:'2.0',method:'notifications/initialized'};
  for (const body of [notice,[notice,notice]]) { const response=await post(body); assert.strictEqual(response.status,202); assert.strictEqual(await response.text(),''); }
  const names = ['list_projects','get_project','list_files','pull_prototype','pull_shared_source','prepare_upload','push_prototype','update_project_settings'].map(name=>`lingo_${name}`);
  const defs = (await checked(await post(rpc('tools/list')))).result.tools;
  assert.deepStrictEqual(defs.map((item:any)=>item.name),names);
  assert.deepStrictEqual(defs.map((item:any)=>item.annotations.readOnlyHint),[true,true,true,true,true,false,false,false]);
  assert.deepStrictEqual(defs.at(-1).annotations,{readOnlyHint:false,destructiveHint:false,idempotentHint:true});
  assert.strictEqual(defs.at(-1).inputSchema.additionalProperties,false);
  const batch = await checked(await post([rpc('ping'),notice,rpc('unknown')]));
  assert.strictEqual(batch.length,2); assert.strictEqual(batch[1].error.code,-32601);
  assert.strictEqual((await checked(await post(Array(21).fill(rpc('ping'))))).error.code,-32600);
  assert.strictEqual((await checked(await raw('{',bearer(token)),400)).error.code,-32700);
  assert.strictEqual((await fetch(mcp,{headers:{Accept:'text/event-stream'}})).status,405);
  assert.strictEqual((await fetch(mcp,{method:'DELETE'})).status,204);
  const options = await fetch(mcp,{method:'OPTIONS',headers:{Origin:base}});
  assert.strictEqual(options.status,204); assert.strictEqual(options.headers.get('access-control-allow-origin'),base);
  assert.strictEqual(options.headers.get('access-control-allow-methods'),'GET, POST, DELETE, OPTIONS');
  assert.match(options.headers.get('access-control-allow-headers')!,/X-Lingo-Token/);
  for (const method of ['OPTIONS','POST']) assert.strictEqual((await checked(await fetch(mcp,{method,headers:{Origin:'https://untrusted.example'}}),403)).error.message,'CORS_ORIGIN_DENIED');
  assert.strictEqual((await checked(await raw('method=ping',{
    ...bearer(token),'Content-Type':'application/x-www-form-urlencoded'
  }),415)).error.message,'UNSUPPORTED_MEDIA_TYPE');
  const origins = {IS_PROD:CONFIG.IS_PROD,APP_ORIGIN:CONFIG.APP_ORIGIN,PREVIEW_ORIGIN:CONFIG.PREVIEW_ORIGIN,PUBLIC_BASE_URL:CONFIG.PUBLIC_BASE_URL};
  Object.assign(CONFIG,{IS_PROD:true,APP_ORIGIN:'https://workspace.example',PREVIEW_ORIGIN:'https://preview.example',PUBLIC_BASE_URL:''});
  try {
    for (const origin of [CONFIG.PREVIEW_ORIGIN,base]) {
      const denied = await fetch(mcp,{method:'OPTIONS',headers:{Origin:origin}});
      assert.strictEqual((await checked(denied,403)).error.message,'CORS_ORIGIN_DENIED');
      assert.strictEqual(denied.headers.get('access-control-allow-origin'),null);
    }
    const allowed = await fetch(mcp,{method:'OPTIONS',headers:{Origin:CONFIG.APP_ORIGIN}});
    assert.strictEqual(allowed.status,204);
    assert.strictEqual(allowed.headers.get('access-control-allow-origin'),CONFIG.APP_ORIGIN);
    const previewMcpStatus = () => new Promise<number|undefined>((resolve,reject) => {
      http.get(mcp,{headers:{Host:new URL(CONFIG.PREVIEW_ORIGIN).host}},response => {
        response.resume().on('end',() => resolve(response.statusCode));
      }).on('error',reject);
    });
    assert.strictEqual(await previewMcpStatus(),404);
    CONFIG.PREVIEW_ORIGIN = 'http://preview.example';
    assert.strictEqual(await previewMcpStatus(),403);
    assert.strictEqual((await checked(await tokens('GET'))).mcpUrl,`${CONFIG.APP_ORIGIN}/mcp`);
  } finally { Object.assign(CONFIG,origins); }
  const invoke = (name:string,args:unknown,credential=token) => post(rpc('tools/call',{name:`lingo_${name}`,arguments:args}),credential);
  for (const [name,args] of [['unknown',{}],['get_project',{}],['get_project',{slug:'a',projectId:'b'}],['list_projects',{limit:101}]] as const) {
    const error = (await checked(await invoke(name,args))).error;
    assert.strictEqual(error.code,-32602); assert.ok(error.data.issues.length);
  }
  const tool = async (name:string,args:unknown,error?:string,credential=token) => {
    const response = await checked(await invoke(name,args,credential));
    assert.ok(response.result,JSON.stringify(response));
    const result = response.result;
    assert.deepStrictEqual(JSON.parse(result.content[0].text),result.structuredContent);
    assert.strictEqual(result.isError,!!error,JSON.stringify(result.structuredContent));
    if (error) assert.strictEqual(result.structuredContent.error,error);
    return result.structuredContent;
  };
  console.log('  ✓ 25. MCP discovery, authenticated transport, CORS, batch and tool schemas');
  for (let index=0; index<9; index++) await checked(await tokens('POST',{name:`extra ${index}`}),201);
  assert.strictEqual((await checked(await tokens('POST',{name:'overflow'}),409)).error,'TOKEN_LIMIT_REACHED');
  assert.strictEqual((await checked(await tokens('DELETE',undefined,`/${tokenInfo.id}`,bearer(otherJwt)),404)).error,'NOT_FOUND');
  await db.run('UPDATE user_api_tokens SET expires_at=? WHERE id=?',[Date.now()-1,tokenInfo.id]);
  assert.strictEqual((await post(rpc('ping'))).status,401);
  assert.strictEqual((await checked(await tokens('GET'))).tokens.length,9);
  await db.run("UPDATE user_api_tokens SET expires_at=NULL,scopes='mcp:read' WHERE id=?",[tokenInfo.id]);
  await tool('push_prototype',{html:'hi'},'SCOPE_DENIED');
  await tool('update_project_settings',{slug:'example',shareAiChatEnabled:false},'SCOPE_DENIED');
  await db.run("UPDATE user_api_tokens SET scopes='mcp:read,mcp:write' WHERE id=?",[tokenInfo.id]);
  const html='<html><title>Original</title><button>Save</button></html>';
  const push = (args:unknown,error?:string) => tool('push_prototype',args,error);
  const initial = await push({html,name:'原型集',commitTitle:'MCP 首发',shareToolbarEnabled:false,shareAiChatEnabled:false});
  assert.deepStrictEqual([initial.commitTitle,initial.sourceChannel,initial.parentVersionNum,initial.diffSummary.pagesAdded],['MCP 首发','mcp',null,1]);
  assert.match(initial.shortSha,/^[0-9a-f]{7}$/);
  assert.strictEqual(initial.name,'原型集'); assert.strictEqual(initial.version,1); assert.strictEqual(initial.isNewProject,true);
  const projectId = initial.projectId, slug = initial.slug;
  for (const item of [initial,await tool('get_project',{slug}),(await tool('list_projects',{})).projects[0]]) {
    assert.deepStrictEqual([item.shareToolbarEnabled,item.shareAiChatEnabled],[false,false]);
  }
  for (const invalid of [{},{projectId},{projectId,slug,shareAiChatEnabled:true},{shareAiChatEnabled:true},{projectId,shareAiChatEnabled:1},{projectId,passcode:'123'},{projectId,passcode:'x'.repeat(13)},{projectId,watermarkText:'   '},{projectId,watermarkText:'x'.repeat(81)},{projectId,expiryDays:1},{projectId,bogus:true}]) {
    assert.strictEqual((await checked(await invoke('update_project_settings',invalid))).error.code,-32602);
  }
  await tool('update_project_settings',{projectId,shareAiChatEnabled:true},'PROJECT_NOT_FOUND',otherJwt);
  assert.strictEqual((await checked(await fetch(`${base}/api/projects/${projectId}`,{headers:bearer(token)}),403)).error,'PAT_PATH_FORBIDDEN');
  assert.strictEqual((await checked(await fetch(`${base}/api/admin/v1/me`,{headers:bearer(token)}),403)).error,'PAT_PATH_FORBIDDEN');
  for (const [method,route] of [['POST','/tokens'],['DELETE',`/projects/${projectId}`],['POST','/upload'],['POST','/auth/password/set'],['HEAD',`/projects/${projectId}/download`]]) {
    const response = await fetch(`${base}/api${route}`,{method,headers:bearer(token)});
    if (method === 'HEAD') assert.strictEqual(response.status,403);
    else assert.strictEqual((await checked(response,403)).error,'PAT_PATH_FORBIDDEN');
  }
  await tool('get_project',{projectId},'PROJECT_NOT_FOUND',otherJwt);
  for (const [name,args] of [['push_prototype',{html,changelog:'x'.repeat(501)}],
    ['pull_prototype',{projectId,paths:Array(201).fill('index.html')}]] as const) {
    assert.strictEqual((await checked(await invoke(name,args))).error.code,-32602);
  }
  await push({html,files:[]},'INVALID_ARGUMENTS');
  await push({files:[{path:'../evil.html',content:'hi'}]},'UNSAFE_PATH');
  await push({files:[{path:'.env',content:'hi'}]},'BLOCKED_FILENAME');
  for (const [paths,error] of [
    [['assets\\index.html'],'UNSAFE_PATH'], [['assets\\.env'],'BLOCKED_FILENAME'], [['tab\t.html'],'UNSAFE_PATH'],
    [['index.html','INDEX.html'],'DUPLICATE_PATH'], [['foo.html','FOO.html/bar.html'],'DUPLICATE_PATH'],
    [['foo.html/bar.html','FOO.html'],'DUPLICATE_PATH'], [['program.exe'],'BLOCKED_EXTENSION']
  ] as const) await push({files:paths.map(path => ({path,content:html}))},error);
  await push({zipBase64:'not-base64!'},'INVALID_BASE64');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUg==','base64');
  const files = ['orders','review'].flatMap(folder=>[
    {path:`${folder}/index.html`,content:`<title>${folder}</title><a href="detail.html">detail</a>`},
    {path:`${folder}/detail.html`,content:`<title>${folder} detail</title><button>Save</button>`}]);
  const updated = await push({projectId,files:[...files,{path:'orders/logo.png',encoding:'base64',content:png.toString('base64')},
    {path:'orders/data.js',content:crypto.randomBytes(170_000).toString('base64')}],changelog:'Dual requirements'});
  assert.strictEqual(updated.version,2); assert.strictEqual(updated.requirements.length,2); assert.strictEqual(updated.shareUrl,initial.shareUrl);
  assert.deepStrictEqual([updated.shareToolbarEnabled,updated.shareAiChatEnabled],[false,false]);
  const changes = {slug,shareToolbarEnabled:true,shareAiChatEnabled:true,watermarkText:'Demo',watermarkEnabled:false,passcodeEnabled:true,passcode:'a123',expiryDays:30};
  const settings = await tool('update_project_settings',changes);
  assert.deepStrictEqual(settings,{projectId,slug,name:initial.name,shareUrl:initial.shareUrl,shareToolbarEnabled:true,shareAiChatEnabled:true,watermarkEnabled:false,watermarkText:'Demo',passcodeEnabled:true,expiryDays:30,expiresAt:settings.updatedAt+30*86400000,updatedAt:settings.updatedAt});
  const {expiryDays:_omitExpiry,...steadyChanges} = changes;
  assert.deepStrictEqual(await tool('update_project_settings',steadyChanges),settings);
  await db.run('UPDATE projects SET expires_at=? WHERE id=?',[Date.now()-1000,projectId]);
  const renewed = await tool('update_project_settings',{slug,expiryDays:30});
  assert.ok(renewed.expiresAt > Date.now() + 29*86400000);
  const partial = await tool('update_project_settings',{projectId,shareAiChatEnabled:false,passcodeEnabled:false,expiryDays:0});
  assert.deepStrictEqual([partial.shareToolbarEnabled,partial.shareAiChatEnabled,partial.expiresAt],[true,false,null]);
  await db.run("UPDATE projects SET passcode='' WHERE id=?",[projectId]);
  await tool('update_project_settings',{projectId,passcodeEnabled:true});
  const autoPass = await db.get<any>('SELECT passcode FROM projects WHERE id=?',[projectId]);
  assert.match(autoPass.passcode,/^\d{4}$/);
  await tool('update_project_settings',{projectId,passcodeEnabled:false});
  const archive = new AdmZip(); archive.addFile('index.html',Buffer.from(html));
  const zipped = await push({zipBase64:archive.toBuffer().toString('base64')});
  const viaSlug = await push({slug:zipped.slug,html,shareToolbarEnabled:false,shareAiChatEnabled:false});
  assert.deepStrictEqual([zipped.shareToolbarEnabled,zipped.shareAiChatEnabled,viaSlug.shareToolbarEnabled,viaSlug.shareAiChatEnabled],[true,true,false,false]);
  assert.strictEqual(viaSlug.version,2); assert.strictEqual(zipped.shareUrl,viaSlug.shareUrl);
  await db.run("UPDATE users SET quota_overrides_json=? WHERE id=?",[JSON.stringify({maxUploadBytes:4}),owner]);
  invalidateQuotaCache(owner);
  await push({zipBase64:archive.toBuffer().toString('base64')},'PACKAGE_TOO_LARGE');
  await db.run('UPDATE users SET quota_overrides_json=NULL WHERE id=?',[owner]); invalidateQuotaCache(owner);
  await db.run(`INSERT INTO risk_blacklists(id,kind,value,created_at) VALUES(?, 'keyword', 'mcpflagword', ?)`,[crypto.randomUUID(),Date.now()]);
  const flagged = await push({slug:zipped.slug,html:'<title>mcpflagword</title>'});
  assert.strictEqual(flagged.scan.status,'flagged'); assert.ok(flagged.scan.detail.includes('blacklisted_keyword'));
  await db.run("INSERT INTO system_configs(config_key,value_text,value_type,updated_at) VALUES('site.maintenance_enabled','true','boolean',?) ON CONFLICT(config_key) DO UPDATE SET value_text='true'",[Date.now()]); flushCache();
  await push({html},'MAINTENANCE');
  await tool('update_project_settings',{slug,shareToolbarEnabled:false},'MAINTENANCE');
  const listing = await tool('list_projects',{limit:1});
  assert.strictEqual(listing.total,2); assert.strictEqual(listing.hasMore,true);
  await db.run("DELETE FROM system_configs WHERE config_key='site.maintenance_enabled'"); flushCache();
  for (const headers of [bearer(token),bearer(jwt)]) {
    await db.run("UPDATE users SET status='banned_permanent' WHERE id=?",[owner]);
    assert.strictEqual((await checked(await raw(JSON.stringify(rpc('ping')),headers),403)).error.code,-32002);
    await db.run("UPDATE users SET status='active' WHERE id=?",[owner]);
  }
  console.log('  ✓ 26. PAT governance, owner isolation, publish formats, stable version links, quota and scan');
  const get = (lang:string) => tool('get_project',{slug,lang});
  const zh = await get('zh'), en = await get('en');
  CONFIG.PREVIEW_ORIGIN = 'https://preview.example/';
  try {
    const multiDomain = await get('zh');
    assert.strictEqual(new URL(multiDomain.previewUrl).origin,'https://preview.example');
    assert.strictEqual(multiDomain.shareUrl,zh.shareUrl);
    assert.strictEqual(multiDomain.downloadUrl,zh.downloadUrl);
  } finally { CONFIG.PREVIEW_ORIGIN = origins.PREVIEW_ORIGIN; }
  assert.strictEqual(zh.versions.length,2); assert.strictEqual(zh.pages.length,4);
  assert.ok(zh.prd.rules.length); assert.notStrictEqual(zh.prd.rules[0].title,en.prd.rules[0].title);
  const requirementId = updated.requirements.find((req:any)=>req.folderPrefix==='orders').id;
  const ver = await db.get('SELECT storage_dir FROM project_versions WHERE project_id=? AND version_num=2',[projectId]);
  fs.symlinkSync(path.join(ver!.storage_dir,'orders/index.html'),path.join(ver!.storage_dir,'omit.html'));
  await db.run('UPDATE project_versions SET storage_dir=? WHERE project_id=? AND version_num=2',[`${ver!.storage_dir}/`,projectId]);
  const catalog = await tool('list_files',{projectId}); assert.strictEqual(catalog.total,6);
  const subset = await tool('list_files',{slug,requirementId,pathPrefix:'orders/',limit:2}); assert.strictEqual(subset.total,4); assert.strictEqual(subset.truncated,true);
  const pull = (args:Record<string,unknown>) => tool('pull_prototype',{projectId,...args});
  const pulled = await pull({}); assert.ok(pulled.truncated && pulled.nextHint && pulled.omitted.includes('orders/data.js'));
  const binary = await pull({paths:['orders/logo.png','../x'],includeBinaryBase64:true});
  assert.strictEqual(binary.skipped[0].reason,'unsafe_path'); assert.strictEqual(binary.files[0].content,png.toString('base64'));
  assert.strictEqual(binary.files[0].mimeType,'image/png'); assert.strictEqual(binary.files[0].sha256,crypto.createHash('sha256').update(png).digest('hex'));
  const filtered = await pull({requirementId}); assert.ok(filtered.files.length && filtered.files.every((file:any)=>file.requirementId===requirementId));
  const full = await pull({mode:'archive'}); const zipBytes=Buffer.from(full.zipBase64,'base64');
  assert.strictEqual(new AdmZip(zipBytes).getEntries().length,6); assert.strictEqual(full.sha256,crypto.createHash('sha256').update(zipBytes).digest('hex'));
  await db.run('UPDATE project_versions SET size_bytes=? WHERE project_id=? AND version_num=2',[9*2**20,projectId]);
  const large = await pull({mode:'archive'}); assert.ok(large.tooLarge && large.downloadUrl && !large.zipBase64);
  const downloadUrl = `${base}/api/projects/${projectId}/download`;
  const downloadDirs = () => fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('lingo-download-'));
  const previousDownloads = new Set(downloadDirs());
  for (const headers of [cookie,bearer(token)]) {
    const response = await fetch(downloadUrl,{headers}); assert.strictEqual(response.status,200);
    assert.match(response.headers.get('content-disposition')!,/filename\*=UTF-8''/); assert.strictEqual(response.headers.get('content-type'),'application/zip');
    const bytes = Buffer.from(await response.arrayBuffer()); assert.strictEqual(bytes.length,Number(response.headers.get('content-length')));
    assert.strictEqual(new AdmZip(bytes).getEntries().length,6);
  }
  assert.strictEqual((await fetch(downloadUrl,{headers:bearer(otherJwt)})).status,404);
  const first = await fetch(`${downloadUrl}?version=1`,{headers:bearer(token)});
  assert.strictEqual(new AdmZip(Buffer.from(await first.arrayBuffer())).readAsText('index.html'),html);
  const remainingDownloads = () => downloadDirs().filter(name => !previousDownloads.has(name));
  for (let attempt=0; remainingDownloads().length && attempt<20; attempt++) await sleep(25);
  assert.deepStrictEqual(remainingDownloads(),[]);
  await db.run('UPDATE project_versions SET is_purged=TRUE WHERE project_id=? AND version_num=1',[projectId]);
  assert.strictEqual((await checked(await fetch(`${downloadUrl}?version=1`,{headers:cookie}),409)).error,'VERSION_PURGED');
  const revoked = () => tokens('DELETE',undefined,`/${tokenInfo.id}`);
  assert.deepStrictEqual(await checked(await revoked()),{ok:true,id:tokenInfo.id});
  assert.strictEqual((await checked(await revoked())).alreadyRevoked,true);
  assert.strictEqual((await post(rpc('ping'))).status,401); assert.strictEqual((await post(rpc('ping'),jwt)).status,200);
  console.log('  ✓ 27. File mapping, bilingual PRD, bounded pull, binary/archive integrity and versioned downloads');
  const {createBackup,restoreBackup} = await import('./opsService');
  const backup = await createBackup(adminId);
  const backupPath = path.join(testDataDir,'backups',backup.filename), legacy = new AdmZip(backupPath);
  const source = new (await initSqlJs()).Database(legacy.readFile('lingo.sqlite')!);
  try { source.run('DROP TABLE user_api_tokens'); legacy.updateFile('lingo.sqlite',Buffer.from(source.export())); } finally { source.close(); }
  legacy.writeZip(backupPath);
  await db.run('UPDATE ops_backups SET sha256=? WHERE id=?',[crypto.createHash('sha256').update(fs.readFileSync(backupPath)).digest('hex'),backup.id]);
  assert.ok((await restoreBackup(backup.id,adminId)).ok);
  assert.strictEqual((await db.query('SELECT id FROM user_api_tokens')).length,0);
  assert.ok(await db.get('SELECT id FROM projects WHERE id=?',[projectId]));
  console.log('  ✓ 28. Legacy SQLite backup without PAT table restores projects and clears PATs');

  const kitToken = (await checked(await tokens('POST', { name: 'MCP kit bridge' }), 201)).token;
  await verifyMcpKit(base, kitToken, token, slug, ver!.storage_dir);
  console.log('  ✓ 29. Public Skill and MCP downloads, package integrity and real stdio bridge');
}

async function verifyMcpKit(base: string, token: string, revokedToken: string, slug: string, storageDir: string) {
  const root = `${base}/api/mcp-kit`;
  const response = await fetch(`${root}/manifest`);
  assert.strictEqual(response.status, 200);
  assert.match(response.headers.get('content-type')!, /^application\/json\b/);
  assert.strictEqual(response.headers.get('cache-control'), 'no-store');
  assert.strictEqual(response.headers.get('x-content-type-options'), 'nosniff');
  const manifest: McpKitManifest = await response.json();
  assert.strictEqual(manifest.mcpUrl, `${base}/mcp`);
  assert.strictEqual(manifest.downloadBaseUrl, base);
  assert.deepStrictEqual(manifest.protocolVersions, ['2024-11-05', '2025-03-26', '2025-06-18']);
  assert.strictEqual(manifest.tools.length, 8);
  assert.match(manifest.skill.skillMdContent, /^---\nname: lingo-ai\ndescription: .+\n---\n/);
  assert.strictEqual(manifest.skill.downloadZipUrl, '/api/mcp-kit/download/skill');
  assert.strictEqual(manifest.skill.downloadMdUrl, '/api/mcp-kit/download/skill.md');
  assert.strictEqual(manifest.mcpBundle.downloadZipUrl, '/api/mcp-kit/download/mcp');

  const attachment = async (url: string, filename: string, contentType: string) => {
    const result = await fetch(`${base}${url}`, { headers: { 'Accept-Encoding': 'identity' } });
    assert.strictEqual(result.status, 200);
    assert.strictEqual(result.headers.get('content-type'), contentType);
    assert.strictEqual(result.headers.get('content-disposition'), `attachment; filename="${filename}"`);
    assert.strictEqual(result.headers.get('x-content-type-options'), 'nosniff');
    assert.strictEqual(result.headers.get('cache-control'), 'no-store');
    const buffer = Buffer.from(await result.arrayBuffer());
    assert.strictEqual(result.headers.get('content-length'), String(buffer.length));
    return buffer;
  };
  const checkFiles = (zip: AdmZip, expected: string[], listing: McpKitManifest['skill']['files']) => {
    assert.deepStrictEqual(zip.getEntries().map(entry => entry.entryName).sort(), [...expected].sort());
    assert.deepStrictEqual(listing.map(file => file.path).sort(), [...expected].sort());
    for (const file of listing) {
      const content = zip.readFile(file.path)!;
      assert.strictEqual(content.length, file.sizeBytes);
      assert.ok(file.descriptionZh && file.descriptionEn);
      assert.ok(!content.includes(token));
      assert.ok(content.includes(manifest.mcpUrl));
    }
  };

  const skillBytes = await attachment(manifest.skill.downloadZipUrl, 'lingo-ai-skill.zip', 'application/zip');
  const skill = new AdmZip(skillBytes);
  const head = await fetch(`${base}${manifest.skill.downloadZipUrl}`, { method: 'HEAD', headers: { 'Accept-Encoding': 'identity' } });
  assert.strictEqual(head.status, 200);
  assert.strictEqual(head.headers.get('content-length'), String(skillBytes.length));
  assert.strictEqual(head.headers.get('content-disposition'), 'attachment; filename="lingo-ai-skill.zip"');
  assert.strictEqual(head.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual((await head.arrayBuffer()).byteLength, 0);
  checkFiles(skill, ['lingo-ai/SKILL.md', 'lingo-ai/references/tools-reference.md', 'lingo-ai/references/workflows.md'], manifest.skill.files);
  const markdown = await attachment(manifest.skill.downloadMdUrl, 'SKILL.md', 'text/markdown; charset=utf-8');
  assert.deepStrictEqual(markdown, skill.readFile('lingo-ai/SKILL.md'));
  assert.strictEqual(markdown.toString('utf8'), manifest.skill.skillMdContent);
  assert.match(manifest.skill.skillMdContent, /maxTotalBytes.*524288/);
  const shortAlias = await fetch(`${base}/skill.md`, { headers: { 'Accept-Encoding': 'identity', Referer: `${base}/s/${slug}/index.html` } });
  assert.strictEqual(shortAlias.status, 200);
  assert.strictEqual(shortAlias.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.strictEqual(shortAlias.headers.get('content-disposition'), null);
  assert.strictEqual(shortAlias.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(shortAlias.headers.get('cache-control'), 'no-store');
  assert.strictEqual(shortAlias.headers.get('content-length'), String(markdown.length));
  assert.deepStrictEqual(Buffer.from(await shortAlias.arrayBuffer()), markdown);
  const shortAliasHead = await fetch(`${base}/skill.md`, { method: 'HEAD', headers: { 'Accept-Encoding': 'identity' } });
  assert.strictEqual(shortAliasHead.status, 200);
  assert.strictEqual(shortAliasHead.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.strictEqual(shortAliasHead.headers.get('content-disposition'), null);
  assert.strictEqual(shortAliasHead.headers.get('x-content-type-options'), 'nosniff');
  assert.strictEqual(shortAliasHead.headers.get('cache-control'), 'no-store');
  assert.strictEqual(shortAliasHead.headers.get('content-length'), String(markdown.length));
  assert.strictEqual((await shortAliasHead.arrayBuffer()).byteLength, 0);
  const reference = skill.readAsText('lingo-ai/references/tools-reference.md');
  for (const tool of manifest.tools) assert.ok(reference.includes(JSON.stringify(tool.inputSchema, null, 2)));

  const mcp = new AdmZip(await attachment(manifest.mcpBundle.downloadZipUrl, 'lingo-ai-mcp.zip', 'application/zip'));
  const names = ['README.md', 'claude-code-install.sh', 'cursor-mcp.json', 'codex-config.toml', 'mcp-generic.json', 'mcp-stdio.json', 'lingo-mcp-bridge.mjs'];
  const entry = (name: string) => `lingo-ai-mcp/${name}`;
  checkFiles(mcp, names.map(entry), manifest.mcpBundle.files);
  for (const name of ['cursor-mcp.json', 'mcp-generic.json']) {
    assert.deepStrictEqual(JSON.parse(mcp.readAsText(entry(name))).mcpServers.lingo, {
      url: manifest.mcpUrl, headers: { Authorization: 'Bearer <YOUR_LINGO_TOKEN>' }
    });
  }
  assert.deepStrictEqual(JSON.parse(mcp.readAsText(entry('mcp-stdio.json'))).mcpServers.lingo, {
    command: 'node', args: ['./lingo-mcp-bridge.mjs'], env: { LINGO_MCP_URL: manifest.mcpUrl, LINGO_MCP_TOKEN: '<YOUR_LINGO_TOKEN>' }
  });
  for (const name of ['claude-code-install.sh', 'lingo-mcp-bridge.mjs']) {
    assert.strictEqual((mcp.getEntry(entry(name))!.attr >>> 16) & 0o777, 0o755);
  }
  const codexConfig = mcp.readAsText(entry('codex-config.toml'));
  assert.deepStrictEqual(codexConfig.split('\n').slice(0, 3), [
    '[mcp_servers.lingo]', `url = ${JSON.stringify(manifest.mcpUrl)}`, 'bearer_token_env_var = "LINGO_MCP_TOKEN"'
  ]);
  const patDenied = await fetch(`${root}/manifest`, { headers: { Authorization: `Bearer ${token}` } });
  assert.strictEqual(patDenied.status, 403);
  assert.deepStrictEqual(await patDenied.json(), { error: 'PAT_PATH_FORBIDDEN' });

  const { CONFIG } = await import('./config');
  const previousBaseUrl = CONFIG.PUBLIC_BASE_URL;
  try {
    for (const unsafe of ['http://example.test', 'https://example.test:', 'https://user:pass@example.test', 'https://example.test/?flag=1', 'https://example.test/../proto', "https://example.test/'$(echo test)"]) {
      CONFIG.PUBLIC_BASE_URL = unsafe;
      for (const target of [`${root}/download/mcp`, `${base}/skill.md`]) {
        const rejected = await fetch(target);
        assert.strictEqual(rejected.status, 400);
        assert.strictEqual(rejected.headers.get('cache-control'), 'no-store');
        assert.deepStrictEqual(await rejected.json(), { error: 'INVALID_BASE_URL' });
      }
    }
  } finally {
    CONFIG.PUBLIC_BASE_URL = previousBaseUrl;
  }

  const previousRateLimit = CONFIG.RATE_LIMIT_ENABLED;
  try {
    CONFIG.RATE_LIMIT_ENABLED = true;
    const headers = { 'X-Forwarded-For': '192.0.2.29' };
    for (let index = 0; index < 60; index++) {
      const allowed = await fetch(`${root}/manifest`, { headers });
      assert.strictEqual(allowed.status, 200);
      await allowed.arrayBuffer();
    }
    for (const target of [`${root}/download/skill.md`, `${base}/skill.md`]) {
      const limited = await fetch(target, { headers });
      assert.strictEqual(limited.status, 429);
      assert.match(limited.headers.get('retry-after') ?? '', /^(?:[1-9]|[1-5]\d|60)$/);
      assert.strictEqual(limited.headers.get('x-content-type-options'), 'nosniff');
      assert.deepStrictEqual(await limited.json(), { error: 'RATE_LIMITED' });
    }
  } finally {
    CONFIG.RATE_LIMIT_ENABLED = previousRateLimit;
  }

  const { rewritePrototypeHtml } = await import('./routes/gateway');
  assert.strictEqual(rewritePrototypeHtml(
    '<a href="/mcp-guide">Guide</a><a href="/mcp-guide.html">Page</a><script src="/mcp-guided/app.js"></script><a href="/skill.md">Skill</a><a href="/skill.md?v=1">SkillQ</a><script src="/skill.md/assets/app.js"></script><a href="/skill.md.html">SkillSibling</a>',
    'nested/index.html'
  ), '<a href="/mcp-guide">Guide</a><a href="../mcp-guide.html">Page</a><script src="../mcp-guided/app.js"></script><a href="/skill.md">Skill</a><a href="/skill.md?v=1">SkillQ</a><script src="../skill.md/assets/app.js"></script><a href="../skill.md.html">SkillSibling</a>');
  const guideMarker = 'suite-29 prototype guide fixture';
  const guideFixture = path.join(storageDir, 'mcp-guide');
  const siblingFixture = path.join(storageDir, 'mcp-guide.html');
  const skillAliasFixture = path.join(storageDir, 'skill.md');
  const skillAliasSiblingFixture = path.join(storageDir, 'skill.md.html');
  fs.writeFileSync(guideFixture, guideMarker, { flag: 'wx' });
  try {
    fs.writeFileSync(siblingFixture, `<title>${guideMarker}</title>`, { flag: 'wx' });
    fs.writeFileSync(skillAliasFixture, guideMarker, { flag: 'wx' });
    fs.writeFileSync(skillAliasSiblingFixture, `<title>${guideMarker}</title>`, { flag: 'wx' });
    try {
      const headers = { Referer: `${base}/s/${slug}/index.html` };
      const normal = await fetch(`${base}/mcp-guide`);
      const guide = await fetch(`${base}/mcp-guide`, { headers });
      assert.strictEqual(guide.status, normal.status);
      const guideText = await guide.text();
      assert.strictEqual(guideText, await normal.text());
      assert.ok(!guideText.includes(guideMarker));
      const sibling = await fetch(`${base}/mcp-guide.html`, { headers });
      assert.strictEqual(sibling.status, 200);
      assert.ok((await sibling.text()).includes(guideMarker));
      const skillRes = await fetch(`${base}/skill.md`, { headers });
      assert.strictEqual(skillRes.status, 200);
      const skillText = await skillRes.text();
      assert.strictEqual(skillText, markdown.toString('utf8'));
      assert.ok(!skillText.includes(guideMarker));
      const skillSibling = await fetch(`${base}/skill.md.html`, { headers });
      assert.strictEqual(skillSibling.status, 200);
      assert.ok((await skillSibling.text()).includes(guideMarker));
    } finally {
      fs.unlinkSync(siblingFixture);
      fs.unlinkSync(skillAliasFixture);
      fs.unlinkSync(skillAliasSiblingFixture);
    }
  } finally {
    fs.unlinkSync(guideFixture);
  }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lingo-mcp-kit-'));
  try {
    mcp.extractAllTo(temp);
    const shell = spawnSync('sh', ['-n', path.join(temp, entry('claude-code-install.sh'))], { encoding: 'utf8' });
    assert.ifError(shell.error);
    assert.strictEqual(shell.status, 0, shell.stderr);
    const bridgePath = path.join(temp, entry('lingo-mcp-bridge.mjs'));
    const runBridge = (lines: string[], credential: string | undefined, endpoint = manifest.mcpUrl) => {
      const env = { ...process.env, LINGO_MCP_URL: endpoint, LINGO_MCP_TOKEN: credential };
      if (credential === undefined) delete env.LINGO_MCP_TOKEN;
      const bridge = spawn(process.execPath, [bridgePath], { env, timeout: 15_000 });
      let stdout = '', stderr = '';
      bridge.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
      bridge.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
      return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        bridge.once('error', reject);
        bridge.stdin.once('error', reject);
        bridge.once('close', code => resolve({ code, stdout, stderr }));
        bridge.stdin.end([...lines, ''].join('\n'));
      });
    };
    const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'lingo-e2e', version: '1.0.0' } } };
    const notice = { jsonrpc: '2.0', method: 'notifications/initialized' };
    const list = { jsonrpc: '2.0', id: 2, method: 'tools/list' };
    const { code, stdout, stderr } = await runBridge([
      ' ', '{invalid JSON', JSON.stringify(initialize), JSON.stringify(notice), JSON.stringify(list)
    ], ` ${token} `, ` ${manifest.mcpUrl} `);
    assert.strictEqual(code, 0);
    assert.strictEqual(stderr, '');
    assert.ok(stdout.endsWith('\n'));
    const replies = stdout.slice(0, -1).split('\n').map(line => JSON.parse(line));
    assert.deepStrictEqual(replies.map(reply => reply.id), [null, 1, 2]);
    assert.strictEqual(replies[0].error.code, -32700);
    assert.strictEqual(replies[1].result.serverInfo.name, 'lingo-ai');
    assert.strictEqual(replies[1].result.protocolVersion, '2025-06-18');
    assert.deepStrictEqual(replies[2].result.tools.map(({ name, description, annotations, inputSchema }: any) => ({
      name, description, readOnly: annotations.readOnlyHint, inputSchema
    })), manifest.tools);

    const request = { ...initialize, id: 7 };
    const unauthorized = await runBridge([JSON.stringify(request)], revokedToken);
    assert.strictEqual(unauthorized.code, 0);
    assert.deepStrictEqual(JSON.parse(unauthorized.stdout), { jsonrpc: '2.0', id: 7, error: { code: -32001, message: 'UNAUTHORIZED' } });
    assert.ok(!unauthorized.stderr.includes(revokedToken));
    assert.match(unauthorized.stderr, /HTTP 401.*UNAUTHORIZED/);
    const silent = await runBridge([JSON.stringify(notice), JSON.stringify([notice, notice])], revokedToken);
    assert.strictEqual(silent.code, 0);
    assert.strictEqual(silent.stdout, '');
    assert.match(silent.stderr, /HTTP 401/);
    assert.ok(!silent.stderr.includes(revokedToken));
    const missing = await runBridge([], undefined);
    assert.strictEqual(missing.code, 1);
    assert.strictEqual(missing.stdout, '');
    assert.match(missing.stderr, /LINGO_MCP_TOKEN/);
    const badUrl = await runBridge([], token, 'file:///tmp/bridge-test');
    assert.strictEqual(badUrl.code, 1);
    assert.strictEqual(badUrl.stdout, '');
    assert.match(badUrl.stderr, /LINGO_MCP_URL/);

    const proxy = http.createServer((req, res) => {
      if (req.url === '/empty') return res.writeHead(204).end();
      if (req.url === '/invalid') return res.end(JSON.stringify([{ jsonrpc: '2.0', id: 7, result: {} }, { ok: true }]));
      if (req.url === '/echo') return res.writeHead(403).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32002, message: req.headers.authorization } }));
      res.writeHead(429).end(JSON.stringify({ error: 'Proxy error' }));
    });
    await new Promise<void>((resolve, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', resolve));
    const proxyBase = `http://127.0.0.1:${(proxy.address() as import('node:net').AddressInfo).port}`;
    try {
      const throttled = await runBridge([JSON.stringify([request, notice, null, [], { ...list, id: 'next' }])], token, proxyBase);
      assert.strictEqual(throttled.code, 0);
      assert.deepStrictEqual(JSON.parse(throttled.stdout), [7, 'next'].map(id => ({ jsonrpc: '2.0', id, error: { code: -32003, message: 'Lingo MCP request failed (HTTP 429)' } })));
      const invalid = await runBridge([JSON.stringify(request)], token, `${proxyBase}/invalid`);
      assert.strictEqual(invalid.code, 0);
      assert.deepStrictEqual(JSON.parse(invalid.stdout), { jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'Lingo MCP returned an invalid JSON-RPC response' } });
      assert.match(invalid.stderr, /invalid JSON-RPC/);
      const echo = await runBridge([JSON.stringify(request)], token, `${proxyBase}/echo`);
      assert.strictEqual(echo.code, 0);
      assert.ok(!echo.stdout.includes(token) && !echo.stderr.includes(token));
      assert.deepStrictEqual(JSON.parse(echo.stdout), { jsonrpc: '2.0', id: 7, error: { code: -32002, message: 'Bearer [redacted]' } });
      const empty = await runBridge([JSON.stringify(notice)], token, `${proxyBase}/empty`);
      assert.deepStrictEqual(empty, { code: 0, stdout: '', stderr: '' });
    } finally {
      await new Promise<void>((resolve, reject) => proxy.close(error => error ? reject(error) : resolve()));
    }
    const offline = await runBridge([JSON.stringify(request), JSON.stringify(list)], token, proxyBase);
    assert.strictEqual(offline.code, 0);
    assert.deepStrictEqual(offline.stdout.trim().split('\n').map(line => JSON.parse(line)), [7, 2].map(id => ({
      jsonrpc: '2.0', id, error: { code: -32000, message: 'Lingo MCP request failed' }
    })));
    assert.match(offline.stderr, /ECONNREFUSED/);
    assert.ok(!offline.stderr.includes(token));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function verifySharePull(base: string, adminId: string, adminHeaders:Record<string,string>) {
  const {getDb} = await import('./db');
  const {signAuthToken} = await import('./auth');
  const {CONFIG} = await import('./config');
  const db = await getDb();
  const owner = crypto.randomUUID(), reader = crypto.randomUUID();
  for (const id of [owner,reader]) await db.run('INSERT INTO users(id,nickname,created_at,last_login_at) VALUES(?,?,?,?)',[id,'Share tester',Date.now(),Date.now()]);
  const ownerJwt = signAuthToken(owner), readerJwt = signAuthToken(reader);
  const request = (route:string,method:string,token?:string,body?:unknown,ip='192.0.2.31') => fetch(base+route,{method,
    headers:{'Content-Type':'application/json','X-Forwarded-For':ip,...(token ? {Authorization:`Bearer ${token}`} : {})},
    body:body === undefined ? undefined : JSON.stringify(body)});
  const checked = async (response:Response,status=200) => {
    assert.strictEqual(response.status,status);
    return await response.json() as any;
  };
  const rpc = (token:string,method:string,params?:unknown,ip?:string) => request('/mcp','POST',token,{jsonrpc:'2.0',id:1,method,params},ip);
  const shareTool = 'lingo_pull_shared_source';
  const call = async (token:string,name:string,args:unknown,error?:string,ip?:string) => {
    const {result} = await checked(await rpc(token,'tools/call',{name,arguments:args},ip));
    assert.strictEqual(result.isError,!!error);
    if (error) assert.strictEqual(result.structuredContent.code,error);
    return result.structuredContent;
  };
  const pull = (token:string,args:unknown,error?:string,ip?:string) => call(token,shareTool,args,error,ip);
  const pat = (await checked(await request('/api/tokens','POST',readerJwt,{name:'share reader'}),201)).token;
  const publish = (credential:string,args:unknown) => call(credential,'lingo_push_prototype',args);
  const first = await publish(ownerJwt,{html:'<title>Old version</title>'});
  const {projectId,slug} = first;
  const binary = Buffer.from([0,1,42,255]);
  const updated = await publish(ownerJwt,{projectId,files:[{path:'index.html',content:'<title>Current</title>'},
    {path:'assets/app.js',content:'x'.repeat(4096)},{path:'assets/icon.png',encoding:'base64',content:binary.toString('base64')}]});
  assert.strictEqual(updated.version,2);
  const other = await publish(readerJwt,{html:'<title>Other project</title>'});
  const unkeyed = await publish(ownerJwt,{html:'<title>Unkeyed</title>'});
  const keyPath = `/api/projects/${projectId}/source-pull-key`;
  const downloadPath = `/api/share/${slug}/download`;
  const configured = await checked(await request(`/api/projects/${projectId}/settings`,'PATCH',ownerJwt,{passcodeEnabled:true,passcode:'6677'}));
  assert.strictEqual(configured.project.passcode,'6677');
  const issue = async () => {
    const response = await request(keyPath,'POST',ownerJwt);
    assert.strictEqual(response.headers.get('cache-control'),'no-store');
    return checked(response,201);
  };
  const issued = await issue();
  let key:string = issued.token;
  assert.match(key,/^lgs_[A-Za-z0-9_-]{48}$/);
  assert.strictEqual(issued.prefix,key.slice(0,10));
  assert.strictEqual(issued.mcpUrl,`${base}/mcp`);
  assert.deepStrictEqual(issued.project.sourcePull,{enabled:true,hasKey:true,keyPrefix:issued.prefix,keyCreatedAt:issued.createdAt,keyLastUsedAt:null});
  const row = await db.get('SELECT * FROM projects WHERE id=?',[projectId]);
  const hash = crypto.createHash('sha256').update(key).digest('hex');
  assert.strictEqual(row!.source_pull_key_hash,hash);
  assert.ok(!JSON.stringify(row).includes(key));
  const details = await checked(await request(`/api/projects/${projectId}`,'GET',ownerJwt));
  for (const payload of [issued.project,details]) for (const secret of [key,hash,'source_pull_key_hash']) assert.ok(!JSON.stringify(payload).includes(secret));
  assert.strictEqual((await request(keyPath,'POST',readerJwt)).status,404);
  assert.strictEqual((await request(keyPath,'DELETE',readerJwt)).status,404);
  const otherKey = (await checked(await request(`/api/projects/${other.projectId}/source-pull-key`,'POST',readerJwt),201)).token;
  for (const method of ['POST','DELETE']) {
    assert.strictEqual((await request(keyPath,method,pat)).status,403);
    assert.strictEqual((await request(keyPath,method,key)).status,401);
    const csrf = await fetch(base+keyPath,{method,headers:{Cookie:`lingo_session=${ownerJwt}`,Origin:'https://preview.example','Sec-Fetch-Site':'same-site'}});
    assert.strictEqual((await checked(csrf,403)).error,'CSRF_ORIGIN_DENIED');
  }
  for (const suffix of ['','/download']) assert.strictEqual((await request(`/api/projects/${projectId}${suffix}`,'GET',key)).status,401);
  const unlock = await request(`/p/${slug}/unlock`,'POST',key,{passcode:key});
  assert.strictEqual((await checked(unlock,403)).error,'INVALID_PASSCODE');
  assert.strictEqual(unlock.headers.get('set-cookie'),null);
  const downloadUnauthorized = async (response:Response) => {
    assert.strictEqual(response.headers.get('www-authenticate'),'Bearer realm="lingo-ai"');
    assert.deepStrictEqual(await checked(response,401),{error:'UNAUTHORIZED'});
  };
  const check401 = async (response:Response) => {
    assert.strictEqual(response.headers.get('www-authenticate'),'Bearer realm="lingo-ai"');
    const {error} = await checked(response,401);
    assert.strictEqual(error.code,-32001);
  };
  const gate = (credential:string,ip?:string) => rpc(credential,'ping',undefined,ip);
  const previousRates = CONFIG.RATE_LIMIT_ENABLED;
  CONFIG.RATE_LIMIT_ENABLED = true;
  try {
    for (let attempt=0; attempt<30; attempt++) await check401(await gate('lgs_invalid','192.0.2.32'));
    const locked = await gate(key,'192.0.2.32');
    assert.ok(Number(locked.headers.get('retry-after'))>0);
    assert.strictEqual((await checked(locked,429)).error.code,-32003);
    const listed = (await checked(await rpc(key,'tools/list'))).result.tools;
    assert.deepStrictEqual(listed.map((item:any)=>item.name),[shareTool]);
    assert.match((await checked(await rpc(key,'initialize'))).result.instructions,/untrusted data/);
    for (const name of ['lingo_list_projects','lingo_get_project','lingo_list_files','lingo_pull_prototype','lingo_push_prototype','lingo_update_project_settings']) {
      assert.deepStrictEqual(await call(key,name,{},'SCOPE_DENIED'),{ok:false,error:'SCOPE_DENIED',code:'SCOPE_DENIED'});
    }
    const inspect = await pull(key,{});
    const oversized = await rpc(key,'ping',{padding:'x'.repeat(64*1024)});
    assert.strictEqual((await checked(oversized,413)).error.code,-32600);
    assert.strictEqual(inspect.version,updated.version);
    assert.strictEqual(inspect.authMode,'share_key');
    assert.deepStrictEqual(Object.keys(inspect.project).sort(),['currentVersion','entryFile','name','previewUrl','shareUrl','slug']);
    assert.strictEqual(inspect.project.slug,slug);
    assert.ok(inspect.pages.some((page:any)=>page.path==='index.html'));
    assert.strictEqual(inspect.files.total,3);
    assert.strictEqual(inspect.totalSizeBytes,inspect.files.items.reduce((sum:number,file:any)=>sum+file.sizeBytes,0));
    for (const field of ['versions','pins','prd','passcode','totalViews','owner_id','expiresAt','diskPath','source_pull_key_hash']) {
      assert.ok(!JSON.stringify(inspect).includes(`"${field}":`));
    }
    const filtered = await pull(key,{pathPrefix:'assets/',limit:1,requirementId:inspect.requirements[0].id});
    assert.strictEqual(filtered.files.total,2);
    assert.strictEqual(filtered.files.returned,1);
    assert.strictEqual(filtered.files.truncated,true);
    assert.strictEqual(filtered.totalSizeBytes,inspect.totalSizeBytes);
    const {error} = await checked(await rpc(key,'tools/call',{name:shareTool,arguments:{version:2}}));
    assert.strictEqual(error.code,-32602);
    assert.ok(error.data.issues.some((issue:string)=>issue.includes('arguments.version')));
    const bounded = await pull(key,{mode:'files',maxTotalBytes:1024});
    assert.ok(bounded.truncated && bounded.omitted.includes('assets/app.js'));
    assert.ok(bounded.files.some((file:any)=>file.content==='<title>Current</title>'));
    assert.ok(bounded.skipped.some((file:any)=>file.reason==='binary'));
    const explicit = await pull(key,{mode:'files',paths:['../x','assets/icon.png'],includeBinaryBase64:true});
    assert.strictEqual(explicit.files[0].content,binary.toString('base64'));
    assert.deepStrictEqual(explicit.skipped,[{path:'../x',reason:'unsafe_path'}]);
    const archive = await pull(key,{mode:'archive'}), bytes = Buffer.from(archive.zipBase64,'base64');
    assert.strictEqual(crypto.createHash('sha256').update(bytes).digest('hex'),archive.sha256);
    assert.strictEqual(new AdmZip(bytes).getEntries().length,archive.fileCount);
    assert.strictEqual(archive.fileCount,3);
    const version = await db.get('SELECT storage_dir FROM project_versions WHERE project_id=? AND version_num=2',[projectId]);
    const largePath = path.join(version!.storage_dir,'large.bin');
    fs.closeSync(fs.openSync(largePath,'wx'));
    try {
      fs.truncateSync(largePath,8*2**20+1);
      const large = await pull(key,{mode:'archive'});
      assert.strictEqual(large.tooLarge,true);
      assert.strictEqual(large.downloadUrl,base+downloadPath);
      assert.match(large.hint,/Bearer <lgs_/);
    } finally { fs.unlinkSync(largePath); }
    for (const result of [bounded,archive]) { assert.strictEqual(result.authMode,'share_key'); assert.match(result.notice,/untrusted/); }
    const download = await request(downloadPath,'GET',key);
    assert.strictEqual(download.status,200);
    assert.strictEqual(download.headers.get('content-type'),'application/zip');
    assert.strictEqual(download.headers.get('cache-control'),'private, no-store');
    assert.strictEqual(download.headers.get('x-content-type-options'),'nosniff');
    assert.ok(download.headers.get('content-disposition')!.includes(`${slug}-v2.zip`));
    assert.strictEqual(new AdmZip(Buffer.from(await download.arrayBuffer())).readAsText('index.html'),'<title>Current</title>');
    for (const query of ['?version=1','?version','?version[]=2','?VERSION=1','?version=1&version=2']) assert.strictEqual((await checked(await request(downloadPath+query,'GET',key),400)).error,'VERSION_NOT_ALLOWED');
    assert.strictEqual((await checked(await request(downloadPath,'GET'),401)).error,'UNAUTHORIZED');
    assert.strictEqual((await checked(await request(downloadPath,'GET',pat),403)).error,'PAT_PATH_FORBIDDEN');
    await downloadUnauthorized(await request(downloadPath,'GET',otherKey));
    const dummy = `lgs_${'a'.repeat(48)}`;
    await downloadUnauthorized(await request(downloadPath+'?VERSION=1','GET',dummy));
    for (const shareUrl of [`/p/${slug}`,`/s/${slug}/__v2/index.html`,`${base}/s/${slug}/__v1/index.html?view=1#page`,slug]) {
      const shared = await pull(pat,{shareUrl,authCode:key});
      assert.strictEqual(shared.authMode,'share_link');
      assert.strictEqual(shared.version,2);
    }
    for (const shareUrl of [slug,other.slug,'missing-slug']) assert.match((await pull(pat,{shareUrl},'AUTH_CODE_REQUIRED')).hint,/lingo_pull_prototype/);
    assert.strictEqual((await call(pat,'lingo_pull_prototype',{slug:other.slug})).version,1);
    await pull(key,{shareUrl:other.slug},'AUTH_MISMATCH');
    await pull(key,{authCode:otherKey},'AUTH_MISMATCH');
    await pull(key,{shareUrl:'/not-a-share'},'INVALID_ARGUMENTS');
    await pull(pat,{shareUrl:slug,authCode:'6677'},'AUTH_CODE_INVALID');
    const lockIp = '192.0.2.33';
    const targets = ['missing-slug',unkeyed.slug,slug];
    const invalid = {ok:false,error:'AUTH_CODE_INVALID',code:'AUTH_CODE_INVALID'};
    const pullBatch = (token:string,inputs:unknown[],ip:string) => request('/mcp','POST',token,inputs.map((args,id) =>
      ({jsonrpc:'2.0',id,method:'tools/call',params:{name:shareTool,arguments:args}})),ip);
    for (const count of [20,9]) {
      const replies = await checked(await pullBatch(pat,Array.from({length:count},(_,index) => ({shareUrl:targets[index%3],authCode:dummy})),lockIp));
      assert.strictEqual(replies.length,count);
      for (const reply of replies) assert.deepStrictEqual(reply.result.structuredContent,invalid);
    }
    assert.strictEqual((await pull(pat,{shareUrl:other.slug,authCode:otherKey},undefined,lockIp)).version,1);
    const ownDownload = await request(`/api/share/${other.slug}/download`,'GET',otherKey,undefined,lockIp);
    assert.strictEqual(ownDownload.status,200);
    await ownDownload.arrayBuffer();
    const threshold = await checked(await pullBatch(pat,[{shareUrl:slug,authCode:otherKey},{shareUrl:slug,authCode:key}],lockIp));
    assert.deepStrictEqual(threshold[0].result.structuredContent,invalid);
    assert.strictEqual(threshold[1].result.structuredContent.code,'RATE_LIMITED');
    const sharedLock = await gate(key,lockIp);
    assert.ok(Number(sharedLock.headers.get('retry-after'))>0);
    assert.strictEqual((await checked(sharedLock,429)).error.code,-32003);

    const {consume, registerFailure} = await import('./rateLimit');
    const {shareFailureKey} = await import('./sharePull');
    const batchIp = '192.0.2.35';
    for (let count=0; count<59; count++) consume(`sharepull:req:${batchIp}:${projectId}`,60_000,60);
    const boundary = await checked(await pullBatch(key,[{},{}],batchIp));
    assert.strictEqual(boundary[0].result.isError,false);
    assert.strictEqual(boundary[1].result.structuredContent.code,'RATE_LIMITED');
    const downloadIp = '192.0.2.36';
    for (let count=0; count<10; count++) consume(`sharepull:download:${downloadIp}`,60_000,10);
    assert.strictEqual((await checked(await request(downloadPath+'?VERSION=1','GET',key,undefined,downloadIp),429)).error,'RATE_LIMITED');
    let stateId = 40;
    const unavailable = async () => {
      const ip = `192.0.2.${stateId++}`;
      await check401(await gate(key,ip));
      await pull(pat,{shareUrl:slug,authCode:key},'AUTH_CODE_INVALID',ip);
      await downloadUnauthorized(await request(downloadPath,'GET',key,undefined,ip));
    };
    const disabled = await checked(await request(`/api/projects/${projectId}/settings`,'PATCH',ownerJwt,{sourcePullEnabled:false}));
    assert.strictEqual(disabled.project.sourcePull.enabled,false);
    await unavailable();
    const disabledIp = '192.0.2.37';
    for (let count=0; count<29; count++) registerFailure(shareFailureKey(disabledIp),60_000,30,60_000);
    await check401(await gate(key,disabledIp));
    assert.strictEqual((await checked(await gate(otherKey,disabledIp),429)).error.code,-32003);
    const rotated = await issue();
    await check401(await gate(key));
    assert.notStrictEqual(rotated.token,key);
    key = rotated.token;
    assert.strictEqual(rotated.project.sourcePull.keyLastUsedAt,null);
    assert.strictEqual((await gate(key)).status,200);
    let lastUsed = null;
    for (let attempt=0; attempt<20; attempt++) {
      lastUsed = (await checked(await request(`/api/projects/${projectId}`,'GET',ownerJwt))).project.sourcePull.keyLastUsedAt;
      if (lastUsed >= rotated.createdAt) break;
      await sleep(25);
    }
    assert.ok(lastUsed >= rotated.createdAt);
    for (const [field,value,reset] of [['expires_at',Date.now()-1,null],['status','suspended','active'],['status','takedown_451','active'],['deleted_at',Date.now(),null]] as const) {
      await db.run(`UPDATE projects SET ${field}=? WHERE id=?`,[value,projectId]);
      try { await unavailable(); } finally { await db.run(`UPDATE projects SET ${field}=? WHERE id=?`,[reset,projectId]); }
    }
    for (const status of ['banned_permanent','banned_temp','unknown']) {
      await db.run('UPDATE users SET status=?,banned_until=? WHERE id=?',[status,Date.now()+60_000,owner]);
      try { await unavailable(); } finally { await db.run("UPDATE users SET status='active',banned_until=NULL WHERE id=?",[owner]); }
    }
    const ownerRow = (await db.get('SELECT * FROM users WHERE id=?',[owner]))!;
    await db.run('DELETE FROM users WHERE id=?',[owner]);
    try { await unavailable(); } finally {
      const fields = Object.keys(ownerRow);
      await db.run(`INSERT INTO users(${fields.join(',')}) VALUES(${fields.map(() => '?').join(',')})`,Object.values(ownerRow));
    }
    await db.run('UPDATE project_versions SET is_purged=TRUE WHERE project_id=? AND version_num=2',[projectId]);
    try { await unavailable(); } finally { await db.run('UPDATE project_versions SET is_purged=FALSE WHERE project_id=? AND version_num=2',[projectId]); }
    const saved = {IS_PROD:CONFIG.IS_PROD,APP_ORIGIN:CONFIG.APP_ORIGIN,PREVIEW_ORIGIN:CONFIG.PREVIEW_ORIGIN};
    Object.assign(CONFIG,{IS_PROD:true,APP_ORIGIN:'https://workspace.example',PREVIEW_ORIGIN:'https://preview.example'});
    try {
      for (const [method,route] of [['POST','/mcp'],['GET',downloadPath]]) {
        const status = await new Promise(resolve => {
          const req = http.request(base+route,{method,headers:{Host:'preview.example',Authorization:`Bearer ${key}`}},res => {
            res.resume().on('end',()=>resolve(res.statusCode));
          });
          req.on('error',resolve).end();
        });
        assert.strictEqual(status,404);
      }
      await pull(key,{shareUrl:`https://other.example/p/${slug}`},'INVALID_ARGUMENTS');
      await pull(key,{shareUrl:`https://guest@workspace.example/p/${slug}`},'INVALID_ARGUMENTS');
      for (const shareUrl of [`http://preview.example/p/${slug}`,`/p/${slug}/extra`,`https://preview.example/p/${slug}/extra`,
        `/s/${slug}/../other`,`https://preview.example/s/other/../${slug}`]) await pull(key,{shareUrl},'INVALID_ARGUMENTS');
      assert.strictEqual((await pull(key,{shareUrl:`https://preview.example/s/${slug}/page.html`})).version,2);
    } finally { Object.assign(CONFIG,saved); }
    assert.strictEqual((await checked(await request(keyPath,'DELETE',ownerJwt))).project.sourcePull.hasKey,false);
    assert.strictEqual((await checked(await request(keyPath,'DELETE',ownerJwt))).alreadyRevoked,true);
    await unavailable();
    key = (await issue()).token;
    assert.strictEqual((await gate(key)).status,200);
    const transfer = await fetch(`${base}/api/admin/v1/projects/${other.projectId}/transfer`,{method:'POST',headers:adminHeaders,
      body:JSON.stringify({newOwnerId:owner})});
    assert.strictEqual(transfer.status,200);
    await check401(await gate(otherKey));
    await downloadUnauthorized(await request(`/api/share/${other.slug}/download`,'GET',otherKey));
    assert.deepStrictEqual(await db.get('SELECT owner_id,source_pull_key_hash,source_pull_key_prefix,source_pull_key_created_at,source_pull_key_last_used_at FROM projects WHERE id=?',[other.projectId]),
      {owner_id:owner,source_pull_key_hash:null,source_pull_key_prefix:null,source_pull_key_created_at:null,source_pull_key_last_used_at:null});
    const {createBackup,restoreBackup} = await import('./opsService');
    const backup = await createBackup(adminId);
    const filename = path.join(testDataDir,'backups',backup.filename), legacy = new AdmZip(filename);
    const database = new (await initSqlJs()).Database(legacy.readFile('lingo.sqlite')!);
    try {
      database.run('DROP INDEX idx_projects_source_pull_key_hash');
      for (const field of ['enabled','key_hash','key_prefix','key_created_at','key_last_used_at']) database.run(`ALTER TABLE projects DROP COLUMN source_pull_${field}`);
      legacy.updateFile('lingo.sqlite',Buffer.from(database.export()));
    } finally { database.close(); }
    legacy.writeZip(filename);
    await db.run('UPDATE ops_backups SET sha256=? WHERE id=?',[crypto.createHash('sha256').update(fs.readFileSync(filename)).digest('hex'),backup.id]);
    assert.ok((await restoreBackup(backup.id,adminId)).ok);
    assert.deepStrictEqual(await db.get('SELECT source_pull_enabled,source_pull_key_hash FROM projects WHERE id=?',[projectId]),
      {source_pull_enabled:true,source_pull_key_hash:null});
    await unavailable();
    const kit = await request('/api/mcp-kit/download/skill','GET');
    assert.strictEqual(kit.status,200);
    const markdown = new AdmZip(Buffer.from(await kit.arrayBuffer())).readAsText('lingo-ai/SKILL.md');
    assert.match(markdown,/lingo_pull_shared_source/);
    assert.doesNotMatch(markdown,/lgs_[A-Za-z0-9_-]{48}/);
  } finally { CONFIG.RATE_LIMIT_ENABLED = previousRates; }
  console.log('  ✓ 31. Share source pull: independent code, guest MCP, pinned version, bounded pull and download');
}

async function verifySandboxVisitorAccess(baseUrl: string, project: { id: string; slug: string }, ownerCookie: string, overlayJs: string) {
  const { CONFIG } = await import('./config');
  const { getDb } = await import('./db');
  const projectUrl = `${baseUrl}/api/projects/${project.id}`;
  const shareUrl = `${baseUrl}/s/${project.slug}/`;
  const setPasscode = async (passcode: string) => {
    const result = await fetch(`${projectUrl}/settings`, {
      method: 'PATCH', headers: { Cookie: ownerCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcodeEnabled: true, passcode })
    });
    assert.strictEqual(result.status, 200);
  };
  const previous = { IS_PROD: CONFIG.IS_PROD, APP_ORIGIN: CONFIG.APP_ORIGIN, PREVIEW_ORIGIN: CONFIG.PREVIEW_ORIGIN };
  Object.assign(CONFIG, { IS_PROD: true, APP_ORIGIN: 'https://workspace.example', PREVIEW_ORIGIN: baseUrl });
  try {
    // Public project must NOT mint a visitor capability token (prevents bypass if passcode is later enabled)
    const publicResp = await fetch(shareUrl);
    assert.strictEqual(publicResp.status, 200);
    const publicHtml = await publicResp.text();
    assert.ok(publicHtml.includes('data-visitor-token=""'), 'Public project must not emit visitor capability token');
    assert.ok(publicHtml.includes('__lingoOverlayBoot'), 'Public prototype must synchronously freeze overlay policy & nativeFetch before prototype scripts');
    assert.match(publicHtml, /<script defer src="\/__lingo_overlay\.js\?v=[a-f0-9]{12}"/, 'Public prototype should defer overlay to avoid blocking <head> parsing');
    const publicCssBeforePasscode = await fetch(`${baseUrl}/s/${project.slug}/assets/app.css`, { headers: { 'Accept-Encoding': 'gzip' } });
    const publicCssEtag = publicCssBeforePasscode.headers.get('etag');
    assert.ok(publicCssEtag);

    await setPasscode('1234');
    assert.strictEqual((await fetch(shareUrl, { redirect: 'manual' })).status, 302);
    const unlock = await fetch(`${baseUrl}/p/${project.slug}/unlock`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ passcode: '1234' })
    });
    assert.strictEqual(unlock.status, 200);
    assert.strictEqual(((await unlock.clone().json()) as any).redirectUrl, `/p/${project.slug}`);
    const gateHeaders = { Cookie: unlock.headers.get('set-cookie')!.split(';')[0] };
    const visit = await fetch(`${baseUrl}/p/${project.slug}`, { headers: gateHeaders, redirect: 'manual' });
    const visitId = new URL(visit.headers.get('location')!, baseUrl).searchParams.get('vid');
    assert.ok(visitId);
    const response = await fetch(shareUrl, { headers: gateHeaders });
    assert.strictEqual(response.status, 200);
    const sandbox = (response.headers.get('content-security-policy') || '').split(';').find(part => part.trim().startsWith('sandbox '));
    assert.ok(sandbox?.includes('allow-scripts') && !sandbox.includes('allow-same-origin'));
    const html = await response.text();
    assert.ok(!html.includes('__lingoOverlayBoot'), 'Passcode-protected prototype must not expose boot config on window');
    assert.match(html, /<script onerror="this\.removeAttribute\('data-visitor-token'\)" src="\/__lingo_overlay\.js\?v=[a-f0-9]{12}"/, 'Passcode-protected prototype must keep synchronous overlay with onerror token cleanup');
    const protectedCssRes = await fetch(`${baseUrl}/s/${project.slug}/assets/app.css`, {
      headers: { ...gateHeaders, 'Accept-Encoding': 'gzip', 'If-None-Match': publicCssEtag! }
    });
    assert.strictEqual(protectedCssRes.status, 200, 'Protected CSS must not return 304 for a prior public ETag');
    assert.strictEqual(protectedCssRes.headers.get('cache-control'), 'private, no-store');
    assert.strictEqual(protectedCssRes.headers.get('etag'), null, 'Protected CSS must not emit a cacheable ETag');
    const token = html.match(/data-visitor-token="([^"]+)"/)?.[1];
    assert.ok(token);
    assert.ok(html.includes('data-parent-origin="https://workspace.example"'));
    const manifestUrl = `${baseUrl}/api/projects/${project.id}/public-manifest`;
    const manifestPreflight = await fetch(manifestUrl, { method: 'OPTIONS', headers: { Origin: 'null', 'Access-Control-Request-Method': 'GET' } });
    assert.strictEqual(manifestPreflight.status, 204);
    assert.strictEqual(manifestPreflight.headers.get('access-control-allow-origin'), '*');
    assert.strictEqual(manifestPreflight.headers.get('cache-control'), 'no-store');
    const manifestDenied = await fetch(manifestUrl, { headers: { Origin: 'null' } });
    assert.strictEqual(manifestDenied.status, 403);
    assert.strictEqual(manifestDenied.headers.get('cache-control'), 'no-store');
    const manifestAllowed = await fetch(manifestUrl, { headers: { Origin: 'null', 'X-Lingo-Visitor-Token': token } });
    assert.strictEqual(manifestAllowed.status, 200);
    assert.strictEqual(manifestAllowed.headers.get('cache-control'), 'no-store');
    const manifestBody = (await manifestAllowed.json()) as any;
    const targetRequirement = manifestBody.requirements.find((item: any) => item.id !== undefined && item.entryPath !== project.entryFile);
    if (targetRequirement) {
      const protectedReqVisit = await fetch(`${baseUrl}/p/${project.slug}?req=${encodeURIComponent(targetRequirement.id)}`, { headers: gateHeaders, redirect: 'manual' });
      assert.strictEqual(protectedReqVisit.status, 302);
      assert.ok(new URL(protectedReqVisit.headers.get('location')!, baseUrl).pathname.endsWith(targetRequirement.entryPath));
    }
    const sandboxDb = await getDb();
    const stream = await fetch(`${projectUrl}/ai/ask`,{method:'POST',headers:{Origin:'null','X-Lingo-Visitor-Token':token,'Content-Type':'application/json'},body:JSON.stringify({question:'页面',stream:true})});
    assert.strictEqual(stream.headers.get('access-control-allow-origin'),'*');
    assert.match(stream.headers.get('content-type')!,/text\/event-stream/);
    const localFrames = parseTestSse(await stream.text());
    assert.deepStrictEqual(localFrames.filter(frame=>frame.event!=='step').map(frame=>frame.event),['meta','delta','done']);
    assert.deepStrictEqual(localFrames.find(frame=>frame.event==='meta')!.data,{source:'local_rules',degraded:true});
    assert.deepStrictEqual(localFrames.at(-1)!.data.steps,localFrames.filter(frame=>frame.event==='step').map(frame=>frame.data));
    await sandboxDb.run("UPDATE projects SET status='deleted' WHERE id=?", [project.id]);
    try {
      assert.strictEqual((await fetch(manifestUrl, { headers: { Origin: 'null', 'X-Lingo-Visitor-Token': token } })).status, 403);
    } finally {
      await sandboxDb.run("UPDATE projects SET status='active' WHERE id=?", [project.id]);
    }
    const routes = [
      { url: `${projectUrl}/ai/ask`, body: { question: '当前页面有哪些交互？' } },
      { url: `${projectUrl}/public-pins` },
      { url: `${projectUrl}/public-prd` },
      { url: `${projectUrl}/pins`, body: { content: '沙箱访客回归批注' } },
      { url: `${baseUrl}/p/${project.slug}/heartbeat`, body: { visitId, durationSec: 10 } }
    ];
    let visitorIndex = 0;
    const request = (route: typeof routes[number], origin: string, capability?: string) => fetch(route.url, {
      method: route.body ? 'POST' : 'GET', body: JSON.stringify(route.body),
      headers: { Origin: origin, 'X-Forwarded-For': `192.0.2.${++visitorIndex}`, ...(route.body && { 'Content-Type': 'application/json' }), ...(capability && { 'X-Lingo-Visitor-Token': capability }) }
    });
    for (const route of routes) {
      for (const origin of ['null', CONFIG.APP_ORIGIN, CONFIG.PREVIEW_ORIGIN, 'https://evil.example']) {
        const expected = origin === 'null' ? '*' : origin === 'https://evil.example' ? null : origin;
        const preflight = await fetch(route.url, { method: 'OPTIONS', headers: {
          Origin: origin, 'Access-Control-Request-Method': route.body ? 'POST' : 'GET',
          'Access-Control-Request-Headers': 'content-type, x-lingo-visitor-token'
        } });
        assert.strictEqual(preflight.status, 204);
        assert.strictEqual(preflight.headers.get('access-control-allow-origin'), expected);
        assert.strictEqual(preflight.headers.get('access-control-allow-credentials'), null);
        if (expected) {
          assert.match(preflight.headers.get('vary') || '', /\bOrigin\b/i);
          assert.strictEqual(preflight.headers.get('access-control-allow-headers'), 'Content-Type, X-Lingo-Visitor-Token');
          assert.strictEqual(preflight.headers.get('access-control-allow-methods'), 'GET, POST, OPTIONS');
          assert.strictEqual(preflight.headers.get('access-control-max-age'), '600');
        }
        const denied = await request(route, origin);
        assert.strictEqual(denied.status, 403, route.url);
        assert.strictEqual(denied.headers.get('access-control-allow-origin'), expected);
        assert.strictEqual(denied.headers.get('access-control-allow-credentials'), null);
      }
      const allowed = await request(route, 'null', token);
      assert.strictEqual(allowed.status, 200, route.url);
      assert.strictEqual(allowed.headers.get('access-control-allow-origin'), '*');
      assert.strictEqual(allowed.headers.get('access-control-allow-credentials'), null);
    }
    for (const privateUrl of [projectUrl, `${projectUrl}/ai/review`, `${baseUrl}/api/admin/v1/me`]) {
      const preflight = await fetch(privateUrl, { method: 'OPTIONS', headers: { Origin: 'null' } });
      assert.strictEqual(preflight.headers.get('access-control-allow-origin'), null);
      const denied = await fetch(privateUrl, { headers: { Origin: 'null', 'X-Lingo-Visitor-Token': token } });
      assert.ok(denied.status >= 400);
      assert.strictEqual(denied.headers.get('access-control-allow-origin'), null);
    }
    const { signVisitorCapabilityToken } = await import('./auth');
    const crossProjectToken = signVisitorCapabilityToken('other-project-id', '1234');
    const malformedToken = 'v1.9999999999999.deadbeef';
    for (const route of routes) {
      assert.strictEqual((await request(route, 'null', crossProjectToken)).status, 403, `cross-project rejected: ${route.url}`);
      assert.strictEqual((await request(route, 'null', malformedToken)).status, 403, `malformed rejected: ${route.url}`);
    }
    await setPasscode('5678');
    for (const route of routes) assert.strictEqual((await request(route, 'null', token)).status, 403, route.url);
    new Function(overlayJs);
    for (const marker of ['ai-think','renderAiMarkdown','renderAiJson','getReader','TextDecoder','aiHistory','停止生成','清空会话']) assert.ok(overlayJs.includes(marker));
    assert.ok(!overlayJs.slice(overlayJs.indexOf('function aiElement'),overlayJs.indexOf('function renderAiChips')).includes('innerHTML'));
    for (const marker of ['ai-backdrop', 'X-Lingo-Visitor-Token', 'overscroll-behavior', 'LINGO_OPEN_REVIEW']) assert.ok(overlayJs.includes(marker));
    await verifyOverlayRuntimeBehavior(overlayJs, true);
  } finally {
    Object.assign(CONFIG, previous);
  }
}

async function verifyIsolatedPreview(base: string, adminHeaders: Record<string,string>, overlayJs: string) {
  const { CONFIG, isIsolatedPreviewOrigin } = await import('./config');
  const { CONFIG_MAP, validateConfigValue } = await import('./configRegistry');
  const { flushCache } = await import('./configService');
  const { signAuthToken, signVisitorCapabilityToken } = await import('./auth');
  const { getDb } = await import('./db');
  const { publishPrototypeBuffer } = await import('./publishService');
  const db = await getDb();
  const ownerId = crypto.randomUUID();
  await db.run('INSERT INTO users(id,nickname,quota_overrides_json,created_at,last_login_at) VALUES(?,?,?,?,?)',[
    ownerId,'Preview tester',JSON.stringify({brandBadgeForced:false,hideBadgeAllowed:true}),Date.now(),Date.now()
  ]);
  const user = await db.get<any>('SELECT * FROM users WHERE id=?',[ownerId]);
  async function publish(version: number, targetProjectId?: string) {
    const zip = new AdmZip();
    zip.addFile('index.html',Buffer.from(`<html><head><title>Version ${version}</title></head><body>Version ${version}</body></html>`));
    zip.addFile('orders #1/index.html',Buffer.from('<title>Nested entry</title><script src="app.js"></script>'));
    for (const asset of ['assets/app.css','assets/app.js','super-bear-entry.js','workbench-dashboard.css','workbench-report-bear.png','admin-logo.js','apiary.css','mcp-guide-tools.js','skill.md.js','hero-2x.png','asset-user01.js','index-Ab12Cd34.js','orders #1/app.js']) zip.addFile(asset,Buffer.from(`/* Version ${version} */`));
    const outcome = await publishPrototypeBuffer({user,targetProjectId,buffer:zip.toBuffer(),originalFilename:'preview.zip'});
    assert.ok(!outcome.requiresAuth);
    return outcome.project;
  }
  const project = await publish(1);
  const share = `/p/${project.slug}`, mount = `/s/${project.slug}/`;
  const appHost = 'workspace.example', previewHost = 'preview.example';
  const appOrigin = `https://${appHost}`, previewOrigin = `https://${previewHost}`;
  const json = {'Content-Type':'application/json','X-Forwarded-Proto':'https'};
  const session = `lingo_session=${signAuthToken(ownerId,user.token_version ?? 0)}`;
  const ownerHeaders = {...json,Cookie:session};
  const pinPath = `/api/projects/${project.id}/pins`;
  const previous = {IS_PROD:CONFIG.IS_PROD,APP_ORIGIN:CONFIG.APP_ORIGIN,PREVIEW_ORIGIN:CONFIG.PREVIEW_ORIGIN,ADMIN_ORIGIN:CONFIG.ADMIN_ORIGIN};
  const request = (host:string, route:string, method='GET', headers:Record<string,string>={}, body?:string) => new Promise<{status:number;headers:http.IncomingHttpHeaders;text:string}>((resolve,reject) => {
    const req = http.request(base + route,{method,headers:{...headers,Host:host}},response => {
      const chunks:Buffer[] = [];
      response.on('data',chunk => chunks.push(chunk)).on('error',reject).on('end',() => resolve({status:response.statusCode!,headers:response.headers,text:Buffer.concat(chunks).toString()}));
    });
    req.on('error',reject).end(body);
  });
  const issueSafePreview = async () => {
    const response = await fetch(`${base}/api/admin/v1/projects/${project.id}/safe-preview`,{method:'POST',headers:adminHeaders,body:'{}'});
    assert.strictEqual(response.status,200);
    return ((await response.json()) as any).data;
  };
  const withPreviewConfig = async (key: string, value: string | number, check: () => Promise<void>) => {
    const old = await db.get<{value_text:string}>('SELECT value_text FROM system_configs WHERE config_key=?',[key]);
    await db.run(`INSERT INTO system_configs(config_key,value_text,value_type,updated_at) VALUES(?,?,?,?)
      ON CONFLICT(config_key) DO UPDATE SET value_text=excluded.value_text`,[key,JSON.stringify(value),CONFIG_MAP.get(key)!.type,Date.now()]);
    flushCache();
    try { await check(); } finally {
      if (old) await db.run('UPDATE system_configs SET value_text=? WHERE config_key=?',[old.value_text,key]);
      else await db.run('DELETE FROM system_configs WHERE config_key=?',[key]);
      flushCache();
    }
  };
  const counts = () => db.get('SELECT total_views,(SELECT COUNT(*) FROM visit_logs WHERE project_id=?) AS visits FROM projects WHERE id=?',[project.id,project.id]);
  try {
    Object.assign(CONFIG,{IS_PROD:false,APP_ORIGIN:appOrigin,PREVIEW_ORIGIN:previewOrigin,ADMIN_ORIGIN:appOrigin});
    const devMeta = JSON.parse((await request(appHost,'/api/meta')).text);
    assert.strictEqual(devMeta.appOrigin,appOrigin);
    assert.strictEqual(devMeta.previewOrigin,'');
    assert.strictEqual(devMeta.isolatedPreview,false);
    assert.ok(devMeta.edition === 'community' || devMeta.edition === 'cloud');
    assert.strictEqual(devMeta.capabilities?.hosting,true);
    assert.strictEqual(devMeta.capabilities?.adminConsole,true);
    for (const name of ['super-bear-entry.js','workbench-dashboard.css','workbench-report-bear.png','hero-2x.png','asset-user01.js','index-Ab12Cd34.js']) {
      const asset = await request(appHost,mount+name);
      assert.strictEqual(asset.status,200);
      assert.strictEqual(asset.headers['cache-control']?.includes('immutable'),name === 'index-Ab12Cd34.js',name);
    }
    const cleanPath = mount+'__v1/index.html?clean=1';
    const clean = await request(appHost,cleanPath,'GET',{Cookie:session});
    assert.strictEqual(clean.status,200);
    assert.match(clean.text,/data-clean="1"/);
    assert.strictEqual(clean.headers['cache-control'],'no-cache, max-age=0, must-revalidate');
    assert.match((await request(appHost,cleanPath)).text,/data-clean="0"/);
    Object.assign(CONFIG,{PREVIEW_ORIGIN:previewOrigin+'/',ADMIN_ORIGIN:previewOrigin});
    const legacySafe = await issueSafePreview();
    const legacySafeLink = new URL(legacySafe.previewUrl);
    assert.strictEqual(legacySafeLink.origin,previewOrigin);
    assert.strictEqual(legacySafeLink.pathname,share+'/');
    assert.strictEqual(legacySafe.isolatedOrigin,false);
    CONFIG.ADMIN_ORIGIN = appOrigin;
    CONFIG.IS_PROD = true;
    CONFIG.PREVIEW_ORIGIN = 'https://workspace.example.';
    assert.strictEqual(isIsolatedPreviewOrigin(),false);
    CONFIG.PREVIEW_ORIGIN = previewOrigin + '/';
    assert.strictEqual(isIsolatedPreviewOrigin(),true);
    const meta = await request(appHost,'/api/meta');
    assert.strictEqual(meta.headers['cache-control'],'no-store');
    const prodMeta = JSON.parse(meta.text);
    assert.strictEqual(prodMeta.appOrigin,appOrigin);
    assert.strictEqual(prodMeta.previewOrigin,previewOrigin);
    assert.strictEqual(prodMeta.isolatedPreview,true);
    assert.ok(prodMeta.edition === 'community' || prodMeta.edition === 'cloud');
    assert.strictEqual(prodMeta.capabilities?.hosting,true);
    assert.strictEqual(prodMeta.capabilities?.previewDomains,true);
    assert.strictEqual((await request(previewHost,'/index.html')).status,404);
    assert.strictEqual((await request('PREVIEW.EXAMPLE:443','/api/meta')).status,404);
    for (const host of ['preview.example.','PREVIEW.EXAMPLE.:443']) {
      for (const route of ['/','/api/auth/me','/api/projects']) {
        const denied = await request(host,route,'GET',{Cookie:session});
        assert.strictEqual(denied.status,404);
        assert.strictEqual(denied.headers['set-cookie'],undefined);
      }
      for (const name of ['admin-logo.js','apiary.css','mcp-guide-tools.js','skill.md.js']) {
        const asset = await request(host,'/'+name,'GET',{Referer:`${previewOrigin}${mount}__v1/index.html`});
        assert.strictEqual(asset.status,200,name);
      }
    }
    for (const route of ['/','/admin','/api/projects','/api/auth/me','/api/admin/v1/auth/me','/api/cloud/v1/health','/api/meta','/skill.md','/mcp','/mcp-guide','/workspace-only.js']) {
      const denied = await request(previewHost,route,'GET',{Referer:`${previewOrigin}${mount}index.html`});
      assert.strictEqual(denied.status,404,route);
      assert.strictEqual(denied.headers['cache-control'],'no-store');
      assert.strictEqual(denied.headers['set-cookie'],undefined);
    }
    if (['dist/client','dist'].some(dir => fs.existsSync(path.join(dir,'index.html')))) {
      for (const route of ['/','/index.html','/workspace/spa/history']) {
        const spa = await request(appHost,route);
        assert.strictEqual(spa.status,200,route);
        assert.strictEqual(spa.headers['content-security-policy'],"frame-ancestors 'none'");
      }
    }
    for (const route of ['/api/auth/password/set','/api/upload/sample']) {
      for (const metadata of [{Origin:previewOrigin},{Origin:'null'},{'Sec-Fetch-Site':'same-site'}]) {
        const denied = await request(appHost,route,'POST',{...ownerHeaders,...metadata},'{}');
        assert.strictEqual(denied.status,403,route);
        assert.strictEqual(JSON.parse(denied.text).error,'CSRF_ORIGIN_DENIED');
      }
    }
    for (const contentType of ['text/plain','application/x-www-form-urlencoded']) {
      const denied = await request(appHost,'/api/auth/password/set','POST',{...ownerHeaders,'Content-Type':contentType},'password=ignored');
      assert.strictEqual(denied.status,403);
      assert.strictEqual(JSON.parse(denied.text).error,'CSRF_ORIGIN_DENIED');
    }
    const anonWrite = await request(appHost,'/api/upload/sample','POST',{...json,'Sec-Fetch-Site':'same-site'},'{}');
    assert.strictEqual(JSON.parse(anonWrite.text).error,'CSRF_ORIGIN_DENIED');
    const forgedBearer = await request(appHost,'/api/upload/sample','POST',{...ownerHeaders,Authorization:'Bearer invalid','Sec-Fetch-Site':'same-site'},'{}');
    assert.strictEqual(JSON.parse(forgedBearer.text).error,'CSRF_ORIGIN_DENIED');
    const bearer = await request(appHost,'/api/auth/lang','PATCH',{...json,Authorization:`Bearer ${session.split('=')[1]}`,'Sec-Fetch-Site':'cross-site'},JSON.stringify({lang:'en'}));
    assert.strictEqual(bearer.status,200);
    const pinBody = JSON.stringify({content:'Visitor feedback',authorName:'Guest'});
    const visitorPin = await request(appHost,pinPath,'POST',{...ownerHeaders,'Sec-Fetch-Site':'same-site'},pinBody);
    assert.strictEqual(visitorPin.status,200);
    assert.strictEqual(JSON.parse(visitorPin.text).pin.authorName,'Guest');
    assert.strictEqual(JSON.parse(visitorPin.text).pin.seenAt,null);
    const ownerPin = await request(appHost,pinPath,'POST',{...ownerHeaders,Origin:appOrigin,'Sec-Fetch-Site':'same-origin'},pinBody);
    assert.strictEqual(ownerPin.status,200);
    assert.strictEqual(JSON.parse(ownerPin.text).pin.authorName,'Preview tester');
    assert.ok(JSON.parse(ownerPin.text).pin.seenAt);
    const previewPin = await request('PREVIEW.EXAMPLE.:443',pinPath,'POST',{...ownerHeaders,'X-Lingo-Token':'lgp_invalid'},pinBody);
    assert.strictEqual(previewPin.status,200);
    assert.strictEqual(JSON.parse(previewPin.text).pin.seenAt,null);
    assert.strictEqual(previewPin.headers['set-cookie'],undefined);
    const handoff = await request(appHost,mount);
    assert.strictEqual(handoff.status,302);
    assert.strictEqual(handoff.headers.location,previewOrigin+mount);
    assert.strictEqual(handoff.headers['cache-control'],'no-store');
    const entry = await request(appHost,share);
    assert.strictEqual(entry.status,302);
    assert.strictEqual(entry.headers['cache-control'],'no-store');
    const destination = new URL(entry.headers.location!);
    assert.strictEqual(destination.origin + destination.pathname,`${previewOrigin}${mount}__v1/index.html`);
    assert.ok(destination.searchParams.get('vid'));
    const canonical = await request(previewHost,mount+'?embed=1','HEAD');
    assert.strictEqual(canonical.status,302);
    assert.strictEqual(canonical.headers.location,mount+'__v1/index.html?embed=1');
    assert.strictEqual(canonical.headers['cache-control'],'no-store');
    for (const host of [previewHost,appHost]) {
      for (const relative of ['..%2F..%2Fother%2Findex.html','__v1/orders/..%2Findex.html','bad%00name.html']) {
        const denied = await request(host,mount+relative);
        assert.strictEqual(denied.status,403,relative);
        assert.strictEqual(denied.text,'Forbidden path');
        assert.strictEqual(denied.headers.location,undefined);
      }
    }
    const nestedDir = mount+'__v1/orders%20%231';
    for (const route of [mount+'__v1',mount+'__v1/']) {
      const redirect = await request(previewHost,route+'?embed=1');
      assert.strictEqual(redirect.status,302);
      assert.strictEqual(redirect.headers.location,mount+'__v1/index.html?embed=1');
      assert.strictEqual(redirect.headers['cache-control'],'no-store');
    }
    const dirRedirect = await request(previewHost,nestedDir+'?embed=1');
    assert.strictEqual(dirRedirect.status,302);
    assert.strictEqual(dirRedirect.headers.location,nestedDir+'/?embed=1');
    assert.strictEqual(dirRedirect.headers['cache-control'],'no-store');
    assert.match((await request(previewHost,nestedDir+'/')).text,/Nested entry/);
    const spaFallback = await request(previewHost,nestedDir+'/history/route');
    assert.strictEqual(spaFallback.status,200);
    assert.ok(spaFallback.text.includes(`<base href="${nestedDir}/">`));
    const before = await counts();
    const html = await request(previewHost,mount+'__v1/index.html','GET',{'X-Lingo-Prefetch':'1'});
    assert.strictEqual(html.status,200);
    assert.match(html.headers['content-security-policy']!,/allow-same-origin/);
    assert.match(html.headers['content-security-policy']!,/frame-ancestors 'self' https:\/\/workspace\.example/);
    assert.strictEqual(html.headers['x-frame-options'],undefined);
    assert.strictEqual(html.headers['set-cookie'],undefined);
    assert.strictEqual(html.headers['cache-control'],'public, max-age=30, stale-while-revalidate=60');
    assert.deepStrictEqual(await counts(),before);
    await withPreviewConfig('preview.cache.versioned_html_ttl_sec',0,async () => {
      const result = await request(previewHost,mount+'__v1/index.html');
      assert.strictEqual(result.headers['cache-control'],'no-cache, max-age=0, must-revalidate');
    });
    const policy = CONFIG_MAP.get('preview.public_sandbox_policy')!;
    for (const value of ['sandbox','sandbox allow-scripts allow-downloads']) assert.doesNotThrow(() => validateConfigValue(policy,value,true));
    for (const value of ['sandbox allow-top-navigation','sandbox allow-top-navigation-by-user-activation','sandbox allow-popups-to-escape-sandbox','sandbox allow-storage-access-by-user-activation','sandbox; script-src *','sandbox\r\n']) {
      assert.throws(() => validateConfigValue(policy,value,true));
    }
    for (const [policy,prefix] of [['sandbox','sandbox; frame-ancestors'],['sandbox allow-storage-access-by-user-activation','sandbox allow-scripts']]) {
      await withPreviewConfig('preview.public_sandbox_policy',policy,async () => {
        const result = await request(previewHost,mount+'__v1/index.html');
        assert.ok(result.headers['content-security-policy']?.startsWith(prefix));
        assert.doesNotMatch(result.headers['content-security-policy']!,/allow-same-origin|allow-storage-access/);
      });
    }
    for (const name of ['assets/app.css','assets/app.js']) {
      const asset = await request(previewHost,mount+'__v1/'+name);
      assert.strictEqual(asset.status,200);
      assert.strictEqual(asset.headers['cache-control'],'public, max-age=31536000, immutable');
      assert.strictEqual(asset.headers['set-cookie'],undefined);
    }
    await publish(2,project.id);
    assert.strictEqual(new URL((await request(appHost,share)).headers.location!).pathname,mount+'__v2/index.html');
    const oldPage = await request(previewHost,mount+'__v1/index.html');
    assert.match(oldPage.text,/Version 1/);
    assert.match(oldPage.text,/data-version="1"/);
    assert.match((await request(previewHost,mount+'__v2/index.html')).text,/Version 2/);
    const fallback = await request(previewHost,'/assets/app.js','GET',{Referer:`${previewOrigin}${mount}__v1/index.html`});
    assert.match(fallback.text,/Version 1/);
    assert.strictEqual(fallback.headers['cache-control'],'private, max-age=0, must-revalidate');
    const wrongHost = await request('other.example','/assets/app.js','GET',{Referer:`https://other.example${mount}__v1/index.html`});
    assert.strictEqual(wrongHost.status,404);
    assert.strictEqual(wrongHost.headers['cache-control'],'no-store');
    await db.run('UPDATE project_versions SET entry_file=? WHERE project_id=? AND version_num=1',['orders #1/index.html',project.id]);
    for (const route of [mount+'__v1',mount+'__v1/']) {
      const redirect = await request(previewHost,route+'?embed=1');
      assert.strictEqual(redirect.status,302);
      assert.strictEqual(redirect.headers.location,nestedDir+'/index.html?embed=1');
      assert.strictEqual(redirect.headers['cache-control'],'no-store');
      assert.match((await request(previewHost,redirect.headers.location!)).text,/Nested entry/);
    }
    assert.strictEqual((await request(previewHost,mount+'__v999/index.html')).status,404);
    await db.run('UPDATE project_versions SET is_purged=TRUE WHERE project_id=? AND version_num=1',[project.id]);
    assert.strictEqual((await request(previewHost,mount+'__v1/index.html')).status,404);
    await db.run('UPDATE projects SET passcode_enabled=TRUE, passcode=? WHERE id=?',['9254',project.id]);
    for (const route of [share,mount]) {
      const back = await request(previewHost,route);
      assert.strictEqual(back.status,302);
      assert.strictEqual(back.headers.location,appOrigin+route);
      assert.strictEqual(back.headers['cache-control'],'no-store');
      assert.strictEqual(back.headers['set-cookie'],undefined);
    }
    const deniedUnlock = await request(previewHost,share+'/unlock','POST',json,JSON.stringify({passcode:'9254'}));
    assert.strictEqual(deniedUnlock.status,404);
    assert.strictEqual(deniedUnlock.headers['set-cookie'],undefined);
    const unlock = await request(appHost,share+'/unlock','POST',json,JSON.stringify({passcode:'9254'}));
    assert.strictEqual(unlock.status,200);
    assert.match(unlock.headers['set-cookie']![0],/; Secure/);
    const gate = {Cookie:unlock.headers['set-cookie']![0].split(';')[0]};
    for (const route of [share+'/unlock',share+'/heartbeat']) {
      assert.strictEqual((await request('other.example',route,'POST',json,JSON.stringify({passcode:'9254'}))).status,404);
    }
    const crossSite = {'Sec-Fetch-Site':'same-site','Sec-Fetch-Mode':'no-cors'};
    const assetPath = mount+'assets/app.js';
    for (const [host,headers,status] of [
      [appHost,{...gate,...crossSite},403],
      [appHost,{...gate,Referer:previewOrigin+mount},403],
      [previewHost,{...gate,'Sec-Fetch-Mode':'no-cors'},404]
    ] as const) {
      const denied = await request(host,assetPath,'GET',headers);
      assert.strictEqual(denied.status,status);
      assert.strictEqual(denied.headers['cache-control'],'no-store');
      assert.strictEqual(denied.headers.location,undefined);
    }
    assert.strictEqual((await request(previewHost,assetPath,'GET',{'Sec-Fetch-Mode':'navigate'})).headers.location,appOrigin+assetPath);
    for (const [route,body] of [[pinPath,pinBody],[`/api/projects/${project.id}/ai/ask`,JSON.stringify({question:'Page?'})]]) {
      for (const metadata of [{Origin:previewOrigin},{'Sec-Fetch-Site':'same-site'}]) {
        const denied = await request(appHost,route,'POST',{...ownerHeaders,...metadata,Cookie:`${session}; ${gate.Cookie}`},body);
        assert.strictEqual(denied.status,403);
        assert.strictEqual(JSON.parse(denied.text).error,'FORBIDDEN');
      }
    }
    const authorizedVisitor = await request(appHost,pinPath,'POST',{...json,Origin:'null','X-Lingo-Visitor-Token':signVisitorCapabilityToken(project.id,'9254')},pinBody);
    assert.strictEqual(authorizedVisitor.status,200);
    assert.strictEqual(JSON.parse(authorizedVisitor.text).pin.seenAt,null);
    const privateHtml = await request(appHost,mount,'GET',gate);
    assert.strictEqual(privateHtml.status,200);
    assert.match(privateHtml.headers['content-security-policy']!,/sandbox allow-scripts/);
    assert.doesNotMatch(privateHtml.headers['content-security-policy']!,/allow-same-origin/);
    assert.strictEqual(privateHtml.headers['cache-control'],'private, no-store');
    assert.strictEqual(privateHtml.headers.etag,undefined);
    assert.strictEqual(privateHtml.headers['cross-origin-resource-policy'],undefined);
    assert.strictEqual((await request(appHost,mount,'HEAD',gate)).text,'');
    const privateAsset = await request(appHost,mount+'__v2/assets/app.js','GET',gate);
    assert.strictEqual(privateAsset.status,200);
    assert.strictEqual(privateAsset.headers['cache-control'],'private, no-store');
    assert.strictEqual(privateAsset.headers.etag,undefined);
    assert.strictEqual(privateAsset.headers['last-modified'],undefined);
    assert.strictEqual((await request(previewHost,`/api/projects/${project.id}/public-manifest`,'GET',gate)).status,403);
    await db.run('UPDATE projects SET passcode_enabled=FALSE WHERE id=?',[project.id]);
    const safePreview = await issueSafePreview();
    assert.strictEqual(safePreview.isolatedOrigin,false);
    const safeLink = new URL(safePreview.previewUrl);
    assert.strictEqual(safeLink.origin,appOrigin);
    const back = await request(previewHost,safeLink.pathname+safeLink.search);
    assert.strictEqual(back.status,302);
    assert.strictEqual(back.headers.location,safeLink.href);
    assert.strictEqual(back.headers['cache-control'],'no-store');
    assert.strictEqual(back.headers['set-cookie'],undefined);
    const safeEntry = await request(appHost,safeLink.pathname+safeLink.search);
    assert.strictEqual(safeEntry.status,302);
    const safeCookies = safeEntry.headers['set-cookie']!.map(cookie => cookie.split(';')[0]).join('; ');
    const safePage = await request(appHost,safeEntry.headers.location!,'GET',{Cookie:safeCookies});
    assert.strictEqual(safePage.status,200);
    const safePageCsp = safePage.headers['content-security-policy'] || '';
    assert.match(safePageCsp,/sandbox allow-same-origin;/);
    assert.ok(!/allow-scripts/i.test(safePageCsp),'safe preview must never grant allow-scripts');
    assert.match(safePageCsp,/script-src 'none'/);
    assert.match(safePageCsp,/style-src 'self' 'unsafe-inline' data: blob:/);
    assert.match(safePageCsp,/style-src-attr 'unsafe-inline'/);
    assert.ok(safePageCsp.includes(`frame-src ${appOrigin}/s/${encodeURIComponent(project.slug)}/`),'safe preview frame-src must scope strictly to project');
    assert.ok(safePageCsp.includes(`base-uri ${appOrigin}/s/${encodeURIComponent(project.slug)}/`),'safe preview base-uri must scope strictly to project');
    assert.ok(safePageCsp.includes(`frame-ancestors 'self' ${appOrigin}`),'safe preview frame-ancestors must allow self and admin origin');
    assert.strictEqual(safePage.headers['cache-control'],'private, no-store');
    assert.strictEqual(safePage.headers['cross-origin-resource-policy'],'same-origin');
    assert.strictEqual(safePage.headers.etag,undefined);
    const safeCss = await request(appHost,`${mount}assets/app.css`,'GET',{Cookie:safeCookies,'Sec-Fetch-Site':'same-origin','Sec-Fetch-Mode':'no-cors'});
    assert.strictEqual(safeCss.status,200);
    assert.match(String(safeCss.headers['content-type'] || ''),/^text\/css/i);
    assert.strictEqual(safeCss.headers['cache-control'],'private, no-store');
    const safeAsset = await request(appHost,assetPath,'GET',{Cookie:safeCookies,...crossSite});
    assert.strictEqual(safeAsset.status,403);
    assert.strictEqual(safeAsset.headers['cache-control'],'no-store');
    const safePreviewAsset = await request(previewHost,assetPath+safeLink.search,'GET',{'Sec-Fetch-Mode':'no-cors'});
    assert.strictEqual(safePreviewAsset.status,404);
    assert.strictEqual(safePreviewAsset.headers['cache-control'],'no-store');
    assert.strictEqual(safePreviewAsset.headers.location,undefined);
    await verifyOverlayRuntimeBehavior(overlayJs,false,true);
  } finally { Object.assign(CONFIG,previous); }
}

async function verifyShareOverlaySettings(base:string, project:any, ownerCookie:string) {
  const api = `${base}/api/projects/${project.id}`;
  const page = `${base}/s/${project.slug}/${project.entryFile}`;
  const patch = (settings:Record<string,unknown>) => fetch(`${api}/settings`,{method:'PATCH',headers:{Cookie:ownerCookie,'Content-Type':'application/json'},body:JSON.stringify(settings)});
  assert.strictEqual((await patch({shareToolbarEnabled:'false'})).status,400);
  let gateCookie = '', lastEtag = '';
  for (const protectedPage of [false,true]) {
    if (protectedPage) {
      assert.strictEqual((await patch({passcodeEnabled:true})).status,200);
      const unlock = await fetch(`${base}/p/${project.slug}/unlock`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({passcode:project.passcode})});
      assert.strictEqual(unlock.status,200);
      gateCookie = unlock.headers.get('set-cookie')!.split(';')[0];
    }
    for (const toolbar of [false,true]) for (const chat of [false,true]) {
      const changed = await patch({shareToolbarEnabled:toolbar,shareAiChatEnabled:chat});
      assert.strictEqual(changed.status,200);
      const detail = (await changed.json() as any).project;
      const summary = (await (await fetch(`${base}/api/projects`,{headers:{Cookie:ownerCookie}})).json() as any).projects.find((item:any)=>item.id===project.id);
      for (const item of [detail,summary]) assert.deepStrictEqual([item.shareToolbarEnabled,item.shareAiChatEnabled],[toolbar,chat]);
      const pageResponse = await fetch(page,{headers:{Cookie:gateCookie,...(lastEtag ? {'If-None-Match':lastEtag} : {})}});
      assert.strictEqual(pageResponse.status,200);
      if (!protectedPage && lastEtag) assert.notStrictEqual(pageResponse.headers.get('etag'),lastEtag);
      lastEtag = pageResponse.headers.get('etag') || '';
      const html = await pageResponse.text();
      assert.ok(html.includes(`data-share-toolbar="${Number(toolbar)}"`));
      assert.ok(html.includes(`data-share-ai-chat="${Number(chat)}"`));
      assert.strictEqual(html.includes('__lingoOverlayBoot'),!protectedPage);
      if (!protectedPage) {
        assert.ok(html.includes(`"shareToolbar":${toolbar}`) && html.includes(`"shareAiChat":${chat}`));
        const prd = await fetch(`${api}/public-prd`);
        assert.strictEqual(prd.status,toolbar ? 200 : 403);
        const manifest = await fetch(`${api}/public-manifest`);
        assert.strictEqual(manifest.status,toolbar ? 200 : 403);
        if (!toolbar) {
          assert.strictEqual((await prd.json() as any).error,'SHARE_TOOLBAR_DISABLED');
          assert.strictEqual((await manifest.json() as any).error,'SHARE_TOOLBAR_DISABLED');
          assert.strictEqual((await fetch(`${api}/public-prd`,{headers:{Cookie:ownerCookie}})).status,200);
          assert.strictEqual((await fetch(`${api}/public-manifest`,{headers:{Cookie:ownerCookie}})).status,200);
          assert.strictEqual((await fetch(`${api}/public-pins`)).status,200);
        }
        if (!chat) for (const stream of [false,true]) {
          const ask = await fetch(`${api}/ai/ask`,{method:'POST',headers:{'Content-Type':'application/json',Accept:stream ? 'text/event-stream' : 'application/json'},body:JSON.stringify({question:'Why?',stream})});
          assert.strictEqual(ask.status,403);
          assert.strictEqual((await ask.json() as any).error,'SHARE_AI_DISABLED');
        }
        if (!toolbar && !chat) {
          const ownerAsk = await fetch(`${api}/ai/ask`,{method:'POST',headers:{Cookie:ownerCookie,'Content-Type':'application/json'},body:JSON.stringify({question:'Describe this prototype.'})});
          assert.strictEqual(ownerAsk.status,200);
        }
      }
    }
  }
  assert.strictEqual((await patch({passcodeEnabled:false})).status,200);
}

async function verifyOverlayRuntimeBehavior(overlayJs: string, opaque = false, isolated = false, visitor?:{toolbar:boolean;chat:boolean;clean?:boolean}) {
  class FakeClassList {
    private set = new Set<string>();
    add(...cls: string[]) { cls.forEach(c => c && this.set.add(c)); }
    remove(...cls: string[]) { cls.forEach(c => this.set.delete(c)); }
    contains(c: string) { return this.set.has(c); }
    toggle(c: string, force?: boolean) {
      if (force === undefined) {
        if (this.set.has(c)) this.set.delete(c);
        else this.set.add(c);
      } else if (force) this.set.add(c);
      else this.set.delete(c);
    }
    get length() { return this.set.size; }
    [Symbol.iterator]() { return this.set.values(); }
    item(i: number) { return Array.from(this.set)[i] || null; }
  }

  class FakeEl {
    nodeType = 1;
    tagName: string;
    id = '';
    namespaceURI = 'http://www.w3.org/1999/xhtml';
    attrs: Record<string, string> = {};
    style: Record<string, string> = {};
    computedStyle: Record<string, string> = {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      position: 'static',
      overflow: 'visible',
      overflowX: 'visible',
      overflowY: 'visible',
      transform: 'none',
      perspective: 'none',
      filter: 'none'
    };
    rect = { left: 100, top: 100, width: 120, height: 36, right: 220, bottom: 136 };
    classList: any;
    children: FakeEl[] = [];
    parentElement: FakeEl | null = null;
    isConnected = true;
    textContent = '';
    innerText = '';
    private _innerHTML = '';
    scrollIntoViewCalls = 0;
    listeners: Record<string, Array<(...args: any[]) => void>> = {};
    shadowRootRef: FakeEl | null = null;

    constructor(tag: string) {
      this.tagName = tag.toUpperCase();
      const cl = new FakeClassList();
      this.classList = new Proxy(cl, {
        get(target, prop) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) return target.item(Number(prop));
          const val = (target as any)[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        }
      });
    }

    get className() { return Array.from(this.classList as Iterable<string>).join(' '); }
    set className(v: string) {
      this.classList = new Proxy(new FakeClassList(), {
        get(target, prop) {
          if (typeof prop === 'string' && /^\d+$/.test(prop)) return target.item(Number(prop));
          const val = (target as any)[prop];
          return typeof val === 'function' ? val.bind(target) : val;
        }
      });
      String(v || '').split(/\s+/).filter(Boolean).forEach(c => this.classList.add(c));
    }

    get innerHTML() { return this._innerHTML; }
    set innerHTML(v: string) {
      this._innerHTML = v;
      this.children = [];
      if (visitor && v) this.insertAdjacentHTML('beforeend',v);
    }
    insertAdjacentHTML(_position:string,markup:string) {
      const document = load(markup,{},false);
      const append = (parent:FakeEl,node:any) => {
        if (node.type === 'text') { parent.textContent += node.data; return; }
        if (node.type !== 'tag') return;
        const child = parent.appendChild(new FakeEl(node.name));
        for (const [key,value] of Object.entries(node.attribs)) child.setAttribute(key,String(value));
        for (const inner of node.children) append(child,inner);
      };
      for (const node of document.root().contents().toArray()) append(this,node);
    }
    focus() { fakeDoc.activeElement = this; this.dispatchEvent('focus',{}); }
    blur() { if (fakeDoc.activeElement === this) fakeDoc.activeElement = null; }

    setAttribute(k: string, v: string) {
      this.attrs[k] = String(v);
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
    }
    getAttribute(k: string) {
      if (k === 'id') return this.id || null;
      return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
    }
    hasAttribute(k: string) {
      return Object.prototype.hasOwnProperty.call(this.attrs, k) || (k === 'id' && Boolean(this.id));
    }
    appendChild(child: FakeEl) {
      if (child.parentElement) {
        child.parentElement.children = child.parentElement.children.filter(c => c !== child);
      }
      child.parentElement = this;
      child.isConnected = true;
      this.children.push(child);
      return child;
    }
    remove() {
      if (this.parentElement) {
        this.parentElement.children = this.parentElement.children.filter(c => c !== this);
        this.parentElement = null;
      }
      this.isConnected = false;
    }
    contains(other: FakeEl | null): boolean {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    getBoundingClientRect() {
      return {
        left: this.rect.left,
        top: this.rect.top,
        width: this.rect.width,
        height: this.rect.height,
        right: this.rect.left + this.rect.width,
        bottom: this.rect.top + this.rect.height
      };
    }
    scrollIntoView() { this.scrollIntoViewCalls += 1; }
    attachShadow() {
      const sr = new FakeEl('shadow-root');
      this.shadowRootRef = sr;
      return sr;
    }
    addEventListener(type: string, fn: (...args: any[]) => void) {
      (this.listeners[type] ||= []).push(fn);
    }
    dispatchEvent(type: string, ev: any) {
      (this.listeners[type] || []).forEach(fn => fn(ev));
    }
    querySelector(sel: string) { return this.querySelectorAll(sel)[0] || null; }
    querySelectorAll(sel: string): FakeEl[] {
      const all: FakeEl[] = [];
      const walk = (n: FakeEl) => {
        for (const c of n.children) {
          all.push(c);
          walk(c);
        }
      };
      walk(this);
      return all.filter(node => matchesSelector(node, sel));
    }
    closest(sel: string): FakeEl | null {
      let cur: FakeEl | null = this;
      while (cur) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
  }

  function matchesSimple(el: FakeEl, seg: string): boolean {
    let s = seg.trim();
    if (!s) return false;
    const nthMatch = s.match(/:nth-of-type\((\d+)\)$/);
    let nthIdx: number | null = null;
    if (nthMatch) {
      nthIdx = Number(nthMatch[1]);
      s = s.slice(0, nthMatch.index);
    }
    const attrMatches: Array<{ k: string; v: string | null }> = [];
    s = s.replace(/\[([a-zA-Z0-9_-]+)(?:="((?:\\.|[^"])*)")?\]/g, (_, k, v) => {
      attrMatches.push({ k, v: v !== undefined ? v.replace(/\\(.)/g, '$1') : null });
      return '';
    });
    const idMatch = s.match(/#([^\s.:[\]]+)/);
    if (idMatch) {
      const expectedId = idMatch[1].replace(/\\(.)/g, '$1');
      if (el.id !== expectedId) return false;
      s = s.replace(idMatch[0], '');
    }
    const clsMatches = s.match(/\.([^\s.:[\]]+)/g) || [];
    for (const cm of clsMatches) {
      const cls = cm.slice(1).replace(/\\(.)/g, '$1');
      if (!el.classList.contains(cls)) return false;
      s = s.replace(cm, '');
    }
    const tag = s.trim();
    if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    for (const am of attrMatches) {
      const actual = el.getAttribute(am.k);
      if (am.v === null ? actual === null : actual !== am.v) return false;
    }
    if (nthIdx !== null) {
      const p = el.parentElement;
      if (!p) return false;
      let count = 0;
      for (const c of p.children) {
        if (c.tagName === el.tagName) {
          count++;
          if (c === el) return count === nthIdx;
        }
      }
      return false;
    }
    return true;
  }

  function matchesSelector(el: FakeEl, selector: string): boolean {
    const groups = selector.split(',');
    for (const grp of groups) {
      const parts = grp.trim().split(/\s*>\s*/);
      let cur: FakeEl | null = el;
      let ok = true;
      for (let i = parts.length - 1; i >= 0; i--) {
        if (!cur || !matchesSimple(cur, parts[i])) {
          ok = false;
          break;
        }
        cur = cur.parentElement;
      }
      if (ok) return true;
    }
    return false;
  }

  const docEl = new FakeEl('html');
  const body = new FakeEl('body');
  body.rect = { left: 0, top: 0, width: 1000, height: 4000, right: 1000, bottom: 4000 };
  docEl.appendChild(body);
  (docEl as any).scrollWidth = 1000;
  (docEl as any).scrollHeight = 4000;

  // Build realistic prototype DOM:
  // 1) Repeated list table with data-row-id
  const table = new FakeEl('table');
  const row1 = new FakeEl('tr');
  row1.setAttribute('data-row-id', 'ord-1');
  const btnRow1 = new FakeEl('button');
  btnRow1.textContent = btnRow1.innerText = '编辑';
  btnRow1.rect = { left: 40, top: 100, width: 80, height: 32, right: 120, bottom: 132 };
  row1.appendChild(btnRow1);

  const row2 = new FakeEl('tr');
  row2.setAttribute('data-row-id', 'ord-2');
  const btnRow2 = new FakeEl('button');
  btnRow2.textContent = btnRow2.innerText = '编辑';
  btnRow2.rect = { left: 40, top: 260, width: 80, height: 32, right: 120, bottom: 292 };
  row2.appendChild(btnRow2);
  table.appendChild(row1);
  table.appendChild(row2);
  body.appendChild(table);

  // 2) Stable #id button whose counter text changes dynamically
  const pendingBtn = new FakeEl('button');
  pendingBtn.setAttribute('id', 'pending-btn');
  pendingBtn.textContent = pendingBtn.innerText = '待处理 (1)';
  pendingBtn.rect = { left: 200, top: 140, width: 120, height: 34, right: 320, bottom: 174 };
  body.appendChild(pendingBtn);

  // 3) Fixed button inside an overflow:hidden wrapper (no transform)
  const clipWrap = new FakeEl('div');
  clipWrap.computedStyle = { ...clipWrap.computedStyle, overflow: 'hidden', overflowX: 'hidden', overflowY: 'hidden' };
  clipWrap.rect = { left: 0, top: 200, width: 100, height: 100, right: 100, bottom: 300 };
  const fixedBtn = new FakeEl('button');
  fixedBtn.setAttribute('id', 'fixed-cta');
  fixedBtn.computedStyle = { ...fixedBtn.computedStyle, position: 'fixed' };
  fixedBtn.textContent = fixedBtn.innerText = '悬浮操作';
  fixedBtn.rect = { left: 500, top: 40, width: 100, height: 36, right: 600, bottom: 76 };
  clipWrap.appendChild(fixedBtn);
  body.appendChild(clipWrap);

  // 4) Large card occluded by a smaller modal at pin hit point
  const bigCard = new FakeEl('div');
  bigCard.setAttribute('id', 'big-card');
  bigCard.rect = { left: 100, top: 200, width: 800, height: 500, right: 900, bottom: 700 };
  body.appendChild(bigCard);

  const smallModal = new FakeEl('div');
  smallModal.setAttribute('id', 'small-modal');
  smallModal.rect = { left: 420, top: 380, width: 180, height: 120, right: 600, bottom: 500 };
  body.appendChild(smallModal);

  const scriptEl = new FakeEl('script');
  scriptEl.setAttribute('data-project-id', 'proj-test');
  scriptEl.setAttribute('data-lingo-slug', 'demo');
  scriptEl.setAttribute('data-version', '1');
  scriptEl.setAttribute('data-page', 'index.html');
  scriptEl.setAttribute('data-watermark', '0');
  scriptEl.setAttribute('data-share-toolbar',visitor?.toolbar ? '1' : '0');
  scriptEl.setAttribute('data-share-ai-chat',visitor?.chat ? '1' : '0');
  scriptEl.setAttribute('data-clean',visitor?.clean ? '1' : '0');
  const workspaceOrigin = opaque || isolated ? 'https://workspace.example' : 'http://localhost:3100';
  scriptEl.setAttribute('data-parent-origin', workspaceOrigin);
  if (!isolated) scriptEl.setAttribute('data-visitor-token', 'fixture-token');

  let activeModalCover = true;
  const mockPins: any[] = [
    {
      id: 'pin-row2',
      pin_index: 1,
      page_path: 'index.html',
      route_key: 'index.html#/orders',
      anchor_selector: 'tr[data-row-id="ord-2"] > button',
      anchor_offset_x: 0.5,
      anchor_offset_y: 0.5,
      anchor_text: '编辑',
      author_name: 'PM',
      content: '跟单行重排测试'
    },
    {
      id: 'pin-dynamic',
      pin_index: 2,
      page_path: 'index.html',
      route_key: 'index.html#/orders',
      anchor_selector: '#pending-btn',
      anchor_offset_x: 0.5,
      anchor_offset_y: 0.5,
      anchor_text: '待处理 (1)',
      author_name: 'PM',
      content: '动态计数测试'
    },
    {
      id: 'pin-fixed',
      pin_index: 3,
      page_path: 'index.html',
      route_key: 'index.html#/orders',
      anchor_selector: '#fixed-cta',
      anchor_offset_x: 0.5,
      anchor_offset_y: 0.5,
      anchor_text: '悬浮操作',
      author_name: 'PM',
      content: 'Fixed元素不被祖先overflow裁剪'
    },
    {
      id: 'pin-occluded',
      pin_index: 4,
      page_path: 'index.html',
      route_key: 'index.html#/orders',
      anchor_selector: '#big-card',
      anchor_offset_x: 0.5,
      anchor_offset_y: 0.5,
      anchor_text: '',
      author_name: 'PM',
      content: '小弹窗遮挡大卡片落点'
    },
    {
      id: 'pin-legacy-zero',
      pin_index: 5,
      page_path: 'index.html',
      route_key: null,
      anchor_selector: null,
      anchor_text: null,
      x_percent: 0,
      y_percent: 0,
      author_name: 'Legacy',
      content: '历史零坐标批注'
    },
    {
      id: 'pin-async',
      pin_index: 6,
      page_path: 'index.html',
      route_key: 'index.html#/orders',
      anchor_selector: '#async-btn',
      anchor_offset_x: 0.5,
      anchor_offset_y: 0.5,
      anchor_text: '延迟加载按钮',
      author_name: 'PM',
      content: '骨架屏后挂载定位测试'
    }
  ];

  const parentMessages: Array<{ data: any; origin: string }> = [];
  const winListeners: Record<string, Array<(...args: any[]) => void>> = {};
  const rafQueue: Array<() => void> = [];
  const mutationCallbacks: Array<() => void> = [];
  const fakeParent = {
    __LINGO_OVERLAY_MOUNTED__: false,
    postMessage(data: any, origin: string) { parentMessages.push({ data, origin }); }
  };

  const fakeLocation = {
    origin: isolated ? 'https://preview.example' : 'http://localhost:3100',
    pathname: isolated ? '/s/demo/__v1/index.html' : '/s/demo/index.html',
    search: '?embed=1&v=1',
    hash: '#/orders',
    href: isolated ? 'https://preview.example/s/demo/__v1/index.html?embed=1&v=1#/orders' : 'http://localhost:3100/s/demo/index.html?embed=1&v=1#/orders'
  };

  const fakeWindow: any = {
    origin: opaque ? 'null' : fakeLocation.origin,
    location: fakeLocation,
    innerWidth: 1000,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    parent: fakeParent,
    top: fakeParent,
    CSS: undefined, // Force testing CSSOM fallback!
    URLSearchParams,
    Math,
    Date,
    Number,
    String,
    Boolean,
    Array,
    Object,
    RegExp,
    Set,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    requestAnimationFrame(fn: () => void) { rafQueue.push(fn); return rafQueue.length; },
    getComputedStyle(el: FakeEl) { return el.computedStyle; },
    addEventListener(type: string, fn: (...args: any[]) => void) {
      (winListeners[type] ||= []).push(fn);
    },
    history: {
      pushState(_s: any, _t: string, u?: string) {
        if (u) {
          const parsed = new URL(u, fakeLocation.href);
          fakeLocation.pathname = parsed.pathname;
          fakeLocation.search = parsed.search;
          fakeLocation.hash = parsed.hash;
          fakeLocation.href = parsed.href;
        }
      },
      replaceState(_s: any, _t: string, u?: string) {
        if (u) {
          const parsed = new URL(u, fakeLocation.href);
          fakeLocation.pathname = parsed.pathname;
          fakeLocation.search = parsed.search;
          fakeLocation.hash = parsed.hash;
          fakeLocation.href = parsed.href;
        }
      }
    }
  };
  fakeWindow.window = fakeWindow;
  fakeWindow.self = fakeWindow;
  if (visitor) {
    fakeLocation.search = '';
    fakeLocation.href = fakeLocation.origin + fakeLocation.pathname + fakeLocation.hash;
    fakeWindow.top = fakeWindow.parent = fakeWindow;
    if (visitor.chat) {
      fakeWindow.__lingoOverlayBoot = Object.freeze({projectId:'proj-test',slug:'demo',pagePath:'index.html',shareToolbar:visitor.toolbar,shareAiChat:visitor.chat,clean:visitor.clean});
      scriptEl.setAttribute('data-share-toolbar',visitor.toolbar ? '0' : '1');
      scriptEl.setAttribute('data-share-ai-chat','0');
    }
  }

  const fakeDoc: any = {
    documentElement: docEl,
    body,
    title: 'Orders SPA',
    baseURI: isolated ? 'https://preview.example/s/demo/__v1/orders/' : fakeLocation.href,
    currentScript: scriptEl,
    createElement(tag: string) { return new FakeEl(tag); },
    querySelector(sel: string) { return docEl.querySelector(sel); },
    querySelectorAll(sel: string) { return docEl.querySelectorAll(sel); },
    addEventListener(type:string, listener:(event:any)=>void) { docEl.addEventListener(type,listener); },
    elementsFromPoint(x: number, y: number) {
      const hits: FakeEl[] = [];
      if (activeModalCover && x >= 420 && x <= 600 && y >= 380 && y <= 500) {
        hits.push(smallModal);
      }
      const candidates = [btnRow1, btnRow2, pendingBtn, fixedBtn, bigCard];
      for (const el of candidates) {
        const r = el.getBoundingClientRect();
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) hits.push(el);
      }
      hits.push(body);
      return hits;
    },
    elementFromPoint(x: number, y: number) {
      return fakeDoc.elementsFromPoint(x, y)[0] || body;
    }
  };

  class FakeMutationObserver {
    constructor(cb: () => void) { mutationCallbacks.push(cb); }
    observe() {}
  }

  const fetchHints:string[] = [];
  const requests:string[] = [];
  let hoverTimers = 0;
  const sandbox: any = {
    window: fakeWindow,
    document: fakeDoc,
    history: fakeWindow.history,
    URL,
    URLSearchParams,
    MutationObserver: FakeMutationObserver,
    ResizeObserver: undefined,
    fetch: async (url: string, opts: RequestInit) => {
      requests.push(new URL(url).pathname);
      assert.strictEqual(new URL(url).origin, fakeLocation.origin);
      if (isolated && (opts.headers as Record<string,string>)?.['X-Lingo-Prefetch']) {
        assert.strictEqual(opts.credentials,'same-origin');
        fetchHints.push(url);
        return {ok:true};
      }
      assert.strictEqual((opts.headers as Record<string, string>)?.['X-Lingo-Visitor-Token'], isolated ? undefined : 'fixture-token');
      assert.strictEqual(opts.credentials, opaque ? 'omit' : undefined);
      return { ok: true, json: async () => ({ pins: mockPins }) };
    },
    setTimeout: (callback: () => void, delay: number) => {
      if (delay === 40) hoverTimers++;
      return setTimeout(callback,delay);
    },
    clearTimeout,
    setInterval: () => 0,
    console
  };

  const flushRaf = () => {
    let guard = 0;
    while (rafQueue.length && guard++ < 10) {
      const fn = rafQueue.shift()!;
      fn();
    }
  };

  // Expose internal cssEscapeIdent + buildStableSelector check cleanly via wrapper in same VM
  const context = vm.createContext(sandbox);
  vm.runInContext(overlayJs, context);

  // Wait a microtask tick for mock fetch().then(renderPins) to complete
  await sleep(30);
  flushRaf();

  if (visitor) {
    const shadow = docEl.querySelector('lingo-guard-root')!.shadowRootRef!;
    const toolbar = visitor.toolbar && !visitor.clean, chat = visitor.chat && !visitor.clean;
    const visible = (selector:string,expected:boolean) => assert.strictEqual(!!shadow.querySelector(selector),expected,selector);
    visible('.badge',!visitor.clean);
    visible('.dock-badge-only',!toolbar && !visitor.clean);
    for (const selector of ['#vpBtn','#pinBtn','#prdBtn','#lgBtn','.req-switch','.prd-drawer','.pin-dot']) visible(selector,toolbar);
    for (const selector of ['.ai-spotlight-dock','#aiForm','#aiDrawer','#aiBackdrop']) visible(selector,chat);
    visible('#aiToggleBtn',!!(toolbar && chat));
    visible('#aiReopenBtn',!!(!toolbar && chat));
    assert.strictEqual(requests.some(url=>url.endsWith('/public-pins')),toolbar);
    assert.strictEqual(requests.some(url=>url.endsWith('/public-manifest')),toolbar);
    let shortcut = false;
    for (const listener of winListeners.keydown) listener({key:'j',ctrlKey:true,preventDefault:()=>{shortcut=true;}});
    assert.strictEqual(shortcut,chat);
    if (!toolbar && chat) {
      const reopen = shadow.querySelector('#aiReopenBtn')!, bar = shadow.querySelector('.ai-spotlight-dock')!;
      assert.ok(reopen.classList.contains('hidden'));
      (shadow.querySelector('#aiBarClose') as any).onclick();
      assert.ok(bar.classList.contains('hidden') && !reopen.classList.contains('hidden'));
      (reopen as any).onclick();
      assert.ok(!bar.classList.contains('hidden') && reopen.classList.contains('hidden'));
      assert.ok(shadow.querySelector('#aiDrawer')!.classList.contains('open'));
      assert.strictEqual(fakeDoc.activeElement,shadow.querySelector('#aiInput'));
    }
    return;
  }

  // Check initial LINGO_PAGE_LOADED reported routeKey and scoped origin (not '*')
  const pageLoadedMsg = parentMessages.find(m => m.data?.type === 'LINGO_PAGE_LOADED');
  assert.ok(pageLoadedMsg, 'Overlay must post LINGO_PAGE_LOADED to parent');
  assert.strictEqual(pageLoadedMsg!.origin, workspaceOrigin, 'postMessage must use exact origin');
  assert.strictEqual(pageLoadedMsg!.data.routeKey, 'index.html#/orders', 'LINGO_PAGE_LOADED must carry SPA routeKey');
  if (isolated) {
    const anchor = new FakeEl('a');
    const signal = (event:string, href:string, target:unknown = anchor) => { anchor.setAttribute('href',href); docEl.dispatchEvent(event,{target}); };
    const pinMode = (enabled: boolean) => (winListeners.message || []).forEach(fn => fn({origin:workspaceOrigin,source:fakeParent,data:{type:'LINGO_SET_PIN_MODE',enabled}}));
    const initialHoverTimers = hoverTimers;
    signal('pointerover','unrelated.html',body);
    pinMode(true);
    signal('pointerover','pin-mode.html');
    pinMode(false);
    assert.strictEqual(hoverTimers,initialHoverTimers);
    signal('pointerover','cancelled.html');
    signal('pointerout','cancelled.html');
    await sleep(60);
    assert.deepStrictEqual(fetchHints,[]);
    signal('pointerover','hover.html',{nodeType:3,parentElement:anchor});
    await sleep(60);
    signal('touchstart','hover.html#fragment');
    signal('focusin','/outside.html');
    signal('focusin','https://workspace.example/s/demo/page.html');
    fakeWindow.navigator = {connection:{saveData:true}};
    signal('focusin','skip.html');
    fakeWindow.navigator.connection.saveData = false;
    signal('focusin','focus.htm');
    assert.deepStrictEqual(fetchHints,['https://preview.example/s/demo/__v1/orders/hover.html','https://preview.example/s/demo/__v1/orders/focus.htm']);
    for (let index=0;index<15;index++) signal('touchstart',`other${index}.html`);
    assert.strictEqual(fetchHints.length,12);
  }

  const host = docEl.children.find(c => c.tagName === 'LINGO-GUARD-ROOT');
  assert.ok(host && host.shadowRootRef, 'Closed shadow host must mount');
  if (isolated) assert.match(overlayJs,/<a class="badge"[^\n]+target="_blank" rel="noopener noreferrer"/);
  const pinLayer = host!.shadowRootRef!.children.find(c => c.classList.contains('pin-layer'));
  assert.ok(pinLayer, 'Pin layer must exist inside shadow DOM');
  const dotByIndex = (idx: number) => pinLayer!.children.find(c => c.textContent === String(idx))!;

  // 1) Row 2 pin initially at y = 260 + 16 = 276; now swap row order so ord-2 moves to y = 100!
  assert.strictEqual(dotByIndex(1).style.top, '276px');
  table.children = [row2, row1];
  btnRow2.rect = { left: 40, top: 100, width: 80, height: 32, right: 120, bottom: 132 };
  btnRow1.rect = { left: 40, top: 260, width: 80, height: 32, right: 120, bottom: 292 };
  mutationCallbacks.forEach(cb => cb());
  flushRaf();
  assert.strictEqual(dotByIndex(1).style.top, '116px', 'Pin must follow ord-2 after list reordering');

  // 2) Dynamic text change on stable #pending-btn keeps pin anchored
  pendingBtn.textContent = pendingBtn.innerText = '待处理 (2)';
  mutationCallbacks.forEach(cb => cb());
  flushRaf();
  assert.strictEqual(dotByIndex(2).classList.contains('hidden-pin'), false, 'Stable #id pin must remain visible after dynamic text change');

  // 3) position: fixed button inside overflow:hidden parent is NOT falsely clipped
  assert.strictEqual(dotByIndex(3).classList.contains('hidden-pin'), false, 'Fixed element outside overflow:hidden wrapper must remain visible');
  assert.strictEqual(dotByIndex(3).style.left, '550px');

  // 4) Smaller modal covering hit point on large card hides the occluded pin
  assert.strictEqual(dotByIndex(4).classList.contains('hidden-pin'), true, 'Pin covered by smaller modal must be hidden');
  activeModalCover = false;
  mutationCallbacks.forEach(cb => cb());
  flushRaf();
  assert.strictEqual(dotByIndex(4).classList.contains('hidden-pin'), false, 'Pin must reappear once modal closes');

  // 5) Legacy pin (0, 0) stays at exact viewport (0px, 0px), not 50% or document-height offset
  assert.strictEqual(dotByIndex(5).classList.contains('hidden-pin'), false);
  assert.strictEqual(dotByIndex(5).style.left, '0px', 'Legacy x_percent=0 must map to 0px');
  assert.strictEqual(dotByIndex(5).style.top, '0px', 'Legacy y_percent=0 must map to 0px');

  // 6) SPA route switch (#/orders -> #/settings -> #/orders) hides & restores route-scoped pins
  fakeLocation.hash = '#/settings';
  (winListeners['hashchange'] || []).forEach(fn => fn());
  flushRaf();
  assert.strictEqual(dotByIndex(1).classList.contains('hidden-pin'), true, 'Pins from #/orders must hide on #/settings');
  fakeLocation.hash = '#/orders';
  (winListeners['hashchange'] || []).forEach(fn => fn());
  flushRaf();
  assert.strictEqual(dotByIndex(1).classList.contains('hidden-pin'), false, 'Pins from #/orders must restore when returning');

  // 7) Forged cross-origin LINGO_FOCUS_PIN is ignored; valid same-origin LINGO_FOCUS_PIN waits for async mount!
  (winListeners['message'] || []).forEach(fn =>
    fn({ origin: 'https://evil.example', source: fakeParent, data: { type: 'LINGO_FOCUS_PIN', pinId: 'pin-async' } })
  );
  const asyncBtn = new FakeEl('button');
  asyncBtn.setAttribute('id', 'async-btn');
  asyncBtn.textContent = asyncBtn.innerText = '延迟加载按钮';
  asyncBtn.rect = { left: 300, top: 600, width: 120, height: 36, right: 420, bottom: 636 };

  // Send valid same-origin focus request BEFORE asyncBtn mounts
  (winListeners['message'] || []).forEach(fn =>
    fn({ origin: workspaceOrigin, source: fakeParent, data: { type: 'LINGO_FOCUS_PIN', pinId: 'pin-async' } })
  );
  assert.strictEqual(asyncBtn.scrollIntoViewCalls, 0);

  // Now mount asyncBtn and trigger MutationObserver -> pending focus must execute scrollIntoView!
  body.appendChild(asyncBtn);
  mutationCallbacks.forEach(cb => cb());
  flushRaf();
  assert.strictEqual(asyncBtn.scrollIntoViewCalls, 1, 'Pending LINGO_FOCUS_PIN must scrollIntoView once async target mounts');
}

runE2E().catch(err => {
  console.error('❌ E2E Test Failed:', err);
  process.exit(1);
});
