/* audit22 S15 回归测试（A22-S15-02/03/04/05/06/08/09/13/15/16）
 *
 * 只用 Node 内置模块 + 本 worktree 源码；WebUI 起临时动态端口（port 0），
 * 数据落在 os.tmpdir() 临时目录，用例结束关闭服务并清理目录。
 *
 * 运行：node test/audit22-s15.test.js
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
const { executeSQL } = require(path.join(ROOT, 'lib/sql.js'));

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok - ' + name);
  } catch (e) {
    failed++;
    console.error('not ok - ' + name + '\n  ' + ((e && e.stack) || e));
  }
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
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: text, json });
      });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

async function bootWebUI(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a22-s15-'));
  const seed = new Database(path.join(dir, 'demo.json'));
  await seed.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, name: { type: 'string' } });
  await seed.insert('t', { id: 1, name: 'a' });
  await seed.stop();
  const ui = new WebUI(Object.assign({ port: 0, host: '127.0.0.1', dataDir: dir }, opts));
  const port = await ui.start();
  return { ui, port, dir };
}

(async () => {
  // ---------- A22-S15-02 配置令牌后控制台 SPA HTML 不得免鉴权下发 ----------
  await t('A22-S15-02 匿名 GET / 在 authToken 开启时回 401，不下发 SPA HTML', async () => {
    const { ui, port } = await bootWebUI({ authToken: 'secret123' });
    try {
      const anon = await req(port, 'GET', '/');
      assert.strictEqual(anon.status, 401, '匿名根路径应 401，实际 ' + anon.status);
      assert.ok(!anon.body.startsWith('<!DOCTYPE html>'), '不应下发控制台 HTML');
      const authed = await req(port, 'GET', '/', { Authorization: 'Bearer secret123' });
      assert.strictEqual(authed.status, 200, '带正确令牌应 200');
      assert.ok(authed.body.startsWith('<!DOCTYPE html>'), '令牌通过后下发控制台页面');
    } finally { await ui.stop(); }
  });

  // ---------- A22-S15-03 未配 allowOrigin 时不反射任意第三方 Origin ----------
  await t('A22-S15-03 未配置 allowOrigin 时 ACAO 不回显第三方 Origin；显式白名单才回写', async () => {
    const { ui, port } = await bootWebUI({ authToken: 'secret123' });
    try {
      const pre = await req(port, 'OPTIONS', '/api/databases', { Origin: 'https://evil.example', 'Access-Control-Request-Method': 'GET' });
      assert.strictEqual(pre.headers['access-control-allow-origin'], undefined, '预检不应反射 evil Origin');
      const g = await req(port, 'GET', '/api/databases', { Origin: 'https://evil.example', Authorization: 'Bearer wrong' });
      assert.strictEqual(g.headers['access-control-allow-origin'], undefined, 'GET 不应反射 evil Origin');
    } finally { await ui.stop(); }

    const whitelist = 'https://good.example';
    const { ui: ui2, port: port2 } = await bootWebUI({ noAuth: true, allowOrigin: whitelist });
    try {
      const r = await req(port2, 'GET', '/api/databases', { Origin: 'https://any.example' });
      assert.strictEqual(r.headers['access-control-allow-origin'], whitelist, '显式白名单原样回写');
    } finally { await ui2.stop(); }
  });

  // ---------- A22-S15-04 noAuth 与 authToken 同配时 noAuth 优先放行 ----------
  await t('A22-S15-04 noAuth:true 整体关闭鉴权，匿名请求 200', async () => {
    const { ui, port } = await bootWebUI({ noAuth: true, authToken: 'secret123' });
    try {
      const r = await req(port, 'GET', '/api/databases', {});
      assert.strictEqual(r.status, 200, 'noAuth 下匿名访问应放行，实际 ' + r.status + ' ' + r.body);
    } finally { await ui.stop(); }
  });

  // ---------- A22-S15-05 Database 提供 table() 表名绑定访问器 ----------
  await t('A22-S15-05 db.table(name) 门面存在且 insert/insertMany/find 委托到标准 DML', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, name TEXT)');
    assert.strictEqual(typeof db.table, 'function');
    const fac = db.table('t');
    assert.strictEqual(typeof fac.insert, 'function');
    assert.strictEqual(typeof fac.insertMany, 'function');
    assert.strictEqual(typeof fac.find, 'function');
    await fac.insert({ id: 1, name: 'a' });
    await fac.insertMany([{ id: 2, name: 'b' }, { id: 3, name: 'c' }]);
    const rows = await fac.find({});
    assert.strictEqual(rows.length, 3);
    await db.stop();
  });

  // ---------- A22-S15-06 update() 运行时签名 (table, filter, updates)，文档示例对齐 ----------
  await t('A22-S15-06 update(table, filter, updates) 语义正确，api-reference 示例参数顺序一致', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE users(id INT, name TEXT, age INT)');
    await executeSQL(db, "INSERT INTO users VALUES (1,'a',26),(2,'b',30)");
    // 与修正后文档示例一致：第二参=过滤条件，第三参=待改字段。
    await db.update('users', { age: 26 }, { name: 'Dave' });
    const after = (await db.query('SELECT * FROM users ORDER BY id')).raw;
    assert.strictEqual(after.find(r => r.id === 1).name, 'Dave', 'age=26 的行应被改为 Dave');
    assert.strictEqual(after.find(r => r.id === 2).name, 'b', '未命中行不应改动');
    await db.stop();

    const doc = fs.readFileSync(path.join(ROOT, 'doc/api-reference.md'), 'utf8');
    assert.ok(!/db\.update\('users',\s*\{\s*name:\s*'Dave'\s*\}/.test(doc), '文档不得再出现参数互换的 update 示例');
    assert.ok(doc.includes("db.update('users', { age: 26 }, { name: 'Dave' })"), '文档应包含与运行时签名一致的示例');
  });

  // ---------- A22-S15-08 SHOW GRANTS 不为幽灵用户伪造 GRANT ALL 行 ----------
  await t('A22-S15-08 不存在用户 SHOW GRANTS 报 1141，当前用户回授权行', async () => {
    const db = new Database(':memory:');
    let ghost;
    try {
      await executeSQL(db, "SHOW GRANTS FOR 'ghost_nobody'@'127.0.0.1'");
      assert.fail('幽灵用户 SHOW GRANTS 应抛错');
    } catch (e) {
      ghost = e;
    }
    assert.strictEqual(ghost.code, 1141, '错误码应为 1141，实际 ' + ghost.code);
    assert.ok(/no such grant/i.test(ghost.message));

    const cur = await executeSQL(db, "SHOW GRANTS FOR 'root'@'%'");
    assert.strictEqual(cur.ok, true);
    assert.ok(String(cur.rows[0]).includes('GRANT ALL PRIVILEGES'));
    await db.stop();
  });

  // ---------- A22-S15-09 USE 不存在的库报 1049，已附加库可切换 ----------
  await t('A22-S15-09 USE 未知库报 1049 Unknown database；附加库切换成功', async () => {
    const db = new Database(':memory:');
    const other = new Database(':memory:');
    db.attach('other', other);

    let missing;
    try {
      await executeSQL(db, 'USE ghost_database_xyz');
      assert.fail('USE 未知库应抛错');
    } catch (e) {
      missing = e;
    }
    assert.strictEqual(missing.code, 1049, '错误码应为 1049，实际 ' + missing.code);
    assert.ok(/Unknown database/i.test(missing.message));

    const ok = await executeSQL(db, 'USE other');
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.database, 'other');
    await db.stop();
    await other.stop();
  });

  // ---------- A22-S15-13 SHOW CREATE DATABASE/USER 不再误判为 TABLE ----------
  await t('A22-S15-13 SHOW CREATE DATABASE/USER 按对象类型识别，错误不再要求 TABLE', async () => {
    const db = new Database(':memory:');
    const cases = [
      { sql: "SHOW CREATE DATABASE d1", expectCode: 1049 },
      { sql: "SHOW CREATE USER 'ghost_x'@'%'", expectCode: 1141 },
    ];
    for (const c of cases) {
      try {
        await executeSQL(db, c.sql);
        assert.fail(c.sql + ' 应抛错');
      } catch (e) {
        assert.strictEqual(e.code, c.expectCode, c.sql + ' 错误码应为 ' + c.expectCode);
        assert.ok(!/Expected TABLE/i.test(e.message), '报错不应指向 TABLE：' + e.message);
      }
    }
    const userOk = await executeSQL(db, "SHOW CREATE USER 'root'@'%'");
    assert.strictEqual(userOk.type, 'showCreateUser');
    assert.ok(Array.isArray(userOk.rows));
    await db.stop();
  });

  // ---------- A22-S15-15 FLUSH 族命令被识别并成功返回 ----------
  await t('A22-S15-15 FLUSH PRIVILEGES/TABLES/STATUS/LOGS 不再被词法层拒绝', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT)');
    for (const sql of ['FLUSH PRIVILEGES', 'FLUSH TABLES', 'FLUSH STATUS', 'FLUSH LOGS']) {
      const r = await executeSQL(db, sql);
      assert.strictEqual(r.ok, true, sql + ' 应成功');
      assert.strictEqual(r.type, 'flush', sql + ' 类型应为 flush');
    }
    await db.stop();
  });

  // ---------- A22-S15-16 维护类 TABLE 命令返回 Op/Msg 结果集 ----------
  await t('A22-S15-16 ANALYZE/OPTIMIZE/REPAIR/CHECK/CHECKSUM TABLE 返回标准结果集', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT)');
    const stmts = ['ANALYZE TABLE t', 'OPTIMIZE TABLE t', 'REPAIR TABLE t', 'CHECK TABLE t', 'CHECKSUM TABLE t'];
    for (const sql of stmts) {
      const r = await executeSQL(db, sql);
      assert.strictEqual(r.ok, true, sql + ' 应成功');
      assert.deepStrictEqual(r.columns, ['Table', 'Op', 'Msg_type', 'Msg_text']);
      assert.strictEqual(r.rows[0][0], 't');
      assert.strictEqual(r.rows[0][2], 'status');
    }
    await db.stop();
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
