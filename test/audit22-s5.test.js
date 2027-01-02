/*
 * audit22 S5 切片回归测试 —— 17 条已接受缺陷（A22-S5-01 .. A22-S5-17）。
 *
 * 运行：node test/audit22-s5.test.js
 * 全部经本机 createPgServer 起的 PG v3 线服务，裸 socket 帧验证；不依赖 NODE_PATH
 * 外部 pg 驱动。端口用 0 动态分配，测试末关闭服务与套接字。
 *
 * 覆盖：
 *   S5-01 聚合 SELECT Describe 回 RowDescription（不再恒 NoData）；
 *   S5-02 聚合结果列 OID：COUNT/SUM(int)→int8 20，AVG(numeric)→numeric 1700；
 *   S5-03 SHOW ALL 回 GUC 结果集（name/setting/description）；
 *   S5-04 SET LOCAL 作用域限当前事务，COMMIT/ROLLBACK 后恢复原值；
 *   S5-05 多语句包内第二条起的 LISTEN/NOTIFY/SET/SHOW 逐条路由；
 *   S5-06 DEALLOCATE ALL 同时释放 wire 预备语句与门户；
 *   S5-07 COPY 不存在的表先回 42P01，不进入 Copy 状态；
 *   S5-08 COPY FROM STDIN 整批原子，坏行整批回滚；
 *   S5-09 整型非法文本→22P02，越界数值→22003；
 *   S5-10 COPY TO STDOUT 不可打印字节按八进制 \nnn 转义；
 *   S5-11 COPY t (a, b) FROM STDIN 显式列清单可识别并按列映射；
 *   S5-12 扩展协议 Parse 阶段放行 SHOW/SET/LISTEN；
 *   S5-13 二元算术/比较表达式列 OID：int4 23 / numeric 1700 / bool 16，比较结果 t/f；
 *   S5-14 COPY IN 八进制 \nnn 转义解码；
 *   S5-15 标量内置函数 abs/round/length 结果列 OID；
 *   S5-16 LISTEN/NOTIFY 未加引号通道名折叠小写；
 *   S5-17 扩展协议门户执行 SET/SHOW 路由到协议层，不抛 XX000。
 */
const net = require('net');
const assert = require('assert');
const path = require('path');
const { createPgServer } = require(path.join(__dirname, '..', 'lib', 'pg_server.js'));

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

function frame(type, payload) {
  const h = Buffer.alloc(5);
  h[0] = type;
  h.writeInt32BE(4 + payload.length, 1);
  return Buffer.concat([h, payload]);
}
function cstr(s) { return Buffer.from(String(s) + '\0', 'utf8'); }

function parseRowDescription(p) {
  let off = 2; const cols = []; const n = p.readInt16BE(0);
  for (let i = 0; i < n; i++) {
    const e = p.indexOf(0, off); const name = p.toString('utf8', off, e); off = e + 1;
    off += 4; off += 2;
    const oid = p.readInt32BE(off); off += 4;
    off += 2; off += 4; off += 2;
    cols.push({ name, oid });
  }
  return cols;
}
function parseDataRow(p) {
  let off = 2; const vals = []; const n = p.readInt16BE(0);
  for (let i = 0; i < n; i++) {
    const l = p.readInt32BE(off); off += 4;
    vals.push(l === -1 ? null : p.toString('utf8', off, off + l)); off += Math.max(l, 0);
  }
  return vals;
}
function parseError(f) {
  const m = /C(.*?)\x00M(.*?)\x00/.exec(f.payload.toString('utf8'));
  return m ? { code: m[1], msg: m[2] } : { code: '?', msg: f.payload.toString('utf8') };
}

class RawClient {
  constructor(port) {
    this.port = port;
    this.buf = Buffer.alloc(0);
    this.frames = [];
    this.async = [];
    this.resolvers = [];
    this.sock = null;
  }
  connect() {
    return new Promise((resolve, reject) => {
      this.sock = net.connect(this.port, '127.0.0.1', () => {
        this.sock.write(this._startup());
        setTimeout(resolve, 180);
      });
      this.sock.on('data', (chunk) => {
        this.buf = Buffer.concat([this.buf, chunk]);
        for (;;) {
          if (this.buf.length < 5) break;
          const type = this.buf[0]; const len = this.buf.readInt32BE(1);
          if (len < 4 || this.buf.length < 1 + len) break;
          const payload = this.buf.slice(5, 1 + len); this.buf = this.buf.slice(1 + len);
          const f = { type: String.fromCharCode(type), payload };
          this.frames.push(f);
          if (f.type === 'A') this.async.push(f);
          if (type === 0x5a || type === 0x49) {
            const pending = this.resolvers.shift();
            if (pending) pending();
          }
        }
      });
      this.sock.on('error', reject);
    });
  }
  _startup() {
    const params = Buffer.concat([cstr('user'), cstr('u'), cstr('database'), cstr('app'), Buffer.from([0])]);
    const body = Buffer.alloc(8); body.writeInt32BE(196608, 4);
    const all = Buffer.concat([body, params]); all.writeInt32BE(all.length, 0);
    return all;
  }
  send(...msgs) {
    return new Promise((resolve) => {
      this.resolvers.push(resolve);
      this.sock.write(Buffer.concat(msgs));
      setTimeout(() => {
        const i = this.resolvers.indexOf(resolve);
        if (i >= 0) this.resolvers.splice(i, 1);
        resolve();
      }, 400);
    });
  }
  query(sql) { return this.send(frame(0x51, Buffer.from(sql + '\0', 'utf8'))); }
  parseMsg(name, sql) {
    const parts = [cstr(name), cstr(sql)];
    const n = Buffer.alloc(2); n.writeInt16BE(0, 0); parts.push(n);
    return frame(0x50, Buffer.concat(parts));
  }
  bindMsg(portal, stmt) {
    const parts = [cstr(portal), cstr(stmt)];
    const nf = Buffer.alloc(2); nf.writeInt16BE(0, 0); parts.push(nf);
    const n = Buffer.alloc(2); n.writeInt16BE(0, 0); parts.push(n);
    const rc = Buffer.alloc(2); rc.writeInt16BE(1, 0);
    const code = Buffer.alloc(2); code.writeInt16BE(0, 0);
    parts.push(rc, code);
    return frame(0x42, Buffer.concat(parts));
  }
  describeMsg(kind, name) { return frame(0x44, Buffer.concat([Buffer.from([kind]), cstr(name)])); }
  execMsg(portal) {
    const mr = Buffer.alloc(4); mr.writeInt32BE(0, 0);
    return frame(0x45, Buffer.concat([cstr(portal), mr]));
  }
  sync() { return frame(0x53, Buffer.alloc(4)); }
  drain() {
    return new Promise((resolve) => {
      setTimeout(() => resolve(this.frames.splice(0, this.frames.length)), 120);
    });
  }
  close() { try { this.sock.end(); } catch (e) { /* noop */ } }
}

function startServer() {
  return new Promise((resolve) => {
    const srv = createPgServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
    srv.listen(() => resolve(srv));
  });
}
async function client(srv) {
  const c = new RawClient(srv.address.port);
  await c.connect();
  return c;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // ---- S5-01：聚合 SELECT Describe 回 RowDescription ----
  await t('A22-S5-01 聚合 SELECT Describe 回 RowDescription（不恒 NoData）', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.query('CREATE TABLE t01 (id INT, v NUMERIC)'); await c.drain();
      await c.query('INSERT INTO t01 VALUES (1, 1.5)'); await c.drain();
      const stmts = ['SELECT COUNT(*) FROM t01', 'SELECT SUM(id) FROM t01', 'SELECT AVG(v) FROM t01',
        'SELECT MIN(id) FROM t01', 'SELECT MAX(id) FROM t01'];
      let i = 0;
      for (const sql of stmts) {
        const name = 'p' + (i++);
        const fb = await c.send(c.parseMsg(name, sql), c.describeMsg(0x53, name), c.sync());
        const frames = c.frames.splice(0, c.frames.length).concat(fb || []);
        assert.ok(frames.some((f) => f.type === 'T'), `${sql} 应有 RowDescription`);
        assert.ok(!frames.some((f) => f.type === 'n'), `${sql} 不应回 NoData`);
      }
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-02：聚合结果列 OID ----
  await t('A22-S5-02 COUNT/SUM(int)→int8 20，AVG(numeric)→numeric 1700', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.query('CREATE TABLE t02 (id INT, v NUMERIC)'); await c.drain();
      await c.query('INSERT INTO t02 VALUES (1, 1.5)'); await c.drain();
      const cases = [
        ['SELECT COUNT(*) AS n FROM t02', 'n', 20],
        ['SELECT SUM(id) AS s FROM t02', 's', 20],
        ['SELECT AVG(v) AS a FROM t02', 'a', 1700],
      ];
      for (const [sql, col, expect] of cases) {
        await c.query(sql);
        const frames = await c.drain();
        const tf = frames.find((f) => f.type === 'T');
        assert.ok(tf, `${sql} 应有 RowDescription`);
        const cols = parseRowDescription(tf.payload);
        const f = cols.find((x) => x.name === col) || cols[0];
        assert.strictEqual(f.oid, expect, `${sql} OID=${f.oid} 期望 ${expect}`);
      }
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-03：SHOW ALL 结果集 ----
  await t('A22-S5-03 SHOW ALL 回 GUC 结果集（name/setting/description，≥1 行）', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.query('SHOW ALL');
      const frames = await c.drain();
      const ef = frames.find((f) => f.type === 'E');
      assert.ok(!ef, `不应报错: ${ef ? parseError(ef).msg : ''}`);
      const tf = frames.find((f) => f.type === 'T');
      assert.ok(tf, '应有 RowDescription');
      const cols = parseRowDescription(tf.payload).map((x) => x.name);
      assert.deepStrictEqual(cols, ['name', 'setting', 'description']);
      const rows = frames.filter((f) => f.type === 'D');
      assert.ok(rows.length >= 1, 'SHOW ALL 至少一行');
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-04：SET LOCAL 事务作用域 ----
  await t('A22-S5-04 SET LOCAL 事务内生效，COMMIT/ROLLBACK 后恢复原值', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.query("SET timezone = 'UTC'"); await c.drain();
      // COMMIT 路径
      await c.query('BEGIN'); await c.drain();
      await c.query("SET LOCAL timezone = 'America/New_York'"); await c.drain();
      await c.query('SHOW timezone');
      let frames = await c.drain();
      let row = parseDataRow(frames.find((f) => f.type === 'D').payload);
      assert.strictEqual(row[0], 'America/New_York');
      await c.query('COMMIT'); await c.drain();
      await c.query('SHOW timezone');
      frames = await c.drain();
      row = parseDataRow(frames.find((f) => f.type === 'D').payload);
      assert.strictEqual(row[0], 'UTC', 'COMMIT 后应恢复 UTC');
      // ROLLBACK 路径
      await c.query('BEGIN'); await c.drain();
      await c.query("SET LOCAL timezone = 'Asia/Tokyo'"); await c.drain();
      await c.query('ROLLBACK'); await c.drain();
      await c.query('SHOW timezone');
      frames = await c.drain();
      row = parseDataRow(frames.find((f) => f.type === 'D').payload);
      assert.strictEqual(row[0], 'UTC', 'ROLLBACK 后应恢复 UTC');
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-05：多语句包内专用命令路由 ----
  await t('A22-S5-05 多语句包内 LISTEN/NOTIFY/SET/SHOW 逐条路由', async () => {
    const srv = await startServer();
    try {
      const listen = await client(srv);
      const talk = await client(srv);
      await listen.query('LISTEN ch5'); await sleep(120);
      await listen.frames.splice(0, listen.frames.length);

      await talk.query('SELECT 1; NOTIFY ch5, multi');
      let frames = await talk.drain();
      assert.ok(!frames.find((f) => f.type === 'E'), 'NOTIFY 语句不应报错');
      await sleep(120);
      assert.strictEqual(listen.async.length, 1, '监听者应收到 1 条 A 帧');

      await talk.query('SELECT 1; LISTEN ch5b');
      frames = await talk.drain();
      assert.ok(!frames.find((f) => f.type === 'E'), '包内 LISTEN 不应报错');

      await talk.query("SELECT 1; SET timezone='UTC'");
      frames = await talk.drain();
      assert.ok(!frames.find((f) => f.type === 'E'), '包内 SET 不应报错');

      await talk.query('SELECT 1; SHOW timezone');
      frames = await talk.drain();
      assert.ok(!frames.find((f) => f.type === 'E'), '包内 SHOW 不应报错');
      assert.ok(frames.some((f) => f.type === 'D'), '包内 SHOW 应有结果行');
      listen.close(); talk.close();
    } finally { srv.close(); }
  });

  // ---- S5-06：DEALLOCATE ALL 释放 wire 预备语句 ----
  await t('A22-S5-06 DEALLOCATE ALL 清理 wire 语句与门户（再 Bind/Execute 报 26000）', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.send(c.parseMsg('wirep', 'SELECT 7 AS seven'), c.sync()); await c.drain();
      await c.query('PREPARE sqlp AS SELECT 42 AS answer'); await c.drain();
      await c.query('DEALLOCATE ALL');
      let frames = await c.drain();
      assert.ok(!frames.find((f) => f.type === 'E'), 'DEALLOCATE ALL 不应报错');
      // SQL 级已释放
      await c.query('EXECUTE sqlp');
      frames = await c.drain();
      const eSql = frames.find((f) => f.type === 'E');
      assert.ok(eSql && parseError(eSql).code === '26000', 'SQL 预备语句应已释放');
      // wire 侧已释放
      await c.send(c.bindMsg('wp', 'wirep'), c.execMsg('wp'), c.sync());
      frames = c.frames.splice(0, c.frames.length);
      const eWire = frames.find((f) => f.type === 'E');
      assert.ok(eWire && parseError(eWire).code === '26000', 'wire 预备语句应已释放');
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-07：COPY 缺表先报 42P01 ----
  await t('A22-S5-07 COPY 不存在的表回 42P01，不发 CopyInResponse', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.query('COPY ghost_table_07 FROM STDIN');
      const frames = await c.drain();
      const g = frames.find((f) => f.type === 'G');
      assert.ok(!g, '不应进入 Copy 状态');
      const e = frames.find((f) => f.type === 'E');
      assert.ok(e, '应有 ErrorResponse');
      assert.strictEqual(parseError(e).code, '42P01');
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-08：COPY 整批原子 ----
  await t('A22-S5-08 COPY FROM STDIN 整批原子，坏行整批回滚无残留', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.query('CREATE TABLE ci08 (a TEXT, b INT)'); await c.drain();
      await c.query('COPY ci08 FROM STDIN');
      let frames = await c.drain();
      assert.ok(frames.some((f) => f.type === 'G'), '应进入 Copy 状态');
      c.sock.write(frame(0x64, Buffer.from('one\t1\n', 'utf8')));
      await sleep(60);
      c.sock.write(frame(0x64, Buffer.from('two\tnotanint\n', 'utf8')));
      await sleep(60);
      c.sock.write(frame(0x63, Buffer.alloc(0)));
      await sleep(200);
      await c.query('SELECT * FROM ci08 ORDER BY a');
      frames = await c.drain();
      const rows = frames.filter((f) => f.type === 'D').map((f) => parseDataRow(f.payload));
      assert.strictEqual(rows.length, 0, '失败批次应整批回滚，无残留行');
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-09：整型非法文本/越界归码 ----
  await t('A22-S5-09 非法文本→22P02，越界数值→22003', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.query('CREATE TABLE iv09 (id INT)'); await c.drain();
      await c.query("INSERT INTO iv09 VALUES ('notanint')");
      let frames = await c.drain();
      let e = frames.find((f) => f.type === 'E');
      assert.ok(e && parseError(e).code === '22P02', `期望 22P02，实际 ${e && parseError(e).code}`);
      await c.query('INSERT INTO iv09 VALUES (99999999999999999999)');
      frames = await c.drain();
      e = frames.find((f) => f.type === 'E');
      assert.ok(e && parseError(e).code === '22003', `期望 22003，实际 ${e && parseError(e).code}`);
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-10：COPY OUT 不可打印字节八进制转义 ----
  await t('A22-S5-10 COPY TO STDOUT 0x01 转义为 \\001，不裸下发', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.query('CREATE TABLE nc10 (a TEXT)'); await c.drain();
      const lit = Buffer.concat([Buffer.from("INSERT INTO nc10 VALUES ('a", 'utf8'), Buffer.from([0x01]), Buffer.from("b')", 'utf8')]);
      c.sock.write(frame(0x51, Buffer.concat([lit, Buffer.from([0])])));
      await sleep(150);
      await c.query('COPY nc10 TO STDOUT');
      const frames = await c.drain();
      const raw = Buffer.concat(frames.filter((f) => f.type === 'd').map((f) => f.payload));
      assert.ok(!raw.includes(0x01), '不应含裸 0x01 字节');
      assert.ok(raw.includes(Buffer.from('\\001', 'utf8')), '应含八进制转义 \\001');
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-11：COPY 显式列清单 ----
  await t('A22-S5-11 COPY t (a, b) FROM STDIN 识别列清单并按列映射', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.query('CREATE TABLE cl11 (a TEXT, b INT)'); await c.drain();
      await c.query('COPY cl11 (a, b) FROM STDIN');
      let frames = await c.drain();
      assert.ok(frames.some((f) => f.type === 'G'), '应进入 Copy 状态');
      c.sock.write(frame(0x64, Buffer.from('hello\t42\n', 'utf8')));
      await sleep(60);
      c.sock.write(frame(0x63, Buffer.alloc(0)));
      await sleep(200);
      await c.query('SELECT a, b FROM cl11');
      frames = await c.drain();
      const rows = frames.filter((f) => f.type === 'D').map((f) => parseDataRow(f.payload));
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0][0], 'hello');
      assert.strictEqual(rows[0][1], '42');
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-12：Parse 放行 SHOW/SET/LISTEN ----
  await t('A22-S5-12 扩展协议 Parse 接受 SHOW/SET/LISTEN，回 ParseComplete', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      const stmts = ['SHOW timezone', "SET timezone = 'UTC'", 'LISTEN ch12'];
      let i = 0;
      for (const sql of stmts) {
        await c.send(c.parseMsg('p' + i++, sql), c.sync());
        const frames = await c.drain();
        assert.ok(!frames.find((f) => f.type === 'E'), `${sql} Parse 不应报错`);
        assert.ok(frames.some((f) => f.type === '1'), `${sql} 应回 ParseComplete`);
      }
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-13：二元表达式 OID 与布尔编码 ----
  await t('A22-S5-13 算术/比较表达式 OID 23/1700/16，比较结果 t/f', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.query('CREATE TABLE bo13 (id INT, v NUMERIC)'); await c.drain();
      await c.query('INSERT INTO bo13 VALUES (3, 2.5)'); await c.drain();
      await c.query('SELECT id+1 AS sum1, v*2 AS mul2, id>0 AS gt FROM bo13');
      const frames = await c.drain();
      const tf = frames.find((f) => f.type === 'T');
      const cols = parseRowDescription(tf.payload);
      assert.deepStrictEqual(cols.map((x) => x.oid), [23, 1700, 16]);
      const row = parseDataRow(frames.find((f) => f.type === 'D').payload);
      assert.strictEqual(row[2], 't', '比较结果应为 t/f 文本');
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-14：COPY IN 八进制解码 ----
  await t('A22-S5-14 COPY IN \\101 解码为 A，按列入库', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      await c.query('CREATE TABLE oct14 (a TEXT, b INT)'); await c.drain();
      await c.query('COPY oct14 FROM STDIN');
      await c.drain();
      c.sock.write(frame(0x64, Buffer.from('\\101\t7\n', 'utf8')));
      await sleep(60);
      c.sock.write(frame(0x63, Buffer.alloc(0)));
      await sleep(200);
      await c.query('SELECT a, b FROM oct14');
      const frames = await c.drain();
      const rows = frames.filter((f) => f.type === 'D').map((f) => parseDataRow(f.payload));
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0][0], 'A');
      assert.strictEqual(rows[0][1], '7');
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-15：内置函数结果列 OID ----
  await t('A22-S5-15 abs→23，round(numeric)→1700，length→23', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      const cases = [
        ['SELECT abs(-3) AS x', 23],
        ['SELECT round(1.5) AS x', 1700],
        ["SELECT length('abc') AS x", 23],
      ];
      for (const [sql, expect] of cases) {
        await c.query(sql);
        const frames = await c.drain();
        const tf = frames.find((f) => f.type === 'T');
        assert.ok(tf, `${sql} 应有 RowDescription`);
        const cols = parseRowDescription(tf.payload);
        assert.strictEqual(cols[0].oid, expect, `${sql} OID=${cols[0].oid} 期望 ${expect}`);
      }
      c.close();
    } finally { srv.close(); }
  });

  // ---- S5-16：通道名折叠小写 ----
  await t('A22-S5-16 未加引号通道名折叠小写，跨大小写通知投递', async () => {
    const srv = await startServer();
    try {
      const c1 = await client(srv);
      const c2 = await client(srv);
      await c1.query('LISTEN MyChan'); await sleep(120);
      c1.frames.splice(0, c1.frames.length);
      await c2.query('NOTIFY mychan'); await sleep(120);
      await c2.query('NOTIFY MYCHAN'); await sleep(120);
      assert.strictEqual(c1.async.length, 2, '两种大小写变体都应投递到订阅者');
      c1.close(); c2.close();
    } finally { srv.close(); }
  });

  // ---- S5-17：扩展协议门户 SET/SHOW 路由 ----
  await t('A22-S5-17 扩展协议门户执行 SET/SHOW 不抛 XX000', async () => {
    const srv = await startServer();
    try {
      const c = await client(srv);
      const cases = ["SET timezone = 'UTC'", 'SHOW timezone'];
      let i = 0;
      for (const sql of cases) {
        await c.send(
          c.parseMsg('p' + i, sql),
          c.bindMsg('po' + i, 'p' + i),
          c.execMsg('po' + i),
          c.sync());
        const frames = await c.drain();
        const e = frames.find((f) => f.type === 'E');
        assert.ok(!e, `${sql} 不应报错: ${e ? parseError(e).msg : ''}`);
        if (sql.startsWith('SHOW')) assert.ok(frames.some((f) => f.type === 'D'), 'SHOW 应有结果行');
        else assert.ok(frames.some((f) => f.type === 'C'), 'SET 应有 CommandComplete');
        i++;
      }
      c.close();
    } finally { srv.close(); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
