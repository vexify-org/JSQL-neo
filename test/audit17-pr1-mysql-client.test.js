/*
 * audit17 PR1 · MySQL 客户端用户旅程回归（U3-01 / U3-05 / U3-06 / U3-07 / U3-08）
 *
 *   U3-01 [P1] VARCHAR/字符串主键插入被拒 1105，且报错前行已落库；
 *   U3-05 [P2] DECIMAL(12,2) 合法值 9999999999.99 被误报 Data too long；
 *   U3-06 [P2] CURRENT_USER() / USER() 缺失（1305）；
 *   U3-07 [P2] ENUM 非法值被接受入库；
 *   U3-08 [P3] 日期列与 NOW()/CURDATE()/CURTIME() 回传类型不一致。
 *
 * 走真实 createMysqlServer + mysql2 驱动；驱动不在 NODE_PATH 时整组 skip。
 * 端口区间 3900–3910。
 */
const path = require('path');
const net = require('net');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const { createMysqlServer } = require(path.join(ROOT, 'lib', 'mysql_server.js'));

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

async function freePort() {
  for (let i = 0; i < 12; i++) {
    const port = 3900 + Math.floor(Math.random() * 11);
    const probe = net.createServer();
    const ok = await new Promise((res) => {
      probe.once('error', () => res(false));
      probe.once('listening', () => res(true));
      probe.listen(port, '127.0.0.1');
    });
    await new Promise((res) => probe.close(res));
    if (ok) return port;
  }
  throw new Error('no free port in 3900-3910');
}

async function listenRandom(opts) {
  const port = await freePort();
  const srv = createMysqlServer({ ...opts, port, host: '127.0.0.1' });
  await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
  return srv;
}

(async () => {
  if (!driversAvailable) {
    console.log('skipped: mysql2 驱动不在 NODE_PATH，整组跳过');
    console.log('0 passed, 0 failed');
    process.exit(0);
  }

  // ---------- U3-01：VARCHAR/字符串主键正常插入、去重、REPLACE ----------
  await t('U3-01 字符串主键可插入、重复报 1062、REPLACE 覆盖更新', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    let conn;
    try {
      conn = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await conn.query('CREATE DATABASE IF NOT EXISTS app');
      await conn.query('USE app');

      await conn.query('CREATE TABLE vpk (k VARCHAR(20) PRIMARY KEY, v TEXT)');
      const [ins] = await conn.query('INSERT INTO vpk (k, v) VALUES (?, ?)', ['x', '1']);
      assert.strictEqual(ins.affectedRows, 1, '首行插入应成功');
      assert.strictEqual(ins.insertId, 0, '非自增主键 insertId 应为 0');

      let dup = null;
      try { await conn.query('INSERT INTO vpk (k, v) VALUES (?, ?)', ['x', '2']); }
      catch (e) { dup = e; }
      assert(dup, '重复字符串主键必须拒绝');
      assert.strictEqual(dup.errno, 1062, `应为 ER_DUP_ENTRY 1062，实得 ${dup.errno}`);

      const [rows] = await conn.query('SELECT * FROM vpk');
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].k, 'x');
      assert.strictEqual(rows[0].v, '1');

      // REPLACE INTO 字符串主键（基线同样在 BigInt 转换处崩掉）
      await conn.query('CREATE TABLE rep (k VARCHAR(20) PRIMARY KEY, v TEXT)');
      await conn.query('REPLACE INTO rep (k, v) VALUES (?, ?)', ['q', '1']);
      await conn.query('REPLACE INTO rep (k, v) VALUES (?, ?)', ['q', '2']);
      const [rep] = await conn.query('SELECT * FROM rep');
      assert.strictEqual(rep.length, 1, 'REPLACE 后同键只留一行');
      assert.strictEqual(rep[0].v, '2');
    } finally {
      await conn.end();
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- U3-05：DECIMAL(12,2) 合法值入库，越界拒绝 ----------
  await t('U3-05 DECIMAL(12,2) 9999999999.99 入库；超 10 位整数位报 1264', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    let conn;
    try {
      conn = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await conn.query('CREATE DATABASE IF NOT EXISTS app');
      await conn.query('USE app');
      await conn.query('CREATE TABLE n (bi BIGINT, dec DECIMAL(12,2), dbl DOUBLE)');

      await conn.query('INSERT INTO n VALUES (?, ?, ?)', [1n, '1234.56', 1.5]);
      await conn.query('INSERT INTO n VALUES (?, ?, ?)', [-1n, '9999999999.99', -2.25]);

      let overflow = null;
      try { await conn.query('INSERT INTO n VALUES (?, ?, ?)', [2n, '99999999999.99', 1]); }
      catch (e) { overflow = e; }
      assert(overflow, '整数位 11 位超出 DECIMAL(12,2) 必须拒绝');
      assert.strictEqual(overflow.errno, 1264, `应为 ER_OUT_OF_RANGE 1264，实得 ${overflow.errno}`);

      const [rows] = await conn.query('SELECT dec FROM n ORDER BY dec');
      assert.strictEqual(rows.length, 2);
      assert.strictEqual(Number(rows[0].dec), 1234.56);
      const big = Number(rows[1].dec);
      assert(Math.abs(big - 9999999999.99) < 1e-6, `读回值应为 9999999999.99，实得 ${rows[1].dec}`);
    } finally {
      await conn.end();
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- U3-06：CURRENT_USER() / USER() 返回会话用户 ----------
  await t('U3-06 CURRENT_USER()/USER() 返回 user@host 会话标识', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    let conn;
    try {
      conn = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      const [cu] = await conn.query('SELECT CURRENT_USER()');
      const cuVal = Object.values(cu[0])[0];
      assert.strictEqual(typeof cuVal, 'string');
      assert(/^[^@]+@[^@]+$/.test(cuVal), `CURRENT_USER() 形状应为 user@host，实得 ${cuVal}`);

      const [usr] = await conn.query('SELECT USER()');
      const usrVal = Object.values(usr[0])[0];
      assert.strictEqual(typeof usrVal, 'string');
      assert(/^[^@]+@[^@]+$/.test(usrVal), `USER() 形状应为 user@host，实得 ${usrVal}`);

      // DATABASE() 既有口径不受影响
      await conn.query('CREATE DATABASE IF NOT EXISTS app');
      await conn.query('USE app');
      const [db] = await conn.query('SELECT DATABASE()');
      assert.strictEqual(Object.values(db[0])[0], 'app');
    } finally {
      await conn.end();
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- U3-07：ENUM 非法值严格拒绝（1265） ----------
  await t('U3-07 ENUM 成员外的值拒绝（1265），合法成员正常落库', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    let conn;
    try {
      conn = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await conn.query('CREATE DATABASE IF NOT EXISTS app');
      await conn.query('USE app');
      await conn.query('CREATE TABLE b (en ENUM("a","b"))');

      await conn.query('INSERT INTO b (en) VALUES (?)', ['a']);
      await conn.query('INSERT INTO b (en) VALUES (?)', ['b']);

      let bad = null;
      try { await conn.query('INSERT INTO b (en) VALUES (?)', ['zz']); }
      catch (e) { bad = e; }
      assert(bad, 'ENUM 非法值必须拒绝');
      assert.strictEqual(bad.errno, 1265, `应为 1265 ER_WARN_DATA_TRUNCATED，实得 ${bad.errno}`);

      const [rows] = await conn.query('SELECT en FROM b ORDER BY en');
      assert.strictEqual(rows.length, 2, '非法行不应落库');
      assert.deepStrictEqual(rows.map((r) => r.en).sort(), ['a', 'b']);
    } finally {
      await conn.end();
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- U3-08：日期函数结果列类型通告与日期列一致 ----------
  await t('U3-08 NOW()/CURDATE() 通告 Date，CURTIME() 通告 TIME 字符串', async () => {
    const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
    let conn;
    try {
      conn = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root', dateStrings: false });
      await conn.query('CREATE DATABASE IF NOT EXISTS app');
      await conn.query('USE app');
      await conn.query('CREATE TABLE dt (d DATE, dt DATETIME, ts TIMESTAMP, t TIME)');
      await conn.query("INSERT INTO dt (d, dt, ts, t) VALUES ('2026-01-31', '2026-01-31 10:20:30', '2026-01-31 10:20:30', '12:30:45')");

      const [rows] = await conn.query('SELECT * FROM dt');
      assert(rows[0].d instanceof Date, 'DATE 列应回 Date');
      assert(rows[0].dt instanceof Date, 'DATETIME 列应回 Date');
      assert(rows[0].ts instanceof Date, 'TIMESTAMP 列应回 Date');
      assert.strictEqual(typeof rows[0].t, 'string');

      const [now] = await conn.query('SELECT NOW()');
      const nowVal = Object.values(now[0])[0];
      assert(nowVal instanceof Date, `NOW() 应回 Date，实得 ${typeof nowVal}`);

      const [curdate] = await conn.query('SELECT CURDATE()');
      const cdVal = Object.values(curdate[0])[0];
      assert(cdVal instanceof Date, `CURDATE() 应回 Date，实得 ${typeof cdVal}`);

      const [curtime] = await conn.query('SELECT CURTIME()');
      const ctVal = Object.values(curtime[0])[0];
      assert.strictEqual(typeof ctVal, 'string', `CURTIME() 应回 string，实得 ${typeof ctVal}`);
      assert(/^\d{2}:\d{2}:\d{2}/.test(ctVal), `CURTIME() 格式不符: ${ctVal}`);

      // 预处理（二进制）路径类型通告一致
      const [exNow] = await conn.execute('SELECT NOW()');
      assert(Object.values(exNow[0])[0] instanceof Date, '预处理协议 NOW() 应回 Date');

      // dateStrings: true 下日期函数同样回字符串，与日期列口径一致
      const conn2 = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root', database: 'app', dateStrings: true });
      const [strNow] = await conn2.query('SELECT NOW()');
      assert.strictEqual(typeof Object.values(strNow[0])[0], 'string');
      await conn2.end();
    } finally {
      await conn.end();
      await new Promise((res) => srv.close(res));
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
