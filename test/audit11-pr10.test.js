/*
 * audit11 PR10 回归测试：E/01–E/05（CLI 基准旗标 / PG 双引号标识符 /
 * information_schema 真实库名 / MySQL 线协议 TIMESTAMP 回读 / statistics 视图）。
 *
 * 承载条目：
 *   E/01 [P3] bench --rows / --iterations 旗标未注册，被回退解析器静默忽略；
 *   E/02 [P2] PG 口径双引号标识符被词法层当成字符串字面量；
 *   E/03 [P2] information_schema.TABLE_SCHEMA 曾恒为硬编码 'default'（基线 39c9461
 *             已由 provider + session.currentDb 覆盖，本用例钉死多库过滤可命中）；
 *   E/04 [P2] MySQL 线协议 TIMESTAMP 把 epoch 秒裸发，驱动解析失败回 null；
 *   E/05 [P3] information_schema.statistics 视图行分支缺失（基线 39c9461 已
 *             由 collectTableIndexes 覆盖，本用例钉死主键 / 二级索引均可回行）。
 *
 * 协议类用例经真实驱动（mysql2 / pg）直连本机临时起的多协议服务，端口走 45xxx
 * 随机段；连接 / 服务在 finally 中清理。驱动不在 NODE_PATH 时整组协议用例跳过
 * （不计失败），与 audit10-pr04 同口径。
 */
const assert = require('assert');
const path = require('path');
const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..');

const { executeSQL, tokenize } = require(path.join(ROOT, 'lib', 'sql.js'));
const Database = require(path.join(ROOT, 'lib', 'database.js'));
const { createMultiServer } = require(path.join(ROOT, 'lib', 'multiserver.js'));

let mysql = null;
let pg = null;
let driversAvailable = true;
try {
  mysql = require('mysql2/promise');
  pg = require('pg');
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

function runBench(args) {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'jsql'), 'bench', ...args], {
    cwd: ROOT,
    env: { ...process.env, JSQL_NO_STAR_NAG: '1', JSQL_OFFLINE: '1' },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim().split('\n').pop());
}

(async () => {
  // ---- E/01：bench --rows / --iterations 真正控制插入行数与查询轮数 ----------
  await t('E/01 bench --rows 200 --iterations 5 插入 200 行、跑 5 轮查询', () => {
    const out = runBench(['--rows', '200', '--iterations', '5', '--json']);
    assert.strictEqual(out.rows, 200, 'rows 必须取 --rows 传入的 200');
    assert.strictEqual(out.inserted, 200, '实际落库行数必须为 200');
    assert.strictEqual(out.queryCount, 5, 'queryCount 必须取 --iterations 传入的 5');
  });

  await t('E/01 bench 不同 --rows / --iterations 取值输出随之变化（--n 为 --rows 别名）', () => {
    const a = runBench(['--rows', '50', '--iterations', '2', '--json']);
    assert.strictEqual(a.rows, 50);
    assert.strictEqual(a.queryCount, 2);
    const b = runBench(['--n', '30', '--iterations', '3', '--json']);
    assert.strictEqual(b.rows, 30, '--n 必须作为 --rows 的兼容别名');
    assert.strictEqual(b.queryCount, 3);
  });

  // ---- E/02：PG 双引号标识符；通用路径双引号仍是字符串 -----------------------
  await t('E/02 词法层：generic 双引号为字符串，dialect=pg 双引号为标识符', () => {
    const g = tokenize('SELECT "Name" FROM t').find((x) => x.type === 'string' || x.type === 'ident');
    assert(g && g.type === 'string' && g.value === 'Name', '通用路径 "Name" 必须仍是字符串字面量');
    const p = tokenize('SELECT "Name" FROM t', 'pg').find((x) => x.type === 'string' || x.type === 'ident');
    assert(p && p.type === 'ident' && p.value === 'Name', 'PG 口径 "Name" 必须切成标识符 token');
  });

  await t('E/02 PG 双引号列名可建表、可取值；通用路径双引号仍回常量串', async () => {
    const db = new Database(':memory:');
    try {
      await executeSQL(db, 'CREATE TABLE t2 (Name TEXT)', { safety: false });
      await executeSQL(db, "INSERT INTO t2 (Name) VALUES ('Alice')", { safety: false });

      const pgRow = await executeSQL(db, 'SELECT "Name" FROM t2', { safety: false, dialect: 'pg' });
      assert.deepStrictEqual(pgRow.rows[0], ['Alice'], 'PG 双引号必须解析为列 Name 并返回列值');

      const generic = await executeSQL(db, 'SELECT "Name" FROM t2', { safety: false });
      assert.deepStrictEqual(generic.rows[0], ['Name'], '通用路径双引号必须仍是常量字符串');

      await executeSQL(db, 'CREATE TABLE cc ("UserId" INT, age INT)', { safety: false, dialect: 'pg' });
      const schema = await db.getTableSchema('cc');
      assert(Object.prototype.hasOwnProperty.call(schema, 'UserId'), '双引号列名 UserId 必须建成列');
      await executeSQL(db, 'INSERT INTO cc ("UserId", age) VALUES (42, 7)', { safety: false, dialect: 'pg' });
      const cc = await executeSQL(db, 'SELECT "UserId", age FROM cc', { safety: false, dialect: 'pg' });
      assert.deepStrictEqual(cc.rows[0], [42, 7], '双引号列名插入 / 读取必须走同一列');
    } finally {
      await db.stop();
    }
  });

  // ---- E/05：information_schema.statistics 返回主键 / 二级索引行（API 口径）--
  await t('E/05 statistics 视图返回 PRIMARY 与二级索引的列记录', async () => {
    const db = new Database(':memory:');
    try {
      await executeSQL(db, 'CREATE TABLE probe (id INT PRIMARY KEY, name TEXT)', { safety: false });
      await executeSQL(db, 'CREATE INDEX idx_probe ON probe(id)', { safety: false });
      const r = await executeSQL(db, 'SELECT * FROM information_schema.statistics', { safety: false });
      const rows = r.rows.map((row) => ({
        index: row[r.columns.indexOf('INDEX_NAME')],
        col: row[r.columns.indexOf('COLUMN_NAME')],
        nonUnique: row[r.columns.indexOf('NON_UNIQUE')],
      }));
      const pk = rows.find((x) => x.index === 'PRIMARY');
      assert(pk && pk.col === 'id' && Number(pk.nonUnique) === 0, '主键索引必须回行且非唯一');
      const sec = rows.find((x) => x.index === 'idx_probe');
      assert(sec && sec.col === 'id' && Number(sec.nonUnique) === 1, '二级索引 idx_probe 必须回行');
    } finally {
      await db.stop();
    }
  });

  // ---- 协议类：真实驱动直连（驱动缺失时整组跳过） ---------------------------
  if (!driversAvailable) {
    console.log('skipped: mysql2 / pg 驱动不在 NODE_PATH，协议用例整组跳过');
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
    return;
  }

  // 45xxx 随机段端口，避开既有固定测试端口。
  const PORT = 45300 + Math.floor(Math.random() * 600);
  const srv = createMultiServer({ port: PORT, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
  await new Promise((resolve) => srv.listen(resolve));
  const base = { host: '127.0.0.1', port: PORT, user: 'root', password: '' };

  let my = null;
  let pgClient = null;
  try {
    // ---- E/03：TABLE_SCHEMA 反映真实库名，多库过滤可命中 ------------------
    await t('E/03 information_schema.tables 按真实库名标注，WHERE TABLE_SCHEMA 过滤命中', async () => {
      my = await mysql.createConnection(base);
      await my.query('CREATE DATABASE IF NOT EXISTS app');
      await my.query('CREATE DATABASE IF NOT EXISTS other');
      await my.query('USE app');
      await my.query('CREATE TABLE probe (id INT, name TEXT)');
      await my.query('USE other');
      await my.query('CREATE TABLE otable (id INT)');

      const [all] = await my.query('SELECT TABLE_SCHEMA, TABLE_NAME FROM information_schema.tables ORDER BY TABLE_SCHEMA, TABLE_NAME');
      const map = all.map((r) => `${r.TABLE_SCHEMA}.${r.TABLE_NAME}`);
      assert(map.includes('app.probe'), 'app 库的 probe 必须标注 TABLE_SCHEMA=app');
      assert(map.includes('other.otable'), 'other 库的 otable 必须标注 TABLE_SCHEMA=other');

      const [appRows] = await my.query("SELECT TABLE_NAME FROM information_schema.tables WHERE TABLE_SCHEMA='app'");
      assert.deepStrictEqual(appRows.map((r) => r.TABLE_NAME), ['probe'], '按 app 库名过滤必须只命中 probe');
      const [otherRows] = await my.query("SELECT TABLE_NAME FROM information_schema.tables WHERE TABLE_SCHEMA='other'");
      assert.deepStrictEqual(otherRows.map((r) => r.TABLE_NAME), ['otable'], '按 other 库名过滤必须只命中 otable');

      const [sch] = await my.query('SELECT SCHEMA_NAME FROM information_schema.schemata ORDER BY SCHEMA_NAME');
      const names = sch.map((r) => r.SCHEMA_NAME);
      assert(names.includes('app') && names.includes('other'), 'schemata 视图必须列出真实库名');
    });

    // ---- E/04：MySQL 线协议 TIMESTAMP 回可解析时间值，与 PG 同值 ----------
    await t('E/04 MySQL TIMESTAMP 列回可解析日期，默认模式与 PG 同一时刻', async () => {
      await my.query('USE app');
      await my.query('CREATE TABLE wt (id INT, ts TIMESTAMP, dt DATETIME)');
      await my.query("INSERT INTO wt VALUES (1,'2026-01-02 03:04:05','2026-01-02 03:04:05')");

      // dateStrings 口径：TIMESTAMP 必须回 DATETIME 串，与 DATETIME 列同形
      const myStr = await mysql.createConnection({ ...base, dateStrings: true });
      try {
        await myStr.query('USE app');
        const [strRows] = await myStr.query('SELECT id, ts, dt FROM wt');
        assert.match(strRows[0].ts, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, 'TIMESTAMP 必须回可解析 DATETIME 串');
        assert.strictEqual(strRows[0].ts, strRows[0].dt, 'TIMESTAMP 与 DATETIME 列文本必须一致');
      } finally {
        await myStr.end();
      }

      // 默认模式：mysql2 解析成 Date；与 PG 侧读出的时刻必须一致
      const [myRows] = await my.query('SELECT id, ts, dt FROM wt');
      assert(myRows[0].ts instanceof Date, '默认模式 TIMESTAMP 必须解析成 Date，不能回 null');

      pgClient = new pg.Client({ ...base, database: 'app' });
      await pgClient.connect();
      const pgRes = await pgClient.query('SELECT id, ts, dt FROM wt');
      const pgTs = pgRes.rows[0].ts instanceof Date ? pgRes.rows[0].ts : new Date(pgRes.rows[0].ts);
      assert.strictEqual(myRows[0].ts.getTime(), pgTs.getTime(), 'MySQL 与 PG 读出的 TIMESTAMP 必须是同一时刻');
    });
  } finally {
    if (my) await my.end();
    if (pgClient) await pgClient.end();
    await new Promise((resolve) => srv.close(resolve));
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
