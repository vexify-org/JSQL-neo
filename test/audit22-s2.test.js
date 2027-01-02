/**
 * audit22 S2 切片回归：SQL DML / 查询语义（A22-S2-01 .. 15）。
 * 仅使用内置模块与仓库源码；每条缺陷 ID 至少一个断言。
 */
'use strict';

const assert = require('assert');
const { Database, executeSQL } = require('../index.js');

let passed = 0;
let failed = 0;

async function t(label, fn) {
  try {
    await fn();
    passed++;
    console.log('[OK]   ' + label);
  } catch (e) {
    failed++;
    console.log('[FAIL] ' + label + ' :: ' + (e && e.message ? e.message : e));
  }
}

async function freshDb() {
  const db = new Database(':memory:');
  return db;
}

(async () => {
  // A22-S2-01：CTE 在派生表（含 JOIN 右侧派生表）内可见，不再报 1146。
  await t('A22-S2-01 CTE 在派生表内可见', async () => {
    const db = await freshDb();
    const r = await executeSQL(db,
      'WITH c1 AS (SELECT 1 AS a) SELECT d.x FROM (SELECT 1 x) d JOIN (SELECT * FROM c1) e ON e.a=d.x',
      { safety: false });
    assert.deepStrictEqual(r.rows, [[1]]);
    db.close();
  });

  // A22-S2-02：单表写语句别名限定引用（x.id / x.v）能解析到目标表。
  await t('A22-S2-02 写语句别名限定引用', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)', { safety: false });
    await executeSQL(db, 'INSERT INTO t VALUES (1,0),(2,0)', { safety: false });
    const u = await executeSQL(db, 'UPDATE t AS x SET x.v=99 WHERE x.id=1', { safety: false });
    assert.strictEqual(u.affectedRows, 1);
    const d = await executeSQL(db, 'DELETE FROM t AS x WHERE x.id=2', { safety: false });
    assert.strictEqual(d.affectedRows, 1);
    const r = await executeSQL(db, 'SELECT id, v FROM t ORDER BY id', { safety: false });
    assert.deepStrictEqual(r.rows, [[1, 99]]);
    db.close();
  });

  // A22-S2-03：多列 IN 子查询保留整行，逐列元组匹配。
  await t('A22-S2-03 多列 IN 子查询保留整行', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE t(g TEXT, v INT)', { safety: false });
    await executeSQL(db, "INSERT INTO t VALUES ('a',10),('a',20),('b',30)", { safety: false });
    const r = await executeSQL(db,
      "SELECT g, v FROM t WHERE (g, v) IN (SELECT g, v FROM t WHERE g='a') ORDER BY v",
      { safety: false });
    assert.deepStrictEqual(r.rows, [['a', 10], ['a', 20]]);
    db.close();
  });

  // A22-S2-04：UPDATE/DELETE WHERE 相关子查询不被列校验误判 1054，且按行重算。
  await t('A22-S2-04 写路径 WHERE 相关子查询', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE u(id INT, v INT, ref INT)', { safety: false });
    await executeSQL(db, 'INSERT INTO u VALUES (1,0,1),(2,0,2)', { safety: false });
    await executeSQL(db, 'CREATE TABLE a(id INT, v INT)', { safety: false });
    await executeSQL(db, 'INSERT INTO a VALUES (1,100),(2,200)', { safety: false });
    const u = await executeSQL(db,
      'UPDATE u SET v=1 WHERE v=(SELECT MAX(v) FROM a WHERE a.id=u.ref)', { safety: false });
    // 子查询按行重算：u1 对应 a.v=100、u2 对应 a.v=200，均不等于初值 0 → 0 行命中，无 1054。
    assert.strictEqual(u.affectedRows, 0);
    const d = await executeSQL(db,
      'DELETE FROM u WHERE EXISTS (SELECT 1 FROM a WHERE a.id=u.ref AND a.v>100)', { safety: false });
    assert.strictEqual(d.affectedRows, 1);
    const r = await executeSQL(db, 'SELECT id FROM u ORDER BY id', { safety: false });
    assert.deepStrictEqual(r.rows, [[1]]);
    db.close();
  });

  // A22-S2-05：多列量化谓词（> ANY 子查询）按元组字典序比较。
  await t('A22-S2-05 多列量化子查询字典序', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE t(g TEXT, v INT)', { safety: false });
    await executeSQL(db, "INSERT INTO t VALUES ('a',10),('a',20),('b',30)", { safety: false });
    const r = await executeSQL(db,
      "SELECT g, v FROM t WHERE (g, v) > ANY (SELECT g, v FROM t WHERE g='a') ORDER BY v",
      { safety: false });
    assert.deepStrictEqual(r.rows, [['a', 20], ['b', 30]]);
    db.close();
  });

  // A22-S2-06：行构造器 = 多列子查询合法（不再报 1241）。
  await t('A22-S2-06 行值比较多列子查询', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE t(g TEXT, v INT)', { safety: false });
    await executeSQL(db, "INSERT INTO t VALUES ('a',10),('b',30)", { safety: false });
    const r = await executeSQL(db,
      "SELECT g, v FROM t WHERE (g, v) = (SELECT g, v FROM t WHERE g='a')", { safety: false });
    assert.deepStrictEqual(r.rows, [['a', 10]]);
    db.close();
  });

  // A22-S2-07：USING / NATURAL 合并公共列不被判歧义。
  await t('A22-S2-07 USING/NATURAL 公共列不歧义', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE a(id INT, av INT)', { safety: false });
    await executeSQL(db, 'CREATE TABLE b(id INT, bv INT)', { safety: false });
    await executeSQL(db, 'INSERT INTO a VALUES (1,100),(2,200)', { safety: false });
    await executeSQL(db, 'INSERT INTO b VALUES (1,10),(2,20)', { safety: false });
    const r1 = await executeSQL(db, 'SELECT id, av, bv FROM a JOIN b USING(id) ORDER BY id', { safety: false });
    assert.deepStrictEqual(r1.rows, [[1, 100, 10], [2, 200, 20]]);
    const r2 = await executeSQL(db, 'SELECT id, av, bv FROM a NATURAL JOIN b ORDER BY id', { safety: false });
    assert.deepStrictEqual(r2.rows, [[1, 100, 10], [2, 200, 20]]);
    db.close();
  });

  // A22-S2-08：写路径 LEFT JOIN 保留未匹配左行（不再被剔除）。
  await t('A22-S2-08 LEFT JOIN 写路径保留未匹配行', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE u(id INT, v INT)', { safety: false });
    await executeSQL(db, 'CREATE TABLE a(id INT, w INT)', { safety: false });
    await executeSQL(db, 'INSERT INTO u VALUES (1,10),(2,20)', { safety: false });
    await executeSQL(db, 'INSERT INTO a VALUES (1,100)', { safety: false });
    const u = await executeSQL(db, 'UPDATE u LEFT JOIN a ON u.id=a.id SET u.v=99', { safety: false });
    assert.strictEqual(u.affectedRows, 2);
    const r = await executeSQL(db, 'SELECT id, v FROM u ORDER BY id', { safety: false });
    assert.deepStrictEqual(r.rows, [[1, 99], [2, 99]]);
    db.close();
  });

  // A22-S2-09：元组 BETWEEN 按字典序比较。
  await t('A22-S2-09 元组 BETWEEN 字典序', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, g TEXT, v INT)', { safety: false });
    await executeSQL(db, "INSERT INTO t VALUES (1,'a',5),(2,'b',30),(3,'b',5),(4,'c',1)", { safety: false });
    const r = await executeSQL(db,
      "SELECT id FROM t WHERE (g, v) BETWEEN ('b', 0) AND ('b', 100) ORDER BY id", { safety: false });
    assert.deepStrictEqual(r.rows, [[2], [3]]);
    db.close();
  });

  // A22-S2-10：多表 UPDATE/DELETE 的 WHERE/ON 非相关子查询先物化。
  await t('A22-S2-10 连接 DML 子查询物化', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE u(id INT, v INT)', { safety: false });
    await executeSQL(db, 'CREATE TABLE a(id INT, w INT)', { safety: false });
    await executeSQL(db, 'INSERT INTO u VALUES (1,10),(2,20),(3,30)', { safety: false });
    await executeSQL(db, 'INSERT INTO a VALUES (1,100),(3,300)', { safety: false });
    const u = await executeSQL(db,
      'UPDATE u JOIN a ON u.id=a.id SET u.v=99 WHERE u.id IN (SELECT id FROM a WHERE w>200)',
      { safety: false });
    assert.strictEqual(u.affectedRows, 1);
    const r = await executeSQL(db, 'SELECT id, v FROM u ORDER BY id', { safety: false });
    assert.deepStrictEqual(r.rows, [[1, 10], [2, 20], [3, 99]]);
    db.close();
  });

  // A22-S2-11：元组 IS NULL / IS NOT NULL 按分量判定。
  await t('A22-S2-11 元组 IS NULL 判定', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, g TEXT, v INT)', { safety: false });
    await executeSQL(db, "INSERT INTO t VALUES (1,'a',5),(2,NULL,NULL),(3,'b',NULL)", { safety: false });
    const r1 = await executeSQL(db, 'SELECT id FROM t WHERE (g, v) IS NOT NULL ORDER BY id', { safety: false });
    assert.deepStrictEqual(r1.rows, [[1], [3]]);
    const r2 = await executeSQL(db, 'SELECT id FROM t WHERE (g, v) IS NULL ORDER BY id', { safety: false });
    assert.deepStrictEqual(r2.rows, [[2]]);
    db.close();
  });

  // A22-S2-12：歧义裸列报 1052（code/errno/sqlState 标准标识）。
  await t('A22-S2-12 歧义列 1052 标准错误码', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE a(id INT, v INT)', { safety: false });
    await executeSQL(db, 'CREATE TABLE b(id INT, v INT)', { safety: false });
    await executeSQL(db, 'INSERT INTO a VALUES (1,100)', { safety: false });
    await executeSQL(db, 'INSERT INTO b VALUES (1,200)', { safety: false });
    let err = null;
    try {
      await executeSQL(db, 'SELECT a.id FROM a JOIN b ON a.id=b.id WHERE v>5', { safety: false });
    } catch (e) { err = e; }
    assert(err, '应抛出歧义列错误');
    assert.strictEqual(err.code, 1052);
    assert.strictEqual(err.errno, 1052);
    assert.strictEqual(err.sqlState, '23000');
    db.close();
  });

  // A22-S2-13：LIMIT/FETCH ... WITH TIES 被解析，并按排序键并列扩展。
  await t('A22-S2-13 WITH TIES 解析与并列扩展', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)', { safety: false });
    await executeSQL(db, 'INSERT INTO t VALUES (1,10),(2,20),(3,20),(4,40)', { safety: false });
    const r1 = await executeSQL(db, 'SELECT id FROM t ORDER BY v LIMIT 2 WITH TIES', { safety: false });
    assert.deepStrictEqual(r1.rows, [[1], [2], [3]]);
    const r2 = await executeSQL(db, 'SELECT id FROM t ORDER BY v FETCH FIRST 2 ROWS WITH TIES', { safety: false });
    assert.deepStrictEqual(r2.rows, [[1], [2], [3]]);
    db.close();
  });

  // A22-S2-14：VALUES 行构造器派生表可查询（ROW / 非 ROW 两种写法）。
  await t('A22-S2-14 VALUES 派生表', async () => {
    const db = await freshDb();
    const r1 = await executeSQL(db, 'SELECT * FROM (VALUES (1,2),(3,4)) AS x(a,b)', { safety: false });
    assert.deepStrictEqual(r1.rows, [[1, 2], [3, 4]]);
    const r2 = await executeSQL(db, 'SELECT * FROM (VALUES ROW(1,2), ROW(3,4)) AS x(a,b)', { safety: false });
    assert.deepStrictEqual(r2.rows, [[1, 2], [3, 4]]);
    const r3 = await executeSQL(db, 'SELECT b FROM (VALUES (1,2),(3,4)) AS x(a,b) WHERE a>1', { safety: false });
    assert.deepStrictEqual(r3.rows, [[4]]);
    db.close();
  });

  // A22-S2-15：GROUP BY / ORDER BY 位置越界带 1054 标准错误码。
  await t('A22-S2-15 位置越界标准错误码', async () => {
    const db = await freshDb();
    await executeSQL(db, 'CREATE TABLE t(id INT)', { safety: false });
    await executeSQL(db, 'INSERT INTO t VALUES (1)', { safety: false });
    let err = null;
    try { await executeSQL(db, 'SELECT id FROM t ORDER BY 3', { safety: false }); }
    catch (e) { err = e; }
    assert(err, '越界 ORDER BY 应报错');
    assert.strictEqual(err.code, 1054);
    assert.strictEqual(err.errno, 1054);
    db.close();
  });

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => {
  console.error(e);
  process.exit(1);
});
