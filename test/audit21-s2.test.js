/* audit21 切片 S2 回归测试（SQL DML / 查询语义）
 *
 * A21-S2-03：DISTINCT ON (expr, ...) 解析后执行层未应用，未按去重键分组取首行。
 * A21-S2-05：混合集合运算链按左结合平铺，未应用 INTERSECT/EXCEPT 高于 UNION 的优先级。
 * A21-S2-06：窗口聚合 FILTER (WHERE ...) 被忽略，谓词为 FALSE 的行仍计入聚合。
 * A21-S2-07：SELECT DISTINCT 与窗口函数组合时，去重键落到原始列而非预计算的窗口值，
 *            同分区重复行未能折叠。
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
  // A21-S2-03：DISTINCT ON (dept) 按 dept 分组，ORDER BY 后取每组首行
  await t('A21-S2-03 DISTINCT ON keeps first row per group after ORDER BY', async () => {
    const db = await freshDb([
      'CREATE TABLE t(dept TEXT, sal INT)',
      'INSERT INTO t VALUES("a",100),("a",200),("b",300)',
    ]);
    const res = await executeSQL(
      db,
      'SELECT DISTINCT ON (dept) dept, sal FROM t ORDER BY dept, sal',
      { safety: false });
    assert.deepStrictEqual(res.rows, [['a', 100], ['b', 300]]);
  });

  // A21-S2-05：INTERSECT/EXCEPT 优先级高于 UNION
  // A={1,2}, B={2}, C={2,3}；A UNION B INTERSECT C 应为 A ∪ (B ∩ C) = {1,2}
  await t('A21-S2-05 UNION binds looser than INTERSECT', async () => {
    const db = await freshDb([
      'CREATE TABLE A(x INT)',
      'CREATE TABLE B(x INT)',
      'CREATE TABLE C(x INT)',
      'INSERT INTO A VALUES(1),(2)',
      'INSERT INTO B VALUES(2)',
      'INSERT INTO C VALUES(2),(3)',
    ]);
    const res = await executeSQL(
      db,
      'SELECT x FROM A UNION SELECT x FROM B INTERSECT SELECT x FROM C',
      { safety: false });
    assert.deepStrictEqual(res.rows.map(r => r[0]).sort((a, b) => a - b), [1, 2]);
  });

  await t('A21-S2-05 INTERSECT binds tighter than UNION (left operand side)', async () => {
    const db = await freshDb([
      'CREATE TABLE A(x INT)',
      'CREATE TABLE B(x INT)',
      'CREATE TABLE C(x INT)',
      'INSERT INTO A VALUES(1),(2)',
      'INSERT INTO B VALUES(2)',
      'INSERT INTO C VALUES(2),(3)',
    ]);
    // (A ∩ B) ∪ C = {2} ∪ {2,3} = {2,3}
    const res = await executeSQL(
      db,
      'SELECT x FROM A INTERSECT SELECT x FROM B UNION SELECT x FROM C',
      { safety: false });
    assert.deepStrictEqual(res.rows.map(r => r[0]).sort((a, b) => a - b), [2, 3]);
  });

  // A21-S2-06：窗口聚合 FILTER 仅累加谓词为 TRUE 的行
  await t('A21-S2-06 window aggregate FILTER (WHERE ...) applies predicate', async () => {
    const db = await freshDb([
      'CREATE TABLE w(dept TEXT, v INT, flag INT)',
      'INSERT INTO w VALUES("a",10,1),("a",20,0),("a",30,1),("b",5,1)',
    ]);
    const res = await executeSQL(
      db,
      'SELECT dept, SUM(v) FILTER (WHERE flag=1) OVER (PARTITION BY dept) s FROM w ORDER BY dept',
      { safety: false });
    const byDept = {};
    for (const r of res.rows) byDept[r[0]] = r[1];
    assert.strictEqual(byDept['a'], 40, '排除 flag=0 的 20，仅累加 10+30');
    assert.strictEqual(byDept['b'], 5);
  });

  // A21-S2-07：DISTINCT 与窗口函数组合，按预计算窗口值折叠重复行
  await t('A21-S2-07 DISTINCT collapses duplicate rows with window function', async () => {
    const db = await freshDb([
      'CREATE TABLE t(g TEXT, v INT)',
      'INSERT INTO t VALUES("a",1),("a",2),("b",3),("b",4)',
    ]);
    const res = await executeSQL(
      db,
      'SELECT DISTINCT g, SUM(v) OVER (PARTITION BY g) s FROM t ORDER BY g',
      { safety: false });
    assert.deepStrictEqual(res.rows, [['a', 3], ['b', 7]]);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
