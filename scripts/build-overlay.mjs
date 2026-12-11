import fs from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';

const source = await fs.readFile(new URL('../server/routes/gateway.ts', import.meta.url), 'utf8');
const tree = ts.createSourceFile('gateway.ts', source, ts.ScriptTarget.Latest, true);
const declarations = tree.statements.filter(ts.isVariableStatement).flatMap(statement => [...statement.declarationList.declarations]);
const initializer = name => {
  const value = declarations.find(item => item.name.getText(tree) === name)?.initializer;
  if (!value) throw new Error(`Missing overlay declaration: ${name}`);
  return value.getText(tree);
};
const overlay = vm.runInNewContext(initializer('OVERLAY_SCRIPT_SOURCE'), { OVERLAY_PROTOCOL_VERSION: vm.runInNewContext(initializer('OVERLAY_PROTOCOL_VERSION')) });
let script = overlay;
const esbuild = await import('esbuild').catch(() => null);
if (esbuild) script = (await esbuild.transform(overlay, { charset: 'utf8', supported: { 'template-literal': false }, legalComments: 'none' })).code.replace(/^ +/gm, '');
const dir = new URL('../dist/server/gateway/', import.meta.url);
await fs.mkdir(dir, { recursive: true });
await fs.writeFile(new URL('overlay.min.js', dir), script);
