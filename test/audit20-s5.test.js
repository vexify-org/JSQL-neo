/*
 * audit20 S5 切片回归测试 —— 18 条缺陷（A20-S5-01 .. A20-S5-18）修复校验。
 *
 * 运行：node test/audit20-s5.test.js
 * 全部经真实 pg 驱动直连本机 createPgServer 起的 PG 线服务；驱动不在 NODE_PATH
 * 时整组跳过（不计失败）。纯协议/编解码用例走裸 socket 或直接调用导出函数。
 *
 * 覆盖：
 *   S5-01 (P2) `||` 为 PG 字符串拼接运算符，不再被解析成逻辑 OR（'a'||'b'→ab，1||2→12）；
 *   S5-02 (P3) Flush('H') 为 no-op，不回错误帧；
 *   S5-03 (P3) Close 消息非法 kind 回 08P01 protocol_violation；
 *   S5-04 (P3) 认证后 ParameterStatus 广播 database / TimeZone / bytea_output；
 *   S5-05 (P3) RowDescription.typmod 通告 VARCHAR(n)/NUMERIC(p,s) 的长度/精度标度；
 *   S5-06 (P3) now()/CURRENT_TIMESTAMP 结果列通告 timestamptz OID 1184；
 *   S5-07 (P3) 除零在 PG 方言抛 22012 division_by_zero，不再静默 NULL；
 *   S5-08 (P3) 非数字串 ::INT 在 PG 方言抛 22P02 invalid_text_representation；
 *   S5-09 (P3) 美元引号 $$...$$ / $tag$...$tag$ 词法可解析，内部引号原样保留；
 *   S5-10 (P3) SIMILAR TO 正则谓词可解析并求值；
 *   S5-11 (P3) FROM generate_series(a,b) 集合返回函数物化成结果行；
 *   S5-12 (P3) FROM unnest(ARRAY[...]) 集合返回函数物化成结果行；
 *   S5-13 (P3) x = ANY(ARRAY[...]) 数组字面量量化谓词可解析并求值；
 *   S5-14 (P3) DISTINCT ON (...) 可解析，不再误判为函数 ON；
 *   S5-15 (P3) GENERATED ALWAYS/BY DEFAULT AS IDENTITY 列定义可建表；
 *   S5-16 (P3) PG 列类型别名 INT2/INT4/INT8/FLOAT4/FLOAT8/DOUBLE PRECISION/INET/
 *              CIDR/MONEY/VARBIT/XML/POINT/INTERVAL 建表不被 typeMap 拒绝；
 *   S5-17 (P3) current_user / session_user 裸标识返回当前登录角色名；
 *   S5-18 (P3) decodeBinaryParam 识别 int2(21)/date(1082)/timestamp(1114)/
 *              timestamptz(1184)/uuid(2950)/numeric(1700) 二进制参数。
 */
const path = require('path');
const net = require('net');
const assert = require('assert');

// 驱动目录可由 AUDIT_DRIVER_NODE_MODULES 指定，默认走 NODE_PATH / 常规解析，不硬编码本机路径
const DRIVER_NODE_MODULES = process.env.AUDIT_DRIVER_NODE_MODULES;
if (DRIVER_NODE_MODULES && !module.paths.includes(DRIVER_NODE_MODULES)) module.paths.push(DRIVER_NODE_MODULES);

const { createPgServer, decodeBinaryParam } = require(path.join(__dirname, '..', 'lib', 'pg_server.js'));

let pg = null;
let driversAvailable = true;
try {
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

function startServer() {
  return new Promise((resolve) => {
    const srv = createPgServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
    srv.listen(() => resolve(srv));
  });
}

async function withClient(srv, fn) {
  const c = new pg.Client({ host: '127.0.0.1', port: srv.address.port, user: 'u', database: 'app' });
  await c.connect();
  try {
    await fn(c);
  } finally {
    await c.end();
  }
}

// ---- 裸协议辅助：手工 StartupMessage / 帧封装 ----
function frame(type, payload) {
  const len = 4 + payload.length;
  const h = Buffer.alloc(5);
  h[0] = type;
  h.writeInt32BE(len, 1);
  return Buffer.concat([h, payload]);
}
function startupMessage() {
  const version = Buffer.alloc(4);
  version.writeInt32BE(196608, 0);
  const params = Buffer.from('user\0u\0database\0app\0\0');
  const start = Buffer.concat([version, params]);
  const len = Buffer.alloc(4);
  len.writeInt32BE(start.length + 4, 0);
  return Buffer.concat([len, start]);
}
function rawSession(srv) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(srv.address.port, '127.0.0.1');
    const chunks = [];
    sock.on('data', (d) => chunks.push(d));
    sock.on('error', reject);
    sock.on('connect', () => {
      sock.write(startupMessage());
      setTimeout(() => resolve({ sock, chunks, buf: () => Buffer.concat(chunks) }), 150);
    });
  });
}

(async () => {
  if (!driversAvailable) {
    console.log('pg 驱动不可用，跳过 S5 客户端用例（不计失败）。');
  }

  await t('A20-S5-01 `||` 为字符串拼接（非逻辑 OR）', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        const r = await c.query("SELECT 'a'||'b' AS s1, 1||2 AS s2");
        assert.strictEqual(r.rows[0].s1, 'ab');
        assert.strictEqual(r.rows[0].s2, '12');
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-02 Flush(0x48) 为 no-op，不回错误帧', async () => {
    const srv = await startServer();
    try {
      const sess = await rawSession(srv);
      sess.chunks.length = 0;
      sess.sock.write(frame(0x48, Buffer.alloc(0))); // Flush = 'H'
      await new Promise((r) => setTimeout(r, 150));
      assert.strictEqual(sess.buf().length, 0, 'Flush 不应回任何帧');
      sess.sock.end();
    } finally { srv.close(); }
  });

  await t('A20-S5-03 Close 非法 kind 回 08P01', async () => {
    const srv = await startServer();
    try {
      const sess = await rawSession(srv);
      sess.chunks.length = 0;
      // kind 0x78 非法（合法 'S' 0x53 / 'P' 0x50）+ 空名
      sess.sock.write(frame(0x43, Buffer.from([0x78, 0x00])));
      await new Promise((r) => setTimeout(r, 150));
      const buf = sess.buf();
      assert.strictEqual(buf[0], 0x45, '应为 ErrorResponse 帧');
      assert.ok(buf.includes(Buffer.from('08P01')), '应携带 08P01 sqlState');
      sess.sock.end();
    } finally { srv.close(); }
  });

  await t('A20-S5-04 认证后广播 database/TimeZone/bytea_output', async () => {
    const srv = await startServer();
    try {
      const sess = await rawSession(srv);
      const buf = sess.buf();
      let off = 0;
      const statuses = [];
      while (off + 5 <= buf.length) {
        const ty = buf[off];
        const l = buf.readInt32BE(off + 1);
        const pay = buf.slice(off + 5, off + 1 + l);
        if (ty === 0x53) statuses.push(pay.slice(0, pay.indexOf(0)).toString());
        off += 1 + l;
      }
      for (const key of ['database', 'TimeZone', 'bytea_output']) {
        assert.ok(statuses.includes(key), `缺少 ParameterStatus ${key}`);
      }
      sess.sock.end();
    } finally { srv.close(); }
  });

  await t('A20-S5-05 RowDescription.typmod 通告 VARCHAR(n)/NUMERIC(p,s)', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE t (vc VARCHAR(20), num NUMERIC(10,2))');
        await c.query("INSERT INTO t VALUES ('x', 3.14)");
        const r = await c.query('SELECT vc, num FROM t');
        const vc = r.fields.find((f) => f.name === 'vc');
        const num = r.fields.find((f) => f.name === 'num');
        assert.strictEqual(vc.dataTypeModifier, 20 + 4, 'varchar(20) typmod=24');
        assert.strictEqual(num.dataTypeModifier, (10 << 16) + 2 - 4, 'numeric(10,2) typmod');
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-06 now()/CURRENT_TIMESTAMP 通告 timestamptz OID 1184', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        const r = await c.query('SELECT now() AS ts, CURRENT_TIMESTAMP AS cts');
        const ts = r.fields.find((f) => f.name === 'ts');
        const cts = r.fields.find((f) => f.name === 'cts');
        assert.strictEqual(ts.dataTypeID, 1184);
        assert.strictEqual(cts.dataTypeID, 1184);
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-07 除零抛 22012 division_by_zero', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await assert.rejects(() => c.query('SELECT 1/0 AS x'), (e) => e.code === '22012');
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-08 非数字串 ::INT 抛 22P02', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await assert.rejects(() => c.query("SELECT 'abc'::INT AS x"), (e) => e.code === '22P02');
        await assert.rejects(() => c.query("SELECT '12abc'::INT AS x"), (e) => e.code === '22P02');
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-09 美元引号字符串原样保留', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        const r1 = await c.query("SELECT $$it's$$ AS x");
        assert.strictEqual(r1.rows[0].x, "it's");
        const r2 = await c.query("SELECT $tag$it's$tag$ AS y");
        assert.strictEqual(r2.rows[0].y, "it's");
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-10 SIMILAR TO 可解析并求值', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE t (v TEXT)');
        await c.query("INSERT INTO t VALUES ('apple')");
        const r = await c.query("SELECT * FROM t WHERE v SIMILAR TO 'a%'");
        assert.strictEqual(r.rows.length, 1);
        assert.strictEqual(r.rows[0].v, 'apple');
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-11 FROM generate_series(a,b) 物化结果行', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        const r = await c.query('SELECT * FROM generate_series(1,3) g');
        assert.strictEqual(r.rows.length, 3);
        const vals = r.rows.map((x) => x[Object.keys(x)[0]]);
        assert.deepStrictEqual(vals, [1, 2, 3]);
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-12 FROM unnest(ARRAY[...]) 物化结果行', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        const r = await c.query('SELECT * FROM unnest(ARRAY[1,2,3])');
        assert.strictEqual(r.rows.length, 3);
        const vals = r.rows.map((x) => x[Object.keys(x)[0]]);
        assert.deepStrictEqual(vals, [1, 2, 3]);
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-13 = ANY(ARRAY[...]) 数组字面量量化谓词', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE t (id INT)');
        await c.query('INSERT INTO t VALUES (1)');
        const hit = await c.query('SELECT * FROM t WHERE id = ANY(ARRAY[1,2])');
        assert.strictEqual(hit.rows.length, 1);
        const miss = await c.query('SELECT * FROM t WHERE id = ANY(ARRAY[5,6])');
        assert.strictEqual(miss.rows.length, 0);
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-14 DISTINCT ON (...) 可解析求值', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE t (v TEXT)');
        await c.query("INSERT INTO t VALUES ('a')");
        const r = await c.query('SELECT DISTINCT ON (v) v FROM t');
        assert.strictEqual(r.rows.length, 1);
        assert.strictEqual(r.rows[0].v, 'a');
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-15 GENERATED ALWAYS/BY DEFAULT AS IDENTITY 建表', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE i1 (id INT GENERATED ALWAYS AS IDENTITY)');
        await c.query('CREATE TABLE i2 (id INT GENERATED BY DEFAULT AS IDENTITY)');
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-16 PG 列类型别名建表不被拒绝', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        const types = ['INT2', 'INT4', 'INT8', 'FLOAT4', 'FLOAT8', 'DOUBLE PRECISION',
          'INET', 'CIDR', 'MONEY', 'VARBIT(4)', 'XML', 'POINT', 'INTERVAL'];
        let n = 0;
        for (const ty of types) {
          const tbl = 'x_' + ty.replace(/[^A-Za-z0-9]/g, '');
          await c.query(`CREATE TABLE ${tbl} (c ${ty})`);
          n++;
        }
        assert.strictEqual(n, types.length);
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-17 current_user / session_user 返回角色名', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        const u = await c.query('SELECT current_user AS cu');
        assert.strictEqual(u.rows[0].cu, 'u');
        const s = await c.query('SELECT session_user AS su');
        assert.strictEqual(s.rows[0].su, 'u');
      });
    } finally { srv.close(); }
  });

  await t('A20-S5-18 decodeBinaryParam 识别 PG 二进制参数 OID', () => {
    const i2 = Buffer.from([0x00, 0x07]);
    assert.strictEqual(decodeBinaryParam(i2, 21), 7); // int2
    const date = Buffer.from([0, 0, 0x02, 0x00]);
    assert.strictEqual(typeof decodeBinaryParam(date, 1082), 'number'); // date int32 days
    const ts = Buffer.from('0000000000000007', 'hex');
    assert.strictEqual(decodeBinaryParam(ts, 1114), 7n); // timestamp int64 usec
    assert.strictEqual(decodeBinaryParam(ts, 1184), 7n); // timestamptz int64 usec
    const uuid = Buffer.from('123456781234123412341234567890ab', 'hex');
    const u = decodeBinaryParam(uuid, 2950);
    assert.ok(Buffer.isBuffer(u));
    assert.strictEqual(u.length, 16); // uuid 16 字节原始值
    assert.strictEqual(decodeBinaryParam(Buffer.from('3.14'), 1700), '3.14'); // numeric 文本
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
