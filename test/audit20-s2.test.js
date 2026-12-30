/* audit20 切片 S2 回归测试
 *
 * S2-01 (P2)：多表链式 JOIN 的 UPDATE/DELETE 静默空转 —— 后续 JOIN ON 引用先前右表列
 *             时，连接条件求值上下文漏并已累积的先前右表列，等值比较恒假。
 * S2-02 (P3)：INSERT ... SELECT ... ON DUPLICATE KEY UPDATE 解析被拒（1064）。
 * S2-03 (P3)：多表 UPDATE 逗号清单 `UPDATE t, s SET ...` 未识别。
 * S2-04 (P3)：ANSI `GROUP BY ROLLUP(a,b)` 函数式语法未识别。
 * S2-05 (P3)：`GROUP BY GROUPING SETS ((a),(b))` 分组集未识别。
 * S2-06 (P3)：`GROUP BY a WITH CUBE` 多维 CUBE 未识别。
 * S2-07 (P3)：GROUPING(a) 层级标记聚合报 1305。
 * S2-08 (P3)：窗口帧 `EXCLUDE CURRENT ROW | GROUP | TIES | NO OTHERS` 未识别。
 * S2-09 (P3)：`OFFSET n ROWS` 单位词 ROWS/ROW 未识别。
 * S2-10 (P3)：JOIN ... USING 公共列在 `SELECT *` 下被重复投影。
 * S2-11 (P3)：`SELECT DISTINCT * ... ORDER BY` 误报 3065。
 * S2-12 (P3)：MEDIAN 百分位聚合报 1305。
 * S2-13 (P3)：UPDATE 行目标多列赋值 `SET (id,a)=(1,11)` 未识别。
 * S2-14 (P3)：`SELECT ... INTO <table>` 结果落表未识别。
 * S2-15 (P3)：STRAIGHT_JOIN 连接类型未识别。
 * S2-16 (P3)：独立成句的 VALUES 行构造器未识别。
 */
const assert = require('assert');
const { Database, executeSQL } = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

async function freshDb(setup) {
  const db = new Database(':memory:');
  for (const sql of (setup || [])) await executeSQL(db, sql, { safety: false });
  return db;
}

(async () => {
  // S2-01：链式 JOIN 多表更新，后续 JOIN ON 引用先前右表列（s.id=u.id）
  await t('S2-01 chained-join UPDATE applies to joined rows', async () => {
    const db = await freshDb([
      'CREATE TABLE t(id INT, a INT)',
      'CREATE TABLE s(id INT, b INT)',
      'CREATE TABLE u(id INT, c INT)',
      'INSERT INTO t VALUES(1,10)',
      'INSERT INTO s VALUES(1,100)',
      'INSERT INTO u VALUES(1,1000)',
    ]);
    const upd = await executeSQL(db, 'UPDATE t JOIN s ON t.id=s.id JOIN u ON s.id=u.id SET t.a=u.c', { safety: false });
    assert.strictEqual(upd.affectedRows, 1, '命中行必须被更新');
    const rows = (await executeSQL(db, 'SELECT * FROM t', { safety: false })).rows;
    assert.deepStrictEqual(rows[0], [1, 1000]);
  });

  await t('S2-01 chained-join DELETE applies to joined rows', async () => {
    const db = await freshDb([
      'CREATE TABLE t(id INT, a INT)',
      'CREATE TABLE s(id INT, b INT)',
      'CREATE TABLE u(id INT, c INT)',
      'INSERT INTO t VALUES(1,10),(2,20)',
      'INSERT INTO s VALUES(1,100)',
      'INSERT INTO u VALUES(1,1000)',
    ]);
    const del = await executeSQL(db, 'DELETE t FROM t JOIN s ON t.id=s.id JOIN u ON s.id=u.id', { safety: false });
    assert.strictEqual(del.affectedRows, 1, '命中行必须被删除');
    const rows = (await executeSQL(db, 'SELECT * FROM t ORDER BY id', { safety: false })).rows;
    assert.strictEqual(rows.length, 1);
    assert.deepStrictEqual(rows[0], [2, 20]);
  });

  // S2-02：INSERT ... SELECT ... ON DUPLICATE KEY UPDATE
  await t('S2-02 INSERT ... SELECT ... ON DUPLICATE KEY UPDATE', async () => {
    const db = await freshDb([
      'CREATE TABLE t(id INT PRIMARY KEY, a INT, b INT)',
      'CREATE TABLE s(id INT, b INT)',
      'INSERT INTO t VALUES(1,1,10)',
      'INSERT INTO s VALUES(1,100)',
    ]);
    await executeSQL(db, 'INSERT INTO t(id,b) SELECT id,b FROM s ON DUPLICATE KEY UPDATE b=VALUES(b)', { safety: false });
    const rows = (await executeSQL(db, 'SELECT * FROM t', { safety: false })).rows;
    assert.strictEqual(rows.length, 1, '冲突行应更新而非插入新行');
    assert.deepStrictEqual(rows[0], [1, 1, 100]);
  });

  // S2-03：多表 UPDATE 逗号清单
  await t('S2-03 UPDATE t, s SET ... comma list', async () => {
    const db = await freshDb([
      'CREATE TABLE t(id INT, a INT)',
      'CREATE TABLE s(id INT, b INT)',
      'INSERT INTO t VALUES(1,10)',
      'INSERT INTO s VALUES(1,100)',
    ]);
    await executeSQL(db, 'UPDATE t, s SET t.a=s.b WHERE t.id=s.id', { safety: false });
    const rows = (await executeSQL(db, 'SELECT * FROM t', { safety: false })).rows;
    assert.deepStrictEqual(rows[0], [1, 100]);
  });

  // S2-04：ANSI GROUP BY ROLLUP(a,b)
  await t('S2-04 GROUP BY ROLLUP(a,b) functional syntax', async () => {
    const db = await freshDb([
      'CREATE TABLE t(a INT, b INT)',
      'INSERT INTO t VALUES(1,1),(2,1)',
    ]);
    const res = await executeSQL(db, 'SELECT a,b,COUNT(*) FROM t GROUP BY ROLLUP(a,b)', { safety: false });
    assert.ok(res.rows.length >= 3, 'ROLLUP 应产出明细 + 小计 + 汇总行');
    // 汇总行两列均为占位 NULL
    const grandTotal = res.rows.find(r => r[0] === null && r[1] === null);
    assert.ok(grandTotal, '应存在全量汇总行');
  });

  // S2-05：GROUP BY GROUPING SETS ((a),(b))
  await t('S2-05 GROUP BY GROUPING SETS ((a),(b))', async () => {
    const db = await freshDb([
      'CREATE TABLE t(a INT, b INT)',
      'INSERT INTO t VALUES(1,1),(2,1),(2,2)',
    ]);
    const res = await executeSQL(db, 'SELECT a,b,COUNT(*) FROM t GROUP BY GROUPING SETS ((a),(b))', { safety: false });
    assert.ok(res.rows.length > 0, '分组集查询应返回聚合行');
  });

  // S2-06：GROUP BY a WITH CUBE
  await t('S2-06 GROUP BY a WITH CUBE', async () => {
    const db = await freshDb([
      'CREATE TABLE t(a INT)',
      'INSERT INTO t VALUES(1),(2),(2)',
    ]);
    const res = await executeSQL(db, 'SELECT a,COUNT(*) FROM t GROUP BY a WITH CUBE', { safety: false });
    assert.ok(res.rows.length > 0, 'CUBE 查询应返回聚合行');
    const grandTotal = res.rows.find(r => r[0] === null);
    assert.ok(grandTotal, '应存在汇总行');
  });

  // S2-07：GROUPING(a) 层级标记
  await t('S2-07 GROUPING(a) returns 0 on detail, 1 on super-aggregate row', async () => {
    const db = await freshDb([
      'CREATE TABLE t(a INT)',
      'INSERT INTO t VALUES(1),(2)',
    ]);
    const res = await executeSQL(db, 'SELECT a, GROUPING(a) FROM t GROUP BY a WITH ROLLUP', { safety: false });
    const byA = res.rows.map(r => [r[0], r[1]]);
    assert.ok(byA.some(r => r[1] === 0), '明细行 GROUPING(a) 应为 0');
    assert.ok(byA.some(r => r[1] === 1), '汇总行 GROUPING(a) 应为 1');
  });

  // S2-08：窗口帧 EXCLUDE 子句
  await t('S2-08 window frame EXCLUDE clause parses and executes', async () => {
    const db = await freshDb([
      'CREATE TABLE t(v INT)',
      'INSERT INTO t VALUES(10),(20),(30)',
    ]);
    const res = await executeSQL(db,
      'SELECT v, SUM(v) OVER (ORDER BY v ROWS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE CURRENT ROW) s FROM t',
      { safety: false });
    assert.strictEqual(res.rows.length, 3);
  });

  // S2-09：OFFSET n ROWS
  await t('S2-09 OFFSET n ROWS unit word', async () => {
    const db = await freshDb([
      'CREATE TABLE t(v INT)',
      'INSERT INTO t VALUES(10),(20),(30)',
    ]);
    const res = await executeSQL(db, 'SELECT v FROM t ORDER BY v LIMIT 2 OFFSET 1 ROWS', { safety: false });
    assert.deepStrictEqual(res.rows.map(r => r[0]), [20, 30]);
  });

  // S2-10：USING 公共列不重复投影
  await t('S2-10 JOIN ... USING (id) projects shared column once', async () => {
    const db = await freshDb([
      'CREATE TABLE t1(id INT, a INT)',
      'CREATE TABLE t2(id INT, b INT)',
      'INSERT INTO t1 VALUES(1,10)',
      'INSERT INTO t2 VALUES(1,100)',
    ]);
    const res = await executeSQL(db, 'SELECT * FROM t1 JOIN t2 USING(id)', { safety: false });
    assert.deepStrictEqual(res.rows[0], [1, 10, 100]);
    // 公共列 id 只出现一次
    assert.strictEqual(res.columns.filter(c => c === 'id').length, 1);
  });

  // S2-11：DISTINCT * ORDER BY 不误报 3065
  await t('S2-11 SELECT DISTINCT * ... ORDER BY not flagged 3065', async () => {
    const db = await freshDb([
      'CREATE TABLE t(a INT, b INT)',
      'INSERT INTO t VALUES(1,1),(1,2),(2,1)',
    ]);
    const res = await executeSQL(db, 'SELECT DISTINCT * FROM t ORDER BY a,b', { safety: false });
    assert.strictEqual(res.rows.length, 3);
  });

  // S2-12：MEDIAN 聚合
  await t('S2-12 MEDIAN(v) aggregate', async () => {
    const db = await freshDb([
      'CREATE TABLE t(v INT)',
      'INSERT INTO t VALUES(1),(2),(3),(4)',
    ]);
    const res = await executeSQL(db, 'SELECT MEDIAN(v) FROM t', { safety: false });
    assert.strictEqual(res.rows[0][0], 2.5);
  });

  // S2-13：UPDATE 行目标多列赋值
  await t('S2-13 UPDATE SET (id,a)=(1,11) row-target assignment', async () => {
    const db = await freshDb([
      'CREATE TABLE t(id INT, a INT)',
      'INSERT INTO t VALUES(1,10)',
    ]);
    await executeSQL(db, 'UPDATE t SET (id,a)=(1,11) WHERE id=1', { safety: false });
    const rows = (await executeSQL(db, 'SELECT * FROM t', { safety: false })).rows;
    assert.deepStrictEqual(rows[0], [1, 11]);
  });

  // S2-14：SELECT ... INTO <table> 落表
  await t('S2-14 SELECT ... INTO <table> populates new table', async () => {
    const db = await freshDb([
      'CREATE TABLE t(id INT, a INT)',
      'INSERT INTO t VALUES(1,10),(2,20)',
    ]);
    await executeSQL(db, 'SELECT id,a INTO t_copy FROM t', { safety: false });
    const res = await executeSQL(db, 'SELECT * FROM t_copy', { safety: false });
    assert.strictEqual(res.rows.length, 2);
    assert.deepStrictEqual(res.rows, [[1, 10], [2, 20]]);
  });

  // S2-15：STRAIGHT_JOIN
  await t('S2-15 STRAIGHT_JOIN recognized', async () => {
    const db = await freshDb([
      'CREATE TABLE t(id INT, a INT)',
      'INSERT INTO t VALUES(1,10),(2,20)',
    ]);
    const res = await executeSQL(db, 'SELECT * FROM t STRAIGHT_JOIN t x ON t.id=x.id', { safety: false });
    assert.strictEqual(res.rows.length, 2);
  });

  // S2-16：独立 VALUES 行构造器
  await t('S2-16 standalone VALUES row constructor', async () => {
    const db = await freshDb([]);
    const res = await executeSQL(db, "VALUES (1,'a'), (2,'b')", { safety: false });
    assert.deepStrictEqual(res.columns, ['column1', 'column2']);
    assert.deepStrictEqual(res.rows, [[1, 'a'], [2, 'b']]);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
