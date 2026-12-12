/*
 * audit15 pr02 回归测试：B-01 / B-02 / B-03 / B-04 / B-05。
 *   node test/audit15-pr02.test.js
 *
 * 覆盖（公共 API 直连 :memory: 库；mysql2 驱动可用时另起真实 socket 服务复验
 * JSON 函数在协议路径同样生效，驱动缺失则整组跳过，不 mock 被测逻辑）：
 *   B-01 INSERT ... VALUES / INSERT ... SET 的值位置解析函数调用与算术表达式，
 *        字面量 / NULL / 默认值行为保持不变。
 *   B-02 JSON_TYPE(json, path) 路径不存在返回 NULL（不再是 'UNKNOWN'）。
 *   B-03 JSON_REPLACE 仅替换已存在路径，缺失路径保持原样（不新增）。
 *   B-04 JSON_OVERLAPS 对象共同键值对 / 数组共同元素 → 1，否则 0；NULL → NULL。
 *   B-05 JSON_CONTAINS_PATH(json, 'one'|'all', path...) 路径存在判断。
 */
const assert = require('assert');
const path = require('path');
const net = require('net');
const ROOT = path.join(__dirname, '..');
const { Database } = require(path.join(ROOT, 'index.js'));

let mysql = null;
let driversAvailable = true;
try {
  mysql = require('mysql2/promise');
} catch (e) {
  driversAvailable = false;
}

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

async function newDb() {
  const db = new Database(':memory:');
  return db;
}

async function one(db, sql) {
  const r = await db.query(sql);
  const rows = r.rows || r;
  return rows[0] && rows[0][0];
}

// 结果可能是对象，也可能是 JSON 文本，归一后再深比较。
function asJson(v) {
  if (v == null) return v;
  if (typeof v === 'string') { try { return JSON.parse(v); } catch (e) { return v; } }
  return v;
}

(async () => {
  // ---------- B-01：INSERT 值位置解析函数 / 表达式 --------------------------
  await t('B-01 VALUES(NOW()) 写入当前时间，值正确', async () => {
    const db = await newDb();
    await db.query("CREATE TABLE t(id INT, dt DATETIME, s VARCHAR(30), n DECIMAL(10,2))");
    await db.query("INSERT INTO t VALUES(1, '2026-03-04 10:00:00', 'abc', 1.5)");
    await db.query("INSERT INTO t(id, dt) VALUES(2, NOW())");
    const rows = (await db.query("SELECT id, dt FROM t WHERE id=2")).rows;
    assert.strictEqual(rows.length, 1);
    assert.ok(rows[0][1] != null && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(String(rows[0][1])),
      `NOW() 应写出时间戳，got ${JSON.stringify(rows[0][1])}`);
    db.close && db.close();
  });

  await t('B-01 VALUES(CONCAT(...)) 函数结果落库', async () => {
    const db = await newDb();
    await db.query("CREATE TABLE t(id INT, s VARCHAR(30))");
    await db.query("INSERT INTO t(id, s) VALUES(3, CONCAT('a','b'))");
    const v = await one(db, "SELECT s FROM t WHERE id=3");
    assert.strictEqual(v, 'ab');
    db.close && db.close();
  });

  await t('B-01 VALUES 算术表达式 1+2 与括号分组 ((1+2)*3) 正确求值', async () => {
    const db = await newDb();
    await db.query("CREATE TABLE t(id INT, n INT)");
    await db.query("INSERT INTO t(id, n) VALUES(4, 1+2)");
    await db.query("INSERT INTO t(id, n) VALUES(5, (1+2)*3)");
    const a = await one(db, "SELECT n FROM t WHERE id=4");
    const b = await one(db, "SELECT n FROM t WHERE id=5");
    assert.strictEqual(a, 3);
    assert.strictEqual(b, 9);
    db.close && db.close();
  });

  await t('B-01 INSERT ... SET col=NOW() 赋值右侧函数可用', async () => {
    const db = await newDb();
    await db.query("CREATE TABLE t(id INT, dt DATETIME)");
    await db.query("INSERT INTO t SET id=6, dt=NOW()");
    const rows = (await db.query("SELECT id, dt FROM t WHERE id=6")).rows;
    assert.strictEqual(rows.length, 1);
    assert.ok(rows[0][1] != null, 'SET NOW() 应写出时间戳');
    db.close && db.close();
  });

  await t('B-01 字面量 / NULL 插入行为保持不变', async () => {
    const db = await newDb();
    await db.query("CREATE TABLE t(id INT, s VARCHAR(30), n DECIMAL(10,2))");
    await db.query("INSERT INTO t VALUES(1, 'abc', 1.5)");
    await db.query("INSERT INTO t(id, s, n) VALUES(2, NULL, NULL)");
    const lit = (await db.query("SELECT s, n FROM t WHERE id=1")).rows[0];
    assert.strictEqual(lit[0], 'abc');
    assert.strictEqual(Number(lit[1]), 1.5);
    const nul = (await db.query("SELECT s, n FROM t WHERE id=2")).rows[0];
    assert.strictEqual(nul[0], null);
    assert.strictEqual(nul[1], null);
    db.close && db.close();
  });

  // ---------- B-02：JSON_TYPE 缺失路径返回 NULL --------------------------
  await t('B-02 JSON_TYPE 存在路径返回大写类型名', async () => {
    const db = await newDb();
    assert.strictEqual(await one(db, "SELECT JSON_TYPE('{\"a\":{\"b\":1}}', '$.a')"), 'OBJECT');
    assert.strictEqual(await one(db, "SELECT JSON_TYPE('{\"a\":[1,2]}', '$.a')"), 'ARRAY');
    assert.strictEqual(await one(db, "SELECT JSON_TYPE('\"hi\"')"), 'STRING');
    db.close && db.close();
  });

  await t('B-02 JSON_TYPE 缺失对象键 / 嵌套路径 / 越界数组下标返回 NULL', async () => {
    const db = await newDb();
    assert.strictEqual(await one(db, "SELECT JSON_TYPE('{\"a\":1}', '$.b')"), null);
    assert.strictEqual(await one(db, "SELECT JSON_TYPE('{\"a\":{\"b\":1}}', '$.a.c')"), null);
    assert.strictEqual(await one(db, "SELECT JSON_TYPE('{\"a\":[1,2]}', '$.a[9]')"), null);
    db.close && db.close();
  });

  await t('B-02 JSON null 路径仍返回 NULL 类型名（回归守卫）', async () => {
    const db = await newDb();
    assert.strictEqual(await one(db, "SELECT JSON_TYPE('{\"a\":null}', '$.a')"), 'NULL');
    db.close && db.close();
  });

  // ---------- B-03：JSON_REPLACE 仅改已存在路径 ---------------------------
  await t('B-03 JSON_REPLACE 更新已存在路径，缺失路径不新增', async () => {
    const db = await newDb();
    const v = asJson(await one(db, "SELECT JSON_REPLACE('{\"a\":1,\"b\":2}', '$.a', 99, '$.c', 5)"));
    assert.deepStrictEqual(v, { a: 99, b: 2 });
    db.close && db.close();
  });

  await t('B-03 JSON_REPLACE 嵌套对象与数组下标替换，越界下标不动', async () => {
    const db = await newDb();
    const nested = asJson(await one(db, "SELECT JSON_REPLACE('{\"a\":{\"b\":1},\"c\":3}', '$.a.b', 99, '$.a.x', 7)"));
    assert.deepStrictEqual(nested, { a: { b: 99 }, c: 3 });
    const arr = asJson(await one(db, "SELECT JSON_REPLACE('[1,2,3]', '$[1]', 9, '$[5]', 8)"));
    assert.deepStrictEqual(arr, [1, 9, 3]);
    db.close && db.close();
  });

  await t('B-03 对照：JSON_SET 仍存在更新、不存在创建', async () => {
    const db = await newDb();
    const v = asJson(await one(db, "SELECT JSON_SET('{\"a\":1,\"b\":2}', '$.a', 99, '$.c', 5)"));
    assert.deepStrictEqual(v, { a: 99, b: 2, c: 5 });
    db.close && db.close();
  });

  // ---------- B-04：JSON_OVERLAPS ----------------------------------------
  await t('B-04 数组命中共同元素 → 1，无共同元素 → 0', async () => {
    const db = await newDb();
    assert.strictEqual(await one(db, "SELECT JSON_OVERLAPS('[1,2,3]', '[2,4]')"), 1);
    assert.strictEqual(await one(db, "SELECT JSON_OVERLAPS('[1,2]', '[3,4]')"), 0);
    db.close && db.close();
  });

  await t('B-04 对象共同键值对 → 1，同键不同值 → 0', async () => {
    const db = await newDb();
    assert.strictEqual(await one(db, "SELECT JSON_OVERLAPS('{\"a\":1,\"b\":2}', '{\"b\":2,\"c\":3}')"), 1);
    assert.strictEqual(await one(db, "SELECT JSON_OVERLAPS('{\"a\":1}', '{\"a\":9}')"), 0);
    db.close && db.close();
  });

  await t('B-04 标量相等 → 1，不等 → 0；任一参数 NULL → NULL', async () => {
    const db = await newDb();
    assert.strictEqual(await one(db, "SELECT JSON_OVERLAPS('5', '5')"), 1);
    assert.strictEqual(await one(db, "SELECT JSON_OVERLAPS('5', '6')"), 0);
    assert.strictEqual(await one(db, "SELECT JSON_OVERLAPS(NULL, '[1]')"), null);
    assert.strictEqual(await one(db, "SELECT JSON_OVERLAPS('[1]', NULL)"), null);
    db.close && db.close();
  });

  // ---------- B-05：JSON_CONTAINS_PATH -----------------------------------
  await t('B-05 one 任一命中 → 1；all 全部命中 → 1', async () => {
    const db = await newDb();
    assert.strictEqual(await one(db, "SELECT JSON_CONTAINS_PATH('{\"a\":1,\"b\":2}', 'one', '$.a', '$.c')"), 1);
    assert.strictEqual(await one(db, "SELECT JSON_CONTAINS_PATH('{\"a\":1,\"b\":2}', 'all', '$.a', '$.b')"), 1);
    assert.strictEqual(await one(db, "SELECT JSON_CONTAINS_PATH('[1,2]', 'one', '$[1]')"), 1);
    db.close && db.close();
  });

  await t('B-05 all 有缺失 → 0；one 全缺失 → 0；NULL 文档 → NULL', async () => {
    const db = await newDb();
    assert.strictEqual(await one(db, "SELECT JSON_CONTAINS_PATH('{\"a\":1}', 'all', '$.a', '$.b')"), 0);
    assert.strictEqual(await one(db, "SELECT JSON_CONTAINS_PATH('{\"a\":1}', 'one', '$.b', '$.c')"), 0);
    assert.strictEqual(await one(db, "SELECT JSON_CONTAINS_PATH(NULL, 'one', '$.a')"), null);
    db.close && db.close();
  });

  // ---------- 真实 MySQL 协议路径复验（驱动缺失则跳过） -------------------
  if (!driversAvailable) {
    console.log('skipped: mysql2 驱动不在 NODE_PATH，协议路径整组跳过');
  } else {
    const { createMultiServer } = require(path.join(ROOT, 'lib', 'multiserver.js'));

    async function freePort() {
      for (let i = 0; i < 12; i++) {
        const port = 3660 + Math.floor(Math.random() * 10);
        const probe = net.createServer();
        const ok = await new Promise((res) => {
          probe.once('error', () => res(false));
          probe.once('listening', () => res(true));
          probe.listen(port, '127.0.0.1');
        });
        await new Promise((res) => probe.close(res));
        if (ok) return port;
      }
      throw new Error('no free port in 3660-3669');
    }

    await t('B-02/B-03/B-04/B-05 经 mysql 协议 socket 生效', async () => {
      const port = await freePort();
      const srv = createMultiServer({ dataDir: ':memory:', noAuth: true, port, host: '127.0.0.1' });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let pool;
      try {
        pool = mysql.createPool({ host: '127.0.0.1', port, user: 'root' });
        await pool.query('CREATE DATABASE pr02proto');
        await pool.query('USE pr02proto');
        await pool.query('CREATE TABLE t(id INT, s VARCHAR(30), n INT)');
        await pool.query("INSERT INTO t(id, s) VALUES(1, CONCAT('x','y'))");

        const [rType] = await pool.query("SELECT JSON_TYPE('{\"a\":1}', '$.b')");
        assert.strictEqual(rType[0][Object.keys(rType[0])[0]], null);

        const [rReplace] = await pool.query("SELECT JSON_REPLACE('{\"a\":1,\"b\":2}', '$.a', 99, '$.c', 5)");
        assert.deepStrictEqual(asJson(rReplace[0][Object.keys(rReplace[0])[0]]), { a: 99, b: 2 });

        const [rOver] = await pool.query("SELECT JSON_OVERLAPS('[1,2,3]', '[2,4]')");
        assert.strictEqual(rOver[0][Object.keys(rOver[0])[0]], 1);

        const [rPath] = await pool.query("SELECT JSON_CONTAINS_PATH('{\"a\":1}', 'all', '$.a', '$.b')");
        assert.strictEqual(rPath[0][Object.keys(rPath[0])[0]], 0);

        const [rIns] = await pool.query('SELECT s FROM t WHERE id=1');
        assert.strictEqual(rIns[0].s, 'xy');
      } finally {
        if (pool) await pool.end();
        await new Promise((res) => srv.close(res));
      }
    });
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
