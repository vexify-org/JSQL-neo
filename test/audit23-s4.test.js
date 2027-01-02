/* audit23 切片 S4（A23-S4-01..15）回归测试
 *
 * 运行：node test/audit23-s4.test.js（仅依赖 Node 内置模块 + 本仓库源码）
 * 线协议场景：内部 createMysqlServer + 裸 TCP 帧（复用 issue-mysql-harness），
 * 不依赖外部 mysql2 驱动；compat 场景直接测内存兼容层。
 */
const path = require('path');
const assert = require('assert');
const { once } = require('events');
const ROOT = path.join(__dirname, '..');
const compat = require(path.join(ROOT, 'lib', 'mysql_compat.js'));
const H = require('./issue-mysql-harness.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

// ── 线协议包解析小工具 ──────────────────────────────────────────────────────
function readLenenc(buf, o) {
  const f = buf[o++];
  if (f < 0xfb) return { v: f, o };
  if (f === 0xfc) return { v: buf.readUInt16LE(o), o: o + 2 };
  if (f === 0xfd) return { v: buf.readUIntLE(o, 3), o: o + 3 };
  return { v: Number(buf.readBigUInt64LE(o)), o: o + 8 };
}

function parseLenencStr(buf, o) {
  const len = readLenenc(buf, o);
  return { str: buf.slice(len.o, len.o + len.v).toString('utf8'), o: len.o + len.v };
}

function parseColMeta(buf) {
  let o = 0;
  const catalog = parseLenencStr(buf, o); o = catalog.o;
  const schema = parseLenencStr(buf, o); o = schema.o;
  const table = parseLenencStr(buf, o); o = table.o;
  const orgTable = parseLenencStr(buf, o); o = orgTable.o;
  const name = parseLenencStr(buf, o); o = name.o;
  const orgName = parseLenencStr(buf, o); o = orgName.o;
  const rest = H.parseColDef(buf);
  return { table: table.str, orgTable: orgTable.str, name: name.str, type: rest.type, flags: rest.flags };
}

function parseOkPacket(pl) {
  let o = 1; // 0x00 header
  const aff = readLenenc(pl, o); o = aff.o;
  const id = readLenenc(pl, o); o = id.o;
  return { affectedRows: aff.v, insertId: id.v };
}

function colDefPackets(packets) {
  const pl0 = packets[0].raw;
  const count = pl0[0] === 0xfc ? pl0.readUInt16LE(1) : pl0[0];
  const out = [];
  for (let i = 1; i <= count; i++) out.push(packets[i].raw);
  return out;
}

(async () => {
  // ── A23-S4-07 compat Pool 缺 execute() ──────────────────────────────────
  await t('A23-S4-07 Pool.execute 为函数并可直接执行预处理语句', async () => {
    const pool = compat.createPool({});
    try {
      assert.strictEqual(typeof pool.execute, 'function');
      await pool.execute('CREATE TABLE s4_07 (a INT)');
      await pool.execute('INSERT INTO s4_07 VALUES (42)');
      const [rows] = await pool.execute('SELECT a FROM s4_07');
      assert.strictEqual(rows[0].a, 42);
    } finally { await pool.end(); }
  });

  // ── A23-S4-08 compat Connection 缺 prepare()/unprepare() ───────────────
  await t('A23-S4-08 Connection.prepare/unprepare 为函数，句柄带 execute/close', async () => {
    const conn = compat.createConnection({});
    try {
      assert.strictEqual(typeof conn.prepare, 'function');
      assert.strictEqual(typeof conn.unprepare, 'function');
      const stmt = await conn.prepare('SELECT 1 AS v');
      assert.ok(stmt && typeof stmt.execute === 'function' && typeof stmt.close === 'function');
      const [rows] = await stmt.execute();
      assert.strictEqual(Number(rows[0].v), 1);
      await conn.unprepare(stmt);
    } finally { await conn.end(); }
  });

  // ── A23-S4-11 compat Connection/Pool 缺 queryStream() ──────────────────
  await t('A23-S4-11 Connection/Pool.queryStream 返回逐行推送的 Readable', async () => {
    const conn = compat.createConnection({});
    try {
      assert.strictEqual(typeof conn.queryStream, 'function');
      await conn.query('CREATE TABLE s4_11 (a INT)');
      await conn.query('INSERT INTO s4_11 VALUES (1),(2),(3)');
      const s = conn.queryStream('SELECT a FROM s4_11');
      const rows = [];
      s.on('data', (r) => rows.push(r));
      await once(s, 'end');
      assert.strictEqual(rows.length, 3);
      assert.deepStrictEqual(rows.map(r => r.a), [1, 2, 3]);
    } finally { await conn.end(); }

    const pool = compat.createPool({});
    try {
      assert.strictEqual(typeof pool.queryStream, 'function');
      const s2 = pool.queryStream('SELECT a FROM s4_11');
      const rows2 = [];
      s2.on('data', (r) => rows2.push(r));
      await once(s2, 'end');
      assert.strictEqual(rows2.length, 3);
    } finally { await pool.end(); }
  });

  // ── A23-S4-12 compat Connection 缺 reset() ─────────────────────────────
  await t('A23-S4-12 Connection.reset 为函数并成功复位会话', async () => {
    const conn = compat.createConnection({});
    try {
      assert.strictEqual(typeof conn.reset, 'function');
      const res = await conn.reset();
      assert.ok(res === true || res === undefined);
    } finally { await conn.end(); }
  });

  // ── A23-S4-13 compat Pool 缺 releaseConnection() ────────────────────────
  await t('A23-S4-13 Pool.releaseConnection 为函数并把连接归还池', async () => {
    const pool = compat.createPool({});
    try {
      assert.strictEqual(typeof pool.releaseConnection, 'function');
      // audit21 S4-12：getConnection() 直接返回 Connection 实例（不再包 {connection}）
      const conn = await pool.getConnection();
      assert.ok(conn && typeof conn.query === 'function');
      pool.releaseConnection(conn);
      assert.strictEqual(conn.state, 'released');
    } finally { await pool.end(); }
  });

  // ── A23-S4-14 compat Connection 缺 statistics() ────────────────────────
  await t('A23-S4-14 Connection.statistics 为函数并返回统计串', async () => {
    const conn = compat.createConnection({});
    try {
      assert.strictEqual(typeof conn.statistics, 'function');
      const stats = await conn.statistics();
      assert.ok(typeof stats === 'string' && /Uptime/.test(stats), stats);
    } finally { await conn.end(); }
  });

  // ── A23-S4-15 compat Connection 缺 useDatabase() ──────────────────────
  await t('A23-S4-15 Connection.useDatabase 为函数并切换当前库', async () => {
    const conn = compat.createConnection({});
    try {
      assert.strictEqual(typeof conn.useDatabase, 'function');
      const db = await conn.useDatabase('s4_15_db');
      assert.strictEqual(db, 's4_15_db');
      assert.strictEqual(conn.config.database, 's4_15_db');
    } finally { await conn.end(); }
  });

  // ── A23-S4-01 二进制结果集 MEDIUMINT(INT24) 定宽编码 ───────────────────
  await t('A23-S4-01 二进制结果集 MEDIUMINT 12345 原样回读', async () => {
    const srv = await H.startServer();
    const c = await H.rawConnect(srv.address.port);
    try {
      await H.query(c.read, c.sock, 'CREATE TABLE s4_01 (mi MEDIUMINT)');
      await H.query(c.read, c.sock, 'INSERT INTO s4_01 VALUES (12345)');
      const st = await H.prepare(c.read, c.sock, 'SELECT mi FROM s4_01');
      const r = await H.stmtExecute(c.read, c.sock, st.stmtId, []);
      const row = r[r.length - 2].raw;
      // 布局：0x00 头 + 1 字节 NULL bitmap + 4 字节 int32（int24 解码口径）
      assert.strictEqual(row.readInt32LE(2), 12345, `row=${row.toString('hex')}`);
    } finally { c.sock.end(); await new Promise(res => srv.close(res)); }
  });

  // ── A23-S4-02 二进制结果集 YEAR 定宽编码 ───────────────────────────────
  await t('A23-S4-02 二进制结果集 YEAR 2026 原样回读', async () => {
    const srv = await H.startServer();
    const c = await H.rawConnect(srv.address.port);
    try {
      await H.query(c.read, c.sock, 'CREATE TABLE s4_02 (y YEAR)');
      await H.query(c.read, c.sock, 'INSERT INTO s4_02 VALUES (2026)');
      const st = await H.prepare(c.read, c.sock, 'SELECT y FROM s4_02');
      const r = await H.stmtExecute(c.read, c.sock, st.stmtId, []);
      const row = r[r.length - 2].raw;
      assert.strictEqual(row.readUInt16LE(2), 2026, `row=${row.toString('hex')}`);
    } finally { c.sock.end(); await new Promise(res => srv.close(res)); }
  });

  // ── A23-S4-03 二进制结果集 UNSIGNED 整数不被有符号钳位 ──────────────────
  await t('A23-S4-03 二进制结果集 UNSIGNED INT/TINY/SMALL 大值原样回读', async () => {
    const srv = await H.startServer();
    const c = await H.rawConnect(srv.address.port);
    try {
      await H.query(c.read, c.sock, 'CREATE TABLE s4_03 (ui INT UNSIGNED, ut TINYINT UNSIGNED, us SMALLINT UNSIGNED)');
      await H.query(c.read, c.sock, 'INSERT INTO s4_03 VALUES (3000000000, 255, 65535)');
      const st = await H.prepare(c.read, c.sock, 'SELECT ui, ut, us FROM s4_03');
      const r = await H.stmtExecute(c.read, c.sock, st.stmtId, []);
      const row = r[r.length - 2].raw;
      // 布局：头 1 + bitmap 1；LONG 4B @2；TINY 1B @6；SHORT 2B @7
      assert.strictEqual(row.readUInt32LE(2), 3000000000, `ui row=${row.toString('hex')}`);
      assert.strictEqual(row.readUInt8(6), 255, `ut row=${row.toString('hex')}`);
      assert.strictEqual(row.readUInt16LE(7), 65535, `us row=${row.toString('hex')}`);
    } finally { c.sock.end(); await new Promise(res => srv.close(res)); }
  });

  // ── A23-S4-04 JOIN 第二张表列 orgTable/table 回填首表错误 ───────────────
  await t('A23-S4-04 JOIN 第二张表列 bv 的 orgTable 回填为 b', async () => {
    const srv = await H.startServer();
    const c = await H.rawConnect(srv.address.port);
    try {
      await H.query(c.read, c.sock, 'CREATE TABLE s4_04a (id INT, av INT)');
      await H.query(c.read, c.sock, 'CREATE TABLE s4_04b (id INT, bv INT)');
      await H.query(c.read, c.sock, 'INSERT INTO s4_04a VALUES (1, 11)');
      await H.query(c.read, c.sock, 'INSERT INTO s4_04b VALUES (1, 22)');
      const res = await H.query(c.read, c.sock, 'SELECT s4_04a.id, s4_04a.av, s4_04b.bv FROM s4_04a JOIN s4_04b ON s4_04a.id=s4_04b.id');
      const metas = colDefPackets(res).map(p => parseColMeta(p));
      const bv = metas.find(m => m.name === 'bv');
      assert.ok(bv, `未找到 bv 列: ${JSON.stringify(metas)}`);
      assert.ok(bv.orgTable === 's4_04b' || bv.table === 's4_04b' || bv.orgTable === 'b' || bv.table === 'b',
        `bv orgTable/table 错挂首表: ${JSON.stringify(bv)}`);
      const av = metas.find(m => m.name === 'av');
      assert.ok(av && (av.orgTable === 's4_04a' || av.table === 's4_04a'), `av 应归属首表: ${JSON.stringify(av)}`);
    } finally { c.sock.end(); await new Promise(res => srv.close(res)); }
  });

  // ── A23-S4-05 FLOAT 列类型码应为 FLOAT(4) ──────────────────────────────
  await t('A23-S4-05 FLOAT 通告类型码 4，DOUBLE 通告 5', async () => {
    const srv = await H.startServer();
    const c = await H.rawConnect(srv.address.port);
    try {
      await H.query(c.read, c.sock, 'CREATE TABLE s4_05 (f FLOAT, d DOUBLE)');
      await H.query(c.read, c.sock, 'INSERT INTO s4_05 VALUES (1.5, 2.5)');
      const res = await H.query(c.read, c.sock, 'SELECT f, d FROM s4_05');
      const metas = colDefPackets(res).map(p => parseColMeta(p));
      assert.strictEqual(metas[0].type, 4, `f 应为 FLOAT(4): ${JSON.stringify(metas[0])}`);
      assert.strictEqual(metas[1].type, 5, `d 应为 DOUBLE(5): ${JSON.stringify(metas[1])}`);
    } finally { c.sock.end(); await new Promise(res => srv.close(res)); }
  });

  // ── A23-S4-06 SHOW DATABASES 不含幻影库 jsql ───────────────────────────
  await t('A23-S4-06 SHOW DATABASES 仅列默认库 default，不含 jsql', async () => {
    const srv = await H.startServer();
    const c = await H.rawConnect(srv.address.port);
    try {
      const res = await H.query(c.read, c.sock, 'SHOW DATABASES');
      const rows = res.slice(0, -1).filter(p => p.raw[0] !== 0xfe && p.raw[0] !== 0xff);
      const names = rows.map(p => H.textRowFields(p.raw)[0]);
      assert.ok(!names.includes('jsql'), `清单含幻影库 jsql: ${JSON.stringify(names)}`);
      assert.ok(names.includes('default'), `清单应含默认库 default: ${JSON.stringify(names)}`);
    } finally { c.sock.end(); await new Promise(res => srv.close(res)); }
  });

  // ── A23-S4-09 TIMESTAMP 列类型码应为 TIMESTAMP(7) ─────────────────────
  await t('A23-S4-09 TIMESTAMP 通告类型码 7，DATETIME 通告 12', async () => {
    const srv = await H.startServer();
    const c = await H.rawConnect(srv.address.port);
    try {
      await H.query(c.read, c.sock, "CREATE TABLE s4_09 (ts TIMESTAMP, dt DATETIME)");
      await H.query(c.read, c.sock, "INSERT INTO s4_09 VALUES ('2026-01-02 03:04:05','2026-01-02 03:04:05')");
      const res = await H.query(c.read, c.sock, 'SELECT ts, dt FROM s4_09');
      const metas = colDefPackets(res).map(p => parseColMeta(p));
      assert.strictEqual(metas[0].type, 7, `ts 应为 TIMESTAMP(7): ${JSON.stringify(metas[0])}`);
      assert.strictEqual(metas[1].type, 12, `dt 应为 DATETIME(12): ${JSON.stringify(metas[1])}`);
    } finally { c.sock.end(); await new Promise(res => srv.close(res)); }
  });

  // ── A23-S4-10 显式插入自增主键时 insertId 归零 ──────────────────────────
  await t('A23-S4-10 显式主键 insertId=0，自增生成 insertId=8', async () => {
    const srv = await H.startServer();
    const c = await H.rawConnect(srv.address.port);
    try {
      await H.query(c.read, c.sock, 'CREATE TABLE s4_10 (id INT PRIMARY KEY AUTO_INCREMENT, v INT)');
      const r1 = await H.query(c.read, c.sock, 'INSERT INTO s4_10 VALUES (7, 10)');
      const ok1 = parseOkPacket(r1.find(p => p.tag === 0x00).raw);
      assert.strictEqual(ok1.insertId, 0, `显式赋值 insertId 应为 0: ${JSON.stringify(ok1)}`);
      const r2 = await H.query(c.read, c.sock, 'INSERT INTO s4_10(v) VALUES (20)');
      const ok2 = parseOkPacket(r2.find(p => p.tag === 0x00).raw);
      assert.strictEqual(ok2.insertId, 8, `自增生成 insertId 应为 8: ${JSON.stringify(ok2)}`);
    } finally { c.sock.end(); await new Promise(res => srv.close(res)); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
