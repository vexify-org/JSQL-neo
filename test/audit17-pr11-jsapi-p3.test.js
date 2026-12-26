/* audit17 PR11 回归测试：JS API P3 五条（U1-11 / U1-12 / U8-02 / U8-04 / U8-07）
   U1-11 Query.first() 不再永久改写 limit=1；toSQL() 的 WHERE 渲染为 SQL 谓词而非 JSON；
   U1-12 被安全策略拦截的无 WHERE UPDATE 不再先打 stderr 警告（警告仅在放行结果里）；
   U8-02 TIMESTAMP 列 SELECT 回 UTC 墙上时间串，与 DATE/DATETIME/TIME/NOW() 同型；
   U8-04 allowWrites:true 只放行 DROP INDEX 等显式 DDL，不再绕过无 WHERE / TRUNCATE / DROP TABLE 守卫；
   U8-07 DECIMAL(10,2) 读出固定两位小数（11.00 / 3.50），SUM/AVG 用定点十进制无浮点尾巴。 */
const assert = require('assert');
const { Database, executeSQL } = require('../index.js');
const compat = require('../lib/compat/v1.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}
const rowsOf = (r) => r && r.rows ? r.rows : r;
async function exec(db, sql, opts) { return await executeSQL(db, sql, opts || {}); }

(async () => {
  // ---------- U1-11 ----------
  await t('audit17 U1-11 Query.first() 临时限 1 行后恢复 limit；toSQL() 输出真实 SQL 谓词', async () => {
    const db = new compat.Database(':memory:');
    const tbl = db.createTable('u', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      n: { type: 'string' },
      age: { type: 'integer' },
    });
    tbl.insertMany([{ n: 'a', age: 20 }, { n: 'b', age: 15 }, { n: 'c', age: 30 }]);
    const q = db.u.where({ age: { $gte: 18 } }).orderBy('n', 'asc');
    assert.strictEqual(q.get().length, 2, '前：命中 2 行');
    const first = q.first();
    assert.strictEqual(first.n, 'a');
    assert.strictEqual(q.get().length, 2, 'first() 后不应被永久限制为 1 行');
    assert.strictEqual(q.toSQL().includes('LIMIT'), false, '未设 limit 的查询 toSQL 不应出现 LIMIT 1');
    const sqlText = q.toSQL();
    assert.ok(/WHERE age >= 18/.test(sqlText), 'toSQL WHERE 应渲染为 SQL 谓词: ' + sqlText);
    assert.ok(!/\{"/.test(sqlText), 'toSQL 不应把 conditions JSON 塞进 WHERE: ' + sqlText);
    const q2 = db.u.where({ n: { $in: ['a', 'c'] }, age: { $lt: 40, $ne: 15 } });
    const s2 = q2.toSQL();
    assert.ok(/WHERE .*n IN \('a', 'c'\)/.test(s2) && /age < 40/.test(s2) && /age <> 15/.test(s2), '复合操作符应渲染: ' + s2);
    const q3 = db.u.where({ age: { $gte: 18 } }).orderBy('age', 'desc').limit(2);
    q3.first();
    assert.strictEqual(q3.get().length, 2, '已有 limit(2) 的查询 first() 后应恢复为 2');
    db.close();
  });

  // ---------- U1-12 ----------
  await t('audit17 U1-12 被安全策略拦截的无 WHERE UPDATE 不再先向 stderr 打印警告', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE t (id INT PRIMARY KEY, v INT)');
    await exec(db, 'INSERT INTO t VALUES (1, 1), (2, 2)');
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(' '));
    let blocked = null;
    try {
      await executeSQL(db, 'UPDATE t SET v = 0');
    } catch (e) { blocked = e; } finally { console.warn = origWarn; }
    assert.ok(blocked, '无 WHERE UPDATE 应被安全模式拦截');
    assert.ok(/security policy/.test(blocked.message), '错误信息应为安全策略拦截: ' + blocked.message);
    assert.strictEqual(warns.filter(w => /UPDATE without WHERE/.test(w)).length, 0, '被拒语句不应先打印警告: ' + JSON.stringify(warns));

    // 放行路径（如 safety:false / 协议层默认放行）也不应再向 stderr 打「将修改全表」；
    // 客户端可见的警告由结果信封/协议 OK 包与 SHOW WARNINGS 承担（另一修复点）。
    const allowed = await executeSQL(db, 'UPDATE t SET v = 9', { safety: false });
    assert.strictEqual(allowed.affectedRows, 2);
    assert.strictEqual(warns.filter(w => /UPDATE without WHERE/.test(w)).length, 0, '放行路径也不应再打 stderr 警告');
    db.close();
  });

  // ---------- U8-02 ----------
  await t('audit17 U8-02 TIMESTAMP 列 SELECT 输出 UTC 墙上串（与 DATETIME/DATE/TIME 同型），UNIX_TIMESTAMP 仍可取 epoch', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE tt (id INT PRIMARY KEY, ts TIMESTAMP, d DATE, dt DATETIME, tm TIME)');
    await exec(db, "INSERT INTO tt VALUES (1, '2026-03-04 10:20:30', '2026-03-04', '2026-03-04 10:20:30', '10:20:30')");
    const [row] = rowsOf(await exec(db, 'SELECT ts, d, dt, tm FROM tt'));
    assert.deepStrictEqual(row, ['2026-03-04 10:20:30', '2026-03-04', '2026-03-04 10:20:30', '10:20:30'], '同表日期列应同型墙上串: ' + JSON.stringify(row));
    const [star] = rowsOf(await exec(db, 'SELECT * FROM tt'));
    assert.strictEqual(star[1], '2026-03-04 10:20:30', 'SELECT * 的 TIMESTAMP 列也应为墙上串');
    const nowRows = rowsOf(await exec(db, 'SELECT NOW()'));
    assert.match(String(nowRows[0][0]), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'NOW() 同为墙上串');
    // 过滤/算术仍走内部 epoch：WHERE 比较与 UNIX_TIMESTAMP 不受输出格式化影响
    const hit = rowsOf(await exec(db, "SELECT id FROM tt WHERE ts >= '2026-03-04 10:00:00' AND ts < '2026-03-04 11:00:00'"));
    assert.deepStrictEqual(hit, [[1]], 'TIMESTAMP 范围比较仍有效');
    const [urow] = rowsOf(await exec(db, 'SELECT UNIX_TIMESTAMP(ts) FROM tt'));
    assert.strictEqual(Number(urow[0]), 1772619630, 'UNIX_TIMESTAMP(ts) 应返回 epoch 秒');
    db.close();
  });

  // ---------- U8-04 ----------
  await t('audit17 U8-04 allowWrites:true 不再绕过无 WHERE UPDATE/DELETE、TRUNCATE、DROP TABLE；DROP INDEX 仍放行', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE g (id INT PRIMARY KEY, v INT)');
    await exec(db, 'INSERT INTO g VALUES (1, 1), (2, 2)');
    const blocked = async (sql, opts) => {
      let err = null;
      try { await executeSQL(db, sql, opts); } catch (e) { err = e; }
      return err;
    };
    for (const sql of ['UPDATE g SET v = 0', 'DELETE FROM g', 'TRUNCATE g', 'DROP TABLE g']) {
      const e = await blocked(sql, { allowWrites: true });
      assert.ok(e && /security policy/.test(e.message), `allowWrites:true 仍应拦截: ${sql}，实际 ${e && e.message}`);
    }
    assert.strictEqual(rowsOf(await exec(db, 'SELECT COUNT(*) FROM g'))[0][0], 2, '拦截后数据应保持不变');
    await exec(db, 'CREATE UNIQUE INDEX idx_g ON g(id)');
    const dropped = await executeSQL(db, 'DROP INDEX idx_g', { allowWrites: true });
    assert.match(String(dropped.message || ''), /dropped/, 'DROP INDEX 仍应被 allowWrites:true 放行（#662 不回归）');
    const off = await executeSQL(db, 'UPDATE g SET v = 7', { safety: false });
    assert.strictEqual(off.affectedRows, 2, 'safety:false 仍是全量放行逃生阀');
    // 带 WHERE 的正常写不受影响
    const okUpd = await executeSQL(db, 'UPDATE g SET v = 5 WHERE id = 1', { allowWrites: true });
    assert.strictEqual(okUpd.affectedRows, 1);
    db.close();
  });

  // ---------- U8-07 ----------
  await t('audit17 U8-07 DECIMAL(10,2) 读出固定两位小数，SUM/AVG 按定点十进制精确计算无浮点尾巴', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE dec (id INT PRIMARY KEY, price DECIMAL(10,2))');
    await exec(db, 'INSERT INTO dec VALUES (1, 10.005), (2, 10.999), (3, 3.5)');
    const prices = rowsOf(await exec(db, 'SELECT price FROM dec ORDER BY id')).map(r => r[0]);
    assert.deepStrictEqual(prices, [10.01, '11.00', '3.50'], '保留标度尾零: ' + JSON.stringify(prices));
    const star = rowsOf(await exec(db, 'SELECT * FROM dec ORDER BY id')).map(r => r[1]);
    assert.deepStrictEqual(star, [10.01, '11.00', '3.50'], 'SELECT * 同样固定标度: ' + JSON.stringify(star));
    const [agg] = rowsOf(await exec(db, 'SELECT SUM(price) AS s, AVG(price) AS a FROM dec'));
    assert.strictEqual(agg[0], 24.51, 'SUM 应为 24.51，无 24.509999999999998 尾巴: ' + agg[0]);
    assert.strictEqual(agg[1], 8.17, 'AVG 应为 8.17: ' + agg[1]);
    // 同列数值比较/计算仍按数值
    const cnt = rowsOf(await exec(db, 'SELECT COUNT(*) FROM dec WHERE price > 10'));
    assert.strictEqual(Number(cnt[0][0]), 2, 'price > 10 应命中 10.01 与 11.00');
    db.close();
  });

  console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILURES'} — ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
})().catch((e) => { console.error(e && e.stack || e); process.exit(1); });