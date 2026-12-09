/*
 * audit13 PR01 回归测试：A-01 / A-02 / A-03 / A-05 / F-03。
 *   node test/audit13-pr01.test.js
 *
 * 覆盖：
 *   A-01 PG JSONB/JSON 列回读结构化对象走 JSON 文本编码，不再被 String() 成 "[object Object]"。
 *   A-02 MySQL 常见列类型（TIME/BIT/BLOB/VARBINARY/BINARY/ENUM/TEXT·BLOB 族/MEDIUMINT/YEAR）
 *        CREATE TABLE 被识别并归一到既有存储类型。
 *   A-03 MySQL 预处理协议（execute）下 LIMIT ? / LIMIT ? OFFSET ? 占位符解析期不再被拒。
 *   A-05 PG 错误响应回填 position / table / column 定位字段（42601/42703/42P01）。
 *   F-03 idleTimeout 对 PG 连接同样生效：空闲超时会话被服务端销毁，注册表与引擎随之回收。
 *
 * 全部经真实驱动（pg / mysql2）直连本机起的多协议服务；驱动不在 NODE_PATH 时整组 skip（不计失败）。
 */
const path = require('path');
const net = require('net');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const { createMultiServer } = require(path.join(ROOT, 'lib', 'multiserver.js'));

let pg = null;
let mysql = null;
let driversAvailable = true;
try {
  pg = require('pg');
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

// 随机选取 45000–46999 端口；EADDRINUSE 重试若干次。
async function freePort() {
  for (let i = 0; i < 12; i++) {
    const port = 45000 + Math.floor(Math.random() * 2000);
    const probe = net.createServer();
    const ok = await new Promise((res) => {
      probe.once('error', () => res(false));
      probe.once('listening', () => res(true));
      probe.listen(port, '127.0.0.1');
    });
    await new Promise((res) => probe.close(res));
    if (ok) return port;
  }
  throw new Error('no free port in 45000-46999');
}

async function listenRandom(opts) {
  const port = await freePort();
  const srv = createMultiServer({ ...opts, port, host: '127.0.0.1' });
  await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
  return srv;
}

(async () => {
  if (!driversAvailable) {
    console.log('skipped: pg / mysql2 驱动不在 NODE_PATH，整组跳过');
    console.log('0 passed, 0 failed');
    process.exit(0);
  }

  // ---------- A-01：PG JSONB/JSON 回读结构化对象 --------------------------
  await t('audit13 A-01 JSONB/JSON 列回读为结构化对象，不再是 [object Object]', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    try {
      const c = new pg.Client({ host: '127.0.0.1', port: srv.address.port, database: 'a01', user: 'root' });
      await c.connect();
      try {
        await c.query('DROP TABLE IF EXISTS pj');
        await c.query('CREATE TABLE pj (id INT PRIMARY KEY, meta JSONB, j JSON)');
        await c.query('INSERT INTO pj (id, meta, j) VALUES ($1, $2, $3)',
          [1, '{"x":2,"nested":{"z":[1,2]}}', '{"k":"v"}']);
        const r = await c.query('SELECT id, meta, j FROM pj WHERE id=1');
        const row = r.rows[0];
        assert.deepStrictEqual(row.meta, { x: 2, nested: { z: [1, 2] } }, JSON.stringify(row.meta));
        assert.deepStrictEqual(row.j, { k: 'v' }, JSON.stringify(row.j));
      } finally {
        await c.end();
      }
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- A-02：MySQL 常见列类型建表被接受 ----------------------------
  await t('audit13 A-02 MySQL 常见列类型 CREATE TABLE 全部被识别', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    let pool;
    try {
      pool = mysql.createPool({ host: '127.0.0.1', port: srv.address.port, user: 'root', password: '' });
      const types = [
        'MEDIUMINT', 'TINYTEXT', 'MEDIUMTEXT', 'LONGTEXT',
        'BLOB', 'TINYBLOB', 'MEDIUMBLOB', 'LONGBLOB', 'VARBINARY(20)', 'BINARY(5)',
        'TIME', 'YEAR', 'BIT(8)', "ENUM('a','b')",
      ];
      for (const type of types) {
        await pool.query('DROP TABLE IF EXISTS tt');
        await pool.query(`CREATE TABLE tt (id INT PRIMARY KEY, v ${type})`);
      }
      // 抽样落库/回读：整型、文本、时间、枚举各一族，确认归一后写入不抛类型错。
      await pool.query('DROP TABLE IF EXISTS tt');
      await pool.query('CREATE TABLE tt (a MEDIUMINT, b TINYTEXT, c TIME, d ENUM(\'x\',\'y\'))');
      await pool.query("INSERT INTO tt (a, b, c, d) VALUES (100, 'txt', '12:30:00', 'y')");
      const [rows] = await pool.query('SELECT a, b, c, d FROM tt');
      assert.strictEqual(Number(rows[0].a), 100);
      assert.strictEqual(rows[0].b, 'txt');
      assert.strictEqual(rows[0].d, 'y');
    } finally {
      if (pool) await pool.end();
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- A-03：预处理协议 LIMIT ? / LIMIT ? OFFSET ? ----------------
  await t('audit13 A-03 execute 预处理 LIMIT ? 与 LIMIT ? OFFSET ? 分页生效', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    let pool;
    try {
      pool = mysql.createPool({ host: '127.0.0.1', port: srv.address.port, user: 'root', password: '' });
      await pool.query('DROP TABLE IF EXISTS lm');
      await pool.query('CREATE TABLE lm (id INT PRIMARY KEY, n INT)');
      await pool.query('INSERT INTO lm VALUES (1,10),(2,20),(3,30),(4,40)');

      const [q] = await pool.query('SELECT id FROM lm ORDER BY id LIMIT ?', [2]);
      assert.deepStrictEqual(q.map((r) => Number(r.id)), [1, 2]);

      const [p1] = await pool.execute('SELECT id FROM lm ORDER BY id LIMIT ?', [2]);
      assert.deepStrictEqual(p1.map((r) => Number(r.id)), [1, 2]);

      const [p2] = await pool.execute('SELECT id FROM lm ORDER BY id LIMIT ? OFFSET ?', [1, 1]);
      assert.deepStrictEqual(p2.map((r) => Number(r.id)), [2]);
    } finally {
      if (pool) await pool.end();
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- A-05：PG 错误帧回填 position/table/column -------------------
  await t('audit13 A-05 PG 错误响应回填 position/table/column 定位字段', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    try {
      const c = new pg.Client({ host: '127.0.0.1', port: srv.address.port, database: 'a05', user: 'root' });
      await c.connect();
      try {
        await c.query('DROP TABLE IF EXISTS er');
        await c.query('CREATE TABLE er (id INT PRIMARY KEY, name VARCHAR(20))');

        let es = null;
        try { await c.query('SELECT * FROM er WHERE ='); } catch (e) { es = e; }
        assert(es, '语法错必须抛错');
        assert.strictEqual(es.code, '42601');
        assert(es.position != null && Number(es.position) > 0, `语法错应带 position，got ${es.position}`);

        let ec = null;
        try { await c.query('SELECT nosuchcol FROM er'); } catch (e) { ec = e; }
        assert(ec, '未知列必须抛错');
        assert.strictEqual(ec.code, '42703');
        assert.strictEqual(ec.column, 'nosuchcol');

        let et = null;
        try { await c.query('SELECT * FROM nosuchtable'); } catch (e) { et = e; }
        assert(et, '未知表必须抛错');
        assert.strictEqual(et.code, '42P01');
        assert.strictEqual(et.table, 'nosuchtable');
      } finally {
        await c.end();
      }
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- F-03：idleTimeout 对 PG 连接同样生效 -------------------------
  await t('audit13 F-03 idleTimeout 到期回收 PG 空闲会话（与 MySQL 口径一致）', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true, idleTimeout: 400 });
    let mc;
    let pc;
    try {
      mc = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await new Promise((r) => setTimeout(r, 800));

      pc = new pg.Client({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      let pgErr = null;
      pc.on('error', (e) => { pgErr = e.message; });
      await pc.connect();
      await new Promise((r) => setTimeout(r, 800));

      assert.strictEqual(srv._sockets.size, 0, '空闲超时后 sockets 注册表应清空');
      assert.strictEqual(srv._conns.size, 0, '空闲超时后 conns 注册表应清空');

      let pgQueryClosed = false;
      try { await pc.query('SELECT 1'); } catch (_) { pgQueryClosed = true; }
      assert(pgQueryClosed || !!pgErr, '到期被销毁的 PG 连接不应再可查询');
    } finally {
      if (mc) await mc.end().catch(() => {});
      if (pc) await pc.end().catch(() => {});
      await new Promise((res) => srv.close(res));
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
