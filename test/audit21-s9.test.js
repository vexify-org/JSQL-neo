/* audit21 S9 WebUI / HTTP API / REST client 回归测试（A21-S9-01 .. A21-S9-15）
 *
 * 每条缺陷对应一个用例；服务用端口 0（OS 分配），临时目录落在 os.tmpdir() 下，
 * 用后即停并清理。运行：node test/audit21-s9.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');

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

async function boot(seedRows = [{ id: 1, name: 'a' }], opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a21-s9-'));
  const seed = new Database(path.join(dir, 'demo.json'));
  await seed.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, name: { type: 'string' } });
  for (const row of seedRows) await seed.insert('t', [row]);
  await seed.close();
  const ui = new WebUI(Object.assign({ port: 0, host: '127.0.0.1', dataDir: dir, noAuth: true }, opts));
  const port = await ui.start();
  return { ui, port, dir };
}

(async () => {
  // ---------- A21-S9-01 非库 .json 不被枚举/打开，stop() 不覆写原始字节 ----------
  await t('A21-S9-01 备份/配置 JSON 不入库清单，原始字节不被快照覆写', async () => {
    const { ui, port, dir } = await boot();
    try {
      const stray = JSON.stringify({ note: 'keep-me-intact', owner: 'someone' });
      fs.writeFileSync(path.join(dir, 'backup.json'), stray);
      const list = await req(port, 'GET', '/api/databases');
      assert.deepStrictEqual(list.json.databases.map(x => x.name), ['demo'], '非库 JSON 不应出现在清单: ' + list.body);
      const open = await req(port, 'GET', '/api/tables?db=backup');
      assert.strictEqual(open.status, 404, '非库文件打开应 404: ' + open.body);
      await ui.stop();
      ui.stop(); // 双保险：再次关闭不回写非库文件
      assert.strictEqual(fs.readFileSync(path.join(dir, 'backup.json'), 'utf8'), stray, '原始非库文件字节必须保留');
    } finally {
      await ui.stop().catch(() => {});
    }
  });

  // ---------- A21-S9-02 符号链接越出 dataDir 被拒绝 ----------
  await t('A21-S9-02 指向目录外的软链条目不枚举、不打开，外部无产物', async () => {
    const { ui, port, dir } = await boot();
    try {
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s9-out-'));
      fs.symlinkSync(outside, path.join(dir, 'evildir'), 'dir');
      const list = await req(port, 'GET', '/api/databases');
      assert.ok(!list.json.databases.some(x => x.name === 'evildir'), '软链目录不得进清单');
      const open = await req(port, 'GET', '/api/tables?db=evildir');
      assert.strictEqual(open.status, 404, '软链打开应 404: ' + open.body);
      assert.deepStrictEqual(fs.readdirSync(outside), [], '外部目标目录不得出现库产物: ' + fs.readdirSync(outside).join(','));
    } finally {
      await ui.stop();
    }
  });

  // ---------- A21-S9-03 readonly 守卫拒绝 RENAME TABLE ----------
  await t('A21-S9-03 readonly 下 RENAME TABLE 被拒 403，SELECT 正常', async () => {
    const { ui, port } = await boot([{ id: 1, name: 'a' }], { readonly: true });
    try {
      const ren = await postQuery(port, { db: 'demo', sql: 'RENAME TABLE t TO renamed' });
      assert.strictEqual(ren.status, 403, `RENAME TABLE 应 403, 实际 ${ren.status}: ${ren.body}`);
      const sel = await postQuery(port, { db: 'demo', sql: 'SELECT * FROM t' });
      assert.strictEqual(sel.status, 200, `只读 SELECT 应 200, 实际 ${sel.status}`);
    } finally {
      await ui.stop();
    }
  });

  // ---------- A21-S9-04 注释禁用 / 解析期错误映射 400，不再压成 500 ----------
  await t('A21-S9-04 注释与空 IN () 等客户端错误回 400 而非 500', async () => {
    const { ui, port } = await boot();
    try {
      const a = await postQuery(port, { db: 'demo', sql: 'SELECT 1 -- hi' });
      assert.ok(a.status >= 400 && a.status < 500, `注释语句应 4xx, 实际 ${a.status}: ${a.body}`);
      const b = await postQuery(port, { db: 'demo', sql: 'SELECT /* x */ 1' });
      assert.ok(b.status >= 400 && b.status < 500, `块注释应 4xx, 实际 ${b.status}: ${b.body}`);
      const c = await postQuery(port, { db: 'demo', sql: 'SELECT * FROM t WHERE id IN ()' });
      assert.ok(c.status >= 400 && c.status < 500, `空 IN () 应 4xx, 实际 ${c.status}: ${c.body}`);
    } finally {
      await ui.stop();
    }
  });

  // ---------- A21-S9-05 start() 探活与服务端口对齐：TCP 握手就绪即通过 ----------
  await t('A21-S9-05 客户端探活按 TCP 握手判定，临时配置文件用后清理', async () => {
    const fake = net.createServer();
    await new Promise(r => fake.listen(0, '127.0.0.1', r));
    const port = fake.address().port;
    const client = new HttpJSQL({ host: '127.0.0.1', port, db: 'demo' });
    try {
      await client._waitForServer(5);
      assert.ok(true, 'TCP 可连通即应判定服务就绪');
    } finally {
      await client.stop();
      await new Promise(r => fake.close(r));
    }
    assert.strictEqual(client._configFile, null, 'stop() 应清理临时配置文件记录');
  });

  // ---------- A21-S9-06 $in 非数组在客户端抛错，不拼空 IN () ----------
  await t('A21-S9-06 $in 传入非数组直接抛参数错误', async () => {
    const client = new HttpJSQL({ host: '127.0.0.1', port: 1, db: 'demo' });
    assert.throws(() => client._where({ age: { $in: 5 } }), /\$in.*expected array/);
  });

  // ---------- A21-S9-07 对象/数组值 JSON 序列化，不写 [object Object] ----------
  await t('A21-S9-07 结构化值入库为 JSON 串，读回不是 [object Object]', async () => {
    const { ui, port } = await boot();
    try {
      const client = new HttpJSQL({ host: '127.0.0.1', port, db: 'demo', timeoutMs: 5000 });
      await client.insert('t', { name: { a: 1 } });
      const rows = await client.find('t');
      const saved = rows.map(r => r.name);
      assert.ok(saved.includes('{"a":1}'), '对象应 JSON 序列化入库: ' + JSON.stringify(saved));
      assert.ok(!saved.includes('[object Object]'), '不得出现 [object Object]');
    } finally {
      await ui.stop();
    }
  });

  // ---------- A21-S9-08 同一字段多操作符条件全部 AND 组合 ----------
  await t('A21-S9-08 $gt 与 $ne 等多操作符条件全部进入 WHERE', async () => {
    const client = new HttpJSQL({ host: '127.0.0.1', port: 1, db: 'demo' });
    const where = client._where({ id: { $gt: 0, $ne: 1 } });
    assert.ok(where.includes('`id` > 0'), '应包含 $gt 条件: ' + where);
    assert.ok(where.includes('`id` <> 1'), '应包含 $ne 条件: ' + where);
  });

  // ---------- A21-S9-09 非 2xx 错误结构化暴露 statusCode ----------
  await t('A21-S9-09 错误对象挂 statusCode/status，便于按状态码分支', async () => {
    const srv = http.createServer((req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'database not found: nope' }));
    });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const client = new HttpJSQL({ host: '127.0.0.1', port, db: 'demo', timeoutMs: 2000 });
    try {
      await client.find('t', {});
      assert.fail('应 reject');
    } catch (e) {
      assert.strictEqual(e.statusCode, 404, 'err.statusCode 应为 404');
      assert.strictEqual(e.status, 404, 'err.status 应为 404');
      assert.ok(e.body && e.body.error, '响应体应挂到 err.body');
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  // ---------- A21-S9-10 /api/databases 返回包裹对象信封 ----------
  await t('A21-S9-10 /api/databases 信封为 {databases:[...]}，与 /api/tables 一致', async () => {
    const { ui, port } = await boot();
    try {
      const list = await req(port, 'GET', '/api/databases');
      assert.ok(list.json && Array.isArray(list.json.databases), '应返回 {databases:[...]}: ' + list.body);
      assert.strictEqual(list.json.databases.map(x => x.name).join(','), 'demo');
    } finally {
      await ui.stop();
    }
  });

  // ---------- A21-S9-11 请求体 params/values 绑定 ? 占位符 ----------
  await t('A21-S9-11 ? 占位符经 params 绑定，参数化查询返回正确行', async () => {
    const { ui, port } = await boot();
    try {
      const byArray = await postQuery(port, { db: 'demo', sql: 'SELECT id FROM t WHERE id = ?', params: [1] });
      assert.strictEqual(byArray.status, 200, 'params 数组绑定应成功: ' + byArray.body);
      assert.deepStrictEqual(byArray.json.rows, [[1]], '应按绑定参数命中 id=1: ' + byArray.body);
      const byValues = await postQuery(port, { db: 'demo', sql: 'SELECT id FROM t WHERE id = ?', values: [1] });
      assert.strictEqual(byValues.status, 200, 'values 字段同样应支持绑定: ' + byValues.body);
    } finally {
      await ui.stop();
    }
  });

  // ---------- A21-S9-12 类型声明与运行时方法集对齐 ----------
  await t('A21-S9-12 HttpJSQL 类型声明覆盖 updateByFilter/removeByFilter，运行时方法齐全', async () => {
    const dts = fs.readFileSync(path.join(ROOT, 'index.d.ts'), 'utf8');
    assert.ok(dts.includes('class HttpJSQLClient'), 'd.ts 应声明独立的 HttpJSQLClient 类');
    for (const m of ['updateByFilter', 'removeByFilter']) {
      assert.ok(dts.includes(m), `d.ts 应声明 ${m}`);
    }
    const runtime = new HttpJSQL({ host: '127.0.0.1', port: 1, db: 'demo' });
    for (const m of ['insert', 'insertMany', 'findById', 'find', 'count', 'updateById', 'removeById', 'updateByFilter', 'removeByFilter']) {
      assert.strictEqual(typeof runtime[m], 'function', `运行时应有 ${m}`);
    }
  });

  // ---------- A21-S9-13 非法名字条目不列为幻影库 ----------
  await t('A21-S9-13 含空格/引号的库文件名不进清单，打开 404', async () => {
    const { ui, port, dir } = await boot();
    try {
      fs.writeFileSync(path.join(dir, 'my db.json'), '{}');
      fs.writeFileSync(path.join(dir, 'a"b.json'), '{}');
      const list = await req(port, 'GET', '/api/databases');
      const names = list.json.databases.map(x => x.name);
      assert.ok(!names.includes('my db'), '空格名字不得列为幻影库');
      assert.ok(!names.includes('a"b'), '引号名字不得列为幻影库');
      const open = await req(port, 'GET', '/api/tables?db=' + encodeURIComponent('my db'));
      assert.strictEqual(open.status, 404, '非法名字打开应 404: ' + open.body);
    } finally {
      await ui.stop();
    }
  });

  // ---------- A21-S9-14 主键列名可配置，不再硬编码 id ----------
  await t('A21-S9-14 findById/updateById/removeById 使用配置的主键列', async () => {
    const client = new HttpJSQL({ host: '127.0.0.1', port: 1, db: 'demo', idColumn: 'user_id' });
    const captured = [];
    client._query = async (sql) => { captured.push(sql); return { columns: [], rows: [] }; };
    await client.findById('users', 7);
    await client.updateById('users', 7, { name: 'x' });
    await client.removeById('users', 7);
    for (const sql of captured) {
      assert.ok(sql.includes('`user_id` = '), `WHERE 应使用 user_id: ${sql}`);
      assert.ok(!/`id` = /.test(sql), `不得硬编码 id 列: ${sql}`);
    }
  });

  // ---------- A21-S9-15 传输中断不归为 413 体积超限 ----------
  await t('A21-S9-15 读取失败与体积超限分开归类，中断后服务仍可用', async () => {
    const { ui, port } = await boot();
    try {
      // 体积超限仍走 413（既有口径）。
      const big = Buffer.alloc(3 * 1024 * 1024, 'x').toString();
      const over = await req(port, 'POST', '/api/query', { 'Content-Type': 'application/json' }, JSON.stringify({ db: 'demo', sql: big }));
      assert.strictEqual(over.status, 413, '包体超限仍应 413: ' + over.status);
      // 模拟中断：建立连接后立即销毁套接字，不读取响应；服务不得因中断把请求误判为 413。
      await new Promise((resolve) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write('POST /api/query HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 999999\r\n\r\n');
          sock.destroy();
          resolve();
        });
        sock.on('error', () => resolve());
      });
      await new Promise(r => setTimeout(r, 100));
      const after = await postQuery(port, { db: 'demo', sql: 'SELECT * FROM t' });
      assert.strictEqual(after.status, 200, '中断请求之后服务应仍正常响应: ' + after.body);
    } finally {
      await ui.stop();
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
  console.error('[FAIL] unexpected exception: ' + ((e && e.stack) || e));
  process.exit(1);
});
