/* audit13 PR02 回归测试：F/01 删库复活；F/02 只读事务与隔离级别；
   D/01 API 删除绕过触发器/FK 级联；D/02 insertMany AFTER 抛错不补偿；
   C/01 文件/加密库重开迁移版本归零。经公共 API / 真实 socket 断言外部可观测行为。
   驱动不在 NODE_PATH 时线协议用例 skip（不计失败）；其余直连用例始终执行。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database, executeSQL, createMultiServer } = require('../index.js');

let mysql = null;
let driversAvailable = true;
try {
  mysql = require('mysql2/promise');
} catch (e) {
  driversAvailable = false;
}

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };

async function listenServer(opts) {
  let lastErr;
  for (let i = 0; i < 5; i++) {
    const srv = createMultiServer({ port: 0, host: '127.0.0.1', noAuth: true, ...opts });
    try {
      await new Promise((res, rej) => srv.listen(err => err ? rej(err) : res()));
      return srv;
    } catch (e) { lastErr = e; try { srv.close(() => {}); } catch (_) {} }
  }
  throw lastErr;
}

(async () => {
  // ---------- F/01 [P2]：DROP DATABASE 后陈旧连接不得惰性重建引擎、写复活 ----------
  if (!driversAvailable) {
    console.log('skipped: mysql2 驱动不在 NODE_PATH，F/01 线协议用例跳过');
  } else {
    await t('audit13 F/01 删库后陈旧连接回 1049，不复活引擎/目录，兄弟库不受影响', async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a13-p02-f01-'));
      const srv = await listenServer({ dataDir });
      try {
        const port = srv.address.port;
        const holder = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
        await holder.query('CREATE DATABASE IF NOT EXISTS live');
        await holder.query('USE live');
        await holder.query('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)');
        await holder.query("INSERT INTO t VALUES (1, 'keep')");

        const sibling = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
        await sibling.query('CREATE DATABASE IF NOT EXISTS other');
        await sibling.query('USE other');
        await sibling.query('CREATE TABLE s(id INTEGER PRIMARY KEY)');
        await sibling.query('INSERT INTO s VALUES (9)');

        const dropper = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
        await dropper.query('DROP DATABASE IF EXISTS live');

        // 陈旧连接：下一条语句必须回 1049 Unknown database，不得重建引擎
        let staleErr = null;
        try { await holder.query('SELECT * FROM t'); } catch (e) { staleErr = e; }
        assert(staleErr, '陈旧连接查询应被拒绝');
        assert(staleErr.errno === 1049 || /Unknown database/i.test(staleErr.message),
          `应回 1049 Unknown database，实际 ${staleErr.code} ${staleErr.message}`);

        // 引擎注册表不得复活，落盘目录不得重建
        assert(!srv._engines.has('live'), '已删库不得重新进入引擎注册表');
        assert(!fs.existsSync(path.join(dataDir, 'live')), '已删目录不得被写复活');

        // 陈旧连接再写一次也必须失败，不能把数据写回已删目录
        let writeErr = null;
        try { await holder.query('CREATE TABLE t2(id INTEGER PRIMARY KEY)'); } catch (e) { writeErr = e; }
        assert(writeErr, '陈旧连接写已删库应被拒绝');
        assert(!fs.existsSync(path.join(dataDir, 'live')), '写失败后目录仍不得复活');

        // 兄弟库 B 不受 A 被删影响：另一连接可正常读
        const [rows] = await sibling.query('SELECT * FROM s');
        assert.deepStrictEqual(rows.map(r => Number(r.id)), [9], '兄弟库数据应完好');

        await holder.end(); await sibling.end(); await dropper.end();
      } finally {
        await new Promise(r => srv.close(r));
        rmdir(dataDir);
      }
    });
  }

  // ---------- F/02 [P2]：READ ONLY 事务拒绝写入；隔离级别落地/不支持明确报错 ----------
  await t('audit13 F/02 READ ONLY 事务内写语句被 1792 拒绝，行不落库', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)');
    let writeErr = null;
    try {
      await executeSQL(db, 'START TRANSACTION READ ONLY');
      await executeSQL(db, "INSERT INTO t VALUES (1, 'rejected')");
    } catch (e) { writeErr = e; }
    assert(writeErr, 'READ ONLY 事务内 INSERT 应被拒绝');
    assert(writeErr.code === 1792 || /READ ONLY transaction/i.test(writeErr.message),
      `应走只读事务错误码(1792)，实际 ${writeErr.code} ${writeErr.message}`);
    await executeSQL(db, 'ROLLBACK');
    const after = await executeSQL(db, 'SELECT * FROM t');
    assert.deepStrictEqual(after.rows || after, [], '被拒写入不得残留');
    await db.stop();
  });

  await t('audit13 F/02 REPEATABLE READ 级别落入事务；SERIALIZABLE 明确报错不静默回落', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INTEGER PRIMARY KEY)');
    await executeSQL(db, 'BEGIN ISOLATION LEVEL REPEATABLE READ');
    assert.strictEqual(db.getIsolationLevel(), 'REPEATABLE_READ', 'RR 级别应落入事务');
    await executeSQL(db, 'ROLLBACK');

    let unsup = null;
    try { await executeSQL(db, 'BEGIN ISOLATION LEVEL SERIALIZABLE'); } catch (e) { unsup = e; }
    assert(unsup, '不支持的隔离级别应明确报错');
    assert(/not supported/i.test(unsup.message) || unsup.code === 1235,
      `应报 ER_NOT_SUPPORTED(1235)，实际 ${unsup.code} ${unsup.message}`);
    await db.stop();
  });

  // ---------- D/01 [P2]：API removeWhere/remove 走触发器与 FK 级联 ----------
  await t('audit13 D/01 API removeWhere 触发 afterDelete 触发器并级联删除子行', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE p (id INT PRIMARY KEY)');
    await executeSQL(db, 'CREATE TABLE c (id INT PRIMARY KEY, pid INT REFERENCES p(id) ON DELETE CASCADE)');
    await executeSQL(db, 'CREATE TABLE other (id INT PRIMARY KEY)');
    await executeSQL(db, 'INSERT INTO p VALUES (1),(2)');
    await executeSQL(db, 'INSERT INTO c VALUES (10,1),(11,2)');
    await executeSQL(db, 'INSERT INTO other VALUES (55)');

    const fired = [];
    db.createTrigger('tr', { timing: 'after', event: 'delete', table: 'p' }, (row) => {
      fired.push(JSON.stringify(row));
    });

    await db.removeWhere('p', { id: 1 });
    assert(fired.length === 1 && fired[0] === '{"id":1}',
      `API removeWhere 应触发父表删除触发器，实际 ${JSON.stringify(fired)}`);
    const child = await db.find('c', {});
    assert.deepStrictEqual(child.map(r => Number(r.id)), [11],
      '级联应删除 pid=1 的子行，仅留 pid=2');
    const other = await db.find('other', {});
    assert.deepStrictEqual(other.map(r => Number(r.id)), [55], '无关兄弟表不得被波及');
    await db.stop();
  });

  await t('audit13 D/01 NeDB 语义 remove(multi) 触发触发器并 FK 级联清空子行', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE p (id INT PRIMARY KEY)');
    await executeSQL(db, 'CREATE TABLE c (id INT PRIMARY KEY, pid INT REFERENCES p(id) ON DELETE CASCADE)');
    await executeSQL(db, 'INSERT INTO p VALUES (1),(2)');
    await executeSQL(db, 'INSERT INTO c VALUES (10,1),(11,2)');
    const fired = [];
    db.createTrigger('tr', { timing: 'after', event: 'delete', table: 'p' }, (row, count) => {
      fired.push({ row: JSON.stringify(row), count });
    });
    await db.remove('p', {}, { multi: true });
    assert(fired.length >= 1, 'multi 删除应触发删除触发器');
    assert.strictEqual(fired[0].count, 2, '触发器应回传删除行数 2');
    const child = await db.find('c', {});
    assert.deepStrictEqual(child, [], '级联应清空全部子行');
    await db.stop();
  });

  // ---------- D/02 [P2]：insertMany AFTER 触发器抛错补偿前序行 ----------
  await t('audit13 D/02 批量插入 AFTER 抛错后前序行全部补偿，表内无残留', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    db.createTrigger('boom', { timing: 'after', event: 'insert', table: 't' }, (row) => {
      if (row.id === 3) throw new Error('boom row3');
    });
    let thrown = null;
    try { await db.insertMany('t', [{ id: 1, v: 'a' }, { id: 2, v: 'b' }, { id: 3, v: 'c' }]); }
    catch (e) { thrown = e; }
    assert(thrown, '触发器抛错应向上抛出');
    const rows = await db.find('t', {});
    assert.deepStrictEqual(rows, [], '抛错后前序已落行必须被补偿，不得残留');
    await db.stop();
  });

  // ---------- C/01 [P2]：单文件/加密库重开后迁移版本不丢 ----------
  await t('audit13 C/01 普通文件库重开迁移版本读回 2，重放 migrate 不撞 1050', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a13-p02-c01-'));
    const fileP = path.join(dir, 'app.json');
    const migrations = (d) => {
      d.addMigration({ version: 1, name: 'init',
        up: async (x) => { await x.createTable('m1', { id: { type: 'integer', primaryKey: true } }); },
        down: async () => {} });
      d.addMigration({ version: 2, name: 'add',
        up: async (x) => { await x.query('ALTER TABLE seed ADD COLUMN email TEXT', { allowWrites: true }); },
        down: async () => {} });
    };
    let db = new Database(fileP, { autoSave: false });
    await executeSQL(db, 'CREATE TABLE seed (id INTEGER PRIMARY KEY, name TEXT)');
    await db.insert('seed', { id: 1, name: 'x' });
    migrations(db);
    await db.migrate();
    assert.strictEqual(db._getCurrentVersion(), 2);
    await db.close();

    db = new Database(fileP, { autoSave: false });
    assert.strictEqual(db._getCurrentVersion(), 2, '重开后版本号必须读回 2，不得为 0');
    migrations(db);
    await db.migrate(); // 不重放 up()，不得撞 1050 Table already exists
    await db.close();
    rmdir(dir);
  });

  await t('audit13 C/01 加密文件库重开后迁移版本同样读回 1', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a13-p02-c01-enc-'));
    const encP = path.join(dir, 'enc.json');
    const migrations = (d) => {
      d.addMigration({ version: 1, name: 'init',
        up: async (x) => { await x.createTable('m1', { id: { type: 'integer', primaryKey: true } }); },
        down: async () => {} });
    };
    let db = new Database(encP, { encryptKey: '0123456789abcdef0123456789abcdef', autoSave: false });
    await executeSQL(db, 'CREATE TABLE seed (id INTEGER PRIMARY KEY, name TEXT)');
    migrations(db);
    await db.migrate();
    await db.close();

    db = new Database(encP, { encryptKey: '0123456789abcdef0123456789abcdef', autoSave: false });
    assert.strictEqual(db._getCurrentVersion(), 1, '加密库重开后版本号应读回 1，不得为 0');
    await db.close();
    rmdir(dir);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
