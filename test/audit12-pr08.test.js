/* audit12 PR08 回归测试：
   C/03 TIMESTAMP 列与日期字符串的范围/相等/BETWEEN 比较按 epoch 对齐；
   C/07 支持 INSERT INTO t SET col=... 语法；
   C/08 SELECT DISTINCT / UNION DISTINCT 按默认 CI 折叠大小写；
   E/07 overwrite 导入保留目标库演进列/索引并给出 schemaEvolved 告警。 */
const assert = require('assert');
const Database = require('../lib/database.js');
const { executeSQL } = require('../lib/sql.js');
const migrate = require('../lib/migrate.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const ids = (rows) => rows.map(r => Array.isArray(r) ? r[0] : Object.values(r)[0]);

(async () => {
  // ---------- C/03 [P2]：TIMESTAMP 列与日期字符串混合比较 ----------
  await t('audit12 C/03 TIMESTAMP 与日期字符串 >= / = / BETWEEN / < 比较按 epoch 对齐', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, `CREATE TABLE ev (id INT PRIMARY KEY, ts TIMESTAMP, amt INT)`);
    await executeSQL(db, `INSERT INTO ev VALUES (1,'2026-12-06 23:30:00',10),(2,'2026-12-07 00:15:00',20),(3,'2026-12-07 12:00:00',30)`);
    const ge = ids((await executeSQL(db, `SELECT id FROM ev WHERE ts >= '2026-12-07 00:00:00' ORDER BY id`)).rows);
    assert.deepStrictEqual(ge, [2, 3]);
    const eq = ids((await executeSQL(db, `SELECT id FROM ev WHERE ts = '2026-12-07 12:00:00'`)).rows);
    assert.deepStrictEqual(eq, [3]);
    const bw = ids((await executeSQL(db, `SELECT id FROM ev WHERE ts BETWEEN '2026-12-07 00:00:00' AND '2026-12-07 23:59:59' ORDER BY id`)).rows);
    assert.deepStrictEqual(bw, [2, 3]);
    const lt = ids((await executeSQL(db, `SELECT id FROM ev WHERE ts < '2026-12-07 00:00:00'`)).rows);
    assert.deepStrictEqual(lt, [1]);
    await db.stop();
  });

  // ---------- C/07 [P3]：INSERT ... SET 语法 ----------
  await t('audit12 C/07 INSERT INTO t SET col=... 解析并写入单行', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, `CREATE TABLE t (id INT PRIMARY KEY, v VARCHAR(10), n INT)`);
    await executeSQL(db, `INSERT INTO t SET id = 1, v = 'a', n = 5`);
    const rows = (await executeSQL(db, `SELECT id, v, n FROM t`)).rows;
    assert.deepStrictEqual(rows, [[1, 'a', 5]]);
    await db.stop();
  });

  // ---------- C/08 [P2]：DISTINCT / UNION DISTINCT 默认 CI 折叠 ----------
  await t('audit12 C/08 SELECT DISTINCT 按默认 CI 折叠大小写去重', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, `CREATE TABLE t (id INT, s VARCHAR(20))`);
    await executeSQL(db, `INSERT INTO t VALUES (1,'Apple'),(2,'apple'),(3,'BANANA'),(4,'banana')`);
    const distinct = (await executeSQL(db, `SELECT DISTINCT s FROM t`)).rows.map(r => r[0]);
    assert.strictEqual(distinct.length, 2, 'Apple/apple 与 BANANA/banana 应各折叠成一行');
    assert.ok(distinct.includes('Apple') || distinct.includes('apple'));
    assert.ok(distinct.includes('BANANA') || distinct.includes('banana'));
    await db.stop();
  });

  await t('audit12 C/08 UNION DISTINCT 按默认 CI 折叠大小写去重', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, `CREATE TABLE t (id INT, s VARCHAR(20))`);
    await executeSQL(db, `INSERT INTO t VALUES (1,'Apple'),(2,'apple'),(3,'BANANA'),(4,'banana')`);
    const union = (await executeSQL(db, `SELECT s FROM t WHERE id IN (1,2) UNION SELECT s FROM t WHERE id IN (3,4)`)).rows.map(r => r[0]);
    assert.strictEqual(union.length, 2, 'UNION DISTINCT 应折叠成两行');
    await db.stop();
  });

  // ---------- E/07 [P3]：overwrite 导入保留目标演进列/索引 ----------
  await t('audit12 E/07 overwrite 导入保留目标演进列与索引，并给出 schemaEvolved 告警', async () => {
    const src = new Database(':memory:');
    await executeSQL(src, `CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)`);
    await src.insert('t', { id: 1, name: '旧行' });
    const dump = await migrate.exportAllToJSON(src, null, {});
    await src.stop();

    const dst = new Database(':memory:');
    await executeSQL(dst, `CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT, v2 TEXT NOT NULL DEFAULT 'x')`);
    await executeSQL(dst, `CREATE INDEX idx_t_name ON t(name)`);
    await dst.insert('t', { id: 9, name: '演进行' });

    const res = await migrate.importFromJSON(dst, dump, { overwrite: true });
    const cols = Object.keys(dst._tables.t._schema);
    assert.ok(cols.includes('v2'), '目标演进列 v2 不应被丢弃');
    assert.deepStrictEqual(Object.keys(dst._tables.t._indexes), ['name'], '目标二级索引应保留');
    const warn = (res.warnings || []).find(w => w.kind === 'schemaEvolved');
    assert.ok(warn, '应输出 schemaEvolved 告警');
    assert.deepStrictEqual(warn.retainedColumns, ['v2']);
    const rows = await dst.find('t', {});
    assert.strictEqual(rows.length, 1, '覆盖导入后只保留载荷行');
    assert.strictEqual(rows[0].id, 1);
    assert.strictEqual(rows[0].v2, 'x', '演进列缺值时落到目标默认值');
    await dst.stop();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
