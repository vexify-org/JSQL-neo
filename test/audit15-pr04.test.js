/*
 * audit15 PR04 回归测试：A-03 / A-04 / A-05 / A-06。
 *   node test/audit15-pr04.test.js
 *
 * 覆盖（纯 JS 内存库，走公共 executeSQL API，不 mock 被测逻辑）：
 *   A-03 经简单视图的 UPDATE/DELETE 路由回基表；不可更新视图（聚合/DISTINCT）报 1395。
 *   A-04 派生表 / IN 子查询内嵌 WITH（CTE 作用域限定在子查询内）。
 *   A-05 聚合函数 FILTER (WHERE ...)：COUNT/SUM/分组聚合按条件过滤行。
 *   A-06 行值构造器 (a,b) / ROW(a,b) 字典序比较与元组 IN。
 */
const assert = require('assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { Database } = require(path.join(ROOT, 'index.js'));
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
    console.error('not ok - ' + name + '\n  ' + (e && e.message));
  }
}

async function rowsOf(db, sql) {
  const r = await executeSQL(db, sql);
  return r.rows.map(row => Array.isArray(row) ? row : Object.values(row));
}

(async () => {
  // ------------------------------------------------------------
  // A-03：经视图的 UPDATE / DELETE 落到基表
  // ------------------------------------------------------------
  await t('A-03 简单视图 UPDATE 回写基表', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,10),(2,20)");
    await executeSQL(db, 'CREATE VIEW vw AS SELECT id, v FROM t');

    const upd = await executeSQL(db, 'UPDATE vw SET v = 999 WHERE id = 1');
    assert.strictEqual(upd.affectedRows, 1);
    const after = await rowsOf(db, 'SELECT id, v FROM t ORDER BY id');
    assert.deepStrictEqual(after, [[1, 999], [2, 20]]);
    db.close();
  });

  await t('A-03 简单视图 DELETE 删除基表行', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,10),(2,20)");
    await executeSQL(db, 'CREATE VIEW vw AS SELECT id, v FROM t');

    const del = await executeSQL(db, 'DELETE FROM vw WHERE id = 2');
    assert.strictEqual(del.affectedRows, 1);
    const after = await rowsOf(db, 'SELECT id, v FROM t ORDER BY id');
    assert.deepStrictEqual(after, [[1, 10]]);
    db.close();
  });

  await t('A-03 显式列名清单的视图按别名映射回基表列', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,10),(2,20)");
    await executeSQL(db, 'CREATE VIEW vw2(x, y) AS SELECT id, v FROM t');
    await executeSQL(db, 'UPDATE vw2 SET y = 999 WHERE x = 1');
    await executeSQL(db, 'DELETE FROM vw2 WHERE x = 2');
    const after = await rowsOf(db, 'SELECT id, v FROM t ORDER BY id');
    assert.deepStrictEqual(after, [[1, 999]]);
    db.close();
  });

  await t('A-03 聚合视图不可更新，报 1395 ER_NON_UPDATABLE_VIEW', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,10),(2,20)");
    await executeSQL(db, 'CREATE VIEW vagg AS SELECT COUNT(*) c FROM t');
    await assert.rejects(
      () => executeSQL(db, 'UPDATE vagg SET c = 5 WHERE c = 1'),
      (e) => e.code === 1395 && /not updatable/i.test(e.message)
    );
    db.close();
  });

  await t('A-03 DISTINCT 视图不可更新，报 1395', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,10),(1,20)");
    await executeSQL(db, 'CREATE VIEW vd AS SELECT DISTINCT v FROM t');
    await assert.rejects(
      () => executeSQL(db, 'DELETE FROM vd WHERE v = 10'),
      (e) => e.code === 1395 && /not updatable/i.test(e.message)
    );
    db.close();
  });

  // ------------------------------------------------------------
  // A-04：派生表 / 子查询内嵌 CTE
  // ------------------------------------------------------------
  await t('A-04 派生表 FROM (WITH ... SELECT ...) 可执行', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,10),(2,20)");
    const rows = await rowsOf(db,
      'SELECT z.id FROM (WITH a AS (SELECT id FROM t) SELECT id FROM a) z');
    assert.deepStrictEqual(rows, [[1], [2]]);
    db.close();
  });

  await t('A-04 IN 子查询内嵌 WITH 可执行', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,10),(2,20)");
    const rows = await rowsOf(db,
      'SELECT id FROM t WHERE id IN (WITH a AS (SELECT id FROM t) SELECT id FROM a)');
    assert.deepStrictEqual(rows, [[1], [2]]);
    db.close();
  });

  await t('A-04 派生表内嵌 WITH + 列重命名组合可用（columnNames 与 with 共存）', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,10),(2,20)");
    const rows = await rowsOf(db,
      'SELECT z.x, z.y FROM (WITH a AS (SELECT id, v FROM t) SELECT id, v FROM a) z(x, y)');
    assert.deepStrictEqual(rows, [[1, 10], [2, 20]]);
    db.close();
  });

  await t('A-04 顶层 WITH 仍正常（回归）', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,10),(2,20)");
    const rows = await rowsOf(db, 'WITH a AS (SELECT id FROM t) SELECT id FROM a ORDER BY id');
    assert.deepStrictEqual(rows, [[1], [2]]);
    db.close();
  });

  // ------------------------------------------------------------
  // A-05：聚合 FILTER (WHERE ...)
  // ------------------------------------------------------------
  await t('A-05 COUNT(*) FILTER (WHERE a>1) 只计满足条件的行', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, a INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,1),(2,3),(3,2),(4,4)");
    const rows = await rowsOf(db, 'SELECT COUNT(*) FILTER (WHERE a > 1) f FROM t');
    assert.deepStrictEqual(rows, [[3]]);
    db.close();
  });

  await t('A-05 分组聚合 COUNT(*) FILTER 按组过滤', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, a INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,1),(2,3),(3,2),(4,4)");
    const rows = await rowsOf(db,
      'SELECT id, COUNT(*) FILTER (WHERE a > 1) f FROM t GROUP BY id ORDER BY id');
    assert.deepStrictEqual(rows, [[1, 0], [2, 1], [3, 1], [4, 1]]);
    db.close();
  });

  await t('A-05 SUM(a) FILTER (WHERE a>2) 只累加满足条件的值', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, a INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,1),(2,3),(3,2),(4,4)");
    const rows = await rowsOf(db, 'SELECT SUM(a) FILTER (WHERE a > 2) s FROM t');
    assert.deepStrictEqual(rows, [[7]]);
    db.close();
  });

  await t('A-05 无 FILTER 的聚合口径不变（回归）', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, a INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,1),(2,3),(3,2),(4,4)");
    const cnt = await rowsOf(db, 'SELECT COUNT(*) c FROM t');
    const sum = await rowsOf(db, 'SELECT SUM(a) s FROM t');
    assert.deepStrictEqual(cnt, [[4]]);
    assert.deepStrictEqual(sum, [[10]]);
    db.close();
  });

  // ------------------------------------------------------------
  // A-06：行值构造器比较与元组 IN
  // ------------------------------------------------------------
  await t('A-06 (a,b) > (1,1) 按字典序比较', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, a INT, b INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,1,2),(2,3,1)");
    const rows = await rowsOf(db, 'SELECT id FROM t WHERE (a, b) > (1, 1)');
    assert.deepStrictEqual(rows, [[1], [2]]);
    db.close();
  });

  await t('A-06 (a,b) IN ((1,2),(3,1)) 元组匹配', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, a INT, b INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,1,2),(2,3,1)");
    const rows = await rowsOf(db, 'SELECT id FROM t WHERE (a, b) IN ((1, 2), (3, 1))');
    assert.deepStrictEqual(rows, [[1], [2]]);
    db.close();
  });

  await t('A-06 ROW(a,b) > (1,1) 比较', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, a INT, b INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,1,2),(2,3,1)");
    const rows = await rowsOf(db, 'SELECT id, ROW(a, b) > (1, 1) AS g FROM t');
    assert.deepStrictEqual(rows, [[1, 1], [2, 1]]);
    db.close();
  });

  await t('A-06 字典序首分量决胜：(a,b) > (2,3)', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, a INT, b INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,2,5),(2,2,1),(3,3,0),(4,1,9)");
    const rows = await rowsOf(db, 'SELECT id FROM t WHERE (a,b) > (2,3) ORDER BY id');
    assert.deepStrictEqual(rows, [[1], [3]]);
    db.close();
  });

  await t('A-06 标量比较口径不变（回归）', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t(id INT, a INT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,1),(2,3),(3,2)");
    const rows = await rowsOf(db, 'SELECT id FROM t WHERE a > 1 ORDER BY id');
    assert.deepStrictEqual(rows, [[2], [3]]);
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
