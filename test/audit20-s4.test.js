/* audit20 切片 S4（A20-S4-01..16）回归测试
 *
 * 运行：NODE_PATH=/home/user/Doubao/chats/38455305058274562/audit10/drivers/node_modules \
 *       node test/audit20-s4.test.js
 *
 * 使用真实 mysql2 驱动（NODE_PATH 指向 audit10 drivers）。测试名带缺陷 ID。
 */
process.env.NODE_PATH = '/home/user/Doubao/chats/38455305058274562/audit10/drivers/node_modules';
require('module').Module._initPaths();

const path = require('path');
const ROOT = path.join(__dirname, '..');
const mysql = require('mysql2/promise');
const { createMysqlServer } = require(path.join(ROOT, 'lib', 'mysql_server.js'));
const compat = require(path.join(ROOT, 'lib', 'mysql_compat.js'));

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log(`ok - ${name}`); }
  else { failed++; console.error(`not ok - ${name}\n  ${extra !== undefined ? JSON.stringify(extra) : ''}`); }
}

async function startServer() {
  const srv = createMysqlServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
  await new Promise((r) => srv.listen(r));
  return srv;
}

async function connect(srv) {
  return mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root', multipleStatements: true });
}

(async () => {
  // S4-01 SHOW PROCESSLIST 回连接清单（含 Id/User/Host/db/Command/Time/State/Info）
  {
    const srv = await startServer();
    const conn = await connect(srv);
    const [rows, fields] = await conn.query('SHOW PROCESSLIST');
    const names = (fields || []).map(f => f.name);
    ok('S4-01 processlist exposes Id/Command/Info columns',
      names.includes('Id') && names.includes('Command') && names.includes('Info'), names);
    ok('S4-01 processlist contains current connection row',
      Array.isArray(rows) && rows.length >= 1 && rows[0].Id != null, rows);
    await conn.end();
    srv.close();
  }

  // S4-02 KILL [CONNECTION|QUERY] <id> 关闭目标线程
  {
    const srv = await startServer();
    const a = await connect(srv);
    const b = await connect(srv);
    const [pb] = await b.query('SELECT @@connection_id AS cid');
    const idB = pb[0].cid;
    await a.query(`KILL ${idB}`);
    let dead = false;
    try { await b.query('SELECT 1'); } catch (e) { dead = true; }
    ok('S4-02 KILL closes target connection', dead, { idB });
    await a.end();
    srv.close();
  }

  // S4-03 SET SESSION/GLOBAL 作用域关键字剥离后 autocommit 真正切换
  {
    const srv = await startServer();
    const conn = await connect(srv);
    await conn.query('SET SESSION autocommit = 0');
    const [r1] = await conn.query('SELECT @@autocommit AS v');
    ok('S4-03 SET SESSION autocommit=0 switches session value', Number(r1[0].v) === 0, r1);
    let noErr = true;
    try { await conn.query('SET GLOBAL autocommit = 1'); } catch (e) { noErr = false; }
    ok('S4-03 SET GLOBAL autocommit accepted without parse error', noErr);
    await conn.end();
    srv.close();
  }

  // S4-04 @@port 回显实际监听端口
  {
    const srv = await startServer();
    const conn = await connect(srv);
    const [r] = await conn.query('SELECT @@port AS v');
    ok('S4-04 @@port equals listening port', Number(r[0].v) === srv.address.port, { v: r[0].v, port: srv.address.port });
    await conn.end();
    srv.close();
  }

  // S4-05 SELECT @@ 与 SHOW VARIABLES 两张表取值口径一致
  {
    const srv = await startServer();
    const conn = await connect(srv);
    const [byName] = await conn.query('SELECT @@max_allowed_packet AS v, @@lower_case_table_names AS l, @@version_comment AS c');
    const [showRows] = await conn.query("SHOW VARIABLES WHERE Variable_name IN ('max_allowed_packet','lower_case_table_names','version_comment')");
    const map = {};
    for (const row of showRows) map[String(row.Variable_name).toLowerCase()] = String(row.Value);
    ok('S4-05 max_allowed_packet consistent between @@ and SHOW VARIABLES',
      String(byName[0].v) === map['max_allowed_packet'], { byName: byName[0], show: map });
    ok('S4-05 lower_case_table_names consistent between @@ and SHOW VARIABLES',
      String(byName[0].l) === map['lower_case_table_names'], { l: byName[0].l, show: map['lower_case_table_names'] });
    ok('S4-05 version_comment consistent between @@ and SHOW VARIABLES',
      String(byName[0].c) === map['version_comment'], { c: byName[0].c, show: map['version_comment'] });
    await conn.end();
    srv.close();
  }

  // S4-06 @@session.x / @@global.x 带作用域前缀可解析
  {
    const srv = await startServer();
    const conn = await connect(srv);
    const [r1] = await conn.query('SELECT @@session.autocommit AS a, @@global.max_connections AS m');
    ok('S4-06 @@session.autocommit resolves', r1[0].a != null, r1[0]);
    ok('S4-06 @@global.max_connections resolves', r1[0].m != null, r1[0]);
    await conn.end();
    srv.close();
  }

  // S4-07 VARBINARY(n) / BINARY(n) 的 DESCRIBE 显示类型保留长度
  {
    const srv = await startServer();
    const conn = await connect(srv);
    await conn.query('CREATE TABLE bin (vb VARBINARY(20), bn BINARY(8))');
    const [rows] = await conn.query('DESCRIBE bin');
    const typeByField = {};
    for (const row of rows) typeByField[row.Field] = row.Type;
    ok('S4-07 VARBINARY(20) display type keeps length', typeByField.vb === 'varbinary(20)', typeByField);
    ok('S4-07 BINARY(8) display type keeps length', typeByField.bn === 'binary(8)', typeByField);
    await conn.end();
    srv.close();
  }

  // S4-08 DESCRIBE 输出 Null 列（YES/NO），与 SHOW COLUMNS 对齐
  {
    const srv = await startServer();
    const conn = await connect(srv);
    await conn.query('CREATE TABLE nul (id INT PRIMARY KEY, nm VARCHAR(30) NOT NULL, descr TEXT)');
    const [rows, fields] = await conn.query('DESCRIBE nul');
    const names = (fields || []).map(f => f.name);
    ok('S4-08 DESCRIBE has Null column', names.includes('Null'), names);
    const nullByField = {};
    for (const row of rows) nullByField[row.Field] = row.Null;
    ok('S4-08 NOT NULL column reports NO', nullByField.nm === 'NO', nullByField);
    ok('S4-08 nullable column reports YES', nullByField.descr === 'YES', nullByField);
    await conn.end();
    srv.close();
  }

  // S4-09 SET CHARACTER SET <cs> 识别并切换会话字符集
  {
    const srv = await startServer();
    const conn = await connect(srv);
    let noErr = true;
    try { await conn.query('SET CHARACTER SET latin1'); } catch (e) { noErr = false; }
    const [r] = await conn.query('SELECT @@character_set_client AS c');
    ok('S4-09 SET CHARACTER SET accepted', noErr, r);
    ok('S4-09 client charset switched', String(r[0].c).toLowerCase() === 'latin1', r[0]);
    await conn.end();
    srv.close();
  }

  // S4-10 SHOW TABLE STATUS / SHOW ENGINE INNODB STATUS 回结果集
  {
    const srv = await startServer();
    const conn = await connect(srv);
    await conn.query('CREATE TABLE tstatus (id INT)');
    const [tsRows, tsFields] = await conn.query('SHOW TABLE STATUS');
    const tsNames = (tsFields || []).map(f => f.name);
    ok('S4-10 SHOW TABLE STATUS has Name/Engine columns',
      tsNames.includes('Name') && tsNames.includes('Engine'), tsNames);
    ok('S4-10 SHOW TABLE STATUS lists created table',
      Array.isArray(tsRows) && tsRows.some(r => String(r.Name) === 'tstatus'), tsRows);
    const [esRows, esFields] = await conn.query('SHOW ENGINE INNODB STATUS');
    ok('S4-10 SHOW ENGINE INNODB STATUS returns Status column',
      (esFields || []).some(f => f.name === 'Status'), esFields);
    ok('S4-10 engine status returns a status body', Array.isArray(esRows) && esRows.length >= 1 && String(esRows[0].Status).length > 0, esRows);
    await conn.end();
    srv.close();
  }

  // S4-11 SHOW VARIABLES WHERE 按谓词过滤
  {
    const srv = await startServer();
    const conn = await connect(srv);
    const [rows] = await conn.query("SHOW VARIABLES WHERE Variable_name = 'port'");
    ok('S4-11 WHERE Variable_name = filters to matching row',
      Array.isArray(rows) && rows.length === 1 && String(rows[0].Variable_name).toLowerCase() === 'port', rows);
    const [rows2] = await conn.query("SHOW VARIABLES WHERE Variable_name = 'max_allowed_packet'");
    ok('S4-11 WHERE matches max_allowed_packet row',
      Array.isArray(rows2) && rows2.length === 1, rows2);
    await conn.end();
    srv.close();
  }

  // S4-13 compat 命名占位符（对象参数）可替换
  {
    const c = compat.createConnection({});
    await c.connect();
    await c.query('CREATE TABLE np (id INT, name TEXT)');
    await c.query('INSERT INTO np (id, name) VALUES (:id, :name)', { id: 7, name: 'neo' });
    const [rows] = await c.query('SELECT id, name FROM np WHERE id = :id', { id: 7 });
    ok('S4-13 named placeholder binds object params', Number(rows[0].id) === 7 && rows[0].name === 'neo', rows);
    await c.end();
  }

  // S4-14 裸 Connection 之间共享同一内嵌内存库
  {
    const c1 = compat.createConnection({});
    const c2 = compat.createConnection({});
    await c1.connect();
    await c2.connect();
    await c1.query('CREATE TABLE share (id INT, v TEXT)');
    await c1.query('INSERT INTO share (id, v) VALUES (1, "visible-from-c2")');
    const [rows] = await c2.query('SELECT v FROM share WHERE id = 1');
    ok('S4-14 second compat connection sees data written by first',
      Array.isArray(rows) && rows.length === 1 && rows[0].v === 'visible-from-c2', rows);
    await c1.end();
    await c2.end();
  }

  // S4-15 changedRows：未变更行 0，变更行 1
  {
    const c = compat.createConnection({});
    await c.connect();
    await c.query('CREATE TABLE cr (id INT, v TEXT)');
    await c.query('INSERT INTO cr (id, v) VALUES (1, "a"), (2, "b")');
    const [unchanged] = await c.query('UPDATE cr SET v = v WHERE id = 1');
    ok('S4-15 unchanged row reports changedRows 0', unchanged.changedRows === 0, unchanged);
    const [changed] = await c.query('UPDATE cr SET v = "x" WHERE id = 1');
    ok('S4-15 changed row reports changedRows 1', changed.changedRows === 1, changed);
    await c.end();
  }

  // S4-16 EXPLAIN ANALYZE 不支持时明确报错，不静默退化为普通 EXPLAIN 输出
  {
    const c = compat.createConnection({});
    await c.connect();
    await c.query('CREATE TABLE ea (id INT)');
    const [plain] = await c.query('EXPLAIN SELECT id FROM ea');
    let analyzeErr = null;
    try { await c.query('EXPLAIN ANALYZE SELECT id FROM ea'); } catch (e) { analyzeErr = e; }
    ok('S4-16 EXPLAIN ANALYZE throws explicit unsupported error', !!analyzeErr, analyzeErr && analyzeErr.message);
    ok('S4-16 EXPLAIN ANALYZE output differs from plain EXPLAIN',
      analyzeErr == null ? false : JSON.stringify(plain) !== JSON.stringify(analyzeErr.message), plain);
    await c.end();
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
