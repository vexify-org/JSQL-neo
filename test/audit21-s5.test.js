/*
 * audit21 S5 切片回归测试 —— 15 条缺陷（A21-S5-01 .. A21-S5-15）修复校验。
 *
 * 运行：NODE_PATH=<驱动 node_modules> node test/audit21-s5.test.js
 * 真实 pg 驱动直连本机 createPgServer 起的 PG 线服务；驱动不在 NODE_PATH 时
 * 整组跳过（不计失败），不硬编码本机路径。纯协议/编解码用例走裸 socket。
 *
 * 覆盖：
 *   S5-01 (P1) TIMESTAMPTZ 带偏移字面量往返不损坏（+00/+08/-0500/Z 按 UTC 还原）；
 *   S5-02 (P2) SHOW TABLES / DATABASES / COLUMNS 自省结果集不再被 GUC 拦截；
 *   S5-03 (P2) 数组端到端：INT[] DDL、ARRAY[...] 文本 `{...}`、数组 OID 1009；
 *   S5-04 (P3) 引用不存在的 prepared statement 回 26000；
 *   S5-05 (P3) 同名重 Parse 回 42P05（不再落 42P07）；
 *   S5-06 (P3) ParameterDescription 按 CAST($n::type) 推断参数 OID；
 *   S5-07 (P3) SET TIME ZONE 'UTC' / SET TIME ZONE INTERVAL '-08:00' 标准语法；
 *   S5-08 (P3) timestamptz 文本结果带时区偏移后缀；
 *   S5-09 (P3) 无 FROM 的 SELECT 常量/参数表达式 Describe 回 RowDescription；
 *   S5-10 (P3) INTERVAL 列/CAST/字面量 OID 1186，区间值可求值；
 *   S5-11 (P3) bytea hex 字面量写入解码为原始字节；
 *   S5-12 (P3) information_schema.tables 不泄漏 MySQL 专属列；
 *   S5-13 (P3) SET search_path 参与 current_schema() 解析；
 *   S5-14 (P3) LISTEN/NOTIFY 双引号引用通道名（含连字符）可用；
 *   S5-15 (P3) 二进制结果 time/interval 走 PG 二进制编码（8/16 字节）。
 */
const path = require('path');
const net = require('net');
const assert = require('assert');

// 驱动目录可由 AUDIT_DRIVER_NODE_MODULES 指定，默认走 NODE_PATH / 常规解析，不硬编码本机路径
const DRIVER_NODE_MODULES = process.env.AUDIT_DRIVER_NODE_MODULES;
if (DRIVER_NODE_MODULES && !module.paths.includes(DRIVER_NODE_MODULES)) module.paths.push(DRIVER_NODE_MODULES);

const { createPgServer, pgTypeOid } = require(path.join(__dirname, '..', 'lib', 'pg_server.js'));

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

// ---------- 裸 v3 帧 ----------
function frame(type, payload) {
  const len = 4 + payload.length;
  const h = Buffer.alloc(5);
  h[0] = type;
  h.writeInt32BE(len, 1);
  return Buffer.concat([h, payload]);
}
function cstr(s) { return Buffer.from(String(s) + '\0', 'utf8'); }
function startupMessage() {
  const version = Buffer.alloc(4);
  version.writeInt32BE(196608, 0);
  const params = Buffer.from('user\0u\0database\0app\0\0');
  const start = Buffer.concat([version, params]);
  const len = Buffer.alloc(4);
  len.writeInt32BE(start.length + 4, 0);
  return Buffer.concat([len, start]);
}
function parseMsg(name, sql) {
  return frame(0x50, Buffer.concat([cstr(name), cstr(sql), Buffer.from([0, 0])]));
}
function describeMsg(kind, name) {
  return frame(0x44, Buffer.concat([Buffer.from([kind]), cstr(name)]));
}
function bindMsg(portal, stmt, resultFormat) {
  const parts = [cstr(portal), cstr(stmt), Buffer.from([0, 0])];
  const n = Buffer.alloc(2);
  n.writeInt16BE(0, 0);
  parts.push(n);
  const rc = Buffer.alloc(2); rc.writeInt16BE(1, 0);
  const code = Buffer.alloc(2); code.writeInt16BE(resultFormat == null ? 0 : resultFormat, 0);
  parts.push(rc, code);
  return frame(0x42, Buffer.concat(parts));
}
function execMsg(portal) {
  return frame(0x45, Buffer.concat([cstr(portal), Buffer.from([0, 0, 0, 0])]));
}
const syncMsg = () => frame(0x53, Buffer.alloc(4));
const queryMsg = (sql) => frame(0x51, Buffer.from(sql + '\0', 'utf8'));

// 收集一次往返后的帧；每个用例新建一条会话避免帧串扰。
function rawSession(srv) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(srv.address.port, '127.0.0.1');
    const api = { sock, frames: [] };
    let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      let off = 0;
      while (off + 5 <= buf.length) {
        const len = buf.readInt32BE(off + 1);
        if (off + 1 + len > buf.length) break;
        api.frames.push({ type: String.fromCharCode(buf[off]), payload: buf.slice(off + 5, off + 1 + len) });
        off += 1 + len;
      }
    });
    sock.on('error', reject);
    sock.on('connect', () => {
      sock.write(startupMessage());
      setTimeout(() => resolve(api), 150);
    });
  });
}
async function sendRaw(api, msgs) {
  api.frames.length = 0;
  api.sock.write(Buffer.concat(msgs));
  await new Promise((r) => setTimeout(r, 150));
  return api.frames.slice();
}
function parseError(p) {
  const m = /C(.*?)\x00M(.*?)\x00/.exec(p.toString('utf8'));
  return m ? { code: m[1], msg: m[2] } : { code: '?', msg: p.toString('utf8') };
}
function parseParamDesc(p) {
  const n = p.readInt16BE(0);
  const oids = [];
  for (let i = 0; i < n; i++) oids.push(p.readInt32BE(2 + i * 4));
  return oids;
}
function parseRowDescription(p) {
  let off = 2;
  const cols = [];
  const n = p.readInt16BE(0);
  for (let i = 0; i < n; i++) {
    const e = p.indexOf(0, off);
    const name = p.toString('utf8', off, e); off = e + 1;
    off += 4; off += 2;
    const oid = p.readInt32BE(off); off += 4;
    off += 2; off += 2;
    cols.push({ name, oid });
  }
  return cols;
}
function parseDataRow(p) {
  let off = 2;
  const vals = [];
  const n = p.readInt16BE(0);
  for (let i = 0; i < n; i++) {
    const l = p.readInt32BE(off); off += 4;
    vals.push(l === -1 ? null : p.toString('utf8', off, off + l));
    off += Math.max(l, 0);
  }
  return vals;
}

(async () => {
  if (!driversAvailable) console.log('pg 驱动不可用，跳过 S5 客户端用例（不计失败）。');

  await t('A21-S5-01 TIMESTAMPTZ 偏移字面量往返不损坏', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        const r = await c.query(
          "SELECT '2026-01-02 13:14:15+00'::timestamptz AS a, " +
          "'2026-01-02 13:14:15+08'::timestamptz AS b, " +
          "'2026-01-02 13:14:15-0500'::timestamptz AS c, " +
          "'2026-01-02 13:14:15Z'::timestamptz AS d");
        const a = r.rows[0].a, b = r.rows[0].b, cc = r.rows[0].c, d = r.rows[0].d;
        assert.strictEqual(a.getUTCHours(), 13); assert.strictEqual(a.getUTCMinutes(), 14);
        assert.strictEqual(b.getUTCHours(), 5); assert.strictEqual(b.getUTCMinutes(), 14);
        assert.strictEqual(cc.getUTCHours(), 18); assert.strictEqual(cc.getUTCMinutes(), 14);
        assert.strictEqual(d.getUTCHours(), 13); assert.strictEqual(d.getUTCMinutes(), 14);
      });
    } finally { srv.close(); }
  });

  await t('A21-S5-02 SHOW TABLES/DATABASES/COLUMNS 下发自省结果集', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE probe_s5 (a INT)');
        const t = await c.query('SHOW TABLES');
        assert.ok(t.rows.length >= 1, 'SHOW TABLES 应返回结果行');
        const d = await c.query('SHOW DATABASES');
        assert.ok(d.rows.length >= 1, 'SHOW DATABASES 应返回结果行');
        const col = await c.query('SHOW COLUMNS FROM probe_s5');
        assert.ok(col.rows.length >= 1, 'SHOW COLUMNS 应返回结果行');
      });
    } finally { srv.close(); }
  });

  await t('A21-S5-03 数组 DDL/ARRAY 表达式/CAST 数组 OID 与文本', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE t (a INT[])');
        await c.query('INSERT INTO t VALUES (ARRAY[1,2,3])');
        const r = await c.query('SELECT a FROM t');
        assert.strictEqual(r.fields[0].dataTypeID, 1009);
        assert.deepStrictEqual(r.rows[0].a.map(Number), [1, 2, 3]);
        const cast = await c.query("SELECT '{1,2}'::int[] AS x");
        assert.strictEqual(cast.fields[0].dataTypeID, 1009);
      });
    } finally { srv.close(); }
  });

  await t('A21-S5-04 不存在的 prepared statement 回 26000', async () => {
    const srv = await startServer();
    try {
      const api = await rawSession(srv);
      const f = await sendRaw(api, [describeMsg(0x53, 'no-such-stmt'), syncMsg()]);
      const err = f.find((x) => x.type === 'E');
      assert.ok(err, '应回 ErrorResponse');
      assert.strictEqual(parseError(err.payload).code, '26000');
      api.sock.end();
    } finally { srv.close(); }
  });

  await t('A21-S5-05 同名重 Parse 回 42P05（非 42P07）', async () => {
    const srv = await startServer();
    try {
      const api = await rawSession(srv);
      await sendRaw(api, [parseMsg('dup-s5', 'SELECT 1'), syncMsg()]);
      const f = await sendRaw(api, [parseMsg('dup-s5', 'SELECT 2'), syncMsg()]);
      const err = f.find((x) => x.type === 'E');
      assert.ok(err, '应回 ErrorResponse');
      assert.strictEqual(parseError(err.payload).code, '42P05');
      api.sock.end();
    } finally { srv.close(); }
  });

  await t('A21-S5-06 ParameterDescription 按 CAST 推断参数 OID', async () => {
    const srv = await startServer();
    try {
      const api = await rawSession(srv);
      const f = await sendRaw(api, [parseMsg('p-s5', 'SELECT $1::int4 AS x'), describeMsg(0x53, 'p-s5'), syncMsg()]);
      const pd = f.find((x) => x.type === 't');
      assert.ok(pd, '应回 ParameterDescription');
      assert.deepStrictEqual(parseParamDesc(pd.payload), [23]);
      api.sock.end();
    } finally { srv.close(); }
  });

  await t('A21-S5-07 SET TIME ZONE 标准语法可用', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query("SET TIME ZONE 'UTC'");
        await c.query("SET TIME ZONE INTERVAL '-08:00'");
        await c.query('SET timezone = \'UTC\''); // 既有对照口径保持可用
      });
    } finally { srv.close(); }
  });

  await t('A21-S5-08 timestamptz 文本结果带偏移后缀', async () => {
    const srv = await startServer();
    try {
      const api = await rawSession(srv);
      const f = await sendRaw(api, [queryMsg('SELECT now() AS n'), syncMsg()]);
      const rd = f.find((x) => x.type === 'T');
      const dr = f.find((x) => x.type === 'D');
      assert.ok(rd, '应回 RowDescription');
      assert.strictEqual(parseRowDescription(rd.payload)[0].oid, 1184);
      assert.ok(dr, '应回 DataRow');
      const text = parseDataRow(dr.payload)[0];
      assert.ok(/[+-]\d{2}:\d{2}$/.test(text), `timestamptz 文本应带偏移后缀，实际 ${text}`);
      api.sock.end();
    } finally { srv.close(); }
  });

  await t('A21-S5-09 无 FROM 的 SELECT 常量表达式回 RowDescription', async () => {
    const srv = await startServer();
    try {
      const api = await rawSession(srv);
      const f = await sendRaw(api, [parseMsg('c-s5', 'SELECT 1 AS c'), describeMsg(0x53, 'c-s5'), syncMsg()]);
      assert.ok(f.find((x) => x.type === 'T'), '应回 RowDescription 而非 NoData');
      assert.ok(!f.find((x) => x.type === 'n'), '不应回 NoData');
      api.sock.end();
    } finally { srv.close(); }
  });

  await t('A21-S5-10 INTERVAL 列/CAST/字面量 OID 1186 可求值', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE t (iv INTERVAL)');
        await c.query("INSERT INTO t VALUES (INTERVAL '30 minutes')");
        const col = await c.query('SELECT iv FROM t');
        assert.strictEqual(col.fields[0].dataTypeID, 1186);
        assert.ok(col.rows[0].iv != null, '区间字面量不应为 NULL');
        const cast = await c.query("SELECT 'x'::INTERVAL AS y");
        assert.strictEqual(cast.fields[0].dataTypeID, 1186);
        const lit = await c.query("SELECT INTERVAL '2 hours' AS z");
        assert.ok(lit.rows[0].z != null);
      });
    } finally { srv.close(); }
  });

  await t('A21-S5-11 bytea hex 字面量写入解码为原始字节', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE t (b BYTEA)');
        await c.query("INSERT INTO t VALUES ('\\xdeadbeef')");
        const r = await c.query('SELECT b FROM t');
        const v = r.rows[0].b;
        assert.ok(Buffer.isBuffer(v), 'bytea 应回 Buffer');
        assert.strictEqual(v.toString('hex'), 'deadbeef');
      });
    } finally { srv.close(); }
  });

  await t('A21-S5-12 information_schema.tables 不泄漏 MySQL 专属列', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE probe_isc (a INT)');
        const r = await c.query("SELECT * FROM information_schema.tables WHERE TABLE_NAME='probe_isc'");
        const mysqlOnly = ['ENGINE', 'ROW_FORMAT', 'DATA_LENGTH', 'MAX_DATA_LENGTH', 'INDEX_LENGTH',
          'DATA_FREE', 'AUTO_INCREMENT', 'CHECKSUM', 'CREATE_OPTIONS', 'TABLE_ROWS', 'AVG_ROW_LENGTH'];
        const leaked = r.fields.filter((f) => mysqlOnly.includes(f.name)).map((f) => f.name);
        assert.deepStrictEqual(leaked, []);
      });
    } finally { srv.close(); }
  });

  await t('A21-S5-13 SET search_path 参与 current_schema() 解析', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query("SET search_path TO myschema,public");
        const r = await c.query('SELECT current_schema() AS s');
        assert.strictEqual(r.rows[0].s, 'myschema');
      });
    } finally { srv.close(); }
  });

  await t('A21-S5-14 LISTEN/NOTIFY 双引号引用通道名可用', async () => {
    if (!pg) return;
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('LISTEN "a-b"');
        await c.query('NOTIFY "a-b", \'hi\'');
      });
    } finally { srv.close(); }
  });

  await t('A21-S5-15 二进制结果 time/interval 走 PG 二进制编码', async () => {
    const srv = await startServer();
    try {
      const api = await rawSession(srv);
      await sendRaw(api, [queryMsg('CREATE TABLE t (tm TIME, iv INTERVAL)'), syncMsg()]);
      await sendRaw(api, [queryMsg("INSERT INTO t VALUES ('13:14:15', INTERVAL '30 minutes')"), syncMsg()]);
      await sendRaw(api, [parseMsg('bin-s5', 'SELECT tm, iv FROM t'), syncMsg()]);
      const f = await sendRaw(api, [bindMsg('p', 'bin-s5', 1), execMsg('p'), syncMsg()]);
      const dr = f.find((x) => x.type === 'D');
      assert.ok(dr, '应回 DataRow');
      let off = 2;
      const n = dr.payload.readInt16BE(0);
      const parts = [];
      for (let i = 0; i < n; i++) {
        const l = dr.payload.readInt32BE(off); off += 4;
        parts.push(l === -1 ? null : dr.payload.slice(off, off + l));
        off += Math.max(l, 0);
      }
      assert.strictEqual(parts[0].length, 8, 'time 二进制应为 8 字节 int64 微秒');
      assert.strictEqual(parts[1].length, 16, 'interval 二进制应为 16 字节结构');
      // 13:14:15 = 47,655,000,000 us；30 min = 1,800,000,000 us
      assert.strictEqual(parts[0].readBigInt64BE(0), 47655000000n);
      assert.strictEqual(parts[1].readBigInt64BE(0), 1800000000n);
      api.sock.end();
    } finally { srv.close(); }
  });

  // 类型 OID 口径兜底：数组后缀 / interval 映射
  assert.strictEqual(pgTypeOid('int[]'), 1009);
  assert.strictEqual(pgTypeOid('interval'), 1186);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
