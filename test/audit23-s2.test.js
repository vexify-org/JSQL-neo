/* audit23 S2 回归测试（A23-S2-01 .. A23-S2-15）
 *
 * 每条用例名带对应缺陷 ID；以本 worktree 源码为准（require('../index.js')）。
 * 仅使用 Node 内置模块与仓库代码，无 NODE_PATH 依赖，可独立运行：
 *   node test/audit23-s2.test.js
 *
 * 覆盖：多表 UPDATE ORDER BY/LIMIT 空指针、GROUP BY 方向词、GROUP_CONCAT 排序表达式、
 * IGNORE/RESPECT NULLS、PERCENTILE WITHIN GROUP、ORDER BY NULL、DELETE USING、
 * TABLE 语句、FROM DUAL、索引提示、INSERT SELECT * 自增主键、UPDATE 行值子查询、
 * SOUNDS LIKE、空列清单/空值元组、ROW(...) 行构造器。
 */
const assert = require('assert');
const { Database, executeSQL } = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

function freshDb() {
  return new Database(':memory:');
}
async function run(db, sql, opts) {
  return executeSQL(db, sql, Object.assign({ safety: false }, opts));
}
const rowsOf = (res) => res.rows || [];
const colOf = (res) => res.columns || [];

(async () => {
  // A23-S2-01：多表 UPDATE（显式 JOIN / 逗号清单）带 ORDER BY（可带 LIMIT）不得空指针崩溃，
  // 且按排序键取前 N 行更新。
  await t('A23-S2-01 多表 UPDATE 带 ORDER BY/LIMIT 不崩溃且按序取前 N 行', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t(id INT, v INT, w INT)');
    await run(db, 'INSERT INTO t VALUES (1,30,0),(2,10,0),(3,20,0),(4,40,0)');
    await run(db, 'CREATE TABLE u(id INT)');
    await run(db, 'INSERT INTO u VALUES (1),(2),(3),(4)');

    await run(db, 'UPDATE t JOIN u ON t.id=u.id SET t.w=99 ORDER BY t.v LIMIT 2');
    let r = rowsOf(await run(db, 'SELECT id, w FROM t ORDER BY id'));
    assert.deepStrictEqual(r, [[1, 0], [2, 99], [3, 99], [4, 0]]);

    await run(db, 'UPDATE t, u SET t.w=88 WHERE t.id=u.id ORDER BY t.v LIMIT 1');
    r = rowsOf(await run(db, 'SELECT id, w FROM t ORDER BY id'));
    assert.deepStrictEqual(r, [[1, 0], [2, 88], [3, 99], [4, 0]]);
    db.close();
  });

  // A23-S2-02：GROUP BY <col> DESC 尾部方向词必须被消费，不得被当成未知列报错。
  await t('A23-S2-02 GROUP BY 尾部 ASC/DESC 被解析且分组正确', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE g(g INT, v INT)');
    await run(db, 'INSERT INTO g VALUES (1,10),(1,20),(2,30)');
    let r = await run(db, 'SELECT g, SUM(v) FROM g GROUP BY g DESC ORDER BY g');
    assert.deepStrictEqual(rowsOf(r), [[1, 30], [2, 30]]);
    r = await run(db, 'SELECT g, SUM(v) FROM g GROUP BY g ASC ORDER BY g');
    assert.deepStrictEqual(rowsOf(r), [[1, 30], [2, 30]]);
    db.close();
  });

  // A23-S2-03：GROUP_CONCAT(expr ORDER BY 标量表达式) 排序项可为表达式（v*2、UPPER(name)）。
  await t('A23-S2-03 GROUP_CONCAT ORDER BY 表达式作为排序键', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE gc(name TEXT, v INT)');
    await run(db, "INSERT INTO gc VALUES ('a',3),('bb',1),('ccc',2)");
    const r = await run(db, 'SELECT GROUP_CONCAT(name ORDER BY v*2) FROM gc');
    assert.deepStrictEqual(rowsOf(r), [['bb,ccc,a']]);
    db.close();
  });

  // A23-S2-04：FIRST_VALUE/LAST_VALUE 等窗口函数接受 IGNORE NULLS / RESPECT NULLS 修饰。
  await t('A23-S2-04 窗口函数 IGNORE NULLS / RESPECT NULLS 解析并执行', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE wn(v INT)');
    await run(db, 'INSERT INTO wn VALUES (10),(20),(30)');
    let r = await run(db, 'SELECT v, FIRST_VALUE(v) IGNORE NULLS OVER (ORDER BY v) f FROM wn ORDER BY v');
    assert.deepStrictEqual(rowsOf(r), [[10, 10], [20, 10], [30, 10]]);
    r = await run(db, 'SELECT v, FIRST_VALUE(v) RESPECT NULLS OVER (ORDER BY v) f FROM wn ORDER BY v');
    assert.deepStrictEqual(rowsOf(r), [[10, 10], [20, 10], [30, 10]]);
    db.close();
  });

  // A23-S2-05：PERCENTILE_CONT/DISC(p) WITHIN GROUP (ORDER BY expr) 有序集聚合。
  await t('A23-S2-05 PERCENTILE_CONT/DISC WITHIN GROUP 解析并计算百分位', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE pct(v INT)');
    await run(db, 'INSERT INTO pct VALUES (10),(20),(30)');
    let r = await run(db, 'SELECT PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY v) FROM pct');
    assert.deepStrictEqual(rowsOf(r), [[20]]);
    r = await run(db, 'SELECT PERCENTILE_DISC(0.5) WITHIN GROUP (ORDER BY v) FROM pct');
    assert.deepStrictEqual(rowsOf(r), [[20]]);
    db.close();
  });

  // A23-S2-06：ORDER BY NULL 是合法写法，按常量空排序键处理，保持自然序，不得把 NULL 当未知列。
  await t('A23-S2-06 ORDER BY NULL 不报错且保持自然序', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE n(v INT)');
    await run(db, 'INSERT INTO n VALUES (30),(10),(20)');
    const r = await run(db, 'SELECT v FROM n ORDER BY NULL');
    assert.deepStrictEqual(rowsOf(r), [[30], [10], [20]]);
    db.close();
  });

  // A23-S2-07：ANSI 多源删除 DELETE FROM t USING t JOIN u ON ... 删除连接匹配行。
  await t('A23-S2-07 DELETE ... USING ... JOIN 删除连接匹配行', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t(id INT, v INT)');
    await run(db, 'INSERT INTO t VALUES (1,10),(2,20),(3,30)');
    await run(db, 'CREATE TABLE u(id INT)');
    await run(db, 'INSERT INTO u VALUES (1)');
    await run(db, 'DELETE FROM t USING t JOIN u ON t.id=u.id');
    const r = await run(db, 'SELECT * FROM t ORDER BY id');
    assert.deepStrictEqual(rowsOf(r), [[2, 20], [3, 30]]);
    db.close();
  });

  // A23-S2-08：TABLE t 等价 SELECT * FROM t，返回该表全部行列。
  await t('A23-S2-08 TABLE 语句等价 SELECT * FROM t', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t2(id INT, v INT)');
    await run(db, 'INSERT INTO t2 VALUES (1,10),(2,20)');
    const r = await run(db, 'TABLE t2');
    assert.deepStrictEqual(rowsOf(r), [[1, 10], [2, 20]]);
    assert.deepStrictEqual(colOf(r), ['id', 'v']);
    db.close();
  });

  // A23-S2-09：FROM DUAL 虚拟单行源，SELECT 常量可正常求值。
  await t('A23-S2-09 FROM DUAL 返回单行虚拟结果', async () => {
    const db = freshDb();
    const r = await run(db, 'SELECT 1 AS x FROM DUAL');
    assert.deepStrictEqual(rowsOf(r), [[1]]);
    assert.deepStrictEqual(colOf(r), ['x']);
    db.close();
  });

  // A23-S2-10：FORCE/USE/IGNORE INDEX|KEY (idx, ...) 索引提示被消费，查询正常返回。
  await t('A23-S2-10 表索引提示 FORCE/USE/IGNORE INDEX 解析不阻断查询', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t3(id INT, v INT)');
    await run(db, 'INSERT INTO t3 VALUES (1,10)');
    let r = await run(db, 'SELECT * FROM t3 FORCE INDEX (idx)');
    assert.deepStrictEqual(rowsOf(r), [[1, 10]]);
    r = await run(db, 'SELECT * FROM t3 USE INDEX (idx)');
    assert.deepStrictEqual(rowsOf(r), [[1, 10]]);
    r = await run(db, 'SELECT * FROM t3 IGNORE INDEX (idx)');
    assert.deepStrictEqual(rowsOf(r), [[1, 10]]);
    db.close();
  });

  // A23-S2-11：无列清单 INSERT ... SELECT * 必须把用户声明的自增主键纳入位置映射。
  await t('A23-S2-11 INSERT SELECT * 复制显式自增主键列', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE p(id INTEGER PRIMARY KEY, name TEXT)');
    await run(db, "INSERT INTO p VALUES (1,'a')");
    await run(db, 'CREATE TABLE q(id INTEGER PRIMARY KEY, name TEXT)');
    await run(db, 'INSERT INTO q SELECT * FROM p');
    const r = await run(db, 'SELECT * FROM q');
    assert.deepStrictEqual(rowsOf(r), [[1, 'a']]);
    db.close();
  });

  // A23-S2-12：UPDATE SET (a,b) = (SELECT x, y ...) 行值子查询按位置拆解赋值。
  await t('A23-S2-12 UPDATE 行赋值右侧子查询按位置写入多列', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t(id INT, g INT, v INT)');
    await run(db, 'INSERT INTO t VALUES (1,1,10)');
    await run(db, 'UPDATE t SET (g, v) = (SELECT 1, 2)');
    const r = await run(db, 'SELECT id, g, v FROM t');
    assert.deepStrictEqual(rowsOf(r), [[1, 1, 2]]);
    db.close();
  });

  // A23-S2-13：SOUNDS LIKE 同音谓词：同音串按 SOUNDEX 相等匹配。
  await t('A23-S2-13 SOUNDS LIKE 同音匹配', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE n(name TEXT)');
    await run(db, "INSERT INTO n VALUES ('smith'),('smithy')");
    const r = await run(db, "SELECT name FROM n WHERE name SOUNDS LIKE 'smith'");
    assert.deepStrictEqual(rowsOf(r), [['smith'], ['smithy']]);
    db.close();
  });

  // A23-S2-14：空列清单 INSERT INTO t () 与空值元组 VALUES () 走默认值/NULL。
  await t('A23-S2-14 空列清单与空值元组取列默认值', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE d(id INTEGER PRIMARY KEY, v INT DEFAULT 7)');
    await run(db, 'INSERT INTO d () VALUES ()');
    const r = await run(db, 'SELECT id, v FROM d');
    assert.deepStrictEqual(rowsOf(r), [[1, 7]]);
    db.close();
  });

  // A23-S2-15：VALUES/独立 VALUES 语句支持 ROW(...) 行构造器关键字。
  await t('A23-S2-15 ROW(...) 行构造器关键字在 INSERT 与独立 VALUES 中被接受', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE r(a INT, b INT)');
    await run(db, 'INSERT INTO r VALUES ROW(1,2)');
    let r = await run(db, 'SELECT * FROM r');
    assert.deepStrictEqual(rowsOf(r), [[1, 2]]);
    r = await run(db, 'VALUES ROW(3,4)');
    assert.deepStrictEqual(rowsOf(r), [[3, 4]]);
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
