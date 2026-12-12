/*
 * audit15 pr03 回归测试：B-06 / B-07 / A-01 / A-02 / A-07。
 *   node test/audit15-pr03.test.js
 *
 * 覆盖：
 *   B-06 MAKETIME / SYSDATE / CURRENT_TIME / UTC_DATE / UTC_TIME /
 *        LOCALTIME / LOCALTIMESTAMP 七个 MySQL 标准日期时间函数可解析求值；
 *        未知函数仍按 1305 拒绝（不放宽）。
 *   B-07 负 TIME（'-01:02:03'）的 HOUR/MINUTE/SECOND 提取分量一律取绝对值
 *        （1 / 2 / 3）；TIME_TO_SEC 仍为 -3723；正时间与非法时间对照。
 *   A-01 IS DISTINCT FROM / IS NOT DISTINCT FROM 空值安全比较：
 *        NULL IS NOT DISTINCT FROM NULL = true，NULL IS DISTINCT FROM NULL = false。
 *   A-02 派生表别名后的列清单 (SELECT id, v FROM t) AS z(a, b)：外层 z.a / z.b 可引用。
 *   A-07 CREATE VIEW ... WITH [CASCADED|LOCAL] CHECK OPTION 解析并接受，
 *        视图可正常查询（当前不做写入强制校验）。
 *
 * 全部走纯 JS 内存库公共 API（Database + executeSQL），不 mock 被测逻辑。
 */
const assert = require('assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { Database, executeSQL } = require(path.join(ROOT, 'index.js'));

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`not ok - ${name}\n  ${(e && e.message) || e}`);
  }
}

function mkDb() {
  return new Database(':memory:');
}

async function scalar(db, sql) {
  const r = await db.query(sql);
  const rows = r.rows || r;
  return rows[0][0];
}

const RE_DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
const RE_DATE = /^\d{4}-\d{2}-\d{2}$/;
const RE_TIME = /^\d{2}:\d{2}:\d{2}$/;

(async () => {
  // ===== B-06：标准 MySQL 日期时间函数 =====
  await t('B-06 MAKETIME(10,30,45) 返回 TIME 串', async () => {
    const db = mkDb();
    assert.strictEqual(await scalar(db, 'SELECT MAKETIME(10,30,45)'), '10:30:45');
    db.close && db.close();
  });

  await t('B-06 SYSDATE() 返回日期时间串', async () => {
    const db = mkDb();
    const v = await scalar(db, 'SELECT SYSDATE()');
    assert.ok(RE_DATETIME.test(String(v)), `got ${v}`);
    db.close && db.close();
  });

  await t('B-06 CURRENT_TIME() 返回时刻串', async () => {
    const db = mkDb();
    const v = await scalar(db, 'SELECT CURRENT_TIME()');
    assert.ok(RE_TIME.test(String(v)), `got ${v}`);
    db.close && db.close();
  });

  await t('B-06 CURRENT_TIME(3) 带 3 位小数秒', async () => {
    const db = mkDb();
    const v = String(await scalar(db, 'SELECT CURRENT_TIME(3)'));
    assert.ok(/^\d{2}:\d{2}:\d{2}\.\d{3}$/.test(v), `got ${v}`);
    db.close && db.close();
  });

  await t('B-06 UTC_DATE() 返回 UTC 日历日', async () => {
    const db = mkDb();
    const v = await scalar(db, 'SELECT UTC_DATE()');
    assert.ok(RE_DATE.test(String(v)), `got ${v}`);
    db.close && db.close();
  });

  await t('B-06 UTC_TIME() 返回 UTC 时刻', async () => {
    const db = mkDb();
    const v = await scalar(db, 'SELECT UTC_TIME()');
    assert.ok(RE_TIME.test(String(v)), `got ${v}`);
    db.close && db.close();
  });

  await t('B-06 LOCALTIME() 返回日期时间串', async () => {
    const db = mkDb();
    const v = await scalar(db, 'SELECT LOCALTIME()');
    assert.ok(RE_DATETIME.test(String(v)), `got ${v}`);
    db.close && db.close();
  });

  await t('B-06 LOCALTIMESTAMP() 返回日期时间串', async () => {
    const db = mkDb();
    const v = await scalar(db, 'SELECT LOCALTIMESTAMP()');
    assert.ok(RE_DATETIME.test(String(v)), `got ${v}`);
    db.close && db.close();
  });

  await t('B-06 未知函数仍抛 ER_FUNCTION_NOT_EXIST（1305）', async () => {
    const db = mkDb();
    await assert.rejects(() => db.query('SELECT NO_SUCH_STD_FUNC(1)'), /1305|FUNCTION NO_SUCH_STD_FUNC/);
    db.close && db.close();
  });

  // ===== B-07：负 TIME 部件提取（MySQL 口径：分量一律取绝对值）=====
  await t('B-07 HOUR(\'-01:02:03\') = 1（绝对值）', async () => {
    const db = mkDb();
    assert.strictEqual(await scalar(db, "SELECT HOUR('-01:02:03')"), 1);
    db.close && db.close();
  });

  await t('B-07 MINUTE(\'-01:02:03\') = 2（绝对值）', async () => {
    const db = mkDb();
    assert.strictEqual(await scalar(db, "SELECT MINUTE('-01:02:03')"), 2);
    db.close && db.close();
  });

  await t('B-07 SECOND(\'-01:02:03\') = 3（绝对值）', async () => {
    const db = mkDb();
    assert.strictEqual(await scalar(db, "SELECT SECOND('-01:02:03')"), 3);
    db.close && db.close();
  });

  await t('B-07 正时间对照：HOUR/MINUTE/SECOND(\'10:30:45\')', async () => {
    const db = mkDb();
    const r = await db.query("SELECT HOUR('10:30:45'), MINUTE('10:30:45'), SECOND('10:30:45')");
    assert.deepStrictEqual(r.rows[0], [10, 30, 45]);
    db.close && db.close();
  });

  await t('B-07 TIME_TO_SEC(\'-01:02:03\') = -3723（口径对照）', async () => {
    const db = mkDb();
    assert.strictEqual(await scalar(db, "SELECT TIME_TO_SEC('-01:02:03')"), -3723);
    db.close && db.close();
  });

  await t('B-07 非法时间部件提取返回 NULL', async () => {
    const db = mkDb();
    assert.strictEqual(await scalar(db, "SELECT HOUR('not-a-time')"), null);
    db.close && db.close();
  });

  // ===== A-01：IS [NOT] DISTINCT FROM =====
  await t('A-01 1 IS DISTINCT FROM 1 → false', async () => {
    const db = mkDb();
    assert.strictEqual(await scalar(db, 'SELECT 1 IS DISTINCT FROM 1'), 0);
    db.close && db.close();
  });

  await t('A-01 1 IS NOT DISTINCT FROM 1 → true', async () => {
    const db = mkDb();
    assert.strictEqual(await scalar(db, 'SELECT 1 IS NOT DISTINCT FROM 1'), 1);
    db.close && db.close();
  });

  await t('A-01 NULL IS NOT DISTINCT FROM NULL → true（空值安全相等）', async () => {
    const db = mkDb();
    assert.strictEqual(await scalar(db, 'SELECT NULL IS NOT DISTINCT FROM NULL'), 1);
    db.close && db.close();
  });

  await t('A-01 NULL IS DISTINCT FROM NULL → false', async () => {
    const db = mkDb();
    assert.strictEqual(await scalar(db, 'SELECT NULL IS DISTINCT FROM NULL'), 0);
    db.close && db.close();
  });

  await t('A-01 NULL IS DISTINCT FROM 1 → true；1 IS DISTINCT FROM 2 → true', async () => {
    const db = mkDb();
    assert.strictEqual(await scalar(db, 'SELECT NULL IS DISTINCT FROM 1'), 1);
    assert.strictEqual(await scalar(db, 'SELECT 1 IS DISTINCT FROM 2'), 1);
    db.close && db.close();
  });

  await t('A-01 WHERE v IS DISTINCT FROM NULL 选中非空行', async () => {
    const db = mkDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, 'INSERT INTO t VALUES (1,10),(2,NULL),(3,10)');
    const r = await executeSQL(db, 'SELECT id FROM t WHERE v IS DISTINCT FROM NULL');
    assert.deepStrictEqual(r.rows.map(x => x[0]), [1, 3]);
    db.close && db.close();
  });

  await t('A-01 WHERE v IS NOT DISTINCT FROM 10 选中等值行', async () => {
    const db = mkDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, 'INSERT INTO t VALUES (1,10),(2,NULL),(3,10)');
    const r = await executeSQL(db, 'SELECT id FROM t WHERE v IS NOT DISTINCT FROM 10');
    assert.deepStrictEqual(r.rows.map(x => x[0]), [1, 3]);
    db.close && db.close();
  });

  await t('A-01 SELECT 列表：v IS DISTINCT FROM 10 作输出列', async () => {
    const db = mkDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, 'INSERT INTO t VALUES (1,10),(2,NULL),(3,10)');
    const r = await executeSQL(db, 'SELECT id, v IS DISTINCT FROM 10 AS d FROM t');
    assert.deepStrictEqual(r.rows, [[1, 0], [2, 1], [3, 0]]);
    db.close && db.close();
  });

  // ===== A-02：派生表别名列清单 =====
  await t('A-02 (SELECT id, v FROM t) AS z(a, b) 外层 z.a / z.b 可引用', async () => {
    const db = mkDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, 'INSERT INTO t VALUES (1,10),(2,20)');
    const r = await executeSQL(db, 'SELECT z.a, z.b FROM (SELECT id, v FROM t) AS z(a, b)');
    assert.deepStrictEqual(r.rows, [[1, 10], [2, 20]]);
    db.close && db.close();
  });

  await t('A-02 SELECT * FROM 派生表按重命名列输出 x / y', async () => {
    const db = mkDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, 'INSERT INTO t VALUES (1,10),(2,20)');
    const r = await executeSQL(db, 'SELECT * FROM (SELECT id, v FROM t) AS z(x, y)');
    assert.deepStrictEqual(r.rows, [[1, 10], [2, 20]]);
    db.close && db.close();
  });

  // ===== A-07：CREATE VIEW ... WITH [CASCADED|LOCAL] CHECK OPTION =====
  await t('A-07 WITH CHECK OPTION 建视图不报语法错', async () => {
    const db = mkDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, 'INSERT INTO t VALUES (1,10),(2,20)');
    const r = await executeSQL(db, 'CREATE VIEW vw AS SELECT id, v FROM t WITH CHECK OPTION');
    assert.ok(r.ok !== false);
    db.close && db.close();
  });

  await t('A-07 WITH CASCADED CHECK OPTION 建视图', async () => {
    const db = mkDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, 'INSERT INTO t VALUES (1,10),(2,20)');
    const r = await executeSQL(db, 'CREATE VIEW vw2 AS SELECT id, v FROM t WITH CASCADED CHECK OPTION');
    assert.ok(r.ok !== false);
    db.close && db.close();
  });

  await t('A-07 WITH LOCAL CHECK OPTION 建视图', async () => {
    const db = mkDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, 'INSERT INTO t VALUES (1,10),(2,20)');
    const r = await executeSQL(db, 'CREATE VIEW vw3 AS SELECT id, v FROM t WITH LOCAL CHECK OPTION');
    assert.ok(r.ok !== false);
    db.close && db.close();
  });

  await t('A-07 带 CHECK OPTION 的视图可正常查询', async () => {
    const db = mkDb();
    await executeSQL(db, 'CREATE TABLE t(id INT, v INT)');
    await executeSQL(db, 'INSERT INTO t VALUES (1,10),(2,20)');
    await executeSQL(db, 'CREATE VIEW vw AS SELECT id, v FROM t WITH CHECK OPTION');
    const r = await executeSQL(db, 'SELECT id, v FROM vw ORDER BY id');
    assert.deepStrictEqual(r.rows, [[1, 10], [2, 20]]);
    db.close && db.close();
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
