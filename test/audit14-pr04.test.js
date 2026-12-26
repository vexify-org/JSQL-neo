// audit14 pr04 回归测试：D-01 DATETIME(n) 小数秒精度 / D-02 自引用外键 /
// D-03 多表 UPDATE·DELETE 真实目标表 / D-05 SET TRANSACTION 访问模式 /
// D-07 TIMESTAMP(n) 保留亚秒。全部经公共 API（executeSQL / Database）断言外部可观测行为。
const assert = require('assert');
const { Database } = require('../index.js');
const { executeSQL } = require('../lib/sql.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

const OPTS = { safety: false };
async function exec(db, sql, params) {
  try { return await executeSQL(db, sql, params || [], OPTS); }
  catch (e) { return { __error: e }; }
}
const isErr = (r) => r && r.__error;

(async () => {
  // ---------- D-01：DATETIME(n) 的 n 是小数秒精度 fsp，不是字符长度 ----------
  await t('audit14 D-01 DATETIME(3)/DATETIME(6) 带亚秒插入不再被 1406 判超长，读回保留亚秒', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE t3 (c DATETIME(3))');
    await exec(db, 'CREATE TABLE t6 (c DATETIME(6))');
    await exec(db, "INSERT INTO t3 VALUES ('2026-03-04 07:08:09.123')");
    await exec(db, "INSERT INTO t6 VALUES ('2026-03-04 07:08:09.123456')");
    const r3 = await exec(db, 'SELECT c FROM t3');
    const r6 = await exec(db, 'SELECT c FROM t6');
    assert(!isErr(r3) && !isErr(r6), 'DATETIME fsp 列插入不应报错');
    assert(String(r3.rows[0][0]).includes('.123'), 'DATETIME(3) 应保留毫秒: ' + r3.rows[0][0]);
    assert(String(r6.rows[0][0]).includes('123'), 'DATETIME(6) 应保留亚秒: ' + r6.rows[0][0]);
    await db.close();
  });

  // ---------- D-02：自引用外键 RESTRICT / CASCADE / SET NULL 全部生效 ----------
  await t('audit14 D-02 自引用外键 RESTRICT 拒绝删父行，子行保留', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE org (id INT PRIMARY KEY, parent INT REFERENCES org(id) ON DELETE RESTRICT)');
    await exec(db, 'INSERT INTO org VALUES (1,NULL)');
    await exec(db, 'INSERT INTO org VALUES (2,1)');
    const del = await exec(db, 'DELETE FROM org WHERE id=1');
    assert(isErr(del), '被自引用子行引用的父行删除应被拒绝');
    assert.strictEqual(del.__error.code, 1451, '应走 1451 ER_ROW_IS_REFERENCED: ' + del.__error.code);
    const rows = (await exec(db, 'SELECT * FROM org ORDER BY id')).rows;
    assert.deepStrictEqual(rows, [[1, null], [2, 1]], 'RESTRICT 下父子两行都应保留');
    await db.close();
  });

  await t('audit14 D-02 自引用外键 CASCADE 连带删除子行', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE org (id INT PRIMARY KEY, parent INT REFERENCES org(id) ON DELETE CASCADE)');
    await exec(db, 'INSERT INTO org VALUES (1,NULL)');
    await exec(db, 'INSERT INTO org VALUES (2,1)');
    await exec(db, 'DELETE FROM org WHERE id=1');
    const rows = (await exec(db, 'SELECT * FROM org ORDER BY id')).rows;
    assert.deepStrictEqual(rows, [], 'CASCADE 下子行应随父行一并删除');
    await db.close();
  });

  await t('audit14 D-02 自引用外键 SET NULL 删除父行后子行外键置空', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE org (id INT PRIMARY KEY, parent INT REFERENCES org(id) ON DELETE SET NULL)');
    await exec(db, 'INSERT INTO org VALUES (1,NULL)');
    await exec(db, 'INSERT INTO org VALUES (2,1)');
    await exec(db, 'DELETE FROM org WHERE id=1');
    const rows = (await exec(db, 'SELECT * FROM org ORDER BY id')).rows;
    assert.deepStrictEqual(rows, [[2, null]], 'SET NULL 下子行 parent 应置 NULL');
    await db.close();
  });

  // ---------- D-03：多表 UPDATE/DELETE 按真实目标表定位 ----------
  await t('audit14 D-03 UPDATE p JOIN o SET o.amt=... 写右表 o，左表 p 不受影响', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE p (id INT PRIMARY KEY, label VARCHAR(10))');
    await exec(db, 'CREATE TABLE o (id INT PRIMARY KEY, pid INT, amt INT)');
    await exec(db, 'INSERT INTO p VALUES (1,"p1")');
    await exec(db, 'INSERT INTO o VALUES (101,1,10),(102,1,20)');
    const u = await exec(db, 'UPDATE p JOIN o ON p.id=o.pid SET o.amt=999 WHERE p.id=1');
    assert(!isErr(u), '多表 UPDATE 不应报错');
    assert.strictEqual(u.affectedRows, 2, '应按右表 o 实际命中行数计数');
    const oRows = (await exec(db, 'SELECT * FROM o ORDER BY id')).rows;
    assert.deepStrictEqual(oRows, [[101, 1, 999], [102, 1, 999]], '右表 o 的 amt 应被更新');
    const pRows = (await exec(db, 'SELECT * FROM p ORDER BY id')).rows;
    assert.deepStrictEqual(pRows, [[1, 'p1']], '左表 p 不应被改动');
    await db.close();
  });

  await t('audit14 D-03 DELETE o FROM p JOIN o ... 删右表 o，左表 p 保留', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE p (id INT PRIMARY KEY, label VARCHAR(10))');
    await exec(db, 'CREATE TABLE o (id INT PRIMARY KEY, pid INT, amt INT)');
    await exec(db, 'INSERT INTO p VALUES (1,"p1")');
    await exec(db, 'INSERT INTO o VALUES (101,1,10),(102,1,20)');
    const d = await exec(db, 'DELETE o FROM p JOIN o ON p.id=o.pid WHERE p.id=1');
    assert(!isErr(d), '多表 DELETE 不应报错');
    assert.strictEqual(d.affectedRows, 2, '应按右表 o 实际删除行数计数');
    const oRows = (await exec(db, 'SELECT * FROM o ORDER BY id')).rows;
    assert.deepStrictEqual(oRows, [], '右表 o 应被删除');
    const pRows = (await exec(db, 'SELECT * FROM p ORDER BY id')).rows;
    assert.deepStrictEqual(pRows, [[1, 'p1']], '左表 p 应保留');
    await db.close();
  });

  // ---------- D-05：SET TRANSACTION READ ONLY/READ WRITE 带到下一个事务 ----------
  await t('audit14 D-05 SET TRANSACTION READ ONLY 后 BEGIN，下一事务写被 1792 拒绝', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT)');
    await exec(db, 'SET TRANSACTION READ ONLY');
    await exec(db, 'BEGIN');
    assert.strictEqual(db._txReadOnly, true, 'BEGIN 后应进入只读事务');
    const w = await exec(db, "INSERT INTO t VALUES (1,'x')");
    assert(isErr(w), '只读事务内写应被拒绝');
    assert.strictEqual(w.__error.code, 1792, '应走 1792 只读事务错误码: ' + w.__error.code);
    await exec(db, 'ROLLBACK');
    await db.close();
  });

  await t('audit14 D-05 访问模式只作用于下一事务，之后普通事务可写；READ WRITE 放行', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT)');
    // 上一事务结束后，暂存访问模式已清除，新事务默认可写
    await exec(db, 'BEGIN');
    const w1 = await exec(db, "INSERT INTO t VALUES (1,'a')");
    assert(!isErr(w1), '普通事务应可写: ' + (isErr(w1) && w1.__error.message));
    await exec(db, 'COMMIT');
    // READ WRITE 显式放行写入
    await exec(db, 'SET TRANSACTION READ WRITE');
    await exec(db, 'BEGIN');
    assert.strictEqual(db._txReadOnly, false, 'READ WRITE 事务不应只读');
    const w2 = await exec(db, "INSERT INTO t VALUES (2,'b')");
    assert(!isErr(w2), 'READ WRITE 事务应可写: ' + (isErr(w2) && w2.__error.message));
    await exec(db, 'COMMIT');
    const rows = (await exec(db, 'SELECT * FROM t ORDER BY id')).rows;
    assert.deepStrictEqual(rows, [[1, 'a'], [2, 'b']], '两行都应落库');
    await db.close();
  });

  // ---------- D-07：TIMESTAMP(n) 保留亚秒，裸 TIMESTAMP 仍为整秒 ----------
  await t('audit14 D-07 TIMESTAMP(3) 保留亚秒 epoch，裸 TIMESTAMP 落到整秒', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE t (id INT PRIMARY KEY, d DATETIME(3), ts TIMESTAMP, ts3 TIMESTAMP(3))');
    await exec(db, "INSERT INTO t VALUES (1,'2026-03-04 07:08:09.123','2026-03-04 07:08:09.123','2026-03-04 07:08:09.123')");
    const rows = (await exec(db, 'SELECT d, ts, ts3 FROM t')).rows;
    const [, ts, ts3] = rows[0];
    // audit17 U8-02：SELECT 输出为 UTC 墙上时间串（不再裸露内部 epoch）；TIMESTAMP(3) 保留亚秒
    assert.strictEqual(ts, '2026-03-04 07:08:09', '裸 TIMESTAMP 应回整秒墙上时间串: ' + ts);
    assert.strictEqual(ts3, '2026-03-04 07:08:09.123', 'TIMESTAMP(3) 应保留亚秒分量: ' + ts3);
    await db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
