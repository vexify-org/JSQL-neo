/* ---- audit14 pr06：缺省列 NULL / 循环引用拦截 / JOIN USING / JSON 布尔保真 / listDatabases ----
 * 五条一修一回归：
 *   B-05 WASM/NATIVE 省略键不再被回填 0 / false / ""，缺省列落 NULL
 *   B-06 纯 JS json/object 列拒绝循环引用对象（插入当次抛可读错误）
 *   D-04 JOIN ... USING (col, ...) 标准连接语法可解析可求值
 *   D-06 JSON 列顶层标量布尔 true/false 整列读回保真，不退化 1/0
 *   E-05 Mongo listDatabases 枚举全部真实库，不再只回当前库
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..');
const { Database } = require(path.join(ROOT, 'index.js'));
const { executeSQL } = require(path.join(ROOT, 'lib/sql.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + (e && e.message)); }
}

// E-05 跨协议用例依赖 mongodb / mysql2；不在 NODE_PATH 时整体 skip，不计失败。
let mongo = null, mysql = null;
try {
  mongo = require('mongodb');
  mysql = require('mysql2/promise');
} catch (e) { mongo = mysql = null; }

const SCHEMA = {
  id: { type: 'integer', primaryKey: true, autoIncrement: true },
  text: { type: 'string' },
  num: { type: 'integer' },
  flag: { type: 'boolean' },
};

(async () => {
  // ------------------------------------------------------------
  // B-05 纯 JS：省略键保持 NULL（行内无该键）
  // ------------------------------------------------------------
  await t('B-05 纯 JS 省略列保持缺省（行内无 num/flag 键）', async () => {
    const db = new Database(':memory:');
 await db.createTable('u', SCHEMA);
    await db.insert('u', { text: 'only-text' });
    const row = (await db.find('u', {}))[0];
    assert.ok(row.text === 'only-text');
    assert.ok(!('num' in row), '纯 JS 省略列不应出现在行内: ' + JSON.stringify(row));
    assert.ok(!('flag' in row), '纯 JS 省略列不应出现在行内: ' + JSON.stringify(row));
    await db.stop();
  });

  // ------------------------------------------------------------
  // B-05 WASM / NATIVE：省略列与纯 JS 行形状一致——缺省列不出现在行内
  // （audit22 S12-15 对齐：不再把缺省列回填为 null/0/false/""）
  // ------------------------------------------------------------
  for (const [label, rel] of [['WASM', ['lib', 'wasm_client']], ['NATIVE', ['lib', 'native_client']]]) {
    await t(`B-05 ${label} 省略列不回填 null/0/false/""，行内不出现该键`, async () => {
      let mod;
      try { mod = require(path.join(ROOT, ...rel)); }
      catch (e) { console.log(`  (skip: ${label} 绑定层不可用: ${e.message})`); return; }
      const db = new mod.JSQL();
      await db.start();
      await db.createTable('u', SCHEMA);
      await db.insert('u', { text: 'only-text' });
      const row = (await db.find('u', {}))[0];
      assert.strictEqual(row.text, 'only-text');
      assert.ok(!('num' in row), `num 省略列不应出现在行内: ${JSON.stringify(row)}`);
      assert.ok(!('flag' in row), `flag 省略列不应出现在行内: ${JSON.stringify(row)}`);
      if (typeof db.stop === 'function') await db.stop();
    });
  }

  // ------------------------------------------------------------
  // B-06 纯 JS json/object 列拒绝循环引用；普通对象/数组仍可落库
  // ------------------------------------------------------------
  await t('B-06 循环引用对象在 insert 当次抛错并指明表/列', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      data: { type: 'json' },
    });
    const circ = { a: 1 };
    circ.self = circ;
    let err = null;
    try { await db.insert('t', { data: circ }); } catch (e) { err = e; }
    assert.ok(err, '循环引用必须被拒绝');
    assert.ok(/Cannot serialize column 'data' of table 't'/.test(err.message), err.message);
    assert.ok((await db.find('t', {})).length === 0, '成环对象不能落库');
    await db.stop();
  });

  await t('B-06 普通对象 / 数组 / Date 仍可正常写入 json 列（回归保护）', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
    });
    await db.createTable('o', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, doc: { type: 'json' } });
    await db.insert('o', { doc: { a: 1, nested: { k: 'x' } } });
    await db.insert('o', { doc: [1, 2, 3] });
    await db.insert('o', { doc: new Date('2026-01-01T00:00:00Z') });
    await db.insert('o', { doc: { big: BigInt('9223372036854775807') } });
    const rows = await db.find('o', {});
    assert.strictEqual(rows[0].doc.a, 1);
    assert.deepStrictEqual(rows[1].doc, [1, 2, 3]);
    assert.strictEqual(rows[3].doc.big, BigInt('9223372036854775807'));
    await db.stop();
  });

  // ------------------------------------------------------------
  // D-04 JOIN ... USING
  // ------------------------------------------------------------
  await t('D-04 JOIN ... USING (单列) 等价于 ON 等值连接', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE a (id INT, dept INT, name VARCHAR(10))');
    await executeSQL(db, 'CREATE TABLE b (dept INT, budget INT)');
    await executeSQL(db, 'INSERT INTO a VALUES (1,10,"A"),(2,20,"B"),(3,30,"C")');
    await executeSQL(db, 'INSERT INTO b VALUES (10,100),(20,200)');
    const using = await executeSQL(db, 'SELECT a.name, b.budget FROM a JOIN b USING (dept) ORDER BY a.id');
    assert.deepStrictEqual(using.rows, [['A', 100], ['B', 200]]);
    const on = await executeSQL(db, 'SELECT a.name, b.budget FROM a JOIN b ON a.dept=b.dept ORDER BY a.id');
    assert.deepStrictEqual(using.rows, on.rows);
    await db.stop();
  });

  await t('D-04 JOIN ... USING (多列) 按同名列等值匹配', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE a (id INT, dept INT, st INT, name VARCHAR(10))');
    await executeSQL(db, 'CREATE TABLE b (dept INT, st INT, budget INT)');
    await executeSQL(db, 'INSERT INTO a VALUES (1,10,1,"A"),(2,20,2,"B"),(3,10,2,"C")');
    await executeSQL(db, 'INSERT INTO b VALUES (10,1,100),(20,2,200),(10,2,300)');
    const r = await executeSQL(db, 'SELECT a.name, b.budget FROM a JOIN b USING (dept, st) ORDER BY a.id');
    assert.deepStrictEqual(r.rows, [['A', 100], ['B', 200], ['C', 300]]);
    await db.stop();
  });

  await t('D-04 LEFT JOIN ... USING 保留未匹配左行', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE a (id INT, dept INT, name VARCHAR(10))');
    await executeSQL(db, 'CREATE TABLE b (dept INT, budget INT)');
    await executeSQL(db, 'INSERT INTO a VALUES (1,10,"A"),(2,99,"C")');
    await executeSQL(db, 'INSERT INTO b VALUES (10,100)');
    const r = await executeSQL(db, 'SELECT a.name, b.budget FROM a LEFT JOIN b USING (dept) ORDER BY a.id');
    assert.deepStrictEqual(r.rows[0], ['A', 100]);
    assert.deepStrictEqual(r.rows[1][0], 'C');
    await db.stop();
  });

  // ------------------------------------------------------------
  // D-06 JSON 列顶层标量布尔保真
  // ------------------------------------------------------------
  await t('D-06 JSON 列顶层 true/false 读回保真，标量数字/null/字符串不被改动', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE j (id INT PRIMARY KEY, doc JSON)');
    await executeSQL(db, `INSERT INTO j VALUES (1,'true'),(2,'false'),(3,'42'),(4,'null'),(5,'"hello"')`);
    const sel = await executeSQL(db, 'SELECT id, doc FROM j ORDER BY id');
    assert.deepStrictEqual(sel.rows, [[1, true], [2, false], [3, 42], [4, null], [5, 'hello']]);
    await db.stop();
  });

  await t('D-06 JSON 嵌套对象内的布尔仍保真（回归保护）', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE j (id INT PRIMARY KEY, doc JSON)');
    await executeSQL(db, `INSERT INTO j VALUES (1,'{"flag":true,"n":{"ok":false}}')`);
    const sel = await executeSQL(db, 'SELECT doc FROM j WHERE id=1');
    assert.deepStrictEqual(sel.rows[0][0], { flag: true, n: { ok: false } });
    await db.stop();
  });

  // ------------------------------------------------------------
  // E-05 Mongo listDatabases 枚举全部真实库（依赖 mongodb 驱动）
  // ------------------------------------------------------------
  await t('E-05 Mongo listDatabases 列出 MySQL 侧已建的真实库', async () => {
    if (!mongo || !mysql) { console.log('  (skip: mongodb / mysql2 驱动不在 NODE_PATH)'); return; }
    const { createMultiServer } = require(path.join(ROOT, 'index.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-pr06-e05-'));
    const srv = await createMultiServer({ port: 3660, noAuth: true, dataDir: dir });
    await new Promise(r => srv.listen(r));
    try {
      const sql = await mysql.createConnection({ host: '127.0.0.1', port: 3660, user: 'root' });
      await sql.query('CREATE DATABASE IF NOT EXISTS dbA');
      await sql.query('USE dbA');
      await sql.query('CREATE TABLE t1 (id INT PRIMARY KEY, name TEXT)');
      await sql.query("INSERT INTO t1 VALUES (1, 'aaa')");
      const mc = new mongo.MongoClient('mongodb://127.0.0.1:3660/dbA', { directConnection: true, serverSelectionTimeoutMS: 3000 });
      await mc.connect();
      const res = await mc.db('admin').admin().listDatabases();
      const names = res.databases.map(d => d.name);
      assert.ok(names.includes('dbA'), '应列出 dbA，实际 ' + JSON.stringify(names));
      await mc.close();
      await sql.end();
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
