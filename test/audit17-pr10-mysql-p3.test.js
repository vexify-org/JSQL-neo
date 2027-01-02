/* audit17 PR10 回归测试：MySQL 协议 P3 五条（U3-09..U3-13）
   U3-09 SHOW GRANTS FOR CURRENT_USER / CURRENT_USER() / 'u'@'h' 不再 1064；
   U3-10 多语句默认关闭时，1172 的 near/statement 上下文指向本次 SQL 而非上一条语句；
   U3-11 @@version 等列名/默认值、SHOW STATUS 非空、mysql.user.password 恒空串；
   U3-12 safety 拦截归 1175；无 WHERE 警告进 OK 包 Warnings 与 SHOW WARNINGS；
   U3-13 JSON 注入口径：JS 对象需 JSON.stringify（驱动行为，文档说明），直连 API 对象入参可序列化，读回对象一致。
   经 mysql2 真实驱动直连 createMysqlServer；驱动缺失则整组 skip。 */
const path = require('path');
const net = require('net');
const fs = require('fs');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const { createMysqlServer } = require(path.join(ROOT, 'lib', 'mysql_server.js'));
const { Database, executeSQL } = require(path.join(ROOT, 'index.js'));

let mysql = null;
try { mysql = require('mysql2/promise'); } catch { mysql = null; }

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}
async function freePort() {
  return await new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function start(opts = {}) {
  const port = await freePort();
  const srv = createMysqlServer(Object.assign({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true }, opts));
  await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
  const connOpts = { host: '127.0.0.1', port, user: opts.auth ? Object.keys(opts.auth)[0] : 'root' };
  if (opts.auth) connOpts.password = opts.auth[connOpts.user].password;
  return { srv, port, connOpts };
}

(async () => {
  if (!mysql) { console.log('skipped: mysql2 驱动不在 NODE_PATH'); return; }

  // --- 1) U3-09 / U3-10 / U3-11（无 auth 部分） ---
  {
    const { srv, connOpts } = await start();
    const c = await mysql.createConnection(connOpts);
    try {
      await t('audit17 U3-09 SHOW GRANTS FOR CURRENT_USER / CURRENT_USER() / 指定用户均可解析并返回授权行', async () => {
        for (const q of ['SHOW GRANTS FOR CURRENT_USER', 'SHOW GRANTS FOR CURRENT_USER()', "SHOW GRANTS FOR 'app'@'%'"]) {
          const [rows, fields] = await c.query(q);
          assert.strictEqual(rows.length, 1, q + ' 应返回 1 行授权: ' + JSON.stringify(rows));
          const vals = fields.map((f, i) => rows[0][f.name] !== undefined ? rows[0][f.name] : Object.values(rows[0])[i]);
          assert.ok(/^GRANT ALL PRIVILEGES ON \*\.\* TO /.test(String(vals[0])), q + ' 授权内容异常: ' + JSON.stringify(rows));
        }
      });

      await t('audit17 U3-10 多语句关闭时 1172 上下文指向当前 SQL，不引用上一条语句', async () => {
        const [rs] = await c.query('SELECT 1 AS x');
        assert.strictEqual(Number(rs[0].x), 1);
        let err = null;
        try {
          await c.query("CREATE TABLE m1 (id INT); INSERT INTO m1 VALUES (1); SELECT * FROM m1");
        } catch (e) { err = e; }
        assert.ok(err, '多语句默认关闭应抛错');
        assert.strictEqual(err.errno, 1172, '错误码应为 1172，实际 ' + err.errno);
        const msg = String(err.sqlMessage || err.message);
        assert.ok(/CREATE TABLE m1/.test(msg), 'near 片段应指向当前多语句: ' + msg);
        assert.ok(!/SELECT 1 AS x/.test(msg), '不应残留上一条语句内容: ' + msg);
        assert.ok(/\(statement 1\/3: CREATE TABLE m1/.test(msg), '应标注当前批次 1/3 片段: ' + msg);
      });

      await t('audit17 U3-11 @@ 变量列名/默认值、SHOW STATUS 非空', async () => {
        const [vRows, vFields] = await c.query('SELECT @@version');
        assert.strictEqual(vFields[0].name, '@@version', '列名应保留 @@version: ' + vFields[0].name);
        assert.ok(vRows[0]['@@version'], '@@version 非空');
        const [hRows, hFields] = await c.query('SELECT @@hostname, @@max_connections, @@sql_mode, @@tx_isolation');
        assert.strictEqual(hFields[0].name, '@@hostname');
        assert.ok(String(hRows[0]['@@hostname']).length > 0, '@@hostname 应非空');
        assert.strictEqual(Number(hRows[0]['@@max_connections']), 151, '@@max_connections 应为 151');
        assert.ok(/STRICT_TRANS_TABLES/.test(String(hRows[0]['@@sql_mode'])), '@@sql_mode 应为合理默认值: ' + hRows[0]['@@sql_mode']);
        assert.strictEqual(String(hRows[0]['@@tx_isolation']).toUpperCase(), 'REPEATABLE-READ');
        const [st] = await c.query('SHOW STATUS');
        assert.ok(Array.isArray(st) && st.length >= 3, 'SHOW STATUS 应返回状态项: ' + JSON.stringify(st));
        assert.ok(st.every(r => r.Variable_name && r.Value !== undefined));
        const [stLike] = await c.query("SHOW STATUS LIKE 'Uptime'");
        assert.strictEqual(stLike.length, 1, 'SHOW STATUS LIKE 应过滤: ' + JSON.stringify(stLike));
        assert.strictEqual(stLike[0].Variable_name, 'Uptime');
        const [varRows] = await c.query("SHOW VARIABLES LIKE 'hostname'");
        assert.strictEqual(varRows.length, 1);
        assert.ok(String(varRows[0].Value).length > 0);
      });
    } finally {
      try { await c.end(); } catch { /* 忽略 */ }
      await new Promise((r) => srv.close(() => r()));
    }
  }

  // --- 2) U3-11 mysql.user.password 恒空串（带 auth 的服务） ---
  await t('audit17 U3-11 mysql.user 的 password 列恒空串（既不 null 也不回显真实口令）', async () => {
    const { srv, connOpts } = await start({ noAuth: false, auth: { admin: { password: 's3cret', databases: ['*'] } } });
    const c = await mysql.createConnection(connOpts);
    try {
      const [rows] = await c.query('SELECT User, Host, password FROM mysql.user');
      assert.strictEqual(rows.length, 1, '应列出 1 个用户: ' + JSON.stringify(rows));
      assert.strictEqual(rows[0].User, 'admin');
      assert.strictEqual(rows[0].password, '', 'password 应为空串，实际 ' + JSON.stringify(rows[0].password));
      assert.ok(!JSON.stringify(rows).includes('s3cret'), '不得回显真实口令');
    } finally {
      try { await c.end(); } catch { /* 忽略 */ }
      await new Promise((r) => srv.close(() => r()));
    }
  });

  // --- 3) U3-12 safety 拦截 1175 + 无 WHERE 警告客户端可见 ---
  {
    const safe = await start({ safety: true });
    const sc = await mysql.createConnection(safe.connOpts);
    try {
      await t('audit17 U3-12 safety:true 下无 WHERE UPDATE/DELETE/TRUNCATE 拦截错误码为 1175', async () => {
        await sc.query('CREATE TABLE sw (id INT PRIMARY KEY, v INT)');
        await sc.query('INSERT INTO sw VALUES (1, 10), (2, 20)');
        for (const [sql, re] of [['UPDATE sw SET v = 0', /UPDATE without WHERE/], ['DELETE FROM sw', /DELETE without WHERE/], ['TRUNCATE sw', /TRUNCATE/]]) {
          let err = null;
          try { await sc.query(sql); } catch (e) { err = e; }
          assert.ok(err, sql + ' 应被拦截');
          assert.strictEqual(err.errno, 1175, sql + ' 应为 1175，实际 ' + err.errno + ' ' + err.code);
          assert.ok(re.test(err.sqlMessage || err.message), '消息应保留原因: ' + err.sqlMessage);
        }
        const [cnt] = await sc.query('SELECT COUNT(*) AS c FROM sw');
        assert.strictEqual(Number(cnt[0].c), 2, '拦截后数据不应变化');
      });
    } finally {
      try { await sc.end(); } catch { /* 忽略 */ }
      await new Promise((r) => safe.srv.close(() => r()));
    }

    const open = await start();
    const oc = await mysql.createConnection(open.connOpts);
    try {
      await t('audit17 U3-12 默认放行时无 WHERE UPDATE 警告进客户端（OK Warnings + SHOW WARNINGS）', async () => {
        await oc.query('CREATE TABLE sw2 (id INT, v INT)');
        await oc.query('INSERT INTO sw2 VALUES (1, 1), (2, 2)');
        const [res] = await oc.query('UPDATE sw2 SET v = 7');
        assert.strictEqual(res.affectedRows, 2);
        assert.strictEqual(res.warningStatus, 1, 'OK 包 warningStatus 应为 1，实际 ' + res.warningStatus);
        assert.ok(/Warnings: 1/.test(String(res.info || '')), 'info 应带 Warnings: 1: ' + res.info);
        const [warns] = await oc.query('SHOW WARNINGS');
        assert.strictEqual(warns.length, 1, 'SHOW WARNINGS 应返回 1 条: ' + JSON.stringify(warns));
        assert.strictEqual(warns[0].Level, 'Warning');
        assert.strictEqual(Number(warns[0].Code), 1175);
        assert.ok(/UPDATE without WHERE/.test(warns[0].Message), '警告文案: ' + warns[0].Message);
        // 下一条无警告语句应清空本次告警
        const [sel] = await oc.query('SELECT COUNT(*) AS c FROM sw2');
        assert.strictEqual(Number(sel[0].c), 2);
        const [warns2] = await oc.query('SHOW WARNINGS');
        assert.strictEqual(warns2.length, 0, '后续正常语句后 SHOW WARNINGS 应为空: ' + JSON.stringify(warns2));
      });
    } finally {
      try { await oc.end(); } catch { /* 忽略 */ }
      await new Promise((r) => open.srv.close(() => r()));
    }
  }

  // --- 4) U3-13 JSON 参数口径 ---
  {
    const { srv, connOpts } = await start();
    const c = await mysql.createConnection(connOpts);
    try {
      await t('audit17 U3-13 JSON 列：JSON.stringify 入参往返为对象；直连 API 对象入参自动序列化；文档写明口径', async () => {
        const doc = fs.readFileSync(path.join(ROOT, 'doc', 'mysql.md'), 'utf8');
        assert.ok(/JSON columns and parameter binding/.test(doc), 'doc/mysql.md 应说明 JSON 列参数绑定口径');
        assert.ok(/JSON\.stringify/.test(doc), '文档应写明对象需 JSON.stringify');
        await c.query('CREATE TABLE tj (id INT, js JSON)');
        const obj = { name: 'A', n: 3, nested: [1, 2] };
        await c.query('INSERT INTO tj (id, js) VALUES (?, ?)', [1, JSON.stringify(obj)]);
        const [rows] = await c.query('SELECT id, js FROM tj WHERE id = 1');
        assert.strictEqual(typeof rows[0].js, 'object', 'mysql2 读回 JSON 列应为对象: ' + typeof rows[0].js);
        assert.deepStrictEqual(rows[0].js, obj, '往返对象应保持一致');
        // 直连 API（非 mysql2 文本逃逸）对象入参由 escapeValue 序列化为 JSON 入库
        const db = new Database(':memory:');
        if (typeof db.start === 'function') await db.start();
        await executeSQL(db, 'CREATE TABLE tj_api (id INT, js JSON)');
        await executeSQL(db, 'INSERT INTO tj_api (id, js) VALUES (?, ?)', [1, obj]);
        const r = await executeSQL(db, 'SELECT js FROM tj_api');
        assert.deepStrictEqual(r.raw[0].js, obj, '直连 API 对象入参应序列化并按 JSON 对象读出');
        if (typeof db.stop === 'function') await db.stop();
      });
    } finally {
      try { await c.end(); } catch { /* 忽略 */ }
      await new Promise((r) => srv.close(() => r()));
    }
  }

  console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'} — ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });