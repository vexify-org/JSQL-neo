/*
 * audit12 PR06 回归测试：B/04 + D/01 + D/02 + D/03 + D/07。
 *   node test/audit12-pr06.test.js
 *
 * 覆盖：
 *   B/04 MultiServer 干净关闭触发 Redis 快照落盘，重开后永久键/TTL 键恢复。
 *   D/01 PG ON CONFLICT (id) DO UPDATE SET meta = EXCLUDED.meta 不再被限定名
 *        正则误路由到空引擎（42P01），EXCLUDED 伪别名在当前库引擎内解析。
 *   D/02 PG 启动包鉴权分流：已存在但 ACL 拒绝回 42501 permission denied；
 *        库不存在回 3D000 invalid_catalog_name（不再合并成 28000 does not exist）。
 *   D/03 PG 23505 唯一冲突按 PG 方言改写 message，补 detail/constraint/table/column。
 *   D/07 PG 绑定参数：JSON 对象文本原样透传 jsonb，不再被数组解码器剥花括号切逗号；
 *        真正的整型数组 ANY($1) 仍按数组还原。
 *
 * 全部经真实驱动（pg / mysql2 / ioredis / mongodb 按需）直连本机起的多协议服务；
 * 驱动不在 NODE_PATH 时整组 skip（不计失败）。
 */
const path = require('path');
const os = require('os');
const fs = require('fs');
const net = require('net');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const { createMultiServer } = require(path.join(ROOT, 'lib', 'multiserver.js'));

let pg = null;
let mysql = null;
let Redis = null;
let driversAvailable = true;
try {
  pg = require('pg');
  mysql = require('mysql2/promise');
  Redis = require('ioredis');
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
    console.log('skipped: pg / mysql2 / ioredis 驱动不在 NODE_PATH，整组跳过');
    console.log('0 passed, 0 failed');
    process.exit(0);
  }

  // ---------- B/04：干净关闭写 Redis 快照，重开恢复 -------------------------
  await t('audit12 B/04 干净关闭后写出 data.rdb.json，重开永久键恢复', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a12-p06-redis-'));
    const srv = await listenRandom({ dataDir: dir, noAuth: true });
    try {
      const port = srv.address.port;
      const r = new Redis({ host: '127.0.0.1', port, maxRetriesPerRequest: 1 });
      await r.set('k_perm', 'v');
      await r.set('k_exp', 'v', 'EX', 100);
      await r.disconnect();
    } finally {
      await new Promise((res) => srv.close(res));
    }
    const snap = path.join(dir, 'data.rdb.json');
    assert.ok(fs.existsSync(snap), '干净关闭后必须写出快照文件 data.rdb.json');

    const srv2 = await listenRandom({ dataDir: dir, noAuth: true });
    try {
      const r2 = new Redis({ host: '127.0.0.1', port: srv2.address.port, maxRetriesPerRequest: 1 });
      const perm = await r2.get('k_perm');
      const keys = await r2.keys('*');
      await r2.disconnect();
      assert.strictEqual(perm, 'v', '重开后永久键 k_perm 必须恢复');
      assert.ok(keys.includes('k_perm') && keys.includes('k_exp'), '永久键与 TTL 键都应在');
    } finally {
      await new Promise((res) => srv2.close(res));
    }
  });

  // ---------- D/01 / D/03 / D/07：PG 内存多协议服务 ------------------------
  const pgSrv = await listenRandom({ dataDir: ':memory:', noAuth: true });
  try {
    const port = pgSrv.address.port;

    await t('audit12 D/01 ON CONFLICT DO UPDATE 引用 EXCLUDED 命中当前库引擎并更新', async () => {
      const c = new pg.Client({ host: '127.0.0.1', port, database: 'd01', user: 'root' });
      await c.connect();
      try {
        await c.query("CREATE TABLE oc (id INT PRIMARY KEY, name VARCHAR(50), meta VARCHAR(50))");
        await c.query("INSERT INTO oc (id, name, meta) VALUES (1, 'a', 'x')");
        await c.query("INSERT INTO oc (id, name, meta) VALUES (1, 'b', 'y') ON CONFLICT (id) DO UPDATE SET meta = EXCLUDED.meta");
        const rows = (await c.query('SELECT meta FROM oc WHERE id = 1')).rows;
        assert.strictEqual(rows[0].meta, 'y', 'EXCLUDED.meta 应把冲突行 meta 更新为新值');
        // DO NOTHING 对照：不引用 EXCLUDED，路径保持正常
        await c.query("INSERT INTO oc (id, name, meta) VALUES (1, 'b', 'y') ON CONFLICT (id) DO NOTHING");
      } finally {
        await c.end();
      }
    });

    await t('audit12 D/03 主键冲突 23505：PG 文案 + detail/constraint/table/column', async () => {
      const c = new pg.Client({ host: '127.0.0.1', port, database: 'd03', user: 'root' });
      await c.connect();
      try {
        await c.query("CREATE TABLE ep (id INT PRIMARY KEY, name VARCHAR(20) UNIQUE)");
        await c.query("INSERT INTO ep (id, name) VALUES (1, 'alice')");
        let e1 = null;
        try { await c.query("INSERT INTO ep (id, name) VALUES (1, 'bob')"); } catch (e) { e1 = e; }
        assert(e1, '主键冲突必须抛错');
        assert.strictEqual(e1.code, '23505');
        assert(/duplicate key value violates unique constraint/.test(e1.message), e1.message);
        assert.strictEqual(e1.detail, 'Key (id)=(1) already exists.');
        assert.strictEqual(e1.constraint, 'ep_pkey');
        assert.strictEqual(e1.table, 'ep');
        assert.strictEqual(e1.column, 'id');

        let e2 = null;
        try { await c.query("INSERT INTO ep (id, name) VALUES (2, 'alice')"); } catch (e) { e2 = e; }
        assert(e2, '唯一列冲突必须抛错');
        assert.strictEqual(e2.code, '23505');
        assert.strictEqual(e2.detail, 'Key (name)=(alice) already exists.');
        assert.strictEqual(e2.constraint, 'ep_name_key');
        assert.strictEqual(e2.table, 'ep');
        assert.strictEqual(e2.column, 'name');
      } finally {
        await c.end();
      }
    });

    await t('audit12 D/07 JSON 参数原样透传 jsonb，数组参数 ANY($1) 仍还原为数组', async () => {
      const c = new pg.Client({ host: '127.0.0.1', port, database: 'd07', user: 'root' });
      await c.connect();
      try {
        await c.query("CREATE TABLE pj (id INT PRIMARY KEY, meta JSONB)");
        await c.query("INSERT INTO pj (id, meta) VALUES (1, $1)", ['{"x":2,"nested":{"z":[1,2]}}']);
        const a = (await c.query('SELECT meta FROM pj WHERE id = 1')).rows[0].meta;
        assert(a && Number(a.x) === 2, JSON.stringify(a));
        assert(Array.isArray(a.nested.z) && a.nested.z[0] === 1 && a.nested.z[1] === 2, JSON.stringify(a));

        const b = await c.query('SELECT $1::jsonb AS j', [{ a: 1, nested: { z: [1, 2] } }]);
        let bj = b.rows[0].j;
        if (typeof bj === 'string') bj = JSON.parse(bj);
        assert(bj && Number(bj.a) === 1 && bj.nested.z[1] === 2, JSON.stringify(bj));

        await c.query("INSERT INTO pj (id, meta) VALUES (2, '\"keep\"')");
        const cc = await c.query('SELECT id FROM pj WHERE id = ANY($1) ORDER BY id', [[1, 2]]);
        assert.deepStrictEqual(cc.rows.map((r) => Number(r.id)), [1, 2]);
      } finally {
        await c.end();
      }
    });
  } finally {
    await new Promise((res) => pgSrv.close(res));
  }

  // ---------- D/02：PG 启动鉴权 42501 / 3D000 分流 --------------------------
  await t('audit12 D/02 受限用户连已存在库回 42501，不存在的库回 3D000', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'a12-p06-d2-'));
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'other'), { recursive: true });
    const auth = {
      admin: { password: 'adminpw', databases: ['app'] },
      outsider: { password: 'opw', databases: ['other'] },
    };
    const srv = await listenRandom({ dataDir: dir, noAuth: false, auth });
    try {
      const port = srv.address.port;

      let pe = null;
      const pc = new pg.Client({ host: '127.0.0.1', port, user: 'outsider', password: 'opw', database: 'app' });
      try { await pc.connect(); } catch (e) { pe = e; } finally { try { await pc.end(); } catch (_) {} }
      assert(pe, 'outsider 连 app 必须被拒');
      assert.strictEqual(pe.code, '42501');
      assert(/permission denied for database "app"/.test(pe.message), pe.message);

      let ge = null;
      const gc = new pg.Client({ host: '127.0.0.1', port, user: 'admin', password: 'adminpw', database: 'ghost' });
      try { await gc.connect(); } catch (e) { ge = e; } finally { try { await gc.end(); } catch (_) {} }
      assert(ge, '连不存在的库 ghost 必须被拒');
      assert.strictEqual(ge.code, '3D000');
      assert(/does not exist/.test(ge.message), ge.message);

      // 对照：授权用户连授权库仍可连通
      const ac = new pg.Client({ host: '127.0.0.1', port, user: 'admin', password: 'adminpw', database: 'app' });
      await ac.connect();
      await ac.end();

      // MySQL 对照：同类跨库访问回 1044（口径参照，不属 PG 回归本体）
      let me = null;
      let mc = null;
      try { mc = await mysql.createConnection({ host: '127.0.0.1', port, user: 'outsider', password: 'opw', database: 'app' }); }
      catch (e) { me = e; } finally { if (mc) await mc.end(); }
      assert(me, 'MySQL outsider 连 app 必须被拒');
      assert.strictEqual(me.errno, 1044);
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
