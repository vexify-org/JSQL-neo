/*
 * daily-d1-mysql-metadata 回归测试 —— T2 剧本 2「MySQL 客户端日常」5 条元数据/DDL 缺陷。
 *
 *   P1  MySQL 协议层默认放行写入（DELETE 无 WHERE / TRUNCATE / DROP TABLE）；
 *       显式 createMysqlServer({ safety: true }) 仍开启破坏性语句守卫。
 *   M1  握手 -D app 后 DATABASE() 与 SHOW TABLES 标题指向选中库；未选库返回 NULL。
 *   M2  DESC / SHOW COLUMNS 回显 MySQL 类型串，保留 VARCHAR 长度与 DECIMAL(p,s) 精度。
 *   M5  information_schema.tables / columns / statistics 从引擎 schema 填充，不再空集。
 *   M4  显式 CREATE INDEX 的二级索引在 SHOW INDEX / statistics / SHOW CREATE TABLE 可见。
 *
 * 运行：node test/daily-d1-mysql-metadata.test.js
 * 仅用内嵌 net socket + createMysqlServer，不依赖外部 mysql 客户端；
 * SQL 层断言直接走 executeSQL，CI 上无 MySQL 客户端也可跑。
 */
const path = require('path');

const ROOT = path.join(__dirname, '..');
const assert = require('assert');
const H = require('./issue-mysql-harness.js');
const { rawConnect, startServer, query, runner } = H;
const { Database } = require(path.join(ROOT, 'index.js'));
const { executeSQL } = require(path.join(ROOT, 'lib/sql.js'));

const R = runner();

// ---------- 文本协议结果集解析（lenenc 字符串，0xfb 为 NULL） ----------
function lenencFields(payload) {
  const fields = [];
  let o = 0;
  while (o < payload.length) {
    const l = payload[o++];
    if (l === 0xfb) { fields.push(null); continue; }
    let len = l;
    if (l === 0xfc) { len = payload.readUInt16LE(o); o += 2; }
    else if (l === 0xfd) { len = payload.readUIntLE(o, 3); o += 3; }
    else if (l === 0xfe) { len = Number(payload.readBigUInt64LE(o)); o += 8; }
    fields.push(payload.slice(o, o + len).toString('utf8'));
    o += len;
  }
  return fields;
}

function colCount(packets) {
  const pl0 = packets[0].raw;
  return pl0[0] === 0xfc ? pl0.readUInt16LE(1) : pl0[0];
}

function resultRows(packets) {
  if (!packets.length) return [];
  const pl0 = packets[0].raw;
  if (pl0[0] === 0xff || pl0[0] === 0x00) return [];
  const count = colCount(packets);
  const rows = [];
  for (let i = count + 2; i < packets.length; i++) {
    const pl = packets[i].raw;
    if (pl[0] === 0xfe || pl[0] === 0xff) break;
    rows.push(lenencFields(pl));
  }
  return rows;
}

function resultCols(packets) {
  const count = colCount(packets);
  const names = [];
  for (let i = 1; i <= count; i++) {
    const def = packets[i].raw;
    let o = 0;
    const le = () => {
      const f = def[o++];
      if (f < 0xfb) return f;
      if (f === 0xfc) { const v = def.readUInt16LE(o); o += 2; return v; }
      if (f === 0xfd) { const v = def.readUIntLE(o, 3); o += 3; return v; }
      if (f === 0xfe) { const v = Number(def.readBigUInt64LE(o)); o += 8; return v; }
      return null;
    };
    for (let k = 0; k < 4; k++) { const l = le(); if (l !== null) o += l; }
    const l = le();
    names.push(def.slice(o, o + l).toString('utf8'));
  }
  return names;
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
  // ── P1：协议层默认放行写入；显式 safety:true 仍拦截 ──────────────────────
  await R.t('P1 MySQL 协议层默认放行 DELETE 无 WHERE / TRUNCATE / DROP TABLE；safety:true 仍拦截', async () => {
    const srv = await startServer();
    const c = await rawConnect(srv.address.port);
    await query(c.read, c.sock, 'CREATE TABLE t (a INT, b TEXT)');
    await query(c.read, c.sock, "INSERT INTO t VALUES (1,'x'),(2,'y')");

    let r = await query(c.read, c.sock, 'DELETE FROM t');
    assert.ok(!errOf(r), 'DELETE 无 WHERE 默认应放行');
    r = await query(c.read, c.sock, 'SELECT COUNT(*) AS n FROM t');
    assert.strictEqual(Number(resultRows(r)[0][0]), 0, 'DELETE 应清空全表');

    await query(c.read, c.sock, "INSERT INTO t VALUES (3,'z')");
    r = await query(c.read, c.sock, 'TRUNCATE TABLE t');
    assert.ok(!errOf(r), 'TRUNCATE 默认应放行');

    await query(c.read, c.sock, 'CREATE TABLE tmp (a INT)');
    r = await query(c.read, c.sock, 'DROP TABLE tmp');
    assert.ok(!errOf(r), 'DROP TABLE 默认应放行');

    await closeServer(srv, c);

    // 显式 safety:true 守卫仍然生效（与 executeSQL API 层口径一致）
    const srv2 = await startServer({ safety: true });
    const c2 = await rawConnect(srv2.address.port);
    await query(c2.read, c2.sock, 'CREATE TABLE g (a INT)');
    r = await query(c2.read, c2.sock, 'DELETE FROM g');
    assert.ok(errOf(r), 'safety:true 下 DELETE 无 WHERE 应被拦截');
    r = await query(c2.read, c2.sock, 'TRUNCATE TABLE g');
    assert.ok(errOf(r), 'safety:true 下 TRUNCATE 应被拦截');
    r = await query(c2.read, c2.sock, 'DROP TABLE g');
    assert.ok(errOf(r), 'safety:true 下 DROP TABLE 应被拦截');
    await closeServer(srv2, c2);
  });

  // ── M1：会话库元数据 ─────────────────────────────────────────────────────
  await R.t('M1 未选库 DATABASE() 为 NULL；-D app 后 DATABASE() 与 SHOW TABLES 标题指向 app', async () => {
    const srv = await startServer();
    const c0 = await rawConnect(srv.address.port);
    await query(c0.read, c0.sock, 'CREATE DATABASE app');

    let r = await query(c0.read, c0.sock, 'SELECT DATABASE()');
    assert.strictEqual(resultRows(r)[0][0], null, '未选库 DATABASE() 应为 NULL（MySQL 8 行为）');
    c0.sock.end();

    const c1 = await rawConnect(srv.address.port, { db: 'app' });
    await query(c1.read, c1.sock, 'CREATE TABLE w (id INT PRIMARY KEY AUTO_INCREMENT, v VARCHAR(10))');
    r = await query(c1.read, c1.sock, 'SELECT DATABASE()');
    assert.strictEqual(resultRows(r)[0][0], 'app', '-D app 后 DATABASE() 应为 app');

    r = await query(c1.read, c1.sock, 'SHOW TABLES');
    assert.deepStrictEqual(resultCols(r), ['Tables_in_app'], 'SHOW TABLES 标题应带选中库名');
    assert.deepStrictEqual(resultRows(r)[0][0], 'w');

    await closeServer(srv, c1);
  });

  // ── M2：列类型回显 ──────────────────────────────────────────────────────
  await R.t('M2 DESC / SHOW COLUMNS 回显 MySQL 类型串，保留长度与 DECIMAL 精度', async () => {
    const srv = await startServer();
    const c0 = await rawConnect(srv.address.port);
    await query(c0.read, c0.sock, 'CREATE DATABASE app');
    c0.sock.end();
    const c = await rawConnect(srv.address.port, { db: 'app' });
    await query(c.read, c.sock, [
      'CREATE TABLE users (',
      '  id INT PRIMARY KEY AUTO_INCREMENT,',
      '  name VARCHAR(50),',
      '  bio TEXT,',
      '  price DECIMAL(10,2),',
      '  created DATETIME,',
      '  note VARCHAR(20) NULL',
      ')',
    ].join(' '));

    let r = await query(c.read, c.sock, 'DESC users');
    assert.deepStrictEqual(
      resultRows(r).map(x => x[1]),
      ['int', 'varchar(50)', 'text', 'decimal(10,2)', 'datetime', 'varchar(20)'],
      'DESC 类型列应保留原始类型/长度/精度'
    );

    r = await query(c.read, c.sock, 'SHOW COLUMNS FROM users');
    assert.deepStrictEqual(
      resultRows(r).map(x => x[1]),
      ['int', 'varchar(50)', 'text', 'decimal(10,2)', 'datetime', 'varchar(20)'],
      'SHOW COLUMNS 类型列应与 DESC 一致'
    );

    await closeServer(srv, c);
  });

  // ── M5：information_schema 填充（SQL 层 + 线协议小写列名） ───────────────
  await R.t('M5 information_schema.tables / columns / statistics 返回引擎 schema 元数据', async () => {
    // SQL 层（内嵌 Database，无外部客户端）
    const db = new Database(':memory:');
    try {
      const exec = (sql) => executeSQL(db, sql, { session: { currentDb: 'app' }, safety: false });
      await exec("CREATE TABLE prod (id INT PRIMARY KEY AUTO_INCREMENT, sku VARCHAR(20) UNIQUE, price DECIMAL(10,2))");
      await exec('CREATE INDEX idx_price ON prod(price)');

      let r = await exec('SELECT TABLE_NAME FROM information_schema.tables');
      assert.deepStrictEqual(r.rows.map(x => x[0]), ['prod'], 'tables 视图应列出已建表');

      r = await exec('SELECT COLUMN_NAME, COLUMN_TYPE FROM information_schema.columns WHERE TABLE_NAME=\'prod\'');
      assert.deepStrictEqual(r.rows.map(x => x[0]), ['id', 'sku', 'price'], 'columns 视图应列出全部列');
      assert.deepStrictEqual(
        r.rows.map(x => x[1]),
        ['int', 'varchar(20)', 'decimal(10,2)'],
        'columns 视图 COLUMN_TYPE 应保留长度/精度'
      );

      r = await exec('SELECT INDEX_NAME, COLUMN_NAME FROM information_schema.statistics WHERE TABLE_NAME=\'prod\'');
      const idx = r.rows.map(x => `${x[0]}:${x[1]}`);
      assert.ok(idx.includes('PRIMARY:id'), 'statistics 应含主键');
      assert.ok(idx.includes('sku:sku'), 'statistics 应含列级 UNIQUE');
      assert.ok(idx.includes('idx_price:price'), 'statistics 应含显式二级索引');
    } finally {
      await db.stop();
    }

    // 线协议：小写列名 + WHERE 过滤同样命中（ORM/客户端常见写法）
    const srv = await startServer();
    const c0 = await rawConnect(srv.address.port);
    await query(c0.read, c0.sock, 'CREATE DATABASE app');
    c0.sock.end();
    const c = await rawConnect(srv.address.port, { db: 'app' });
    await query(c.read, c.sock, 'CREATE TABLE prod (id INT PRIMARY KEY AUTO_INCREMENT, sku VARCHAR(20) UNIQUE, price DECIMAL(10,2))');
    await query(c.read, c.sock, 'CREATE INDEX idx_price ON prod(price)');

    let r = await query(c.read, c.sock, "SELECT table_name FROM information_schema.tables WHERE table_schema='app'");
    assert.deepStrictEqual(resultRows(r).map(x => x[0]), ['prod'], '线协议 tables 小写列名应命中');

    r = await query(c.read, c.sock, "SELECT column_name, column_type FROM information_schema.columns WHERE table_schema='app' AND table_name='prod'");
    assert.deepStrictEqual(resultRows(r).map(x => x[1]), ['int', 'varchar(20)', 'decimal(10,2)']);

    r = await query(c.read, c.sock, "SELECT index_name, column_name, non_unique FROM information_schema.statistics WHERE table_schema='app' AND table_name='prod'");
    const wireIdx = resultRows(r).map(x => `${x[0]}:${x[1]}:${x[2]}`);
    assert.ok(wireIdx.includes('PRIMARY:id:0'));
    assert.ok(wireIdx.includes('sku:sku:0'));
    assert.ok(wireIdx.includes('idx_price:price:1'), '二级索引 non_unique=1');

    await closeServer(srv, c);
  });

  // ── M4：二级索引在 SHOW INDEX / SHOW CREATE TABLE 可见 ────────────────────
  await R.t('M4 显式 CREATE INDEX 在 SHOW INDEX 与 SHOW CREATE TABLE 中可见', async () => {
    const srv = await startServer();
    const c0 = await rawConnect(srv.address.port);
    await query(c0.read, c0.sock, 'CREATE DATABASE app');
    c0.sock.end();
    const c = await rawConnect(srv.address.port, { db: 'app' });
    await query(c.read, c.sock, 'CREATE TABLE prod (id INT PRIMARY KEY AUTO_INCREMENT, sku VARCHAR(20) UNIQUE, price DECIMAL(10,2))');
    await query(c.read, c.sock, 'CREATE INDEX idx_price ON prod(price)');

    const r = await query(c.read, c.sock, 'SHOW INDEX FROM prod');
    const keys = resultRows(r).map(x => x[2]);
    assert.deepStrictEqual(keys, ['PRIMARY', 'sku', 'idx_price'], 'SHOW INDEX 应列出主键/唯一键/二级索引');
    const nonUnique = resultRows(r).map(x => x[1]);
    assert.deepStrictEqual(nonUnique, ['0', '0', '1'], '二级索引 non_unique=1，唯一/主键 non_unique=0');

    const ddl = resultRows(await query(c.read, c.sock, 'SHOW CREATE TABLE prod'))[0][1];
    assert.ok(/UNIQUE KEY `sku` \(`sku`\)/.test(ddl), `DDL 应回显 sku UNIQUE 约束: ${ddl}`);
    assert.ok(/KEY `idx_price` \(`price`\)/.test(ddl), `DDL 应回显 idx_price 二级索引: ${ddl}`);

    await closeServer(srv, c);
  });

  R.done();
})().catch(e => { console.error(e); process.exit(1); });
