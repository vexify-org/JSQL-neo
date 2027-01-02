/* audit20 S9 WebUI / HTTP API 回归测试（A20-S9-01 .. A20-S9-14）
 *
 * 用本 worktree 的 lib/web_ui.js 起临时端口服务做 HTTP 断言；
 * 端口由 OS 分配（0），数据落在 os.tmpdir() 下，用后即停。
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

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

async function boot(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s9-'));
  const seed = new Database(path.join(dir, 'demo.json'));
  await seed.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, name: { type: 'string' } });
  await seed.insert('t', [{ id: 1, name: 'a' }]);
  await seed.close();
  // A22-S15-04：noAuth 与 authToken 同配时以显式免认证为准；测试令牌闸时不再注入 noAuth。
  const ui = new WebUI(Object.assign({ port: 0, host: '127.0.0.1', dataDir: dir, noAuth: opts.authToken ? false : true }, opts));
  const port = await ui.start();
  return { ui, port, dir };
}

const postQuery = (port, obj, headers) =>
  req(port, 'POST', '/api/query', Object.assign({ 'Content-Type': 'application/json' }, headers || {}), obj);

(async () => {
  // ---------- A20-S9-01 路径穿越 ----------
  await t('A20-S9-01 db=.. 被拒绝且不越出 dataDir 写库文件', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s9-trav-'));
    const dir = path.join(root, 'app');
    fs.mkdirSync(dir, { recursive: true });
    const seed = new Database(path.join(dir, 'demo.json'));
    await seed.createTable('t', { id: { type: 'integer', primaryKey: true } });
    await seed.close();
    const ui = new WebUI({ port: 0, host: '127.0.0.1', dataDir: dir, noAuth: true });
    const port = await ui.start();
    try {
      const t1 = await req(port, 'GET', '/api/tables?db=..');
      assert.ok([400, 404].includes(t1.status), `GET db=.. 应 400/404, 实际 ${t1.status}`);
      const c1 = await postQuery(port, { db: '..', sql: 'CREATE TABLE w(x INT)' });
      assert.ok([400, 404].includes(c1.status), `CREATE db=.. 应 400/404, 实际 ${c1.status}`);
      const c2 = await postQuery(port, { db: '..', sql: 'INSERT INTO w VALUES(7)' });
      assert.ok([400, 404].includes(c2.status), `INSERT db=.. 应 400/404, 实际 ${c2.status}`);
      // 正常库名仍可用，行为不回归。
      const ok = await req(port, 'GET', '/api/tables?db=demo');
      assert.strictEqual(ok.status, 200, '正常库名应 200: ' + ok.body);
    } finally {
      await ui.stop();
    }
    const tree = fs.readdirSync(root, { recursive: true });
    assert.ok(!tree.some(f => /meta\.json|w\.jsql/.test(f)), '父目录不得出现越界库产物: ' + JSON.stringify(tree));
  });

  // ---------- A20-S9-02 SQL 语义错误映射 4xx ----------
  await t('A20-S9-02 未知表/列、语法错误、主键冲突回 4xx 而非 500', async () => {
    const { ui, port } = await boot();
    try {
      const a = await postQuery(port, { db: 'demo', sql: 'SELECT * FROM nope' });
      assert.ok(a.status >= 400 && a.status < 500, `未知表 ${a.status}`);
      const b = await postQuery(port, { db: 'demo', sql: 'SELECT zzz FROM t' });
      assert.ok(b.status >= 400 && b.status < 500, `未知列 ${b.status}`);
      const c = await postQuery(port, { db: 'demo', sql: 'SELCT 1' });
      assert.ok(c.status >= 400 && c.status < 500, `语法错误 ${c.status}`);
      const d = await postQuery(port, { db: 'demo', sql: "INSERT INTO t VALUES(1,'x')" });
      assert.ok(d.status >= 400 && d.status < 500, `主键冲突 ${d.status}`);
    } finally { await ui.stop(); }
  });

  // ---------- A20-S9-03 方法不匹配回 405 ----------
  await t('A20-S9-03 已存在端点的非 GET 方法回 405 + Allow 头', async () => {
    const { ui, port } = await boot();
    try {
      for (const m of ['POST', 'PUT', 'DELETE', 'HEAD']) {
        const r = await req(port, m, '/api/databases');
        assert.strictEqual(r.status, 405, `${m} /api/databases 应 405, 实际 ${r.status}`);
        assert.strictEqual(r.headers.allow, 'GET', 'Allow 应为 GET: ' + r.headers.allow);
      }
      const h = await req(port, 'HEAD', '/health');
      assert.strictEqual(h.status, 405, `HEAD /health 应 405, 实际 ${h.status}`);
    } finally { await ui.stop(); }
  });

  // ---------- A20-S9-04 readonly 拒绝写语句 ----------
  await t('A20-S9-04 readonly 模式下 INSERT/UPDATE/CREATE 被拒，SELECT 正常', async () => {
    const { ui, port } = await boot({ readonly: true });
    try {
      const ins = await postQuery(port, { db: 'demo', sql: "INSERT INTO t (name) VALUES ('b')" });
      assert.strictEqual(ins.status, 403, `INSERT 应 403, 实际 ${ins.status}`);
      const upd = await postQuery(port, { db: 'demo', sql: "UPDATE t SET name='z' WHERE id=1" });
      assert.strictEqual(upd.status, 403, `UPDATE 应 403, 实际 ${upd.status}`);
      const cre = await postQuery(port, { db: 'demo', sql: 'CREATE TABLE z(x INT)' });
      assert.strictEqual(cre.status, 403, `CREATE 应 403, 实际 ${cre.status}`);
      const sel = await postQuery(port, { db: 'demo', sql: 'SELECT * FROM t' });
      assert.strictEqual(sel.status, 200, `SELECT 应 200, 实际 ${sel.status}`);
      assert.strictEqual(sel.json.rowCount, 1, '只读 SELECT 仍返回原行');
    } finally { await ui.stop(); }
  });

  // ---------- A20-S9-05 认证方案名大小写不敏感 ----------
  await t('A20-S9-05 bearer 方案名大小写不敏感，裸 token 仍拒绝', async () => {
    const { ui, port } = await boot({ authToken: 'secret123' });
    try {
      assert.strictEqual((await req(port, 'GET', '/api/databases')).status, 401, '无凭证 401');
      assert.strictEqual((await req(port, 'GET', '/api/databases', { Authorization: 'Bearer wrong' })).status, 401, '错误 token 401');
      assert.strictEqual((await req(port, 'GET', '/api/databases', { Authorization: 'bearer secret123' })).status, 200, '小写 bearer 应通过');
      assert.strictEqual((await req(port, 'GET', '/api/databases', { Authorization: 'secret123' })).status, 401, '裸 token 拒绝');
      assert.strictEqual((await req(port, 'GET', '/api/databases', { Authorization: 'Bearer secret123' })).status, 200, '标准 Bearer 通过');
    } finally { await ui.stop(); }
  });

  // ---------- A20-S9-06 请求体类型混淆回 400 ----------
  await t('A20-S9-06 sql/db 类型混淆与非对象顶层 JSON 回 400', async () => {
    const { ui, port } = await boot();
    try {
      assert.strictEqual((await postQuery(port, { db: 'demo', sql: [1, 2] })).status, 400, 'sql 数组 400');
      assert.strictEqual((await postQuery(port, { db: 'demo', sql: 42 })).status, 400, 'sql 数字 400');
      assert.strictEqual((await postQuery(port, { db: 'demo', sql: null })).status, 400, 'sql null 400');
      assert.strictEqual((await postQuery(port, { db: { name: 'demo' }, sql: 'SELECT 1' })).status, 400, 'db 对象 400');
      assert.strictEqual((await req(port, 'POST', '/api/query', { 'Content-Type': 'application/json' }, '[1,2,3]')).status, 400, '顶层数组 400');
      assert.strictEqual((await req(port, 'POST', '/api/query', { 'Content-Type': 'application/json' }, '42')).status, 400, '顶层数字 400');
    } finally { await ui.stop(); }
  });

  // ---------- A20-S9-07 Content-Type 校验与空白 SQL ----------
  await t('A20-S9-07 非 JSON Content-Type 回 415，空白 SQL 回 400', async () => {
    const { ui, port } = await boot();
    try {
      const plain = await req(port, 'POST', '/api/query', { 'Content-Type': 'text/plain' },
        JSON.stringify({ db: 'demo', sql: 'SELECT 1' }));
      assert.strictEqual(plain.status, 415, `text/plain 应 415, 实际 ${plain.status}`);
      const blank = await postQuery(port, { db: 'demo', sql: '   ' });
      assert.strictEqual(blank.status, 400, `空白 SQL 应 400, 实际 ${blank.status}`);
    } finally { await ui.stop(); }
  });

  // ---------- A20-S9-08 401 带 WWW-Authenticate ----------
  await t('A20-S9-08 401 响应携带 WWW-Authenticate 质询头', async () => {
    const { ui, port } = await boot({ authToken: 'secret123' });
    try {
      const r = await req(port, 'GET', '/api/databases', { Authorization: 'Bearer wrong' });
      assert.strictEqual(r.status, 401);
      const wa = r.headers['www-authenticate'] || '';
      assert.ok(/^Bearer\b/i.test(wa), 'WWW-Authenticate 应以 Bearer 开头: ' + wa);
    } finally { await ui.stop(); }
  });

  // ---------- A20-S9-09 结果字段透传 ----------
  await t('A20-S9-09 INSERT 回填 insertId/ids，SELECT 带回 columnTypes/type', async () => {
    const { ui, port } = await boot();
    try {
      const ins = await postQuery(port, { db: 'demo', sql: "INSERT INTO t (name) VALUES ('b')" });
      assert.strictEqual(ins.status, 200, ins.body);
      assert.ok(Array.isArray(ins.json.ids), '响应应带 ids 数组');
      assert.ok(ins.json.insertId !== undefined, '响应应带 insertId');
      assert.strictEqual(ins.json.type, 'insert');
      const sel = await postQuery(port, { db: 'demo', sql: 'SELECT id, name FROM t' });
      assert.strictEqual(sel.status, 200, sel.body);
      assert.ok(Array.isArray(sel.json.columnTypes), 'SELECT 响应应带 columnTypes');
      assert.strictEqual(sel.json.type, 'select');
    } finally { await ui.stop(); }
  });

  // ---------- A20-S9-10 策略拦截 4xx 且不泄漏内部选项名 ----------
  await t('A20-S9-10 多语句拦截回 4xx，错误体不含 maxStatements/allowStacked', async () => {
    const { ui, port } = await boot();
    try {
      const r = await postQuery(port, { db: 'demo', sql: 'SELECT 1; SELECT 2' });
      assert.ok(r.status >= 400 && r.status < 500, `策略拦截应 4xx, 实际 ${r.status}`);
      assert.ok(!/maxStatements|allowStacked/.test(r.body), '错误体不得泄漏内部选项名: ' + r.body);
    } finally { await ui.stop(); }
  });

  // ---------- A20-S9-11 陈旧引擎缓存失效 ----------
  await t('A20-S9-11 磁盘库文件删除后不再复用陈旧缓存引擎', async () => {
    const { ui, port, dir } = await boot();
    try {
      const before = await req(port, 'GET', '/api/tables?db=demo');
      assert.strictEqual(before.status, 200, before.body);
      fs.rmSync(path.join(dir, 'demo.json'));
      const after = await req(port, 'GET', '/api/tables?db=demo');
      assert.ok([400, 404].includes(after.status), `删除后应 400/404, 实际 ${after.status}`);
      const list = await req(port, 'GET', '/api/databases');
      assert.deepStrictEqual(list.json.databases, [], '库清单应为空');
    } finally { await ui.stop(); }
  });

  // ---------- A20-S9-12 类型与 CLI 旗标暴露已实现选项 ----------
  await t('A20-S9-12 WebUIOptions 与 jsql ui 旗标暴露 authToken/noAuth/allowOrigin/maxBody', async () => {
    const dts = fs.readFileSync(path.join(ROOT, 'index.d.ts'), 'utf8');
    const seg = dts.slice(dts.indexOf('WebUIOptions'), dts.indexOf('class WebUI'));
    for (const k of ['authToken', 'noAuth', 'allowOrigin', 'maxBody']) {
      assert.ok(seg.includes(k), `index.d.ts WebUIOptions 缺 ${k}`);
    }
    const help = execFileSync(process.execPath, [path.join(ROOT, 'bin/jsql'), 'ui', '--help'], { encoding: 'utf8' });
    for (const flag of ['--no-auth', '--allow-origin', '--max-body']) {
      assert.ok(help.includes(flag), `jsql ui --help 缺 ${flag}`);
    }
  });

  // ---------- A20-S9-13 OPTIONS 按端点区分，非 API 路径不 404 ----------
  await t('A20-S9-13 OPTIONS 预检按端点返回 Allow-Methods，/health 预检 204', async () => {
    const { ui, port } = await boot({ authToken: 'secret123' });
    try {
      const q = await req(port, 'OPTIONS', '/api/query', { Origin: 'http://x', 'Access-Control-Request-Method': 'DELETE' });
      assert.strictEqual(q.status, 204);
      assert.strictEqual(q.headers['access-control-allow-methods'], 'POST,OPTIONS');
      const d = await req(port, 'OPTIONS', '/api/databases');
      assert.strictEqual(d.status, 204);
      assert.strictEqual(d.headers['access-control-allow-methods'], 'GET,OPTIONS');
      const h = await req(port, 'OPTIONS', '/health');
      assert.strictEqual(h.status, 204, `非 API OPTIONS 不应 404, 实际 ${h.status}`);
    } finally { await ui.stop(); }
  });

  // ---------- A20-S9-14 HttpJSQL 走 /api/query 并携带 Bearer 认证 ----------
  await t('A20-S9-14 HttpJSQL 对接 /api/query SQL 契约并可端到端 CRUD、附带认证头', async () => {
    // 1) 抓包：断言 Authorization 头与 /api/query 路径
    const captured = await new Promise((resolve) => {
      const srv = http.createServer((req, res) => {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          resolve({ url: req.url, authorization: req.headers.authorization || null, body });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, columns: [], rows: [], rowCount: 0 }));
        });
      });
      srv.listen(0, '127.0.0.1', () => {
        const p = srv.address().port;
        const client = new HttpJSQL({ port: p, host: '127.0.0.1', db: 'demo', authToken: 'secret123', timeoutMs: 2000 });
        client.find('t', { a: 1 }).catch(() => {});
        setTimeout(() => srv.close(), 300);
      });
    });
    assert.strictEqual(captured.url, '/api/query', '客户端应走 /api/query');
    assert.strictEqual(captured.authorization, 'Bearer secret123', '客户端应携带 Bearer 认证头');
    assert.ok(JSON.parse(captured.body).db === 'demo', '请求体应带 db 名');

    // 2) 端到端：对 WebUI 实例做 CRUD
    const { ui, port } = await boot();
    try {
      const client = new HttpJSQL({ port, host: '127.0.0.1', db: 'demo', timeoutMs: 5000 });
      await client.insert('t', { name: 'b' });
      assert.strictEqual(await client.count('t'), 2, 'count 应为 2');
      const one = await client.findById('t', 1);
      assert.deepStrictEqual(one, { id: 1, name: 'a' }, 'findById 返回对象');
      const many = await client.find('t', { name: 'b' });
      assert.strictEqual(many.length, 1, '等值过滤 find 命中 1 行');
      await client.updateById('t', 1, { name: 'a2' });
      assert.strictEqual((await client.findById('t', 1)).name, 'a2', 'updateById 生效');
      await client.removeByFilter('t', { name: 'b' });
      assert.strictEqual(await client.count('t'), 1, 'removeByFilter 删除 1 行');
    } finally { await ui.stop(); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
  console.error('[FAIL] unexpected exception: ' + ((e && e.stack) || e));
  process.exit(1);
});
