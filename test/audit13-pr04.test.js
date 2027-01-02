/* audit13 pr04 回归测试：audit13 A/06、A/07、F/04、F/05、F/07（错误码归码与错误定位）
 * 经真实 socket / mysql2 驱动断言外部可观测的 code / errno / sqlState / sqlMessage：
 *   A/06 非法日期错误报文回贴被拒值（不再把列名填进值占位符）；
 *   A/07 未开多语句时堆叠语句归 1172（ER_MULTI_STATEMENTS_DISABLED），不再兜底 1105 / HY000；
 *   F/04 SELECT/WHERE 缺列归 1054，MySQL 方言 Unknown column '<col>' in '<table>'；
 *   F/05 批处理第 N 条失败带序号与片段；缺表带库限定；跨库 JOIN 归 1235 / 0A000；
 *   F/07 超 maxConnections 握手前回 1040，不再静默断成 PROTOCOL_CONNECTION_LOST。
 * 驱动不在 NODE_PATH 时线协议整组 skip（不计失败）。
 */
const assert = require('assert');
const path = require('path');
const { createMultiServer } = require('../index.js');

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

function pickPort() {
  return 46000 + Math.floor(Math.random() * 999);
}

async function listenServer(opts) {
  let lastErr;
  for (let i = 0; i < 5; i++) {
    const srv = createMultiServer({ port: pickPort(), host: '127.0.0.1', noAuth: true, dataDir: ':memory:', ...opts });
    try {
      await new Promise((res, rej) => srv.listen(err => err ? rej(err) : res()));
      return srv;
    } catch (e) { lastErr = e; try { srv.close(() => {}); } catch (_) {} }
  }
  throw lastErr;
}

function expectErr(e, { errno, sqlState, code, messageRe }) {
  assert.strictEqual(e.errno, errno, `errno 应为 ${errno}，实际=${e.errno}（${e.sqlMessage || e.message}）`);
  if (sqlState) assert.strictEqual(e.sqlState, sqlState, `sqlState 应为 ${sqlState}，实际=${e.sqlState}`);
  if (code) assert.strictEqual(e.code, code, `code 应为 ${code}，实际=${e.code}`);
  const msg = e.sqlMessage || e.message || '';
  if (messageRe) assert(messageRe.test(msg), `消息 ${JSON.stringify(msg)} 不匹配 ${messageRe}`);
}

(async () => {
  if (!driversAvailable) {
    console.log('skipped: mysql2 驱动不在 NODE_PATH，线协议用例整组跳过');
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
    return;
  }

  // ---------- A/06：非法日期报文回贴被拒值，列名作为上下文 ----------
  await t('audit13 A/06 非法日期错误回贴被拒值与列名（errno 1292）', async () => {
    const srv = await listenServer();
    try {
      const c = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await c.query('DROP TABLE IF EXISTS dt');
      await c.query('CREATE TABLE dt (id INT PRIMARY KEY, d DATE, dt DATETIME)');
      let e1 = null, e3 = null;
      try { await c.query("INSERT INTO dt VALUES (1, '0000-00-00', '2024-01-01 00:00:00')"); } catch (e) { e1 = e; }
      try { await c.query("INSERT INTO dt VALUES (3, '2024-01-01', 'notadate')"); } catch (e) { e3 = e; }
      assert(e1, '第一条零日期应被拒绝');
      expectErr(e1, { errno: 1292, messageRe: /Incorrect date value: '0000-00-00' in column 'd'/ });
      assert(e3, '第三条非法日期应被拒绝');
      expectErr(e3, { errno: 1292, messageRe: /Incorrect date value: 'notadate' in column 'dt'/ });
      await c.end();
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  // ---------- A/07：堆叠语句归 1172（ER_MULTI_STATEMENTS_DISABLED），不再 1105 / HY000 ----------
  await t('audit13 A/07 未开多语句拦截堆叠语句回 1172', async () => {
    const srv = await listenServer();
    try {
      const c = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      let e = null;
      try { await c.query('SELECT 1; SELECT 2'); } catch (err) { e = err; }
      assert(e, '堆叠语句应被拒绝');
      expectErr(e, { errno: 1172, sqlState: 'HY000', messageRe: /too many statements \(2 > 1\)/ });
      const [r] = await c.query('SELECT 1 AS x');
      assert.strictEqual(r[0].x, 1);
      await c.end();
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  // ---------- F/04：SELECT/WHERE 缺列 MySQL 方言带表名 ----------
  await t('audit13 F/04 SELECT/WHERE 缺列回 Unknown column \'<col>\' in \'<table>\'（1054）', async () => {
    const srv = await listenServer();
    try {
      const c = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await c.query('CREATE DATABASE IF NOT EXISTS errdb');
      await c.query('USE errdb');
      await c.query('CREATE TABLE items(id INTEGER PRIMARY KEY, v TEXT)');
      await c.query("INSERT INTO items VALUES (1, 'a')");
      let eSel = null, eWhere = null;
      try { await c.query('SELECT ghost_col FROM items'); } catch (err) { eSel = err; }
      try { await c.query('SELECT id FROM items WHERE ghost_col > 1'); } catch (err) { eWhere = err; }
      assert(eSel && eWhere, '缺列查询均应报错');
      expectErr(eSel, { errno: 1054, sqlState: '42S22', code: 'ER_BAD_FIELD_ERROR', messageRe: /Unknown column 'ghost_col' in 'items'/ });
      expectErr(eWhere, { errno: 1054, sqlState: '42S22', code: 'ER_BAD_FIELD_ERROR', messageRe: /Unknown column 'ghost_col' in 'items'/ });
      await c.end();
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  // ---------- F/05：批处理序号/片段、缺表库限定、跨库 JOIN 专用码 ----------
  await t('audit13 F/05 批处理错误带序号片段、缺表带库限定、跨库 JOIN 1235/0A000', async () => {
    const srv = await listenServer();
    try {
      const c = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root', multipleStatements: true });
      await c.query('CREATE DATABASE IF NOT EXISTS errdb');
      await c.query('USE errdb');
      await c.query('CREATE TABLE items(id INTEGER PRIMARY KEY, v TEXT)');
      await c.query("INSERT INTO items VALUES (1, 'a')");

      let eBatch = null;
      try { await c.query("INSERT INTO items VALUES (2,'b'); SELECT ghost_col FROM items; INSERT INTO items VALUES (3,'c')"); } catch (err) { eBatch = err; }
      assert(eBatch, '批处理第 2 条应报错');
      expectErr(eBatch, { errno: 1054, messageRe: /statement 2\/3: SELECT ghost_col FROM items/ });

      let eTable = null;
      try { await c.query('SELECT * FROM ghost_table'); } catch (err) { eTable = err; }
      assert(eTable, '缺表应报错');
      expectErr(eTable, { errno: 1146, sqlState: '42S02', messageRe: /Table 'errdb\.ghost_table'/ });

      await c.query('CREATE DATABASE IF NOT EXISTS ja');
      await c.query('CREATE DATABASE IF NOT EXISTS jb');
      let eCross = null;
      try { await c.query('SELECT * FROM ja.x a JOIN jb.y b ON a.id=b.id'); } catch (err) { eCross = err; }
      assert(eCross, '跨库 JOIN 应被拒绝');
      expectErr(eCross, { errno: 1235, sqlState: '0A000', code: 'ER_NOT_SUPPORTED_YET' });
      await c.end();
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  // ---------- F/07：超限连接回 1040，不再 PROTOCOL_CONNECTION_LOST ----------
  await t('audit13 F/07 超 maxConnections 握手前回 1040 Too many connections', async () => {
    const srv = await listenServer({ maxConnections: 5 });
    try {
      const raw = []; let ok = 0, rejected = 0;
      const rej = {};
      await Promise.all(Array.from({ length: 12 }, async () => {
        try {
          const conn = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
          raw.push(conn); ok++;
        } catch (e) {
          rejected++;
          const key = `${e.code || e.message}/${e.errno}`;
          rej[key] = (rej[key] || 0) + 1;
        }
      }));
      assert.strictEqual(ok, 5, `应放行 5 条，实际 ok=${ok}`);
      assert.strictEqual(rejected, 7, `应拒绝 7 条，实际 rejected=${rejected}`);
      const keys = Object.keys(rej);
      assert(keys.every(k => k.startsWith('ER_CON_COUNT_ERROR/1040')), `拒绝应全部为 1040，实际=${JSON.stringify(rej)}`);
      for (const conn of raw) { try { await conn.end(); } catch (_) {} }
      await new Promise(r => setTimeout(r, 200));
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
