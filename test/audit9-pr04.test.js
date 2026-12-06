/*
 * audit9 pr04 回归测试：PG wire（未知消息/FunctionCall 无 RFQ、COPY CRLF 残留 \r）
 * + Mongo $type 数值码、binData 判别、重复 create 报 48。
 *
 * 基线 49cc619 复现：
 *   - 未知消息类型 / FunctionCall 报错后只有 ErrorResponse，无 ReadyForQuery，客户端挂起；
 *   - COPY FROM STDIN 的 CRLF 数据末列残留字面回车；
 *   - $type 数值类型码、Buffer(binData) 条件永不命中；
 *   - 重复 create 集合同样回 ok:1，未报 48 NamespaceExists。
 */
const assert = require('assert');
const net = require('net');
const { createPgServer } = require('../lib/pg_server.js');
const { createMongoServer } = require('../lib/mongo_server.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

// ---------- 极简 PG v3 客户端（真实 socket 收发包） ----------
function pgStartup() {
  const parts = [Buffer.from('user\0postgres\0'), Buffer.from('database\0app\0'), Buffer.from('\0')];
  const body = Buffer.concat([Buffer.alloc(8), ...parts]);
  body.writeInt32BE(196608, 4); body.writeInt32BE(body.length, 0); return body;
}
function pgMsg(type, payload) {
  const head = Buffer.alloc(5);
  head[0] = type; head.writeInt32BE(4 + payload.length, 1);
  return Buffer.concat([head, payload]);
}
function pgReader(sock) {
  let buf = Buffer.alloc(0); const waiters = [];
  sock.on('data', (c) => { buf = Buffer.concat([buf, c]); pump(); });
  function pump() {
    while (waiters.length && buf.length >= 5) {
      const len = buf.readInt32BE(1);
      if (buf.length < 1 + len) break;
      waiters.shift()({ type: buf[0], payload: buf.slice(5, 1 + len) });
      buf = buf.slice(1 + len);
    }
  }
  return {
    read(ms = 300) {
      return new Promise((res) => {
        let done = false;
        const w = (p) => { if (!done) { done = true; clearTimeout(tm); res(p); } };
        const tm = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); w(null); }, ms);
        waiters.push(w); pump();
      });
    },
  };
}
async function pgConnect(port) {
  const sock = net.connect(port, '127.0.0.1');
  await new Promise((r) => sock.on('connect', r));
  const rd = pgReader(sock);
  sock.write(pgStartup());
  for (;;) { const p = await rd.read(1500); if (!p || p.type === 0x5a) break; }
  return { sock, rd };
}
async function pgDrain(rd, ms = 300) {
  const out = [];
  for (;;) { const p = await rd.read(ms); if (!p) break; out.push(p); }
  return out;
}
function parseDataRow(pl) {
  const n = pl.readInt16BE(0);
  let off = 2; const cells = [];
  for (let i = 0; i < n; i++) {
    const len = pl.readInt32BE(off); off += 4;
    if (len === -1) { cells.push(null); continue; }
    cells.push(pl.toString('utf8', off, off + len)); off += len;
  }
  return cells;
}

(async () => {
  // ---------- A9-C#1：未知消息类型报错后补发 ReadyForQuery ----------
  await t('audit9 A9-C#1 未知消息类型 ErrorResponse 后补发 ReadyForQuery', async () => {
    const srv = createPgServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
    await new Promise((r) => srv.listen(r));
    try {
      const c = await pgConnect(srv.address.port);
      c.sock.write(pgMsg(0x71, Buffer.from('x'))); // 未知消息类型
      const frames = await pgDrain(c.rd, 250);
      assert.ok(frames.some((p) => p.type === 0x45), '应回 ErrorResponse(0x45)');
      assert.ok(frames.some((p) => p.type === 0x5a), 'ErrorResponse 后应补发 ReadyForQuery(0x5a)');
      c.sock.destroy();
    } finally { srv.close(); }
  });

  // ---------- A9-C#1：FunctionCall 报错后补发 ReadyForQuery ----------
  await t('audit9 A9-C#1 FunctionCall ErrorResponse 后补发 ReadyForQuery', async () => {
    const srv = createPgServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
    await new Promise((r) => srv.listen(r));
    try {
      const c = await pgConnect(srv.address.port);
      c.sock.write(pgMsg(0x46, Buffer.alloc(8))); // FunctionCall
      const frames = await pgDrain(c.rd, 250);
      assert.ok(frames.some((p) => p.type === 0x45), '应回 ErrorResponse(0x45)');
      assert.ok(frames.some((p) => p.type === 0x5a), 'ErrorResponse 后应补发 ReadyForQuery(0x5a)');
      c.sock.destroy();
    } finally { srv.close(); }
  });

  // ---------- A9-C#2：COPY FROM STDIN CRLF 行尾 \r 不进末列 ----------
  await t('audit9 A9-C#2 COPY FROM STDIN CRLF 末列不残留回车', async () => {
    const srv = createPgServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
    await new Promise((r) => srv.listen(r));
    try {
      const c = await pgConnect(srv.address.port);
      const q = async (sql) => { c.sock.write(pgMsg(0x51, Buffer.from(sql + '\0'))); await pgDrain(c.rd, 200); };
      await q('CREATE TABLE t (id INT, v TEXT)');
      c.sock.write(pgMsg(0x51, Buffer.from('COPY t FROM STDIN\0')));
      await pgDrain(c.rd, 200);
      c.sock.write(pgMsg(0x64, Buffer.from('1\tfoo\r\n')));
      c.sock.write(pgMsg(0x64, Buffer.from('2\tbar\r\n')));
      c.sock.write(pgMsg(0x63, Buffer.alloc(0))); // CopyDone
      await pgDrain(c.rd, 250);
      c.sock.write(pgMsg(0x51, Buffer.from('SELECT id, v FROM t\0')));
      const frames = await pgDrain(c.rd, 250);
      const rows = frames.filter((p) => p.type === 0x44).map((p) => parseDataRow(p.payload));
      assert.deepStrictEqual(rows, [['1', 'foo'], ['2', 'bar']]);
      for (const r of rows) for (const cell of r) assert.ok(cell === null || !cell.endsWith('\r'), `末列不应残留回车: ${JSON.stringify(cell)}`);
      c.sock.destroy();
    } finally { srv.close(); }
  });

  // ---------- A9-C#3：$type 识别 BSON 数值类型码 ----------
  await t('audit9 A9-C#3 $type 识别 BSON 数值类型码 4/2/16/8/3', async () => {
    const srv = createMongoServer({ port: 0, dataDir: ':memory:' });
    try {
      const eng = await srv._getEngine('test');
      await eng.createTable('c', {});
      await srv._dispatch('insert', { insert: 'c', $db: 'test', documents: [
        { _id: 1, arr: [1, 2], s: 'x', n: 5, flag: true, o: { k: 1 } },
      ] });
      const ids = async (filter) => {
        const r = await srv._dispatch('find', { find: 'c', $db: 'test', filter });
        return r.cursor.firstBatch.map((d) => d._id);
      };
      assert.deepStrictEqual(await ids({ arr: { $type: 4 } }), [1]);   // array
      assert.deepStrictEqual(await ids({ s: { $type: 2 } }), [1]);    // string
      assert.deepStrictEqual(await ids({ n: { $type: 16 } }), [1]);    // int
      assert.deepStrictEqual(await ids({ flag: { $type: 8 } }), [1]);   // bool
      assert.deepStrictEqual(await ids({ o: { $type: 3 } }), [1]);     // object
    } finally { srv.close(); }
  });

  // ---------- A9-C#4：Buffer(binData) 被 $type 判别 ----------
  await t('audit9 A9-C#4 Buffer 判别为 binData（别名与类型码 5）', async () => {
    const srv = createMongoServer({ port: 0, dataDir: ':memory:' });
    try {
      const eng = await srv._getEngine('test');
      await eng.createTable('b', {});
      await srv._dispatch('insert', { insert: 'b', $db: 'test', documents: [
        { _id: 1, buf: Buffer.from([1, 2, 3]) },
      ] });
      const ids = async (filter) => {
        const r = await srv._dispatch('find', { find: 'b', $db: 'test', filter });
        return r.cursor.firstBatch.map((d) => d._id);
      };
      assert.deepStrictEqual(await ids({ buf: { $type: 'binData' } }), [1]);
      assert.deepStrictEqual(await ids({ buf: { $type: 5 } }), [1]);
    } finally { srv.close(); }
  });

  // ---------- A9-C#5：重复 create 集合回 48 NamespaceExists ----------
  await t('audit9 A9-C#5 重复 create 集合报 48 NamespaceExists', async () => {
    const srv = createMongoServer({ port: 0, dataDir: ':memory:' });
    try {
      const c1 = await srv._dispatch('create', { create: 'dup', $db: 'test' });
      const c2 = await srv._dispatch('create', { create: 'dup', $db: 'test' });
      assert.strictEqual(c1.ok, 1);
      assert.strictEqual(c2.ok, 0);
      assert.strictEqual(c2.code, 48);
      assert.ok(/already exists/i.test(c2.errmsg || ''));
    } finally { srv.close(); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
