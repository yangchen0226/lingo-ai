import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import express from 'express';

async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lingo-bench-'));
  Object.assign(process.env, { DATA_DIR: dir, DATABASE_URL: '', APP_ORIGIN: '', PREVIEW_ORIGIN: '', PUBLIC_BASE_URL: '', NODE_ENV: 'test', DERIVATIVES_ENABLED: 'true', NGINX_ACCEL_PREFIX: '' });
  const agent = new http.Agent({ keepAlive: true });
  const server = http.createServer();
  let closeDb: (() => Promise<void>) | undefined;
  try {
    const { getDb } = await import('../server/db');
    const { gatewayRouter } = await import('../server/routes/gateway');
    const { getProjectCacheStats } = await import('../server/cache/projectCache');
    const folder = path.join(dir, 'storage', 'bench');
    await fs.mkdir(folder, { recursive: true });
    const line = '<article><a href="/index.html">Product specification</a></article>\n';
    const fixture = '<html><head></head><body>' + line.repeat(Math.ceil(5.1 * 1024 ** 2 / line.length)) + '</body></html>';
    await fs.writeFile(path.join(folder, 'index.html'), fixture);
    await fs.writeFile(path.join(folder, 'example.css'), 'a{color:blue}');
    const db = await getDb();
    closeDb = async () => { await db.close(); };
    await db.run("INSERT INTO projects(id,owner_id,slug,name,created_at,updated_at) VALUES ('bench','owner','bench','bench',0,0)");
    await db.run("INSERT INTO project_versions(id,project_id,version_num,original_filename,storage_dir,entry_file,file_count,size_bytes,panorama_json,dom_digest_json,created_at) VALUES ('version','bench',1,'bench.zip',?,'index.html',2,?,'{}','{}',0)", [folder, fixture.length]);
    const app = express();
    app.use((req, res, next) => {
      const start = performance.now();
      const end = res.end;
      res.end = function (...args: any[]) {
        if (!res.headersSent) res.set('X-Bench-Preparation-Ms', String(performance.now() - start));
        return Reflect.apply(end, res, args);
      } as typeof res.end;
      next();
    });
    app.use(gatewayRouter);
    server.on('request', app);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const request = (url: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; bytes: number }>((resolve, reject) => {
      http.get({ agent, host: '127.0.0.1', port, path: url, headers }, response => {
        let bytes = 0;
        response.on('data', chunk => { bytes += chunk.length; });
        response.on('error', reject);
        response.on('end', () => resolve({ status: response.statusCode!, headers: response.headers, bytes }));
      }).on('error', reject);
    });
    const html = '/s/bench/index.html';
    const raw = await request(html);
    assert.equal(raw.status, 200);
    assert.ok(raw.bytes > 5 * 1024 ** 2);
    const gzip = await request(html, { 'accept-encoding': 'gzip' });
    const br = await request(html, { 'accept-encoding': 'br' });
    assert.equal(gzip.headers['content-encoding'], 'gzip');
    assert.equal(br.headers['content-encoding'], 'br');
    assert.equal((await request('/s/bench/example.css')).status, 200);
    const before = getProjectCacheStats();
    const times: number[] = [], conditional: number[] = [];
    for (let index = 0; index < 50; index++) {
      const page = await request(`${html}?vid=${index}`, { 'accept-encoding': 'br' });
      assert.equal(page.status, 200);
      assert.equal(page.headers.etag, br.headers.etag);
      times.push(Number(page.headers['x-bench-preparation-ms']));
      const unchanged = await request(html, { 'accept-encoding': 'br', 'if-none-match': br.headers.etag! });
      assert.equal(unchanged.status, 304);
      assert.equal(unchanged.bytes, 0);
      conditional.push(Number(unchanged.headers['x-bench-preparation-ms']));
      assert.equal((await request('/s/bench/example.css')).status, 200);
    }
    const misses = getProjectCacheStats().misses - before.misses;
    const percentile = (values: number[], fraction: number) => [...values].sort((left, right) => left - right)[Math.ceil(values.length * fraction) - 1];
    console.log(`Warm requests: 150; project/version misses: ${misses}`);
    console.log(`HTML server time (before body transfer), p50/p95: ${percentile(times, .5).toFixed(3)}/${percentile(times, .95).toFixed(3)} ms`);
    console.log(`304 server time, p50/p95: ${percentile(conditional, .5).toFixed(3)}/${percentile(conditional, .95).toFixed(3)} ms`);
    const reduction = (bytes: number, original: number) => `${(100 * (1 - bytes / original)).toFixed(2)}%`;
    console.log(`HTML identity ${raw.bytes} B; gzip ${gzip.bytes} B (${reduction(gzip.bytes, raw.bytes)} smaller); br ${br.bytes} B (${reduction(br.bytes, raw.bytes)} smaller)`);
    const sharp = await import('sharp').then(module => module.default).catch(() => null);
    if (sharp) {
      const pixels = Buffer.alloc(768 * 768 * 3);
      for (let offset = 0; offset < pixels.length; offset++) pixels[offset] = (offset / 100 + offset % 23) & 255;
      await sharp(pixels, { raw: { width: 768, height: 768, channels: 3 } }).png({compressionLevel: 0}).toFile(path.join(folder, 'bench.png'));
      const original = await request('/s/bench/bench.png');
      const webp = await request('/s/bench/bench.png', { accept: 'image/webp' });
      assert.equal(webp.headers['content-type'], 'image/webp');
      console.log(`PNG ${original.bytes} B; WebP ${webp.bytes} B (${reduction(webp.bytes, original.bytes)} smaller)`);
    } else console.log('WebP unavailable: optional sharp module not installed');
    assert.equal(misses, 0);
    assert.ok(percentile(times, .5) < 5 && percentile(conditional, .5) < 1, 'Median server preparation exceeded target');
  } finally {
    agent.destroy();
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await closeDb?.();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
