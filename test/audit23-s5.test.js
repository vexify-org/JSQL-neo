/*
 * audit23 S5 切片回归测试 —— 15 条已接受条目（A23-S5-01 .. 12, 14, 15, 16）。
 *
 * 运行：node test/audit23-s5.test.js
 * 只用 Node 内置模块 + 仓库自身代码；协议场景走 createPgServer + 裸 socket v3 帧，
 * 不依赖外部 pg 驱动。引擎层可直接验证的条目（version()/pg_attribute/类型 OID/格式化）
 * 直接实例化内嵌 Database 校验。
 */
const net = require('net');
const assert = require('assert');
const path = require('path');

const {
  createPgServer,
  pgTypeOid,
  buildErrorResponse,
  buildRowDescription,
  pgFormatValue
} = require(path.join(__dirname, '..', 'lib', 'pg_server.js'));
const Database = require(path.join(__dirname, '..', 'lib', 'database.js'));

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

// ---------- 裸 v3 帧夹具 ----------
function frame(type, payload) {
  const h = Buffer.alloc(5);
  h[0] = type;
  h.writeInt32BE(4 + payload.length, 1);
  return Buffer.concat([h, payload]);
}
function cstr(s) { return Buffer.from(String(s) + '\0', 'utf8'); }

function startupBuffer(params) {
  const parts = [];
  for (const [k, v] of Object.entries(params)) { parts.push(cstr(k), cstr(v)); }
  const body = Buffer.alloc(8);
  body.writeInt32BE(196608, 4);
  const all = Buffer.concat([body, ...parts, Buffer.from([0])]);
  all.writeInt32BE(all.length, 0);
  return all;
}

function startServer() {
  return new Promise((resolve) => {
    const srv = createPgServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
    srv.listen(() => resolve(srv));
  });
}

class RawClient {
  constructor(srv) {
    this.port = srv.address.port;
    this.buf = Buffer.alloc(0);
    this.frames = [];
  }
  connect(params) {
    return new Promise((resolve, reject) => {
      this.sock = net.connect(this.port, '127.0.0.1', () => {
        this.sock.on('data', (c) => this._push(c));
        this.sock.on('error', reject);
        this.sock.write(startupBuffer(Object.assign({ user: 'u', database: 'app' }, params || {})));
        setTimeout(resolve, 180);
      });
    });
  }
  _push(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 5) break;
      const len = this.buf.readInt32BE(1);
      if (len < 4 || this.buf.length < 1 + len) break;
      this.frames.push({ type: String.fromCharCode(this.buf[0]), payload: this.buf.slice(5, 1 + len) });
      this.buf = this.buf.slice(1 + len);
    }
  }
  send(...msgs) {
    return new Promise((resolve) => {
      this.frames = [];
      this.sock.write(Buffer.concat(msgs));
      setTimeout(resolve, 180);
    });
  }
  query(sql) { return this.send(frame(0x51, Buffer.from(sql + '\0', 'utf8'))); }
  parseMsg(name, sql) {
    const parts = [cstr(name), cstr(sql)];
    const n = Buffer.alloc(2); n.writeInt16BE(0, 0);
    return frame(0x50, Buffer.concat([...parts, n]));
  }
  describeStmt(name) { return frame(0x44, Buffer.concat([Buffer.from([0x53]), cstr(name)])); }
  sync() { return frame(0x53, Buffer.alloc(4)); }
  errorFrame() { return this.frames.find((f) => f.type === 'E') || null; }
  statuses() { return this.frames.filter((f) => f.type === 'S').map((f) => {
    const e = f.payload.indexOf(0);
    const vStart = e + 1;
    const vEnd = f.payload.indexOf(0, vStart);
    return f.payload.toString('utf8', 0, e) + '=' + f.payload.toString('utf8', vStart, vEnd);
  }); }
  close() { try { this.sock && this.sock.end(); } catch (_) {} }
}

function parseRowDesc(p) {
  let off = 2;
  const n = p.readInt16BE(0);
  const cols = [];
  for (let i = 0; i < n; i++) {
    const e = p.indexOf(0, off);
    const name = p.toString('utf8', off, e); off = e + 1;
    const tableOid = p.readInt32BE(off); off += 4;
    const attnum = p.readInt16BE(off); off += 2;
    const typeOid = p.readInt32BE(off); off += 4;
    const len = p.readInt16BE(off); off += 2;
    const mod = p.readInt32BE(off); off += 4;
    const fmt = p.readInt16BE(off); off += 2;
    cols.push({ name, tableOid, attnum, typeOid, len, mod, fmt });
  }
  return cols;
}
function parseDataRow(p) {
  let off = 2;
  const n = p.readInt16BE(0);
  const vals = [];
  for (let i = 0; i < n; i++) {
    const l = p.readInt32BE(off); off += 4;
    vals.push(l === -1 ? null : p.toString('utf8', off, off + l)); off += Math.max(l, 0);
  }
  return vals;
}
function parseError(p) {
  const tags = []; let off = 0; const map = {};
  while (off < p.length) {
    const tag = String.fromCharCode(p[off]);
    if (tag === '\0') break;
    const e = p.indexOf(0, off + 1);
    map[tag] = p.toString('utf8', off + 1, e);
    tags.push(tag); off = e + 1;
  }
  return { tags, map };
}

async function withClient(srv, fn) {
  const c = new RawClient(srv);
  await c.connect();
  try { await fn(c); } finally { c.close(); }
}

// ---------- 用例 ----------

(async () => {
  await t('A23-S5-01 NOTIFY 不向发出通知的本会话回投 A 帧', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('LISTEN ch');
        await c.query("NOTIFY ch, 'hello'");
        const asyncFrames = c.frames.filter((f) => f.type === 'A');
        assert.strictEqual(asyncFrames.length, 0, '发送者不应收到自己 NOTIFY 的通知帧');
      });
    } finally { srv.close(); }
  });

  await t('A23-S5-02 SET TRANSACTION READ ONLY / READ WRITE 被接受', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        for (const sql of ['SET TRANSACTION READ ONLY', 'SET TRANSACTION READ WRITE']) {
          await c.query(sql);
          assert.strictEqual(c.errorFrame(), null, `${sql} 不应回错误帧`);
        }
      });
    } finally { srv.close(); }
  });

  await t('A23-S5-03 Describe 保留下划线前缀用户列', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE t3 (id INT, "_secret" TEXT, name TEXT)');
        await c.query('INSERT INTO t3 VALUES (1, \'hidden\', \'bob\')');
        await c.send(c.parseMsg('', 'SELECT id, "_secret", name FROM t3'), c.describeStmt(''), c.sync());
        const t = c.frames.find((f) => f.type === 'T');
        assert.ok(t, 'Describe 应回 RowDescription');
        const cols = parseRowDesc(t.payload).map((x) => x.name);
        assert.deepStrictEqual(cols, ['id', '_secret', 'name']);
      });
    } finally { srv.close(); }
  });

  await t('A23-S5-04 Describe 采用输出列别名（AS）', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE a (id INT, name TEXT)');
        await c.query("INSERT INTO a VALUES (1, 'bob')");
        await c.send(c.parseMsg('', 'SELECT id AS uid, name AS nm FROM a'), c.describeStmt(''), c.sync());
        const t = c.frames.find((f) => f.type === 'T');
        assert.ok(t, 'Describe 应回 RowDescription');
        const cols = parseRowDesc(t.payload).map((x) => x.name);
        assert.deepStrictEqual(cols, ['uid', 'nm']);
      });
    } finally { srv.close(); }
  });

  await t('A23-S5-05 JOIN 第二表列剥离前缀并按各自 schema 通告类型', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE a (id INT, name TEXT)');
        await c.query('CREATE TABLE b (aid INT, note TEXT)');
        await c.query("INSERT INTO a VALUES (1, 'bob')");
        await c.query("INSERT INTO b VALUES (1, 'n1')");
        await c.send(c.parseMsg('', 'SELECT a.id, b.note FROM a JOIN b ON a.id = b.aid'), c.describeStmt(''), c.sync());
        const t = c.frames.find((f) => f.type === 'T');
        assert.ok(t, 'Describe 应回 RowDescription');
        const cols = parseRowDesc(t.payload);
        assert.deepStrictEqual(cols.map((x) => x.name), ['id', 'note']);
        assert.strictEqual(cols[0].typeOid, 23, 'a.id 应为 int4 OID 23');
        assert.strictEqual(cols[1].typeOid, 25, 'b.note 应为 text OID 25');
      });
    } finally { srv.close(); }
  });

  await t('A23-S5-06 启动包 options 内 -c GUC 生效并回填 ParameterStatus', async () => {
    const srv = await startServer();
    try {
      const c = new RawClient(srv);
      await c.connect({ options: '-c timezone=America/New_York' });
      const tz = c.statuses().find((s) => s.startsWith('TimeZone='));
      assert.ok(tz, '应回填 TimeZone ParameterStatus');
      assert.strictEqual(tz, 'TimeZone=America/New_York');
      c.close();
    } finally { srv.close(); }
  });

  await t('A23-S5-07 public. schema 限定表名按默认 schema 解析（不误路由幻影库）', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE pt2 (id INT, name TEXT)');
        await c.query("INSERT INTO pt2 VALUES (1, 'x')");
        await c.query('SELECT * FROM public.pt2');
        assert.strictEqual(c.errorFrame(), null, 'public.pt2 不应报 42P01');
        const d = c.frames.find((f) => f.type === 'D');
        assert.ok(d, '应回 DataRow');
        assert.deepStrictEqual(parseDataRow(d.payload), ['1', 'x']);
      });
    } finally { srv.close(); }
  });

  await t('A23-S5-08 RowDescription 通告真实 tableOid（>0）与 1 基起 attnum', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE t8 (id INT, name TEXT)');
        await c.send(c.parseMsg('', 'SELECT id, name FROM t8'), c.describeStmt(''), c.sync());
        const t = c.frames.find((f) => f.type === 'T');
        assert.ok(t, 'Describe 应回 RowDescription');
        const cols = parseRowDesc(t.payload);
        assert.strictEqual(cols.length, 2);
        assert.ok(cols[0].tableOid > 0, '基表列 tableOid 应 > 0');
        assert.ok(cols[1].tableOid > 0);
        assert.strictEqual(cols[0].attnum, 1);
        assert.strictEqual(cols[1].attnum, 2);
      });
    } finally { srv.close(); }
  });

  await t('A23-S5-09 char(n) 通告 bpchar OID 1042 并按 n 补尾随空格', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE tc (c CHAR(3))');
        await c.query("INSERT INTO tc VALUES ('xy')");
        await c.query('SELECT c FROM tc');
        const t = c.frames.find((f) => f.type === 'T');
        const cols = parseRowDesc(t.payload);
        assert.strictEqual(cols[0].typeOid, 1042, 'char(n) 应为 bpchar OID 1042');
        const d = c.frames.find((f) => f.type === 'D');
        assert.deepStrictEqual(parseDataRow(d.payload), ['xy ']);
      });
    } finally { srv.close(); }
  });

  await t('A23-S5-10 错误帧支持 R/F/L 定位字段，缺省仍含 S/V/C/M', async () => {
    // 结构层：提供 routine/file/line 时帧内按标签下发
    const frameBuf = buildErrorResponse('42P01', "Table 'x' doesn't exist", 'ERROR',
      { routine: 'execMain', file: 'postgres.c', line: '123' });
    const { tags, map } = parseError(frameBuf.slice(5));
    assert.ok(tags.includes('R') && tags.includes('F') && tags.includes('L'), `标签应含 R/F/L，实际 ${tags}`);
    assert.strictEqual(map.R, 'execMain');
    assert.strictEqual(map.F, 'postgres.c');
    assert.strictEqual(map.L, '123');
    // 真实缺表错误帧至少含 S/V/C/M
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('SELECT * FROM no_such_table_xyz');
        const e = c.errorFrame();
        assert.ok(e, '应回 ErrorResponse');
        const er = parseError(e.payload);
        for (const tag of ['S', 'V', 'C', 'M']) assert.ok(er.tags.includes(tag), `缺字段 ${tag}`);
      });
    } finally { srv.close(); }
  });

  await t('A23-S5-11 事务内再次 BEGIN 归码 25001 active_sql_transaction', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('BEGIN');
        await c.query('BEGIN');
        const e = c.errorFrame();
        assert.ok(e, '嵌套 BEGIN 应回错误帧');
        const er = parseError(e.payload);
        assert.strictEqual(er.map.C, '25001');
        await c.query('ROLLBACK');
      });
    } finally { srv.close(); }
  });

  await t('A23-S5-12 PG 方言 version() 返回与握手同源的 PG 版本串', async () => {
    const db = new Database(':memory:');
    const pg = await db.query('SELECT version() v', [], { dialect: 'pg' });
    assert.match(String(pg.rows[0][0]), /^16\.4 \(jsql-neo /);
    const my = await db.query('SELECT version() v', [], { dialect: 'mysql' });
    assert.strictEqual(String(my.rows[0][0]), '8.0.0-jsql-neo');
  });

  await t('A23-S5-14 inet/cidr/money/bit/varbit/xml/point 通告各自原生 OID', async () => {
    const expect = { inet: 869, cidr: 650, money: 790, bit: 1560, varbit: 1562, xml: 142, point: 600 };
    for (const [type, oid] of Object.entries(expect)) {
      assert.strictEqual(pgTypeOid(type), oid, `${type} 应通告 OID ${oid}`);
    }
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        for (const type of Object.keys(expect)) {
          await c.query('DROP TABLE IF EXISTS ty');
          await c.query(`CREATE TABLE ty (c ${type})`);
          await c.query('SELECT c FROM ty');
          const t = c.frames.find((f) => f.type === 'T');
          const cols = parseRowDesc(t.payload);
          assert.strictEqual(cols[0].typeOid, expect[type], `${type} wire OID`);
        }
      });
    } finally { srv.close(); }
  });

  await t('A23-S5-15 pg_catalog.pg_attribute 返回基表列自省条目', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE t15 (id INT, name TEXT)');
    const r = await db.query(
      "SELECT attname, atttypid, attnum FROM pg_catalog.pg_attribute WHERE attrelid IN (SELECT oid FROM pg_catalog.pg_class WHERE relname='t15')",
      [], { dialect: 'pg' });
    assert.strictEqual(r.rows.length, 2);
    const names = r.rows.map((x) => x[0]);
    assert.deepStrictEqual(names, ['id', 'name']);
    assert.strictEqual(r.rows[0][1], 23);
    assert.strictEqual(r.rows[1][1], 25);
    assert.strictEqual(r.rows[0][2], 1);
    assert.strictEqual(r.rows[1][2], 2);
  });

  await t('A23-S5-16 READ UNCOMMITTED 等价 READ COMMITTED，不回 0A000', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('SET TRANSACTION ISOLATION LEVEL READ UNCOMMITTED');
        assert.strictEqual(c.errorFrame(), null, 'READ UNCOMMITTED 不应被拒绝');
      });
    } finally { srv.close(); }
  });

  // 类型格式化兜底：char(n) 短值右补尾随空格（独立于线协议的纯函数校验）
  await t('A23-S5-09b pgFormatValue char(n) 按声明长度补空格', async () => {
    assert.strictEqual(pgFormatValue('xy', 'char', null, 3), 'xy ');
    assert.strictEqual(pgFormatValue('xy', 'bpchar', null, 5), 'xy   ');
    assert.strictEqual(pgFormatValue('abc', 'char', null, 3), 'abc');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
