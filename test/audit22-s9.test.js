/* audit22 S9 WebUI / HTTP API / REST client 回归测试（A22-S9-01 .. A22-S9-15）
 *
 * 用本 worktree 的 lib/web_ui.js 起临时端口服务做真实 HTTP 断言；数据落在
 * os.tmpdir() 下，用后即停。仅依赖 Node 内置模块 + 仓库自身代码。
 *   node test/audit22-s9.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const { WebUI } = require(path.join(ROOT, 'lib/web_ui.js'));
const Database = require(path.join(ROOT, 'lib/database.js'));
const { JSQL: HttpJSQL } = require(path.join(ROOT, 'lib/client.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + ((e && e.stack) || e)); }
}

function req(port, method, urlPath, headers, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const h = Object.assign({}, headers || {});
    if (data) h['Content-Length'] = data.length;
    const r = http.request({ host: '127.0.0.1', port, path: urlPath, method, headers: h }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = text ? JSON.parse(text) : null; } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: text, json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const postQuery = (port, obj, headers) =>
  req(port, 'POST', '/api/query', Object.assign({ 'Content-Type': 'application/json' }, headers || {}), obj);

// 客户端校验方法是同步抛错（非 rejected Promise），这里统一捕获并比对消息。
function expectThrow(fn, re) {
  try { fn(); }
  catch (e) {
    assert.ok(re.test(String(e.message || e)), `错误消息不匹配 /${re.source}/: ${e.message}`);
    return;
  }
  throw new Error('expected the call to throw a client-side validation error');
}

async function boot(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a22s9-'));
  const seed = new Database(path.join(dir, 'demo.json'));
  await seed.createTable('t', {
    id: { type: 'integer', primaryKey: true, autoIncrement: true },
    name: { type: 'string' },
    v: { type: 'string' },
  });
  await seed.insert('t', [{ id: 1, name: 'a', v: 'x' }]);
  await seed.close();
  const ui = new WebUI(Object.assign({ port: 0, host: '127.0.0.1', dataDir: dir, noAuth: true }, opts));
  const port = await ui.start();
  return { ui, port, dir };
}

(async () => {
  // ---------- A22-S9-01 405 响应携带 CORS 头 ----------
  await t('A22-S9-01 405 响应携带 Access-Control-Allow-Origin 与 Vary: Origin', async () => {
    const { ui, port } = await boot({ allowOrigin: 'http://example.com' });
    try {
      const r = await req(port, 'PUT', '/api/databases');
      assert.strictEqual(r.status, 405, `PUT 应 405, 实际 ${r.status}`);
      assert.strictEqual(r.headers['access-control-allow-origin'], 'http://example.com', '405 应带 ACAO');
      assert.strictEqual(r.headers['vary'], 'Origin', '405 应带 Vary: Origin');
      const h = await req(port, 'HEAD', '/health');
      assert.strictEqual(h.status, 405, `HEAD /health 应 405, 实际 ${h.status}`);
      assert.strictEqual(h.headers['access-control-allow-origin'], 'http://example.com', '/health 405 应带 ACAO');
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-02 动态 API 缺省 Cache-Control ----------
  await t('A22-S9-02 /api/databases 与 /api/tables 响应带 Cache-Control: no-store', async () => {
    const { ui, port } = await boot();
    try {
      const dbs = await req(port, 'GET', '/api/databases');
      assert.strictEqual(dbs.headers['cache-control'], 'no-store', 'databases 缺 no-store');
      const tbls = await req(port, 'GET', '/api/tables?db=demo');
      assert.strictEqual(tbls.headers['cache-control'], 'no-store', 'tables 缺 no-store');
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-03 maxBody 取值校验 ----------
  await t('A22-S9-03 maxBody=0/负数构造期报错，有限正数正常接受', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a22s9-mb-'));
    assert.throws(() => new WebUI({ dataDir: dir, maxBody: 0 }), /maxBody/);
    assert.throws(() => new WebUI({ dataDir: dir, maxBody: -1 }), /maxBody/);
    const ui = new WebUI({ dataDir: dir, maxBody: 2048, noAuth: true });
    await ui.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // ---------- A22-S9-04 Content-Type 精确匹配 ----------
  await t('A22-S9-04 仅 application/json（含 charset 参数）放行，其它媒体类型统一 415', async () => {
    const { ui, port } = await boot();
    try {
      const cases = [
        ['application/json-patch+json', 415],
        ['application/jsonp', 415],
        ['application/x-json', 415],
        ['text/json', 415],
      ];
      for (const [ct, expected] of cases) {
        const r = await postQuery(port, { db: 'demo', sql: 'SELECT 1' }, { 'Content-Type': ct });
        assert.strictEqual(r.status, expected, `${ct} 应 ${expected}, 实际 ${r.status}`);
      }
      const charset = await postQuery(port, { db: 'demo', sql: 'SELECT 1' }, { 'Content-Type': 'application/json; charset=utf-8' });
      assert.notStrictEqual(charset.status, 415, '带 charset 的 application/json 不应 415');
      const noCt = await req(port, 'POST', '/api/query', {}, { db: 'demo', sql: 'SELECT 1' });
      assert.notStrictEqual(noCt.status, 415, '缺省 Content-Type 保持兼容不 415');
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-05 dropTable 经受控端点删除，守卫文案区分破坏性 ----------
  await t('A22-S9-05 客户端 dropTable 可在 REST 端点删表；破坏性拦截文案区分多语句', async () => {
    const { ui, port } = await boot();
    try {
      const cli = new HttpJSQL({ host: '127.0.0.1', port, db: 'demo', timeoutMs: 5000 });
      await cli.createTable('x', { id: { type: 'integer', primaryKey: true } });
      await cli.dropTable('x');
      const after = await cli.listTables('demo');
      assert.ok(!after.tables.some(t => t.name === 'x'), '删除后表清单不应含 x');
      // 直连 /api/query 的裸 DROP 仍受破坏性守卫拦截，且文案明确指向破坏性语句。
      const direct = await postQuery(port, { db: 'demo', sql: 'DROP TABLE t' });
      assert.strictEqual(direct.status, 400, `裸 DROP 应被守卫拦截 400, 实际 ${direct.status}`);
      assert.ok(/destructive statement/i.test(direct.body), '文案应区分破坏性守卫: ' + direct.body);
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-06 insert 入参形态校验 ----------
  await t('A22-S9-06 insert 非对象/非对象数组在客户端前置报错，不拼畸形 SQL', async () => {
    const { ui, port } = await boot();
    try {
      const cli = new HttpJSQL({ host: '127.0.0.1', port, db: 'demo', timeoutMs: 5000 });
      const bad = [null, 123, true, 'abc', [1, 2]];
      for (const v of bad) {
        expectThrow(() => cli.insert('t', v), /plain object|array of plain objects/);
      }
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-07 createTable schema 校验 ----------
  await t('A22-S9-07 createTable null/undefined schema 在客户端前置报错', async () => {
    const { ui, port } = await boot();
    try {
      const cli = new HttpJSQL({ host: '127.0.0.1', port, db: 'demo', timeoutMs: 5000 });
      expectThrow(() => cli.createTable('zzz', null), /schema/);
      expectThrow(() => cli.createTable('zzz', undefined), /schema/);
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-08 更新载荷非空对象校验 ----------
  await t('A22-S9-08 updateById/updateByFilter 空/null 载荷在客户端前置报错', async () => {
    const { ui, port } = await boot();
    try {
      const cli = new HttpJSQL({ host: '127.0.0.1', port, db: 'demo', timeoutMs: 5000 });
      expectThrow(() => cli.updateById('t', 1, {}), /non-empty plain object/);
      expectThrow(() => cli.updateById('t', 1, null), /non-empty plain object/);
      expectThrow(() => cli.updateByFilter('t', { id: 1 }, {}), /non-empty plain object/);
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-09 缺 db 选项前置校验 ----------
  await t('A22-S9-09 未配置 db 选项时客户端前置抛明确配置错误', async () => {
    const { ui, port } = await boot();
    try {
      const cli = new HttpJSQL({ host: '127.0.0.1', port, timeoutMs: 5000 });
      await assert.rejects(() => cli.find('t'), /db is required/);
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-10 空过滤无条件 DML 前置拒绝 ----------
  await t('A22-S9-10 空过滤的全表 UPDATE/DELETE 前置拒绝，需显式 multi: true', async () => {
    const { ui, port } = await boot();
    try {
      const cli = new HttpJSQL({ host: '127.0.0.1', port, db: 'demo', timeoutMs: 5000 });
      expectThrow(() => cli.updateByFilter('t', {}, { v: 'y' }), /unconditional UPDATE|multi: true/);
      expectThrow(() => cli.removeByFilter('t', {}), /unconditional DELETE|multi: true/);
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-11 start/stop 生命周期清理 ----------
  await t('A22-S9-11 start 探活失败后清空子进程引用；stop 无进程时安全返回', async () => {
    const cli = new HttpJSQL({ host: '127.0.0.1', port: 4199, db: 'demo', timeoutMs: 500 });
    await assert.rejects(() => cli.start(), /server did not start/);
    assert.strictEqual(cli._process, null, '探活失败后 _process 必须置空');
    await cli.stop();
    assert.strictEqual(cli._process, null, 'stop 后 _process 必须置空');
  });

  // ---------- A22-S9-12 信封保留 raw/warnings/durationMs ----------
  await t('A22-S9-12 /api/query 信封透传 raw、warnings、durationMs', async () => {
    const { ui, port } = await boot();
    try {
      const r = await postQuery(port, { db: 'demo', sql: 'SELECT id, name FROM t' });
      assert.strictEqual(r.status, 200, r.body);
      assert.ok(Object.prototype.hasOwnProperty.call(r.json, 'raw'), '响应应带 raw 字段');
      assert.ok(Object.prototype.hasOwnProperty.call(r.json, 'warnings'), '响应应带 warnings 字段');
      assert.ok(Object.prototype.hasOwnProperty.call(r.json, 'durationMs'), '响应应带 durationMs 字段');
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-13 nosniff 保护头 ----------
  await t('A22-S9-13 HTML 控制台与 JSON API 均带 X-Content-Type-Options: nosniff', async () => {
    const { ui, port } = await boot();
    try {
      const html = await req(port, 'GET', '/');
      assert.strictEqual(html.headers['x-content-type-options'], 'nosniff', 'HTML 缺 nosniff');
      const api = await req(port, 'GET', '/api/databases');
      assert.strictEqual(api.headers['x-content-type-options'], 'nosniff', 'API 缺 nosniff');
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-14 客户端库/表枚举封装 ----------
  await t('A22-S9-14 客户端提供 listDatabases/listTables/getTables 枚举封装', async () => {
    const { ui, port } = await boot();
    try {
      const cli = new HttpJSQL({ host: '127.0.0.1', port, db: 'demo', timeoutMs: 5000 });
        assert.strictEqual(typeof cli.listDatabases, 'function', '缺 listDatabases');
      assert.strictEqual(typeof cli.listTables, 'function', '缺 listTables');
      assert.strictEqual(typeof cli.getTables, 'function', '缺 getTables 别名');
      const dbs = await cli.listDatabases();
      assert.ok(Array.isArray(dbs), 'listDatabases 应返回数组');
      const tables = await cli.listTables('demo');
      assert.ok(Array.isArray(tables.tables), 'listTables 应返回 tables 数组');
      const aliased = await cli.getTables('demo');
      assert.deepStrictEqual(aliased.tables.map(x => x.name), tables.tables.map(x => x.name), 'getTables 应与 listTables 一致');
    } finally { await ui.stop(); }
  });

  // ---------- A22-S9-15 dataDir 为文件时不泄漏 ENOTDIR ----------
  await t('A22-S9-15 dataDir 配成普通文件时不泄漏 ENOTDIR/scandir 内部细节', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a22s9-dd-'));
    const file = path.join(dir, 'afile.json');
    fs.writeFileSync(file, '{}');
    let ui = null;
    let constructError = null;
    try {
      ui = new WebUI({ port: 0, host: '127.0.0.1', dataDir: file, noAuth: true });
    } catch (e) {
      constructError = e;
    }
    if (constructError) {
      assert.ok(!/ENOTDIR|scandir/i.test(constructError.message), '构造错误不应泄漏系统调用名');
      assert.ok(/dataDir/.test(constructError.message), '构造错误应指明 dataDir 配置问题');
    } else {
      const port = await ui.start();
      try {
        const r = await req(port, 'GET', '/api/databases');
        assert.notStrictEqual(r.status, 500, `配置错误不应落 500, 实际 ${r.status}`);
        assert.ok(!/ENOTDIR|scandir/i.test(r.body), '错误体不应泄漏 ENOTDIR/scandir: ' + r.body);
      } finally { await ui.stop(); }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
  console.error('[FAIL] unexpected exception: ' + ((e && e.stack) || e));
  process.exit(1);
});
