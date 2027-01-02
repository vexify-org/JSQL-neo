/* audit21 切片 S4（A21-S4-01..16，S4-11 空缺）回归测试
 *
 * 范围：MySQL 线协议 / mysql2 真实驱动 / lib/mysql_compat.js 兼容接口。
 * 运行：NODE_PATH=<含 mysql2 的 node_modules> node test/audit21-s4.test.js
 *
 * 真实 mysql2 驱动不在 NODE_PATH 时，依赖驱动的用例整组 skip（与 audit20-s4 一致）；
 * 裸帧协议用例与 compat 层用例不依赖 mysql2，照常执行。
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');
const H = require('./issue-mysql-harness.js');
const compat = require(path.join(ROOT, 'lib', 'mysql_compat.js'));

let mysql = null;
try { mysql = require('mysql2/promise'); } catch (_) { mysql = null; }

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.error(`not ok - ${name}\n  ${extra !== undefined ? JSON.stringify(extra) : ''}`); }
}

async function startServer() {
  return H.startServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
}

async function connect(srv) {
  return mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root', multipleStatements: true });
}

// 从列定义包解析列名（第 6 个 lenenc 串）
function colName(raw) {
  let o = 0;
  const le = () => {
    const f = raw[o++];
    if (f < 0xfb) return f;
    if (f === 0xfc) { const v = raw.readUInt16LE(o); o += 2; return v; }
    if (f === 0xfd) { const v = raw.readUIntLE(o, 3); o += 3; return v; }
    return null;
  };
  let name = '';
  for (let i = 0; i < 6; i++) { const l = le(); const s = raw.slice(o, o + l).toString(); o += l; if (i === 5) name = s; }
  return name;
}

(async () => {
  // ============ 裸帧协议用例（不依赖 mysql2） ============

  // A21-S4-03 COM_FIELD_LIST 列名通配符按 LIKE 过滤
  {
    const srv = await startServer();
    const c = await H.rawConnect(srv.address.port);
    await H.query(c.read, c.sock, 'CREATE TABLE t(id INT, name VARCHAR(10), age INT)');
    c.sock.write(H.frame(Buffer.concat([
      Buffer.from([0x04]), Buffer.from('t'), Buffer.from([0]), Buffer.from('n%'),
    ]), 0));
    const packets = await H.drainResult(c.read);
    // COM_FIELD_LIST 响应为列定义包序列 + EOF（无前列数包），过滤 EOF 后解析列名。
    const names = packets
      .filter(p => p.raw[0] !== 0xfe && p.raw[0] !== 0xff)
      .map(p => colName(p.raw));
    ok('A21-S4-03 FIELD_LIST wildcard n% returns only name', names.length === 1 && names[0] === 'name', names);
    await new Promise(r => srv.close(r));
  }

  // A21-S4-04 COM_PROCESS_INFO 返回 8 列进程列表
  {
    const srv = await startServer();
    const c = await H.rawConnect(srv.address.port);
    c.sock.write(H.frame(Buffer.from([0x0a]), 0));
    const packets = await H.drainResult(c.read);
    const colCount = packets[0].raw[0];
    const names = packets.slice(1, 1 + colCount).map(p => colName(p.raw));
    const expected = ['Id', 'User', 'Host', 'db', 'Command', 'Time', 'State', 'Info'];
    ok('A21-S4-04 PROCESS_INFO has 8 standard columns', colCount === 8 && names.join(',') === expected.join(','), names);
    await new Promise(r => srv.close(r));
  }

  // A21-S4-05 SET autocommit=0 后 OK 包清除 AUTOCOMMIT 状态位
  {
    const srv = await startServer();
    const c = await H.rawConnect(srv.address.port);
    await H.query(c.read, c.sock, 'CREATE TABLE t(a INT)');
    const r = await H.query(c.read, c.sock, 'SET autocommit = 0');
    const okPkt = r[r.length - 1];
    const status = okPkt.raw.readUInt16LE(3);
    ok('A21-S4-05 AUTOCOMMIT bit cleared after autocommit=0', (status & 0x0002) === 0, '0x' + status.toString(16));
    await new Promise(r => srv.close(r));
  }

  // ============ 真实 mysql2 驱动用例（驱动缺失时 skip） ============
  if (!mysql) {
    console.log('[skip] mysql2 驱动不在 NODE_PATH，跳过 A21-S4 驱动相关用例');
  } else {
    // A21-S4-01 二进制结果集 TIME 列按二进制 TIME 结构下发，不再乱码
    {
      const srv = await startServer();
      const conn = await connect(srv);
      await conn.query('CREATE TABLE t(tm TIME)');
      await conn.query("INSERT INTO t VALUES ('12:30:00')");
      const [qRows] = await conn.query('SELECT tm FROM t');
      const [eRows] = await conn.execute('SELECT tm FROM t');
      ok('A21-S4-01 text TIME reads 12:30:00', qRows[0].tm === '12:30:00', qRows[0]);
      ok('A21-S4-01 binary TIME reads 12:30:00', eRows[0].tm === '12:30:00', eRows[0]);
      await conn.end(); srv.close();
    }

    // A21-S4-02 二进制结果集 BIT 列返回 Buffer，而非十进制字符串
    {
      const srv = await startServer();
      const conn = await connect(srv);
      await conn.query('CREATE TABLE t(b BIT(4))');
      await conn.query('INSERT INTO t VALUES (5)');
      const [eRows, fields] = await conn.execute('SELECT b FROM t');
      ok('A21-S4-02 BIT field type is 16', fields[0].type === 16, fields[0].type);
      ok('A21-S4-02 BIT value is a Buffer', Buffer.isBuffer(eRows[0].b), eRows[0].b);
      await conn.end(); srv.close();
    }

    // A21-S4-06 information_schema.tables/columns 经线协议可自省到主引擎表
    {
      const srv = await startServer();
      const conn = await connect(srv);
      await conn.query('CREATE TABLE t(id INT, v VARCHAR(10))');
      await conn.query("INSERT INTO t VALUES (1, 'a')");
      const [tables] = await conn.query('SELECT TABLE_NAME FROM information_schema.tables');
      const [cols] = await conn.query('SELECT TABLE_NAME, COLUMN_NAME FROM information_schema.columns');
      const tableNames = tables.map(x => String(x.TABLE_NAME || x[0]));
      ok('A21-S4-06 isc.tables lists created table', tableNames.includes('t'), tableNames);
      ok('A21-S4-06 isc.columns is nonempty', Array.isArray(cols) && cols.length >= 1, cols);
      await conn.end(); srv.close();
    }

    // A21-S4-10 聚合列按 MySQL 口径通告类型：SUM→BIGINT，AVG→DECIMAL，MAX/MIN 沿用源列类型
    {
      const srv = await startServer();
      const conn = await connect(srv);
      await conn.query('CREATE TABLE t(id INT, v INT)');
      await conn.query('INSERT INTO t VALUES (1, 10), (2, 20)');
      const [, fields] = await conn.query('SELECT SUM(id) AS s, AVG(id) AS a, MAX(id) AS m FROM t');
      const by = Object.fromEntries(fields.map(f => [f.name, f.type]));
      ok('A21-S4-10 SUM integer column type is LONGLONG(8)', by.s === 8, by);
      ok('A21-S4-10 AVG column type is NEWDECIMAL(246)', by.a === 246, by);
      ok('A21-S4-10 MAX follows source INT column type LONG(3)', by.m === 3, by);
      await conn.end(); srv.close();
    }
  }

  // ============ compat 兼容层用例（不依赖 mysql2） ============

  // A21-S4-07 Connection/Pool 实例暴露 escape/escapeId/format
  {
    const c = compat.createConnection({});
    const p = compat.createPool({});
    ok('A21-S4-07 conn has escape/escapeId/format',
      ['escape', 'escapeId', 'format'].every(m => typeof c[m] === 'function'));
    ok('A21-S4-07 pool has escape/escapeId/format',
      ['escape', 'escapeId', 'format'].every(m => typeof p[m] === 'function'));
    ok('A21-S4-07 instance escape produces quoted literal', typeof c.escape === 'function' && /'/.test(c.escape("a'b")), c.escape("a'b"));
    await c.end(); await p.end();
  }

  // A21-S4-08 连接级 rowsAsArray 配置生效，查询返回数组行
  {
    const c = compat.createConnection({ rowsAsArray: true });
    await c.connect();
    await c.query('CREATE TABLE t(id INT, v VARCHAR(10))');
    await c.query("INSERT INTO t VALUES (1, 'a')");
    const res = await c.query('SELECT id, v FROM t');
    const rows = res.rows || res[0];
    ok('A21-S4-08 rowsAsArray row is an array', Array.isArray(rows[0]), rows[0]);
    await c.end();
  }

  // A21-S4-09 Connection 暴露数值 threadId
  {
    const c = compat.createConnection({});
    await c.connect();
    ok('A21-S4-09 threadId is a positive number', typeof c.threadId === 'number' && c.threadId > 0, c.threadId);
    const c2 = compat.createConnection({});
    await c2.connect();
    ok('A21-S4-09 distinct connections get distinct threadId', c2.threadId !== c.threadId, [c.threadId, c2.threadId]);
    await c.end(); await c2.end();
  }

  // A21-S4-12 pool.getConnection() 直接返回 Connection 实例（自带 query/release）
  {
    const p = compat.createPool({});
    const conn = await p.getConnection();
    ok('A21-S4-12 getConnection returns instance with query', typeof conn.query === 'function', Object.keys(conn));
    ok('A21-S4-12 returned instance has release()', typeof conn.release === 'function');
    conn.release();
    await p.end();
  }

  // A21-S4-13 ping 走真实查询往返并 resolve(true)
  {
    const c = compat.createConnection({});
    await c.connect();
    const pingOk = await c.ping();
    ok('A21-S4-13 ping resolves true', pingOk === true);
    await c.end();
  }

  // A21-S4-14 常用 mysql2 连接选项保留在 config，不被白名单丢弃
  {
    const c = compat.createConnection({
      dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
      timezone: '+08:00', charset: 'utf8mb4', collation: 'utf8mb4_general_ci',
    });
    const kept = ['dateStrings', 'supportBigNumbers', 'bigNumberStrings', 'timezone', 'charset', 'collation'];
    ok('A21-S4-14 config keeps mysql2 options', kept.every(k => c.config[k] !== undefined), c.config);
    await c.end();
  }

  // A21-S4-15 Connection 暴露 changeUser() 并更新身份/库配置
  {
    const c = compat.createConnection({});
    await c.connect();
    ok('A21-S4-15 changeUser is a function', typeof c.changeUser === 'function');
    await c.changeUser({ user: 'u2', password: 'pw', database: 'db2' });
    ok('A21-S4-15 changeUser updates config', c.config.user === 'u2' && c.config.database === 'db2', c.config);
    await c.end();
  }

  // A21-S4-16 end() 触发 mysql2 约定的 'end' 事件（随后仍 emit 'close'）
  {
    const c = compat.createConnection({});
    await c.connect();
    await c.query('SELECT 1');
    let endFired = false, closeFired = false;
    c.on('end', () => { endFired = true; });
    c.on('close', () => { closeFired = true; });
    await c.end();
    ok('A21-S4-16 end event fires on end()', endFired, { endFired, closeFired });
    ok('A21-S4-16 close event still fires', closeFired);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
