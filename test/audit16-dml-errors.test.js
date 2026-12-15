/* audit16 pr02 回归测试：DML / JSON / 错误码 五条已审计缺陷
 *   B-01（P2）JSON_INSERT 数组下标路径被写成字面量对象键，数组未插入且多出脏键；
 *   F-09（P2）INSERT VALUES / SET 表达式引用未知列静默降级 NULL 入库，不报 1054；
 *   F-01（P2）省略无默认值 NOT NULL 列应回 1364，基线误回 1048；
 *   F-05（P2）缺投影列清单的 `SELECT FROM t` 被归一成 1054，应为 1064；
 *   F-11（P3）1064 消息缺 MySQL 官方 near '<token>' at line N 上下文，EOF 显示成 'null'。
 * 线协议用例经真实 socket / mysql2 驱动断言 errno / sqlState / code / 消息；
 * 驱动不在 NODE_PATH 时整组跳过（不计失败）。
 */
const assert = require('assert');
const path = require('path');
const { Database, createMysqlServer } = require(path.join(__dirname, '..', 'index.js'));

let mysql = null;
let driversAvailable = true;
try {
  mysql = require('mysql2/promise');
} catch (e) {
  driversAvailable = false;
}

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

function pickPort() {
  return 47000 + Math.floor(Math.random() * 999);
}

async function listenServer() {
  let lastErr;
  for (let i = 0; i < 5; i++) {
    const srv = createMysqlServer({ port: pickPort(), host: '127.0.0.1', noAuth: true, dataDir: ':memory:' });
    try {
      await new Promise((res, rej) => srv.listen(err => err ? rej(err) : res()));
      return srv;
    } catch (e) { lastErr = e; try { srv.close(() => {}); } catch (_) {} }
  }
  throw lastErr;
}

function expectErr(e, { errno, sqlState, code, messageRe }) {
  assert(e, '应抛错误');
  assert.strictEqual(e.errno, errno, `errno 应为 ${errno}，实际=${e.errno}（${e.sqlMessage || e.message}）`);
  if (sqlState) assert.strictEqual(e.sqlState, sqlState, `sqlState 应为 ${sqlState}，实际=${e.sqlState}`);
  if (code) assert.strictEqual(e.code, code, `code 应为 ${code}，实际=${e.code}`);
  const msg = e.sqlMessage || e.message || '';
  if (messageRe) assert(messageRe.test(msg), `消息 ${JSON.stringify(msg)} 不匹配 ${messageRe}`);
}

(async () => {
  // ---------- B-01：JSON_INSERT 数组下标按下标插入，不写字面量脏键 ----------
  await t('audit16 B-01 JSON_INSERT 数组越界下标追加到数组尾，无脏键', async () => {
    const db = new Database(':memory:');
    try {
      const r = await db.query(`SELECT JSON_INSERT('{"a":1,"arr":[10,20]}', '$.arr[2]', 30) AS x`);
      const cell = (r.rows || r)[0][0];
      const doc = typeof cell === 'string' ? JSON.parse(cell) : cell;
      assert.deepStrictEqual(doc, { a: 1, arr: [10, 20, 30] });
    } finally { db.stop && db.stop(); }
  });

  await t('audit16 B-01 JSON_INSERT 已存在下标不覆盖，数组保持原样', async () => {
    const db = new Database(':memory:');
    try {
      const r = await db.query(`SELECT JSON_INSERT('{"a":1,"arr":[10,20]}', '$.arr[0]', 99) AS x`);
      const cell = (r.rows || r)[0][0];
      const doc = typeof cell === 'string' ? JSON.parse(cell) : cell;
      assert.deepStrictEqual(doc, { a: 1, arr: [10, 20] });
    } finally { db.stop && db.stop(); }
  });

  await t('audit16 B-01 JSON_INSERT 对象新键路径不回归', async () => {
    const db = new Database(':memory:');
    try {
      const r = await db.query(`SELECT JSON_INSERT('{"a":1}', '$.b', 2) AS x`);
      const cell = (r.rows || r)[0][0];
      const doc = typeof cell === 'string' ? JSON.parse(cell) : cell;
      assert.deepStrictEqual(doc, { a: 1, b: 2 });
    } finally { db.stop && db.stop(); }
  });

  if (!driversAvailable) {
    console.log('skipped: mysql2 驱动不在 NODE_PATH，线协议用例整组跳过');
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
    return;
  }

  // ---------- F-09：INSERT 表达式未知列回 1054，不静默落脏行 ----------
  await t('audit16 F-09 INSERT VALUES 未知列回 1054，且不写入脏行', async () => {
    const srv = await listenServer();
    try {
      const c = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await c.query('CREATE TABLE e9(id INT PRIMARY KEY, v TEXT)');
      let e = null;
      try { await c.query('INSERT INTO e9 VALUES (no_such_col, \'two\')'); } catch (err) { e = err; }
      expectErr(e, { errno: 1054, sqlState: '42S22', code: 'ER_BAD_FIELD_ERROR',
        messageRe: /Unknown column 'no_such_col' in 'e9'/ });
      const [rows] = await c.query('SELECT * FROM e9');
      assert.strictEqual(rows.length, 0, '被拒 INSERT 不得落库脏行');
      // 对照：SELECT 路径同名列仍报 1054（口径一致）
      let eSel = null;
      try { await c.query('SELECT no_such_col FROM e9'); } catch (err) { eSel = err; }
      expectErr(eSel, { errno: 1054, messageRe: /Unknown column 'no_such_col'/ });
      await c.end();
    } finally { await new Promise(r => srv.close(r)); }
  });

  await t('audit16 F-09 INSERT SET / 表达式 / 函数参数里的未知列均回 1054', async () => {
    const srv = await listenServer();
    try {
      const c = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await c.query('CREATE TABLE e9b(id INT PRIMARY KEY, v TEXT, n INT)');
      const cases = [
        ['SET 未知列', "INSERT INTO e9b SET v=missing_col"],
        ['表达式未知列', 'INSERT INTO e9b(n) VALUES (missing_col + 1)'],
        ['函数参数未知列', "INSERT INTO e9b(v) VALUES (UPPER(nope))"],
      ];
      for (const [label, sql] of cases) {
        let e = null;
        try { await c.query(sql); } catch (err) { e = err; }
        expectErr(e, { errno: 1054, code: 'ER_BAD_FIELD_ERROR', messageRe: /Unknown column/ });
      }
      await c.query('INSERT INTO e9b(n, v) VALUES (3, \'a\')');
      const [rows] = await c.query('SELECT * FROM e9b');
      assert.strictEqual(rows.length, 1, '合法 INSERT 应正常落库');
      await c.end();
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- F-01：省略无默认值 NOT NULL 列回 1364，显式 NULL 仍回 1048 ----------
  await t('audit16 F-01 省略无默认值 NOT NULL 列回 1364（23000），显式 NULL 仍回 1048', async () => {
    const srv = await listenServer();
    try {
      const c = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await c.query('CREATE TABLE e1(id INT PRIMARY KEY, i INT NOT NULL, c VARCHAR(5), d INT NOT NULL DEFAULT 7)');
      let eMissing = null;
      try { await c.query("INSERT INTO e1(c) VALUES ('x')"); } catch (err) { eMissing = err; }
      expectErr(eMissing, { errno: 1364, sqlState: '23000', code: 'ER_NO_DEFAULT_FOR_FIELD',
        messageRe: /Field 'i' doesn't have a default value/ });
      let eNull = null;
      try { await c.query("INSERT INTO e1(c, i) VALUES ('x', NULL)"); } catch (err) { eNull = err; }
      expectErr(eNull, { errno: 1048, sqlState: '23000', code: 'ER_BAD_NULL_ERROR',
        messageRe: /Column 'i' cannot be null/ });
      // 带默认值的 NOT NULL 列省略由默认值填充，不报错
      await c.query("INSERT INTO e1(c, i) VALUES ('y', 4)");
      const [rows] = await c.query('SELECT * FROM e1');
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].d, 7);
      await c.end();
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- F-05：SELECT FROM 缺投影清单归 1064，不再误报 1054 ----------
  await t('audit16 F-05 `SELECT FROM t` 归 1064 ER_PARSE_ERROR，不再是 1054 未知列', async () => {
    const srv = await listenServer();
    try {
      const c = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await c.query('CREATE TABLE e5(id INT PRIMARY KEY, v TEXT)');
      let e = null;
      try { await c.query('SELECT FROM e5'); } catch (err) { e = err; }
      expectErr(e, { errno: 1064, sqlState: '42000', code: 'ER_PARSE_ERROR' });
      assert(!/Unknown column/.test(e.sqlMessage || e.message || ''), '不得再误报未知列 1054');
      // 对照：尾部悬空 WHERE 仍是 1064
      let eWhere = null;
      try { await c.query('SELECT * FROM e5 WHERE'); } catch (err) { eWhere = err; }
      expectErr(eWhere, { errno: 1064, code: 'ER_PARSE_ERROR' });
      await c.end();
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- F-11：1064 消息带 near 片段与行号，EOF 不再渲染 'null' ----------
  await t('audit16 F-11 1064 消息含 near 片段与 at line N，无字面 \'null\'', async () => {
    const srv = await listenServer();
    try {
      const c = await mysql.createConnection({ host: '127.0.0.1', port: srv.address.port, user: 'root' });
      await c.query('CREATE TABLE e11(id INT PRIMARY KEY, v TEXT)');
      const cases = [
        'SELECT * FROM e11 WHERE',
        "INSERT INTO e11 VALUES (1, , 'x')",
        'SELECT * FROM e11 ORDER BY',
      ];
      for (const sql of cases) {
        let e = null;
        try { await c.query(sql); } catch (err) { e = err; }
        expectErr(e, { errno: 1064, code: 'ER_PARSE_ERROR' });
        const msg = e.sqlMessage || e.message || '';
        assert(/near\s+'/.test(msg), `消息应带 near 片段: ${JSON.stringify(msg)}`);
        assert(/at line \d+/.test(msg), `消息应带行号: ${JSON.stringify(msg)}`);
        assert(!/'null'/.test(msg), `消息不得渲染字面 'null': ${JSON.stringify(msg)}`);
      }
      await c.end();
    } finally { await new Promise(r => srv.close(r)); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
