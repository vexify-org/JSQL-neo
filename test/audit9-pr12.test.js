/*
 * audit9 pr12 回归测试：字符串/JSON 标量 + MySQL/Redis wire
 *   node test/audit9-pr12.test.js
 * 承载缺陷：A9-A#8 JSON_KEYS path；A9-B#1 内存库 SHOW DATABASES；
 *           A9-B#3 重复列名 1060/42S21；A9-B#5 Redis STRLEN/APPEND 二进制长度；
 *           A9-B#6 COM_STMT_RESET 未知句柄回 1243。
 * SQL 走公共 API；MySQL/Redis 均经真实 socket 收发包断言错误码/外部可观测结果。
 */
const assert = require('assert');
const net = require('net');
const jsql = require('../index.js');
const h = require('./issue-mysql-harness.js');
const { createRedisServer } = require('../lib/redis_server.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

async function querySql(sql) {
  const db = new jsql.JSQL({ mode: 'memory' });
  await db.start();
  try { return await db.query(sql); }
  finally { await db.stop(); }
}

// ---------- 极简 RESP2 裸客户端（真实 socket） ----------
function respFrame(args) {
  const head = Buffer.from('*' + args.length + '\r\n');
  const parts = [head];
  for (const a of args) {
    const b = Buffer.from(String(a), 'utf8');
    parts.push(Buffer.from('$' + b.length + '\r\n'), b, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}
function respParse(buf) {
  if (!buf.length) return null;
  const crlf = buf.indexOf('\r\n');
  const t = buf[0];
  if (t === 0x2b || t === 0x2d || t === 0x3a) {
    if (crlf < 0) return null;
    return { consumed: crlf + 2, value: { type: String.fromCharCode(t), v: buf.slice(1, crlf).toString('utf8') } };
  }
  if (t === 0x24) {
    if (crlf < 0) return null;
    const len = parseInt(buf.slice(1, crlf).toString(), 10);
    if (len === -1) return { consumed: crlf + 2, value: { type: '$', v: null } };
    const start = crlf + 2;
    if (buf.length < start + len + 2) return null;
    return { consumed: start + len + 2, value: { type: '$', v: buf.slice(start, start + len).toString('utf8') } };
  }
  if (t === 0x2a) {
    if (crlf < 0) return null;
    const n = parseInt(buf.slice(1, crlf).toString(), 10);
    if (n <= 0) return { consumed: crlf + 2, value: { type: '*', v: [] } };
    let off = crlf + 2; const arr = [];
    for (let i = 0; i < n; i++) {
      const sub = respParse(buf.slice(off));
      if (!sub) return null;
      arr.push(sub.value); off += sub.consumed;
    }
    return { consumed: off, value: { type: '*', v: arr } };
  }
  return null;
}
function respReader(sock) {
  let buf = Buffer.alloc(0);
  const waiters = [];
  const pump = () => {
    while (waiters.length) {
      const r = respParse(buf);
      if (!r) break;
      buf = buf.slice(r.consumed);
      waiters.shift().resolve(r.value);
    }
  };
  sock.on('data', c => { buf = Buffer.concat([buf, c]); pump(); });
  sock.on('close', () => { while (waiters.length) waiters.shift().resolve(null); });
  return () => new Promise(res => {
    const timer = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); res(null); }, 1500);
    const w = { resolve: v => { clearTimeout(timer); res(v); } };
    waiters.push(w); pump();
  });
}
async function redisConnect(port) {
  const sock = net.connect(port, '127.0.0.1');
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  return { sock, read: respReader(sock) };
}
async function redisCmd(read, sock, ...args) {
  sock.write(respFrame(args));
  return await read();
}

(async () => {
  // A9-A#8：JSON_KEYS 可选 path 先定位到目标对象；标量路径返回 NULL
  await t('audit9 A9-A#8 JSON_KEYS(path) 取嵌套对象键，标量路径返回 NULL', async () => {
    const r = await querySql("SELECT JSON_KEYS('{\"a\":{\"x\":1}}','$.a') AS a, JSON_KEYS('{\"a\":1}','$.a') AS b");
    const row = r.rows[0];
    assert.deepStrictEqual(row[0], ['x'], '$.a 是对象 {"x":1}，应返回 ["x"]');
    assert.strictEqual(row[1], null, '$.a 是标量 1，应返回 NULL');
  });

  await t('audit9 A9-A#8 JSON_KEYS 不带 path 仍返回顶层键', async () => {
    const r = await querySql("SELECT JSON_KEYS('{\"b\":2}') AS v");
    assert.deepStrictEqual(r.rows[0][0], ['b']);
  });

  // A9-B#1：内存模式 SHOW DATABASES 必须列出已 CREATE DATABASE 的库 + 默认库（与 _defaultDbName 一致，
  // audit23 S4-06 修正：此前硬编码的 jsql 既不可 USE 也不在 _databases 中，改为真实默认库名 default）
  await t('audit9 A9-B#1 内存模式 SHOW DATABASES 列出 alpha/beta/default', async () => {
    const srv = await h.startServer({ dataDir: ':memory:', noAuth: true });
    const c = await h.rawConnect(srv.address.port);
    try {
      await h.query(c.read, c.sock, 'CREATE DATABASE alpha');
      await h.query(c.read, c.sock, 'CREATE DATABASE beta');
      const res = await h.query(c.read, c.sock, 'SHOW DATABASES');
      const names = [];
      for (const p of res) {
        const pl = p.payload || p.raw;
        if (!pl || pl[0] === 0x00 || pl[0] === 0xff || (pl[0] === 0xfe && pl.length < 9)) continue;
        const fields = h.textRowFields(pl);
        if (fields.length === 1) names.push(fields[0]);
      }
      assert.ok(names.includes('alpha'), '应列出 alpha，实际 ' + JSON.stringify(names));
      assert.ok(names.includes('beta'), '应列出 beta，实际 ' + JSON.stringify(names));
      assert.ok(names.includes('default'), '应保留默认库 default，实际 ' + JSON.stringify(names));
      assert.ok(!names.includes('jsql'), '不应再列出不可 USE 的幻影库 jsql，实际 ' + JSON.stringify(names));
    } finally {
      c.sock.end();
      await new Promise(r => srv.close(r));
    }
  });

  // A9-B#3：重复列名必须回 ER_DUP_FIELDNAME = 1060 / SQLSTATE 42S21（兜底前为 1105/HY000）
  await t('audit9 A9-B#3 重复列名回 ERR 1060 / 42S21', async () => {
    const srv = await h.startServer({ dataDir: ':memory:', noAuth: true });
    const c = await h.rawConnect(srv.address.port);
    try {
      const res = await h.query(c.read, c.sock, 'CREATE TABLE y(a INT, b INT, a INT)');
      const err = res.find(p => (p.payload || p.raw)[0] === 0xff);
      assert.ok(err, '重复列名应回错误包');
      const pl = err.payload || err.raw;
      assert.strictEqual(pl.readUInt16LE(1), 1060, 'errno 应为 1060，实际 ' + pl.readUInt16LE(1));
      assert.strictEqual(pl.slice(4, 9).toString('utf8'), '42S21', 'SQLSTATE 应为 42S21');
    } finally {
      c.sock.end();
      await new Promise(r => srv.close(r));
    }
  });

  // A9-B#5：Redis STRLEN/APPEND 对二进制值按原始字节数（剥离 BIN_PREFIX + latin1 还原）
  await t('audit9 A9-B#5 STRLEN/APPEND 二进制值按原始字节数统计', async () => {
    const srv = createRedisServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:' });
    await new Promise(r => srv.listen(r));
    const c = await redisConnect(srv.server.address().port);
    try {
      const bin = Buffer.from([0xff, 0x80]);
      const head = Buffer.from('*3\r\n$3\r\nSET\r\n$3\r\nbin\r\n$' + bin.length + '\r\n');
      c.sock.write(Buffer.concat([head, bin, Buffer.from('\r\n')]));
      await c.read();

      const strlen = await redisCmd(c.read, c.sock, 'STRLEN', 'bin');
      assert.strictEqual(strlen.type, ':');
      assert.strictEqual(Number(strlen.v), 2, '二进制 2 字节，STRLEN 应为 2，实际 ' + JSON.stringify(strlen));

      const app = await redisCmd(c.read, c.sock, 'APPEND', 'bin', 'A');
      assert.strictEqual(app.type, ':');
      assert.strictEqual(Number(app.v), 3, '追加 1 字节后应为 3，实际 ' + JSON.stringify(app));
    } finally {
      c.sock.end();
      srv.stop();
    }
  });

  // A9-B#6：COM_STMT_RESET 对不存在/已关闭句柄必须回 1243，不能回 OK 掩盖无效句柄
  await t('audit9 A9-B#6 RESET 已关闭/不存在句柄回 ERR 1243', async () => {
    const srv = await h.startServer({ dataDir: ':memory:', noAuth: true });
    const c = await h.rawConnect(srv.address.port);
    try {
      await h.query(c.read, c.sock, 'CREATE TABLE t(a INT)');
      const st = await h.prepare(c.read, c.sock, 'SELECT a FROM t');

      // COM_STMT_CLOSE(0x19) 关闭句柄（协议无回包）
      await h.stmtCommand(c.read, c.sock, 0x19, st.stmtId);
      await new Promise(r => setTimeout(r, 80));

      const rstClosed = await h.stmtCommand(c.read, c.sock, 0x1a, st.stmtId);
      const plClosed = rstClosed.payload || rstClosed.raw;
      assert.strictEqual(plClosed[0], 0xff, '已关闭句柄 RESET 应回错误包');
      assert.strictEqual(plClosed.readUInt16LE(1), 1243, 'errno 应为 1243');

      const rstUnknown = await h.stmtCommand(c.read, c.sock, 0x1a, 9999);
      const plUnknown = rstUnknown.payload || rstUnknown.raw;
      assert.strictEqual(plUnknown[0], 0xff, '不存在句柄 RESET 应回错误包');
      assert.strictEqual(plUnknown.readUInt16LE(1), 1243, 'errno 应为 1243');
    } finally {
      c.sock.end();
      await new Promise(r => srv.close(r));
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
