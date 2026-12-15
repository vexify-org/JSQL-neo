/*
 * audit16-mysql-protocol 回归测试 —— MySQL 线协议 / 类型码 / 元数据 5 条缺陷修复。
 *
 *   F-02 (P2) 限定库名访问不存在的表，1146 消息保留 `db.table` 限定；
 *   F-04 (P2) MEDIUMINT → INT24(9)、YEAR → YEAR(13)，不再通告 LONG(3)；
 *   F-06 (P2) 预处理绑定参数个数不符时回 1210 ER_WRONG_ARGUMENTS，不抛 JS RangeError 兜底 1105；
 *   F-08 (P3) BINARY(n) → STRING(254)+BINARY_FLAG，VARBINARY(n) → VAR_STRING(253)+BINARY_FLAG；
 *   F-10 (P3) 别名场景 ORG_NAME/ORG_TABLE 回填原始物理列名/表名。
 *
 * 运行：NODE_PATH=<drivers/node_modules> node test/audit16-mysql-protocol.test.js
 * 仅用内嵌 net socket + createMysqlServer，不依赖外部 mysql 客户端。
 */
const assert = require('assert');
const H = require('./issue-mysql-harness.js');
const {
  startServer, rawConnect, query, prepare, stmtExecute,
  runner,
} = H;

const R = runner();

// 列定义包：读出 6 个 lenenc 字符串（catalog/schema/table/org_table/name/org_name）+ 类型码/标志位。
function parseColDefFull(def) {
  let o = 0;
  const readLenenc = () => {
    const f = def[o++];
    let len;
    if (f < 0xfb) len = f;
    else if (f === 0xfc) { len = def.readUInt16LE(o); o += 2; }
    else if (f === 0xfd) { len = def.readUIntLE(o, 3); o += 3; }
    else if (f === 0xfe) { len = Number(def.readBigUInt64LE(o)); o += 8; }
    else return null;
    const s = def.slice(o, o + len).toString('utf8');
    o += len;
    return s;
  };
  const catalog = readLenenc();
  const schema = readLenenc();
  const table = readLenenc();
  const orgTable = readLenenc();
  const name = readLenenc();
  const orgName = readLenenc();
  o += 1; // fixed-length field size 0x0c
  const charset = def.readUInt16LE(o); o += 2;
  const length = def.readUInt32LE(o); o += 4;
  const type = def[o++];
  const flags = def.readUInt16LE(o);
  return { catalog, schema, table, orgTable, name, orgName, charset, length, type, flags };
}

function colDefs(packets) {
  const pl0 = packets[0].raw;
  const count = pl0[0] === 0xfc ? pl0.readUInt16LE(1) : pl0[0];
  const out = [];
  for (let i = 1; i <= count; i++) out.push(parseColDefFull(packets[i].raw));
  return out;
}

function errOf(packets) {
  const e = packets.find(p => p.raw[0] === 0xff);
  if (!e) return null;
  return { errno: e.raw.readUInt16LE(1), message: e.raw.slice(9).toString('utf8') };
}

async function closeServer(srv, ...conns) {
  for (const c of conns) { try { c.sock.end(); } catch (_) { /* ignore */ } }
  await new Promise(res => srv.close(res));
}

(async () => {
  // ── F-02：1146 消息保留 db.table 限定 ──────────────────────────────────
  await R.t('F-02 限定库名缺表时 1146 消息携带 `db.table`，不再只回裸表名', async () => {
    const srv = await startServer();
    const c = await rawConnect(srv.address.port);
    const r = await query(c.read, c.sock, 'SELECT * FROM ghost_db.ghost_tbl');
    const err = errOf(r);
    assert.ok(err, '缺表应回 ERR 包');
    assert.strictEqual(err.errno, 1146, 'errno 应为 1146');
    assert.ok(err.message.includes('ghost_db.ghost_tbl'), `消息应保留限定表名: ${err.message}`);
    await closeServer(srv, c);
  });

  // ── F-04：MEDIUMINT/YEAR 类型码 ────────────────────────────────────────
  await R.t('F-04 MEDIUMINT→INT24(9)、YEAR→YEAR(13)，TINYINT/SMALLINT/BIGINT 类型码保持正确', async () => {
    const srv = await startServer();
    const c = await rawConnect(srv.address.port);
    await query(c.read, c.sock, 'CREATE TABLE f04(id INT PRIMARY KEY, m MEDIUMINT, y YEAR, t TINYINT, s SMALLINT, bi BIGINT)');
    await query(c.read, c.sock, "INSERT INTO f04 VALUES (1, 3, 2026, 1, 2, 42)");
    const r = await query(c.read, c.sock, 'SELECT m, y, t, s, bi FROM f04');
    const cols = colDefs(r);
    const byName = Object.fromEntries(cols.map(f => [f.name, f]));
    assert.strictEqual(byName.m.type, 9, 'MEDIUMINT 应为 INT24(9)');
    assert.strictEqual(byName.y.type, 13, 'YEAR 应为 YEAR(13)');
    assert.strictEqual(byName.t.type, 1, 'TINYINT 应为 TINY(1)');
    assert.strictEqual(byName.s.type, 2, 'SMALLINT 应为 SHORT(2)');
    assert.strictEqual(byName.bi.type, 8, 'BIGINT 应为 LONGLONG(8)');
    assert.strictEqual(byName.m.length, 3, 'INT24 列长应为 3 字节');
    assert.strictEqual(byName.y.length, 2, 'YEAR 列长应为 2 字节');
    await closeServer(srv, c);
  });

  // ── F-06：预处理参数个数不符回 1210 ────────────────────────────────────
  await R.t('F-06 预处理绑定参数少于占位符时回 1210，不抛 JS RangeError 兜底 1105', async () => {
    const srv = await startServer();
    const c = await rawConnect(srv.address.port);
    await query(c.read, c.sock, 'CREATE TABLE f06(id INT PRIMARY KEY, a INT, b INT)');
    await query(c.read, c.sock, 'INSERT INTO f06 VALUES (1, 10, 20)');
    const meta = await prepare(c.read, c.sock, 'SELECT * FROM f06 WHERE a = ? AND b = ?');
    assert.strictEqual(meta.numParams, 2, '占位符应为 2 个');
    // 只绑 1 个参数（帧长度不足以承载 2 个绑定值）
    const r = await stmtExecute(c.read, c.sock, meta.stmtId, [{ value: 10, type: 0x03 }]);
    const err = errOf(r);
    assert.ok(err, '参数不符应回 ERR 包');
    assert.strictEqual(err.errno, 1210, 'errno 应为 1210 ER_WRONG_ARGUMENTS');
    assert.ok(!/offset out of range|RangeError/i.test(err.message), `消息不得暴露 JS 内部 RangeError: ${err.message}`);
    await closeServer(srv, c);
  });

  // ── F-08：BINARY(n) 类型码 ─────────────────────────────────────────────
  await R.t('F-08 BINARY(n)→STRING(254)+BINARY_FLAG，VARBINARY(n)→VAR_STRING(253)+BINARY_FLAG', async () => {
    const srv = await startServer();
    const c = await rawConnect(srv.address.port);
    await query(c.read, c.sock, 'CREATE TABLE f08(id INT PRIMARY KEY, bin BINARY(4), vb VARBINARY(8))');
    await query(c.read, c.sock, "INSERT INTO f08 VALUES (1, x'61626364', x'6162')");
    const r = await query(c.read, c.sock, 'SELECT bin, vb FROM f08');
    const cols = colDefs(r);
    const bin = cols.find(f => f.name === 'bin');
    const vb = cols.find(f => f.name === 'vb');
    assert.strictEqual(bin.type, 254, 'BINARY(n) 应为 STRING(254)');
    assert.strictEqual(vb.type, 253, 'VARBINARY(n) 应为 VAR_STRING(253)');
    assert.ok((bin.flags & 0x80) !== 0, 'BINARY(n) 应带 BINARY_FLAG');
    assert.ok((vb.flags & 0x80) !== 0, 'VARBINARY(n) 应带 BINARY_FLAG');
    await closeServer(srv, c);
  });

  // ── F-10：别名 ORG_NAME/ORG_TABLE 回填 ─────────────────────────────────
  await R.t('F-10 别名场景 ORG_NAME/ORG_TABLE 回填原始物理列名/表名', async () => {
    const srv = await startServer();
    const c = await rawConnect(srv.address.port);
    await query(c.read, c.sock, 'CREATE TABLE f10(id INT PRIMARY KEY, full_name TEXT)');
    await query(c.read, c.sock, "INSERT INTO f10 VALUES (1, 'neo')");
    const r = await query(c.read, c.sock, 'SELECT id AS uid, full_name AS nm, full_name FROM f10');
    const cols = colDefs(r);
    const byName = Object.fromEntries(cols.map(f => [f.name, f]));
    assert.strictEqual(byName.uid.orgName, 'id', '别名 uid 的 ORG_NAME 应为物理列 id');
    assert.strictEqual(byName.nm.orgName, 'full_name', '别名 nm 的 ORG_NAME 应为物理列 full_name');
    assert.strictEqual(byName.full_name.orgName, 'full_name', '未别名列 ORG_NAME 应为 full_name');
    for (const f of cols) {
      assert.strictEqual(f.orgTable, 'f10', `ORG_TABLE 应为物理表 f10: ${f.name}`);
    }
    await closeServer(srv, c);
  });

  R.done();
})().catch(e => { console.error(e); process.exit(1); });
