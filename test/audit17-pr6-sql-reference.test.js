/*
 * audit17 PR6 回归测试：SQL 参考文档一致性 5 条（U8-01 / U8-03·U4-13 / U8-05 / U8-06 / U8-08）。
 *
 * 覆盖：
 *   U8-01 [P2] CREATE INDEX / CREATE UNIQUE INDEX 建在不存在的列上必须报
 *              1072 Key column 'x' doesn't exist in table，不再建幻影列。
 *   U8-03 / U4-13 [P3] JSON `->` / JSON_EXTRACT 返回原始 JSON（字符串带双引号，
 *              对象/数组原样透传，数字/布尔原生）；`->>` 才脱引号返回裸文本。
 *   U8-05 [P3] 非法日历日（如 2026-02-30）在 TO_DAYS / DATE_FORMAT / TO_SECONDS
 *              等日期函数返回 NULL，不再靠 Date.UTC 溢出归一到相邻月。
 *   U8-06 [P3] 列名大小写不敏感：SELECT mycol 能解析到已建列 myCol；完全不存在
 *              的列仍报 1054。
 *   U8-08 [P3] FROM_DAYS(0) 返回零日期 '0000-00-00'，不再格式化成 '0-01-01'。
 *
 * 前 5 组走内嵌 Database / executeSQL；末段经 mysql2 / pg 真实驱动连本机起的
 * 多协议服务做线协议冒烟（驱动不在 NODE_PATH 时整段 skip，不计失败）。
 * 运行：NODE_PATH=<drivers/node_modules> node test/audit17-pr6-sql-reference.test.js
 */
const assert = require('assert');
const path = require('path');
const net = require('net');
const ROOT = path.join(__dirname, '..');
const Database = require(path.join(ROOT, 'lib', 'database.js'));
const { executeSQL } = require(path.join(ROOT, 'lib', 'sql.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

async function run(db, sql, opts = {}) {
  return executeSQL(db, sql, { allowWrites: true, safety: false, ...opts });
}
async function one(db, sql) {
  const r = await run(db, sql);
  return r.rows[0][0];
}

(async () => {
  // ---------- U8-01：幻影索引列必须报 1072 ----------
  await t('U8-01 CREATE INDEX 建在不存在的列上报 1072，SHOW INDEX 无幻影列', async () => {
    const db = new Database(':memory:');
    await run(db, 'CREATE TABLE orders2 (id INT PRIMARY KEY, user_id INT)');

    let err = null;
    try { await run(db, 'CREATE INDEX ix_bad ON orders2(email)'); } catch (e) { err = e; }
    assert.ok(err, '不存在列上的普通索引必须报错');
    assert.strictEqual(err.code, 1072, `错误码应为 1072，实际 ${err.code}`);
    assert.ok(/Key column 'email' doesn't exist in table/.test(err.message), err.message);

    err = null;
    try { await run(db, 'CREATE UNIQUE INDEX ux_bad ON orders2(email)'); } catch (e) { err = e; }
    assert.ok(err, '不存在列上的唯一索引必须报错');
    assert.strictEqual(err.code, 1072);

    const show = await run(db, 'SHOW INDEX FROM orders2');
    const cols = show.rows.map(r => r[4]);
    assert.ok(!cols.includes('email'), `SHOW INDEX 不应回显 email，实际 ${JSON.stringify(cols)}`);
  });

  await t('U8-01 存在列上的普通/唯一/复合索引行为不回归', async () => {
    const db = new Database(':memory:');
    await run(db, 'CREATE TABLE t (a INT, b TEXT, c INT)');
    await run(db, 'CREATE INDEX idx_a ON t(a)');
    await run(db, 'CREATE UNIQUE INDEX idx_uc ON t(a,b)');
    await run(db, 'INSERT INTO t VALUES (1,\'x\',2)');
    await run(db, 'INSERT INTO t VALUES (2,\'y\',3)');
    const rows = await run(db, 'SELECT b FROM t WHERE a = 1');
    assert.deepStrictEqual(rows.rows, [['x']]);
    const show = await run(db, 'SHOW INDEX FROM t');
    const cols = show.rows.map(r => r[4]);
    assert.ok(cols.includes('a') && cols.includes('b'), JSON.stringify(cols));
    db.close && db.close();
  });

  // ---------- U8-03 / U4-13：JSON -> / ->> / JSON_EXTRACT 语义 ----------
  await t('U8-03 `->` / JSON_EXTRACT 返回原始 JSON，`->>` 返回裸文本', async () => {
    const db = new Database(':memory:');
    // 字符串标量：`->` / JSON_EXTRACT 带双引号，`->>` 脱引号
    assert.strictEqual(await one(db, `SELECT JSON_EXTRACT('{"a":"b"}', '$.a')`), '"b"');
    assert.strictEqual(await one(db, `SELECT '{"a":"b"}'->'$.a'`), '"b"');
    assert.strictEqual(await one(db, `SELECT '{"a":"b"}'->>'$.a'`), 'b');
    // 对象 / 数组原样透传
    assert.deepStrictEqual(await one(db, `SELECT '{"a":{"b":"x"}}'->'$.a'`), { b: 'x' });
    assert.deepStrictEqual(await one(db, `SELECT '{"a":[1,2,3]}'->'$.a'`), [1, 2, 3]);
    // 数字 / 布尔 / null 保持原生
    assert.strictEqual(await one(db, `SELECT '{"a":3}'->'$.a'`), 3);
    assert.strictEqual(await one(db, `SELECT '{"a":3}'->>'$.a'`), '3');
    assert.strictEqual(await one(db, `SELECT '{"a":true}'->'$.a'`), true);
    assert.strictEqual(await one(db, `SELECT '{"a":null}'->'$.a'`), null);
    // `->>` 取对象返回 JSON 文本
    assert.deepStrictEqual(await one(db, `SELECT '{"a":{"b":1}}'->>'$.a'`), '{"b":1}');
    // 链式：先 `->` 取对象再 `->>` 取裸文本
    assert.strictEqual(await one(db, `SELECT '{"addr":{"city":"SH"}}'->'addr'->>'city'`), 'SH');
    // 不存在路径 → null
    assert.strictEqual(await one(db, `SELECT '{"a":"b"}'->'$.nope'`), null);
    db.close && db.close();
  });

  // ---------- U8-05：非法日历日在日期函数返回 NULL ----------
  await t('U8-05 非法日期在 TO_DAYS / DATE_FORMAT / TO_SECONDS 返回 NULL', async () => {
    const db = new Database(':memory:');
    assert.strictEqual(await one(db, "SELECT TO_DAYS('2026-02-30')"), null);
    assert.strictEqual(await one(db, "SELECT TO_DAYS('2026-02-29')"), null);
    assert.strictEqual(await one(db, "SELECT DATE_FORMAT('2026-02-30', '%Y-%m-%d')"), null);
    assert.strictEqual(await one(db, "SELECT TO_SECONDS('2026-02-30 10:00:00')"), null);
    // 合法日期不回归：2026-03-02 与闰年 2024-02-29 仍可解析
    assert.strictEqual(await one(db, "SELECT TO_DAYS('2026-03-02')"), 740042);
    assert.strictEqual(await one(db, "SELECT DATE_FORMAT('2024-02-29', '%Y-%m-%d')"), '2024-02-29');
    assert.strictEqual(await one(db, "SELECT TO_DAYS('bad')"), null);
    db.close && db.close();
  });

  // ---------- U8-06：列名大小写不敏感，未知列仍报 1054 ----------
  await t('U8-06 列名大小写不敏感解析，未知列仍抛 1054', async () => {
    const db = new Database(':memory:');
    await run(db, 'CREATE TABLE c (myCol INT)');
    await run(db, 'INSERT INTO c VALUES (11)');
    assert.deepStrictEqual((await run(db, 'SELECT mycol FROM c')).rows, [[11]]);
    assert.deepStrictEqual((await run(db, 'SELECT MYCOL FROM c')).rows, [[11]]);
    assert.deepStrictEqual((await run(db, 'SELECT mycol, myCol FROM c')).rows, [[11, 11]]);
    // WHERE 条件同样大小写不敏感
    assert.deepStrictEqual((await run(db, 'SELECT myCol FROM c WHERE mycol = 11')).rows, [[11]]);

    let err = null;
    try { await run(db, 'SELECT zz FROM c'); } catch (e) { err = e; }
    assert.ok(err, '完全不存在的列必须报错');
    assert.strictEqual(err.code, 1054);
    assert.ok(/Unknown column 'zz'/.test(err.message), err.message);
    db.close && db.close();
  });

  // ---------- U8-08：FROM_DAYS(0) 返回零日期 ----------
  await t('U8-08 FROM_DAYS(0) 返回 0000-00-00，基准日往返不回归', async () => {
    const db = new Database(':memory:');
    assert.strictEqual(await one(db, 'SELECT FROM_DAYS(0)'), '0000-00-00');
    assert.strictEqual(await one(db, 'SELECT FROM_DAYS(1)'), '0000-00-00');
    assert.strictEqual(await one(db, 'SELECT FROM_DAYS(719528)'), '1970-01-01');
    assert.strictEqual(await one(db, 'SELECT FROM_DAYS(TO_DAYS(\'2024-05-06\'))'), '2024-05-06');
    assert.strictEqual(await one(db, 'SELECT FROM_DAYS(NULL)'), null);
    db.close && db.close();
  });

  // ---------- 真实驱动线协议冒烟（驱动缺失则 skip） ----------
  let pg = null, mysql = null;
  let driversAvailable = true;
  try {
    pg = require('pg');
    mysql = require('mysql2/promise');
  } catch (e) {
    driversAvailable = false;
  }

  async function freePort() {
    for (let i = 0; i < 12; i++) {
      const port = 3951 + Math.floor(Math.random() * 10);
      const probe = net.createServer();
      const ok = await new Promise((res) => {
        probe.once('error', () => res(false));
        probe.once('listening', () => res(true));
        probe.listen(port, '127.0.0.1');
      });
      await new Promise((res) => probe.close(res));
      if (ok) return port;
    }
    throw new Error('no free port in 3951-3960');
  }

  if (driversAvailable) {
    const { createMultiServer } = require(path.join(ROOT, 'lib', 'multiserver.js'));

    await t('协议冒烟：mysql2 线上 1072 幻影列拒绝 + JSON -> 带引号 + 列名大小写', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let pool;
      try {
        pool = mysql.createPool({ host: '127.0.0.1', port, user: 'root', password: '' });
        await pool.query('DROP TABLE IF EXISTS pr6m');
        await pool.query('CREATE TABLE pr6m (myCol INT, meta JSON)');
        await pool.query("INSERT INTO pr6m (myCol, meta) VALUES (11, '{\"plan\":\"pro\"}')");

        const [caseRows] = await pool.query('SELECT mycol FROM pr6m');
        assert.deepStrictEqual(caseRows.map(r => Number(r.mycol)), [11]);

        const [jsonRows] = await pool.query(`SELECT meta->'$.plan' AS v FROM pr6m`);
        assert.strictEqual(jsonRows[0].v, '"pro"');
        const [txtRows] = await pool.query(`SELECT meta->>'$.plan' AS v FROM pr6m`);
        assert.strictEqual(txtRows[0].v, 'pro');

        let err = null;
        try { await pool.query('CREATE INDEX ix_bad ON pr6m(email)'); } catch (e) { err = e; }
        assert.ok(err, '线上不存在列索引必须报错');
        // mysql2 线协议把数字码放到 errno（err.code 为错误符号名）
        assert.strictEqual(err.errno || err.code, 1072);
        assert.ok(/Key column 'email' doesn't exist in table/.test(err.message), err.message);
      } finally {
        if (pool) await pool.end();
        await new Promise((res) => srv.close(res));
      }
    });

    await t('协议冒烟：pg 线上 JSONB `->` 返回带引号文本，`->>` 返回裸文本', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      const c = new pg.Client({ host: '127.0.0.1', port, database: 'pr6p', user: 'root' });
      try {
        await c.connect();
        await c.query('DROP TABLE IF EXISTS pr6p');
        await c.query('CREATE TABLE pr6p (id INT PRIMARY KEY, meta JSONB)');
        await c.query("INSERT INTO pr6p (id, meta) VALUES (1, '{\"plan\":\"pro\"}')");
        const r = await c.query(`SELECT meta->'plan' AS v, meta->>'plan' AS t FROM pr6p WHERE id=1`);
        assert.strictEqual(r.rows[0].v, '"pro"');
        assert.strictEqual(r.rows[0].t, 'pro');
      } finally {
        await c.end();
        await new Promise((res) => srv.close(res));
      }
    });
  } else {
    console.log('skip - pg / mysql2 驱动不在 NODE_PATH，线协议冒烟整段跳过');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
