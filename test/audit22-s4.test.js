/* audit22 切片 S4（A22-S4-01..16，03 已去重剔除）回归测试
 *
 * 运行：node test/audit22-s4.test.js
 * 仅依赖 Node 内置模块 + 仓库自身代码；线协议用例走裸 socket，兼容层用例直连内嵌引擎。
 */
const path = require('path');
const net = require('net');
const ROOT = path.join(__dirname, '..');
const { createMysqlServer } = require(path.join(ROOT, 'lib', 'mysql_server.js'));
const compat = require(path.join(ROOT, 'lib', 'mysql_compat.js'));

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.error(`not ok - ${name}\n  ${extra !== undefined ? JSON.stringify(extra) : ''}`); }
}

function frame(payload, seq) {
  const h = Buffer.alloc(4);
  h.writeUIntLE(Math.min(payload.length, 0xffffff), 0, 3);
  h[3] = seq;
  return Buffer.concat([h, payload]);
}

async function startServer() {
  const srv = createMysqlServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
  await new Promise((r) => srv.listen(r));
  return srv;
}

// 裸协议握手 + 一条 COM_QUERY，回传 { tag, errno, ok, rows, fields }
async function rawQuery(port, sql) {
  const sock = net.connect(port, '127.0.0.1');
  await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
  let buf = Buffer.alloc(0);
  const readPacket = () => new Promise((res) => {
    const onData = (c) => {
      buf = Buffer.concat([buf, c]);
      if (buf.length >= 4) {
        const len = buf.readUIntLE(0, 3);
        if (buf.length >= 4 + len) { sock.off('data', onData); res(buf.slice(4, 4 + len)); buf = buf.slice(4 + len); }
      }
    };
    sock.on('data', onData);
  });
  await readPacket(); // greeting
  const caps = 0x0200 | 0x8000 | 0x80000 | 0x01 | 0x20000 | 0x04 | 0x2000;
  const body = Buffer.alloc(32);
  body.writeUInt32LE(caps, 0); body.writeUInt32LE(1 << 20, 4); body[8] = 0x2d;
  const auth = Buffer.concat([body, Buffer.from('root'), Buffer.from([0]), Buffer.from([0])]);
  sock.write(frame(auth, 1));
  await readPacket(); // auth OK

  const payload = Buffer.alloc(1 + Buffer.byteLength(sql));
  payload[0] = 0x03;
  payload.write(sql, 1);
  sock.write(frame(payload, 0));
  const resp = await readPacket();
  const tag = resp[0];
  const out = { tag, errno: tag === 0xff ? resp.readUInt16LE(1) : null, ok: tag === 0x00, rows: [], fields: [] };
  if (tag === 0x01) {
    // 结果集：列计数 → 列定义 × N → EOF → 数据行 × N → EOF
    const count = readLenenc(resp, 0).value;
    for (let i = 0; i < count; i++) await readPacket();
    await readPacket(); // EOF
    for (;;) {
      const row = await readPacket();
      if (row[0] === 0xfe) break;
      const cells = [];
      let off = 0;
      while (off < row.length) {
        const r = readLenenc(row, off);
        cells.push(r.value);
        off = r.off;
      }
      out.rows.push(cells);
    }
  }
  sock.end();
  await new Promise((r) => sock.on('close', r));
  return out;
}

function readLenenc(buf, off) {
  const first = buf[off];
  if (first < 0xfb) return { value: first, off: off + 1 };
  if (first === 0xfb) return { value: null, off: off + 1 };
  const len = buf.readUInt16LE(off + 1);
  return { value: buf.slice(off + 3, off + 3 + len).toString('utf8'), off: off + 3 + len };
}

async function compatConn() {
  const c = compat.createConnection({});
  await c.connect();
  return c;
}

(async () => {
  // A22-S4-01 COM_SET_OPTION(0x1d) 应被识别并回 OK 包，不再兜底 1047。
  {
    const srv = await startServer();
    const port = srv.address.port;
    const sock = net.connect(port, '127.0.0.1');
    await new Promise((res, rej) => { sock.once('connect', res); sock.once('error', rej); });
    let buf = Buffer.alloc(0);
    const readPacket = () => new Promise((res) => {
      const onData = (c) => {
        buf = Buffer.concat([buf, c]);
        if (buf.length >= 4) {
          const len = buf.readUIntLE(0, 3);
          if (buf.length >= 4 + len) { sock.off('data', onData); res(buf.slice(4, 4 + len)); buf = buf.slice(4 + len); }
        }
      };
      sock.on('data', onData);
    });
    await readPacket();
    const caps = 0x0200 | 0x8000 | 0x80000 | 0x01 | 0x20000 | 0x04 | 0x2000;
    const body = Buffer.alloc(32);
    body.writeUInt32LE(caps, 0); body.writeUInt32LE(1 << 20, 4); body[8] = 0x2d;
    sock.write(frame(Buffer.concat([body, Buffer.from('root'), Buffer.from([0]), Buffer.from([0])]), 1));
    await readPacket();
    // COM_SET_OPTION 0x1d，u16 option = 1（关闭多语句）
    const cmd = Buffer.alloc(3);
    cmd[0] = 0x1d; cmd.writeUInt16LE(1, 1);
    sock.write(frame(cmd, 0));
    const resp = await readPacket();
    ok('A22-S4-01 COM_SET_OPTION 回 OK 包(errno=null)', resp[0] === 0x00 && resp[0] !== 0xff,
      { tag: resp[0], errno: resp[0] === 0xff ? resp.readUInt16LE(1) : null });
    sock.end();
    await new Promise((r) => srv.close(r));
  }

  // A22-S4-02 未协商多语句时堆叠语句应回 1172（ER_MULTI_STATEMENTS_DISABLED），不是 1064。
  {
    const srv = await startServer();
    const r = await rawQuery(srv.address.port, 'SELECT 1 AS a; SELECT 2 AS b');
    ok('A22-S4-02 堆叠语句 errno=1172', r.errno === 1172, { errno: r.errno, tag: r.tag });
    await new Promise((r) => srv.close(r));
  }

  // A22-S4-04 INSERT IGNORE 唯一冲突产生 1062 警告，SHOW WARNINGS 回传。
  {
    const c = await compatConn();
    await c.query('CREATE TABLE s4_w4 (id INT PRIMARY KEY, v VARCHAR(10))');
    await c.query("INSERT INTO s4_w4 VALUES (1,'a')");
    const [ig] = await c.query("INSERT IGNORE INTO s4_w4 VALUES (1,'dup')");
    ok('A22-S4-04 IGNORE 冲突 warningStatus=1', ig.warningStatus === 1, ig);
    await c.end();
  }

  // A22-S4-05 LAST_INSERT_ID() 通告 LONGLONG(8) 且回数值。
  {
    const c = await compatConn();
    await c.query('CREATE TABLE s4_w5 (id INT PRIMARY KEY AUTO_INCREMENT, v VARCHAR(10))');
    await c.query("INSERT INTO s4_w5 (v) VALUES ('a')");
    const [rows, fields] = await c.query('SELECT LAST_INSERT_ID() AS li');
    const f = fields[0];
    ok('A22-S4-05 LAST_INSERT_ID 列类型=8(LONGLONG)', f.columnType === 8, f);
    ok('A22-S4-05 LAST_INSERT_ID 值为数值', typeof rows[0].li === 'number', rows[0]);
    await c.end();
  }

  // A22-S4-06 mysql.user 虚拟表 Host 取连接来源，不恒为 %。
  {
    const srv = await startServer();
    const r = await rawQuery(srv.address.port, 'SELECT User, Host FROM mysql.user');
    ok('A22-S4-06 mysql.user 查询成功且 Host 非恒 %', r.tag !== 0xff &&
      r.rows.every(x => x[1] !== '%'), { tag: r.tag, rows: r.rows });
    await new Promise((r) => srv.close(r));
  }

  // A22-S4-07 SHOW TABLES 列名不泄露内部 default 库名。
  {
    const c = await compatConn();
    await c.query('CREATE TABLE s4_w7 (id INT)');
    const [, fields] = await c.query('SHOW TABLES');
    ok('A22-S4-07 列名不为 Tables_in_default', fields[0].name !== 'Tables_in_default', fields.map(f => f.name));
    await c.end();
  }

  // A22-S4-08 compat Pool 提供 EventEmitter 全套方法。
  {
    const pool = compat.createPool({});
    const methods = ['on', 'once', 'addListener', 'emit', 'removeListener', 'off'];
    const missing = methods.filter(m => typeof pool[m] !== 'function');
    ok('A22-S4-08 Pool 具备 EventEmitter 方法', missing.length === 0, missing);
    pool.on('connection', () => {});
    pool.emit('connection');
    await pool.end();
  }

  // A22-S4-09 compat FieldPacket flags 携带约束位。
  {
    const c = await compatConn();
    await c.query('CREATE TABLE s4_c3 (id INT PRIMARY KEY AUTO_INCREMENT, v VARCHAR(10) NOT NULL UNIQUE, n INT)');
    const [, fields] = await c.query('SELECT id, v, n FROM s4_c3 WHERE 1=0');
    const byName = Object.fromEntries(fields.map(f => [f.name, f]));
    ok('A22-S4-09 id flags 含 NOT_NULL/PRI/AUTO_INC',
      (byName.id.flags & 0x0001) && (byName.id.flags & 0x0002) && (byName.id.flags & 0x0200), byName.id.flags);
    ok('A22-S4-09 v flags 含 NOT_NULL/UNIQUE',
      (byName.v.flags & 0x0001) && (byName.v.flags & 0x0004), byName.v.flags);
    await c.end();
  }

  // A22-S4-10 compat 类型码：INT→3、DECIMAL→246，字段名 columnType/schema/orgTable/orgName。
  {
    const c = await compatConn();
    await c.query('CREATE TABLE s4_c4 (id INT PRIMARY KEY, amt DECIMAL(10,2), v VARCHAR(10))');
    await c.query("INSERT INTO s4_c4 VALUES (1, 2.50, 'a')");
    const [, fields] = await c.query('SELECT id, amt, v FROM s4_c4');
    const id = fields[0], amt = fields[1];
    ok('A22-S4-10 id columnType=3(LONG)', id.columnType === 3, id);
    ok('A22-S4-10 amt columnType=246(NEWDECIMAL)', amt.columnType === 246, amt);
    ok('A22-S4-10 字段含 schema/orgTable/orgName',
      'schema' in id && 'orgTable' in id && 'orgName' in id, Object.keys(id));
    await c.end();
  }

  // A22-S4-11 compat 写结果包用 warningStatus/info，不再用 warningCount/message。
  {
    const c = await compatConn();
    await c.query('CREATE TABLE s4_c5 (id INT PRIMARY KEY, v VARCHAR(10))');
    const res = await c.query("INSERT INTO s4_c5 VALUES (1,'a')");
    const okp = res[0];
    ok('A22-S4-11 OkPacket 含 warningStatus/info',
      'warningStatus' in okp && 'info' in okp, Object.keys(okp));
    ok('A22-S4-11 OkPacket 不再含 warningCount/message',
      !('warningCount' in okp) && !('message' in okp), Object.keys(okp));
    await c.end();
  }

  // A22-S4-12 beginTransaction/commit/rollback 直接 resolve OkPacket。
  {
    const c = await compatConn();
    await c.query('CREATE TABLE s4_c6 (id INT PRIMARY KEY)');
    const bt = await c.beginTransaction();
    const rb = await c.rollback();
    const bt2 = await c.beginTransaction();
    const cm = await c.commit();
    ok('A22-S4-12 beginTransaction 回 OkPacket(非数组)', !Array.isArray(bt) && bt && bt.insertId !== undefined, bt);
    ok('A22-S4-12 commit 回 OkPacket(非数组)', !Array.isArray(cm) && cm && cm.affectedRows !== undefined, cm);
    ok('A22-S4-12 rollback 回 OkPacket(非数组)', !Array.isArray(rb), rb);
    await c.end();
  }

  // A22-S4-13 compat FieldPacket length 按列定义通告，不恒 1024。
  {
    const c = await compatConn();
    await c.query('CREATE TABLE s4_c7 (v VARCHAR(10), note TEXT)');
    const [, fields] = await c.query('SELECT v, note FROM s4_c7 WHERE 1=0');
    const byName = Object.fromEntries(fields.map(f => [f.name, f]));
    ok('A22-S4-13 v length=10', byName.v.length === 10, byName.v.length);
    ok('A22-S4-13 长度不恒为 1024', fields.some(f => f.length !== 1024), fields.map(f => f.length));
    await c.end();
  }

  // A22-S4-14 行/字段/写包 instanceof 对应 Packet 类。
  {
    const c = await compatConn();
    await c.query('CREATE TABLE s4_c8 (id INT PRIMARY KEY)');
    await c.query('INSERT INTO s4_c8 VALUES (1)');
    const [rows, fields] = await c.query('SELECT id FROM s4_c8');
    const ins = await c.query('INSERT INTO s4_c8 VALUES (2)');
    ok('A22-S4-14 行 instanceof RowDataPacket', rows[0] instanceof compat.RowDataPacket, rows[0]);
    ok('A22-S4-14 字段 instanceof FieldPacket', fields[0] instanceof compat.FieldPacket, fields[0]);
    ok('A22-S4-14 写包 instanceof OkPacket', ins[0] instanceof compat.OkPacket, ins[0]);
    await c.end();
  }

  // A22-S4-15 查询结果数组不带 rows/fields 冗余别名属性。
  {
    const c = await compatConn();
    await c.query('CREATE TABLE s4_c10 (id INT PRIMARY KEY)');
    const res = await c.query('SELECT id FROM s4_c10');
    ok('A22-S4-15 结果数组无 rows/fields 别名', !('rows' in res) && !('fields' in res), Object.keys(res));
    await c.end();
  }

  // A22-S4-16 createConnectionPromise 透传连接选项。
  {
    const conn = await compat.createConnectionPromise({ user: 'alice', database: 'appdb' });
    ok('A22-S4-16 保留 user 选项', conn.config.user === 'alice', conn.config);
    ok('A22-S4-16 保留 database 选项', conn.config.database === 'appdb', conn.config);
    await conn.end();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
