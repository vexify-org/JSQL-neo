/*
 * audit18 PR18 回归测试：R18-D3 / R18-D4 / R18-D5 / R18-D6 / R18-B4
 *   node test/audit18-pr18-driver-p3.test.js
 *
 * 覆盖：
 *   R18-D3 Redis ZSet 导航/聚合：ZRANK / ZREVRANK / ZRANGEBYSCORE / ZCOUNT。
 *   R18-D4 Redis 辅助命令：RENAME / RENAMENX / UNLINK / OBJECT / LPUSHX / RPUSHX / HSETNX / HSTRLEN。
 *   R18-D5 MySQL BINARY / VARBINARY 非 UTF-8 字节按原始 Buffer 往返（query + execute）。
 *   R18-D6 PG SQL 级 PREPARE / EXECUTE / DEALLOCATE（含错误码与多语句）。
 *   R18-B4 NativeJSQL insertColumns 无原生 jsqlInsertColumns 的 fallback 保留 BigInt64 精度。
 *
 * MySQL / PG / Redis 用例需 mysql2 / pg / ioredis；驱动不在 NODE_PATH 时该组 skip。
 */
const path = require('path');
const net = require('net');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const { createMultiServer } = require(path.join(ROOT, 'index.js'));
const { NativeJSQL } = require(path.join(ROOT, 'index.js'));

let mysql = null, pg = null, Redis = null;
try { mysql = require('mysql2/promise'); } catch (e) {}
try { pg = require('pg'); } catch (e) {}
try { Redis = require('ioredis'); } catch (e) {}

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

async function freePort() {
  for (let i = 0; i < 32; i++) {
    const port = 3750 + Math.floor(Math.random() * 30);
    const probe = net.createServer();
    const ok = await new Promise((res) => {
      probe.once('error', () => res(false));
      probe.once('listening', () => res(true));
      probe.listen(port, '127.0.0.1');
    });
    await new Promise((res) => probe.close(res));
    if (ok) return port;
  }
  throw new Error('no free port in 3750-3779');
}

async function listenRandom() {
  const port = await freePort();
  const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
  await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
  return srv;
}
const closeServer = (srv) => new Promise((res) => { try { srv.close(() => res()); } catch (e) { res(); } });

(async () => {
  // R18-D3 & R18-D4：真实 ioredis 驱动走 Redis 协议
  if (Redis) {
    await t('R18-D3 Redis ZSet：ZRANK/ZREVRANK/ZRANGEBYSCORE（含开区间、WITHSCORES、LIMIT）/ZCOUNT', async () => {
      const srv = await listenRandom();
      let r;
      try {
        r = new Redis({ host: '127.0.0.1', port: srv.address.port, lazyConnect: true });
        await r.connect();
        await r.zadd('z', 100, 'alice', 90, 'bob', 110, 'carol');
        assert.strictEqual(await r.zrank('z', 'alice'), 1);
        assert.strictEqual(await r.zrevrank('z', 'alice'), 1);
        assert.strictEqual(await r.zrank('z', 'nope'), null);
        assert.deepStrictEqual(await r.zrangebyscore('z', 95, 110), ['alice', 'carol']);
        assert.deepStrictEqual(await r.zrangebyscore('z', '(90', '+inf'), ['alice', 'carol']);
        assert.deepStrictEqual(await r.zrangebyscore('z', '-inf', '+inf', 'WITHSCORES', 'LIMIT', 1, 2), ['alice', '100', 'carol', '110']);
        assert.strictEqual(await r.zcount('z', 90, 110), 3);
        assert.strictEqual(await r.zcount('z', '(90', '+inf'), 2);
        assert.strictEqual(await r.zrank('missing', 'x'), null);
      } finally {
        if (r) await r.quit().catch(() => {});
        await closeServer(srv);
      }
    });

    await t('R18-D4 Redis 辅助命令：RENAME/RENAMENX/UNLINK/OBJECT/LPUSHX/RPUSHX/HSETNX/HSTRLEN', async () => {
      const srv = await listenRandom();
      let r;
      try {
        r = new Redis({ host: '127.0.0.1', port: srv.address.port, lazyConnect: true });
        await r.connect();
        await r.set('k1', 'v1');
        assert.strictEqual(await r.rename('k1', 'k2'), 'OK');
        assert.strictEqual(await r.get('k2'), 'v1');
        assert.strictEqual(await r.exists('k1'), 0);
        assert.strictEqual(await r.renamenx('k2', 'k3'), 1);
        assert.strictEqual(await r.renamenx('k3', 'k2'), 1);
        await r.set('target', 'old');
        await r.rename('k2', 'target');
        assert.strictEqual(await r.get('target'), 'v1');
        await assert.rejects(() => r.rename('no-such', 'x'), /no such key/i);
        assert.strictEqual(await r.object('REFCOUNT', 'target'), 1);
        assert.strictEqual(await r.object('ENCODING', 'target'), 'embstr');
        assert.strictEqual(await r.unlink('target'), 1);
        assert.strictEqual(await r.exists('target'), 0);

        await r.lpush('l', 'x');
        assert.strictEqual(await r.lpushx('l', 'q'), 2);
        assert.strictEqual(await r.rpushx('l', 'p'), 3);
        assert.strictEqual(await r.lpushx('missing-list', 'a'), 0);
        assert.strictEqual(await r.rpushx('missing-list', 'a'), 0);
        assert.deepStrictEqual(await r.lrange('l', 0, -1), ['q', 'x', 'p']);

        await r.hset('h', 'f', 'v');
        assert.strictEqual(await r.hsetnx('h', 'f', 'z'), 0);
        assert.strictEqual(await r.hsetnx('h', 'g', 'w'), 1);
        assert.strictEqual(await r.hget('h', 'f'), 'v');
        assert.strictEqual(await r.hget('h', 'g'), 'w');
        assert.strictEqual(await r.hstrlen('h', 'f'), 1);
        assert.strictEqual(await r.hstrlen('h', 'none'), 0);
        assert.strictEqual(await r.hstrlen('no-such-hash', 'f'), 0);
      } finally {
        if (r) await r.quit().catch(() => {});
        await closeServer(srv);
      }
    });
  } else {
    console.log('skip - R18-D3/D4（ioredis 不在 NODE_PATH）');
  }

  // R18-D5：MySQL BINARY / VARBINARY 原始字节
  if (mysql) {
    await t('R18-D5 MySQL BINARY/VARBINARY 非 UTF-8 字节按原始 Buffer 往返（query + execute）', async () => {
      const srv = await listenRandom();
      let conn;
      try {
        conn = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
        await conn.query('CREATE DATABASE app');
        await conn.query('USE app');
        await conn.query('CREATE TABLE tbin (id INT PRIMARY KEY AUTO_INCREMENT, b BINARY(6), v VARBINARY(6), s VARCHAR(8))');
        const orig = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x7f]);
        await conn.query('INSERT INTO tbin (b, v, s) VALUES (?, ?, ?)', [orig, orig, 'abcd']);
        for (const mode of ['query', 'execute']) {
          const [rows] = mode === 'query' ? await conn.query('SELECT * FROM tbin') : await conn.execute('SELECT * FROM tbin');
          assert.ok(Buffer.isBuffer(rows[0].b), `${mode}: BINARY 应回 Buffer`);
          assert.ok(Buffer.isBuffer(rows[0].v), `${mode}: VARBINARY 应回 Buffer`);
          assert.strictEqual(rows[0].b.toString('hex'), orig.toString('hex'), `${mode}: BINARY 字节损坏`);
          assert.strictEqual(rows[0].v.toString('hex'), orig.toString('hex'), `${mode}: VARBINARY 字节损坏`);
          assert.strictEqual(rows[0].s, 'abcd', `${mode}: 普通 VARCHAR 仍为字符串`);
        }
      } finally {
        if (conn) await conn.end().catch(() => {});
        await closeServer(srv);
      }
    });
  } else {
    console.log('skip - R18-D5（mysql2 不在 NODE_PATH）');
  }

  // R18-D6：PG SQL 级 PREPARE / EXECUTE / DEALLOCATE
  if (pg) {
    await t('R18-D6 PG SQL 级 PREPARE/EXECUTE/DEALLOCATE 会话生命周期与错误码', async () => {
      const srv = await listenRandom();
      const c = new pg.Client({ host: '127.0.0.1', port: srv.address.port, user: 'postgres', password: 'x' });
      try {
        await c.connect();
        await c.query('CREATE TABLE tprep (id INT PRIMARY KEY, name TEXT)');
        await c.query("INSERT INTO tprep VALUES (25, 'Alice'), (30, 'Bob')");
        let r = await c.query('PREPARE q1(INT) AS SELECT id, name FROM tprep WHERE id = $1');
        assert.strictEqual(r.command, 'PREPARE');
        r = await c.query('EXECUTE q1(25)');
        assert.strictEqual(r.command, 'SELECT');
        assert.deepStrictEqual(r.rows, [{ id: 25, name: 'Alice' }]);
        r = await c.query('EXECUTE q1(30)');
        assert.deepStrictEqual(r.rows, [{ id: 30, name: 'Bob' }]);
        await assert.rejects(() => c.query('PREPARE q1(INT) AS SELECT 1'), (e) => e.code === '42P05');
        await assert.rejects(() => c.query('EXECUTE q1()'), (e) => e.code === '42601');
        r = await c.query('PREPARE q2(TEXT) AS SELECT id FROM tprep WHERE name = $1');
        r = await c.query("EXECUTE q2('Bob')");
        assert.deepStrictEqual(r.rows, [{ id: 30 }]);
        r = await c.query('DEALLOCATE q1');
        assert.strictEqual(r.command, 'DEALLOCATE');
        await assert.rejects(() => c.query('EXECUTE q1(25)'), (e) => e.code === '26000');
        await assert.rejects(() => c.query('DEALLOCATE q1'), (e) => e.code === '26000');
        r = await c.query('DEALLOCATE ALL');
        assert.strictEqual(r.command, 'DEALLOCATE');
        await assert.rejects(() => c.query('EXECUTE q2(\'Bob\')'), (e) => e.code === '26000');
        // 简单查询多语句
        await c.query('PREPARE m1(INT) AS SELECT $1 AS v; EXECUTE m1(7)');
        const after = await c.query('EXECUTE m1(8)');
        assert.deepStrictEqual(after.rows, [{ v: '8' }]);
        await c.query('DEALLOCATE ALL');
      } finally {
        await c.end().catch(() => {});
        await closeServer(srv);
      }
    });
  } else {
    console.log('skip - R18-D6（pg 不在 NODE_PATH）');
  }

  // R18-B4：NativeJSQL insertColumns fallback 保留 BigInt64 精度
  {
    const db = new NativeJSQL();
    await db.start();
    try {
      if (typeof db.insertColumns !== 'function') {
        console.log('skip - R18-B4（当前环境 native 模块不可用，NativeJSQL 退回 WASM 无 insertColumns）');
      } else {
        await t('R18-B4 NativeJSQL.insertColumns fallback 保留 BigInt64Array > 2^53 精度', async () => {
          await db.createTable('tbig', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, i64: { type: 'bigint' } });
          await db.insertColumns('tbig', { i64: new BigInt64Array([9007199254740993n, -9007199254740993n]) }, { fallback: true });
          const rows = await db.find('tbig', {});
          assert.strictEqual(rows.length, 2);
          assert.strictEqual(String(rows[0].i64), '9007199254740993');
          assert.strictEqual(String(rows[1].i64), '-9007199254740993');
        });
      }
    } finally {
      await db.stop().catch(() => {});
    }
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
