/* audit23 S9 WebUI / HTTP API / HTTP 客户端回归测试（A23-S9-01 .. A23-S9-16）
 *
 * 用本 worktree 的 lib/web_ui.js / lib/client.js 起临时端口（OS 分配 0）服务，
 * 数据落在 os.tmpdir() 下，用例结束即 stop/close；仅用 Node 内置模块 + 仓库自身代码。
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

async function bootUi(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a23s9-'));
  const seed = new Database(path.join(dir, 'demo.json'));
  await seed.createTable('t', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
  await seed.insert('t', [{ id: 1, name: 'a' }]);
  await seed.close();
  const ui = new WebUI(Object.assign({ port: 0, host: '127.0.0.1', dataDir: dir, noAuth: true }, opts));
  const port = await ui.start();
  return { ui, port, dir };
}

// 抓包用的假服务：记录请求体，返回成功信封。
function captureServer() {
  const captured = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => {
      captured.push({ url: req.url, body });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, columns: ['id'], rows: [], rowCount: 0 }));
    });
  });
  return new Promise(resolve => {
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, captured }));
  });
}

(async () => {
  // ---------- A23-S9-01 路由尾斜杠 / 大小写归一化 ----------
  await t('A23-S9-01 尾斜杠与大小写变体命中规范端点，不再一律 404', async () => {
    const { ui, port } = await bootUi();
    try {
      assert.strictEqual((await req(port, 'GET', '/api/databases/')).status, 200);
      assert.strictEqual((await req(port, 'GET', '/health/')).status, 200);
      assert.strictEqual((await req(port, 'GET', '/Health')).status, 200);
      assert.strictEqual((await req(port, 'GET', '/Api/Databases')).status, 200);
      const q = await req(port, 'POST', '/api/query/');
      assert.notStrictEqual(q.status, 404, 'POST /api/query/ 不应 404: ' + q.status);
      const tables = await req(port, 'GET', '/api/tables/?db=demo');
      assert.notStrictEqual(tables.status, 404, 'GET /api/tables/ 不应 404: ' + tables.status);
    } finally { await ui.stop(); }
  });

  // ---------- A23-S9-02 非库子目录不再被枚举为幻影数据库 ----------
  await t('A23-S9-02 无 meta.json 的子目录不出现在库清单', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a23s9-02-'));
    const hd = new Database(path.join(dir, 'appdir'), { mode: 'hybrid' });
    await hd.createTable('users', { id: { type: 'integer', primaryKey: true } });
    await hd.insert('users', [{ id: 1 }]);
    await hd.stop();
    fs.mkdirSync(path.join(dir, 'backups'));
    fs.mkdirSync(path.join(dir, 'uploads'));
    const ui = new WebUI({ port: 0, host: '127.0.0.1', dataDir: dir, noAuth: true });
    const port = await ui.start();
    try {
      const r = await req(port, 'GET', '/api/databases');
      const names = ((r.json && r.json.databases) || []).map(x => x.name);
      assert.ok(names.includes('appdir'), '真实目录库应在清单: ' + JSON.stringify(names));
      assert.ok(!names.includes('backups'), 'backups 不应枚举: ' + JSON.stringify(names));
      assert.ok(!names.includes('uploads'), 'uploads 不应枚举: ' + JSON.stringify(names));
    } finally { await ui.stop(); }
  });

  // ---------- A23-S9-03 data.rdb 目录形态同样被快照排除 ----------
  await t('A23-S9-03 data.rdb 目录不枚举、不可打开', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a23s9-03-'));
    fs.mkdirSync(path.join(dir, 'data.rdb'));
    fs.writeFileSync(path.join(dir, 'data.rdb', 'meta.json'), '{}');
    const ui = new WebUI({ port: 0, host: '127.0.0.1', dataDir: dir, noAuth: true });
    const port = await ui.start();
    try {
      const list = await req(port, 'GET', '/api/databases');
      assert.ok(!((list.json && list.json.databases) || []).some(x => x.name === 'data.rdb'), 'data.rdb 不应枚举');
      const open = await req(port, 'GET', '/api/tables?db=data.rdb');
      assert.notStrictEqual(open.status, 200, 'data.rdb 不应可打开: ' + open.status);
    } finally { await ui.stop(); }
  });

  // ---------- A23-S9-04 Bearer 失败达阈值后临时锁定 ----------
  await t('A23-S9-04 连续错误令牌达阈值后返回 429 临时锁定', async () => {
    const { ui, port } = await bootUi({ authToken: 'correct-token', noAuth: false });
    try {
      const first = await req(port, 'GET', '/api/databases', { Authorization: 'Bearer wrong-0' });
      assert.strictEqual(first.status, 401, '少量错误仍应 401: ' + first.status);
      const statuses = [];
      for (let i = 0; i < 10; i++) {
        const r = await req(port, 'GET', '/api/databases', { Authorization: 'Bearer wrong-' + i });
        statuses.push(r.status);
      }
      assert.ok(statuses.includes(429), '达阈值后应出现 429: ' + JSON.stringify(statuses));
      // 锁定窗口内正确令牌也被临时拒绝。
      const good = await req(port, 'GET', '/api/databases', { Authorization: 'Bearer correct-token' });
      assert.strictEqual(good.status, 429, '锁定期内正确令牌应被临时拒绝: ' + good.status);
    } finally { await ui.stop(); }
  });

  // ---------- A23-S9-05 白名单执行选项透传，不再静默丢弃 ----------
  await t('A23-S9-05 请求体 safety 等选项透传给 executeSQL', async () => {
    const { ui, port } = await bootUi();
    try {
      const drop = await req(port, 'POST', '/api/query', { 'Content-Type': 'application/json' },
        { db: 'demo', sql: 'DROP TABLE t', safety: false });
      assert.strictEqual(drop.status, 200, 'safety:false 应被采纳并放行 DROP: ' + drop.body);
      const after = await req(port, 'GET', '/api/tables?db=demo');
      assert.deepStrictEqual(after.json.tables, [], '表应已删除');
    } finally { await ui.stop(); }
  });

  // ---------- A23-S9-06 裸数组过滤值生成 IN ----------
  await t('A23-S9-06 数组过滤值生成 col IN (...) 而非等值拼接', async () => {
    const { srv, port, captured } = await captureServer();
    try {
      const c = new HttpJSQL({ port, host: '127.0.0.1', db: 'demo' });
      await c.find('t', { tags: [1, 2, 3] });
      const sql = JSON.parse(captured[0].body).sql;
      assert.ok(/`tags`\s+IN\s+\(1, 2, 3\)/.test(sql), 'SQL 应为 IN 多值: ' + sql);
      assert.ok(!/`tags`\s*=\s*'1,2,3'/.test(sql), '不得拼等值字符串: ' + sql);
    } finally { srv.close(); }
  });

  // ---------- A23-S9-07 响应中途重置不再永久 pending ----------
  await t('A23-S9-07 响应流中途重置在超时内 reject', async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"ok":true');
      setTimeout(() => req.socket.destroy(), 20);
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const c = new HttpJSQL({ port, host: '127.0.0.1', db: 'demo', timeoutMs: 300 });
    let settled = 'pending', err = null;
    const p = c.find('t', { a: 1 }).then(() => { settled = 'resolved'; }, e => { settled = 'rejected'; err = e; });
    await Promise.race([p, new Promise(r => setTimeout(r, 900))]);
    assert.strictEqual(settled, 'rejected', '中途重置应 reject，不再永久 pending');
    assert.ok(err && err.message, '拒绝应带错误信息');
    srv.close();
  });

  // ---------- A23-S9-08 空 2xx 按空结果解析，非 JSON 错误可诊断 ----------
  await t('A23-S9-08 空体解析为空结果，非 JSON 错误带状态/Content-Type', async () => {
    // 空 200
    const empty = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(); });
    await new Promise(r => empty.listen(0, '127.0.0.1', r));
    const ep = empty.address().port;
    const c1 = new HttpJSQL({ port: ep, host: '127.0.0.1', db: 'demo' });
    const r1 = await c1.find('t', { a: 1 });
    assert.deepStrictEqual(r1, [], '空 200 应解析为空结果数组');
    empty.close();
    // text/plain 200
    const plain = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('hello world');
    });
    await new Promise(r => plain.listen(0, '127.0.0.1', r));
    const pp = plain.address().port;
    const c2 = new HttpJSQL({ port: pp, host: '127.0.0.1', db: 'demo' });
    let msg = '';
    try { await c2.find('t', { a: 1 }); } catch (e) { msg = e.message; }
    assert.ok(!/invalid JSON/.test(msg), '不得再抛晦涩 invalid JSON: ' + msg);
    assert.ok(/200/.test(msg) && /text\/plain/.test(msg), '错误应带状态码与 Content-Type: ' + msg);
    plain.close();
  });

  // ---------- A23-S9-09 null/undefined 生成 IS NULL ----------
  await t('A23-S9-09 null/undefined 过滤值生成 IS NULL', async () => {
    const { srv, port, captured } = await captureServer();
    try {
      const c = new HttpJSQL({ port, host: '127.0.0.1', db: 'demo' });
      await c.find('t', { age: null });
      await c.find('t', { age: undefined });
      const s1 = JSON.parse(captured[0].body).sql;
      const s2 = JSON.parse(captured[1].body).sql;
      assert.ok(/`age`\s+IS NULL/.test(s1), 'null 应为 IS NULL: ' + s1);
      assert.ok(/`age`\s+IS NULL/.test(s2), 'undefined 应为 IS NULL: ' + s2);
      assert.ok(!/`age`\s*=\s*NULL/.test(s1) && !/`age`\s*=\s*NULL/.test(s2), '不得生成 = NULL');
    } finally { srv.close(); }
  });

  // ---------- A23-S9-10 对象类型过滤值报含列名/类型的明确错误 ----------
  await t('A23-S9-10 Date/RegExp/Buffer 过滤值报错含列名与类型', async () => {
    const { srv, port } = await captureServer();
    try {
      const c = new HttpJSQL({ port, host: '127.0.0.1', db: 'demo' });
      const cases = { Date: new Date('2024-01-01'), RegExp: /^a/, Buffer: Buffer.from('x') };
      for (const [name, val] of Object.entries(cases)) {
        let msg = '';
        try { await c.find('t', { created: val }); } catch (e) { msg = e.message; }
        assert.ok(msg, `${name} 应拒绝`);
        assert.ok(!/unsupported filter operator/.test(msg), '不得再报 operator undefined/0: ' + msg);
        assert.ok(/`created`/.test(msg) && new RegExp(name).test(msg), '错误应含列名与类型: ' + msg);
      }
    } finally { srv.close(); }
  });

  // ---------- A23-S9-11 createTable 标量列定义前置报错 ----------
  await t('A23-S9-11 标量/null 列定义拒绝并报错，不静默归一成 TEXT', async () => {
    const { srv, port, captured } = await captureServer();
    try {
      const c = new HttpJSQL({ port, host: '127.0.0.1', db: 'demo' });
      let msg = '';
      try { await c.createTable('x', { a: 1, b: true, c: null }); } catch (e) { msg = e.message; }
      assert.ok(/invalid column definition for `a`/.test(msg), '应报列名 a: ' + msg);
      assert.ok(/number/.test(msg), '应报实际类型 number: ' + msg);
      assert.strictEqual(captured.length, 0, '校验失败不应发请求');
    } finally { srv.close(); }
  });

  // ---------- A23-S9-12 insert([]) 不再本地短路成 affected:0 ----------
  await t('A23-S9-12 空批量插入明确报错，不伪装成写入 0 行', async () => {
    let hits = 0;
    const srv = http.createServer((req, res) => {
      hits++;
      res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}');
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const c = new HttpJSQL({ port, host: '127.0.0.1', db: 'demo' });
    let msg = '';
    try { await c.insert('t', []); } catch (e) { msg = e.message; }
    assert.ok(/non-empty array of rows/.test(msg), '应明确空批量未发送: ' + msg);
    assert.strictEqual(hits, 0, '空批量不得发请求');
    srv.close();
  });

  // ---------- A23-S9-13 构造期校验 port/host ----------
  await t('A23-S9-13 端口 0 保留，非法端口/主机构造期报错', () => {
    const ok = new HttpJSQL({ port: 0, host: '127.0.0.1' });
    assert.strictEqual(ok.port, 0, '端口 0 应保留为临时端口');
    assert.throws(() => new HttpJSQL({ port: 'abc' }), /invalid port/);
    assert.throws(() => new HttpJSQL({ port: -5 }), /invalid port/);
    assert.throws(() => new HttpJSQL({ port: 70000 }), /invalid port/);
    assert.throws(() => new HttpJSQL({ host: '   ' }), /invalid host/);
  });

  // ---------- A23-S9-14 错误体读取有上限，不整体进 Error ----------
  await t('A23-S9-14 非 2xx 错误体截断到 4KB 以内', async () => {
    const big = 'X'.repeat(200 * 1024);
    const srv = http.createServer((req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/html' }); res.end(big);
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const c = new HttpJSQL({ port, host: '127.0.0.1', db: 'demo' });
    let msg = '';
    try { await c.find('t', { a: 1 }); } catch (e) { msg = e.message; }
    assert.ok(/HTTP 500/.test(msg), '错误应带状态码: ' + msg.slice(0, 60));
    assert.ok(msg.length <= 4096 + 64, '错误体应截断，消息长度 ' + msg.length);
    srv.close();
  });

  // ---------- A23-S9-15 非法库名 400，合法名不存在 404 ----------
  await t('A23-S9-15 非法库名回 400，合法名不存在回 404', async () => {
    const { ui, port } = await bootUi();
    try {
      for (const u of ['/api/tables?db=demo%27', '/api/tables?db=demo%20x', '/api/tables?db=%00']) {
        const r = await req(port, 'GET', u);
        assert.strictEqual(r.status, 400, `非法库名应 400: ${u} -> ${r.status}`);
      }
      const missing = await req(port, 'GET', '/api/tables?db=123');
      assert.strictEqual(missing.status, 404, '合法名不存在应 404: ' + missing.status);
      // /api/query 同口径
      const qBad = await req(port, 'POST', '/api/query', { 'Content-Type': 'application/json' },
        { db: "demo'", sql: 'SELECT 1' });
      assert.strictEqual(qBad.status, 400, 'query 非法库名应 400: ' + qBad.status);
      const qMissing = await req(port, 'POST', '/api/query', { 'Content-Type': 'application/json' },
        { db: '123', sql: 'SELECT 1' });
      assert.strictEqual(qMissing.status, 404, 'query 合法名不存在应 404: ' + qMissing.status);
    } finally { await ui.stop(); }
  });

  // ---------- A23-S9-16 JSON 响应统一声明 charset=utf-8 ----------
  await t('A23-S9-16 JSON/错误响应 Content-Type 带 charset=utf-8', async () => {
    const { ui, port } = await bootUi();
    try {
      const health = await req(port, 'GET', '/health');
      const list = await req(port, 'GET', '/api/databases');
      const missing = await req(port, 'GET', '/nope');
      for (const r of [health, list, missing]) {
        assert.ok(/charset=utf-8/i.test(r.headers['content-type']), 'CT 应含 charset: ' + r.headers['content-type']);
      }
    } finally { await ui.stop(); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
  console.error('[FAIL] unexpected exception: ' + ((e && e.stack) || e));
  process.exit(1);
});
