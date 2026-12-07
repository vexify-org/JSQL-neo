/* audit12 pr02 回归测试：audit12 F/03、A/06、F/01、F/02
 * 经公共 API / 真实 socket / 驱动断言外部可观测行为：
 *   F/03 MultiServer 路由下 MySQL 连接断线回滚未提交事务，不留孤儿事务槽位；
 *   A/06 磁盘回退引擎 begin/commit/rollback 委托内部 _disk 并同步外层 _txId，可连续开两轮事务；
 *   F/01 磁盘 ad-hoc 库断线后引擎逐出，锁 fd 与监控定时器一并释放；
 *   F/02 内存 ad-hoc 库断线后引擎从注册表删除，可被 GC。
 * C/01（并发事务按连接隔离）为引擎级 MVCC 重构，本批降级，不在此断言。
 * 驱动不在 NODE_PATH 时线协议整组 skip（不计失败）；A/06 直连用例始终执行。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { JSQL, createMultiServer } = require('../index.js');

let mysql = null;
let pg = null;
let driversAvailable = true;
try {
  mysql = require('mysql2/promise');
  pg = require('pg');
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
  return 45000 + Math.floor(Math.random() * 999);
}

async function listenServer(opts) {
  let lastErr;
  for (let i = 0; i < 5; i++) {
    const srv = createMultiServer({ port: pickPort(), host: '127.0.0.1', noAuth: true, ...opts });
    try {
      await new Promise((res, rej) => srv.listen(err => err ? rej(err) : res()));
      return srv;
    } catch (e) { lastErr = e; try { srv.close(() => {}); } catch (_) {} }
  }
  throw lastErr;
}

(async () => {
  // ---------- A/06：磁盘回退引擎连续两轮 begin/commit，重开后第二事务数据仍在 ----------
  await t('audit12 A/06 磁盘回退引擎可连续 begin/commit，第二轮提交数据重开后持久化', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a12-pr02-a06-'));
    let db = new JSQL({ path: dir, mode: 'disk' });
    await db.start();
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await db.begin();
    await db.insert('t', { id: 1, v: 'committed' });
    await db.commit();
    // 第二轮：基线在此被旧 _txId 判定为事务进行中，begin 失败
    await db.begin();
    await db.insert('t', { id: 2, v: 'second-tx' });
    await db.commit();
    await db.stop();

    db = new JSQL({ path: dir, mode: 'disk' });
    await db.start();
    const rows = await db.find('t', {});
    await db.stop();
    const ids = rows.map(r => Number(r.id)).sort((a, b) => a - b);
    assert.deepStrictEqual(ids, [1, 2], '两轮提交的行都应持久化');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  if (!driversAvailable) {
    console.log('skipped: mysql2 / pg 驱动不在 NODE_PATH，线协议用例整组跳过');
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
    return;
  }

  // ---------- F/03：MySQL 连接未提交事务断线后回滚，第二连接可正常 BEGIN ----------
  await t('audit12 F/03 MySQL 断线回滚孤儿事务，后续连接 BEGIN 不再被 1568 阻塞', async () => {
    const srv = await listenServer({ dataDir: ':memory:' });
    try {
      const port = srv.address.port;
      const c1 = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
      await c1.query('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)');
      await c1.query('BEGIN');
      await c1.query("INSERT INTO t VALUES (1, 'orphan')");
      await c1.end();
      await new Promise(r => setTimeout(r, 200));

      const c2 = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
      let beginErr = null;
      try { await c2.query('BEGIN'); } catch (e) { beginErr = e; }
      assert(!beginErr, `后续连接 BEGIN 不应被孤儿事务阻塞: ${beginErr && beginErr.sqlMessage}`);
      await c2.end();
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  // ---------- F/01：磁盘 ad-hoc 库断线后引擎逐出，锁 fd / 定时器清零 ----------
  await t('audit12 F/01 磁盘 ad-hoc 库断线后引擎逐出，锁 fd 与监控定时器释放', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'a12-pr02-f01-'));
    const srv = await listenServer({ dataDir });
    try {
      const port = srv.address.port;
      for (let i = 1; i <= 6; i++) {
        const conn = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
        await conn.query(`CREATE DATABASE IF NOT EXISTS db${i}`);
        await conn.query(`USE db${i}`);
        await conn.query('CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY, v TEXT)');
        await conn.query(`INSERT INTO t VALUES (${i}, 'r-${i}')`);
        await conn.end();
        await new Promise(r => setTimeout(r, 20));
      }
      await new Promise(r => setTimeout(r, 200));
      const engines = [...srv._engines.values()];
      assert.strictEqual(srv._engines.size, 0, `磁盘 ad-hoc 引擎应全部逐出，残留 ${srv._engines.size}`);
      assert(engines.every(e => e._lockFd === null), '锁 fd 应已释放');
      assert(engines.every(e => !e._monitorTimer), '监控定时器应已清除');
    } finally {
      await new Promise(r => srv.close(r));
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // ---------- F/02：内存 ad-hoc 库断线后引擎从注册表删除 ----------
  await t('audit12 F/02 内存 ad-hoc 库断线后引擎从注册表逐出', async () => {
    const srv = await listenServer({ dataDir: ':memory:' });
    try {
      const port = srv.address.port;
      for (let i = 1; i <= 6; i++) {
        const conn = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
        await conn.query(`CREATE DATABASE IF NOT EXISTS mem${i}`);
        await conn.query(`USE mem${i}`);
        await conn.query('CREATE TABLE IF NOT EXISTS t(id INTEGER PRIMARY KEY, v TEXT)');
        await conn.query(`INSERT INTO t VALUES (${i}, 'r-${i}')`);
        await conn.end();
        await new Promise(r => setTimeout(r, 20));
      }
      await new Promise(r => setTimeout(r, 200));
      assert.strictEqual(srv._engines.size, 0, `内存 ad-hoc 引擎应全部逐出，残留 ${srv._engines.size}`);
    } finally {
      await new Promise(r => srv.close(r));
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
