/*
 * audit14 PR03 回归测试：A-01 / A-02 / A-03 / A-06 / A-07。
 *   node test/audit14-pr03.test.js
 *
 * 覆盖：
 *   A-01 PG 路由正则先剥字符串字面量/注释：邮箱、URL 内的 `word.word` 不再被
 *        误判为 `db.table` 限定名，含点号文本的 INSERT/SELECT 不再回 42P01。
 *   A-02 SHOW COLUMNS / SHOW CREATE TABLE 回显读 def.required：NOT NULL / 主键列
 *        Null=NO，DDL 保留 NOT NULL 子句，与 information_schema 口径一致。
 *   A-03 布尔写整型 / TINYINT(1) 列归一 1/0：query 文本协议与 execute 预处理
 *        协议口径一致，不再抛 1292。
 *   A-06 预处理协议 BLOB 绑定参数保留原始字节，非 UTF-8 字节不被替换成 U+FFFD。
 *   A-07 MySQL 1045 拒绝报文为标准格式 `Access denied for user 'u'@'h' (using password: YES/NO)`。
 *
 * 全部经真实驱动（pg / mysql2）直连本机起的多协议服务；驱动不在 NODE_PATH 时
 * 整组 skip（不计失败）。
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

// 本 PR 端口区间 3630–3639；EADDRINUSE 重试若干次。
async function freePort() {
  for (let i = 0; i < 12; i++) {
    const port = 3630 + Math.floor(Math.random() * 10);
    const probe = net.createServer();
    const ok = await new Promise((res) => {
      probe.once('error', () => res(false));
      probe.once('listening', () => res(true));
      probe.listen(port, '127.0.0.1');
    });
    await new Promise((res) => probe.close(res));
    if (ok) return port;
  }
  throw new Error('no free port in 3630-3639');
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

  // ---------- A-01：PG 字面量内点号不再触发跨库路由 42P01 ------------------
  await t('audit14 A-01 PG 邮箱/URL 字面量内点号不误判 db.table，INSERT/SELECT 正常', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    let c;
    try {
      c = new pg.Client({ host: '127.0.0.1', port: srv.address.port, database: 'dotdb', user: 'root' });
      await c.connect();
      try {
        await c.query('DROP TABLE IF EXISTS em');
        await c.query('CREATE TABLE em (id INT PRIMARY KEY, email TEXT, note TEXT)');
        await c.query("INSERT INTO em (id, email) VALUES (1, 'alice')");
        await c.query("INSERT INTO em (id, email) VALUES (2, 'a@x.com')");
        await c.query("INSERT INTO em (id, note) VALUES (3, 'https://example.com/path')");

        const byEmail = await c.query("SELECT id, email FROM em WHERE email = 'a@x.com'");
        assert.strictEqual(byEmail.rows.length, 1);
        assert.strictEqual(byEmail.rows[0].id, 2);

        const all = await c.query('SELECT id, note FROM em WHERE id = 3');
        assert.strictEqual(all.rows.length, 1);
        assert.strictEqual(all.rows[0].note, 'https://example.com/path');
      } finally {
        await c.end();
      }
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- A-02：SHOW COLUMNS / SHOW CREATE TABLE 保留 NOT NULL ----------
  await t('audit14 A-02 SHOW COLUMNS Null 列与 SHOW CREATE TABLE 正确回显非空约束', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    let pool;
    try {
      pool = mysql.createPool({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await pool.query('CREATE DATABASE nullmeta');
      await pool.query('USE nullmeta');
      await pool.query('CREATE TABLE users (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL, age INT NULL, email VARCHAR(100) NOT NULL)');

      const [cols] = await pool.query('SHOW COLUMNS FROM users');
      const nullByCol = Object.fromEntries(cols.map((r) => [r.Field, r.Null]));
      assert.strictEqual(nullByCol.id, 'NO');
      assert.strictEqual(nullByCol.name, 'NO');
      assert.strictEqual(nullByCol.age, 'YES');
      assert.strictEqual(nullByCol.email, 'NO');

      const [sc] = await pool.query('SHOW CREATE TABLE users');
      const ddl = sc[0]['Create Table'];
      assert(/`name` varchar\(50\) NOT NULL/.test(ddl), `DDL 缺 name NOT NULL: ${ddl}`);
      assert(/`email` varchar\(100\) NOT NULL/.test(ddl), `DDL 缺 email NOT NULL: ${ddl}`);
      assert(!/`age` int.*NOT NULL/.test(ddl), `age 不应标 NOT NULL: ${ddl}`);

      const [isc] = await pool.query("SELECT COLUMN_NAME, IS_NULLABLE FROM information_schema.columns WHERE TABLE_SCHEMA='nullmeta' ORDER BY ORDINAL_POSITION");
      const iscByCol = Object.fromEntries(isc.map((r) => [r.COLUMN_NAME, r.IS_NULLABLE]));
      assert.deepStrictEqual(iscByCol, { id: 'NO', name: 'NO', age: 'YES', email: 'NO' });
    } finally {
      if (pool) await pool.end();
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- A-03：布尔写整型/TINYINT(1) 归一 1/0，两协议口径一致 ----------
  await t('audit14 A-03 布尔写入 TINYINT(1) 归一 1/0，query 与 execute 口径一致', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    let pool;
    try {
      pool = mysql.createPool({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await pool.query('CREATE DATABASE bk');
      await pool.query('USE bk');
      await pool.query('CREATE TABLE bt (id INT, flag TINYINT(1))');

      await pool.query('INSERT INTO bt (id, flag) VALUES (1, TRUE)');
      await pool.query('INSERT INTO bt (id, flag) VALUES (2, FALSE)');
      const [lit] = await pool.query('SELECT id, flag FROM bt ORDER BY id');
      assert.strictEqual(Number(lit[0].flag), 1);
      assert.strictEqual(Number(lit[1].flag), 0);

      await pool.query('INSERT INTO bt (id, flag) VALUES (3, ?)', [true]);
      const [qp] = await pool.query('SELECT flag FROM bt WHERE id=3');
      assert.strictEqual(Number(qp[0].flag), 1);

      await pool.execute('INSERT INTO bt (id, flag) VALUES (4, ?)', [false]);
      const [ep] = await pool.execute('SELECT flag FROM bt WHERE id=4');
      assert.strictEqual(Number(ep[0].flag), 0);
    } finally {
      if (pool) await pool.end();
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- A-06：预处理 BLOB 绑定参数保真往返 ---------------------------
  await t('audit14 A-06 execute 绑定 BLOB 非 UTF-8 字节保真往返，不被 U+FFFD 替换', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    let pool;
    try {
      pool = mysql.createPool({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await pool.query('CREATE DATABASE blobdb');
      await pool.query('USE blobdb');
      await pool.query('CREATE TABLE bt (id INT PRIMARY KEY, payload BLOB)');
      const raw = Buffer.from([0x00, 0xff, 0x10, 0x41, 0x7f, 0x00]);

      await pool.query('INSERT INTO bt (id, payload) VALUES (?, ?)', [1, raw]);
      await pool.execute('INSERT INTO bt (id, payload) VALUES (?, ?)', [2, raw]);

      const [rows] = await pool.query('SELECT id, payload FROM bt ORDER BY id');
      for (const row of rows) {
        const got = Buffer.isBuffer(row.payload) ? row.payload : Buffer.from(row.payload, 'binary');
        assert.strictEqual(got.toString('hex'), raw.toString('hex'), `id=${row.id} 字节不一致: ${got.toString('hex')}`);
      }
    } finally {
      if (pool) await pool.end();
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- A-07：1045 报文标准格式（主机段 + using password） -------------
  await t('audit14 A-07 MySQL 1045 拒绝报文含主机段与 using password 尾注', async () => {
    const srv = await listenRandom({
      dataDir: ':memory:',
      auth: { admin: { password: 'secret', databases: ['*'] } },
    });
    try {
      for (const [user, password] of [['admin', 'wrong'], ['ghost', 'x']]) {
        let err = null;
        try {
          const c = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user, password, database: 'x' });
          await c.end();
        } catch (e) {
          err = e;
        }
        assert(err, '认证失败必须抛错');
        assert.strictEqual(err.errno, 1045);
        assert(/Access denied for user '[^']+'@'[^']+' \(using password: (YES|NO)\)/.test(err.message),
          `报文格式不符: ${err.message}`);
        assert(/using password: YES/.test(err.message), `应标注 using password: YES: ${err.message}`);
      }
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
