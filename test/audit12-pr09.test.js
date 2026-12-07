/*
 * audit12 PR09 回归测试：C/09 + D/05。
 *   node test/audit12-pr09.test.js
 *
 * 覆盖：
 *   C/09 列定义 `COLLATE utf8mb4_bin` 被解析并留存进 schema；显式 bin 列在 UNIQUE
 *        与 WHERE 等值上按字节敏感（大小写变体可共存、不互相误匹配）；不带 COLLATE
 *        的默认表仍保持 CI 折叠（变体冲突 1062、等值不区分大小写）。
 *   D/05 跨协议共享引擎：Mongo 写入文档不把保留字段 `_id` 暴露成 SQL 普通列；
 *        经 SQL 路径落库的行回 Mongo 读取时带有服务端兜底生成的 `_id`，形状一致。
 *
 * C/09 走内置 Database + executeSQL，不依赖外部驱动；D/05 需要 mongodb / mysql2
 * 驱动，驱动不在 NODE_PATH 时 D/05 用例 skip（不计失败），C/09 照常运行。
 */
const path = require('path');
const net = require('net');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const { Database, executeSQL, createMultiServer } = require(path.join(ROOT, 'index.js'));

let mongo = null;
let mysql = null;
let mongoAvailable = true;
try {
  mongo = require('mongodb');
  mysql = require('mysql2/promise');
} catch (e) {
  mongoAvailable = false;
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

// 随机选取 45000–46999 端口；EADDRINUSE 重试若干次。
async function freePort() {
  for (let i = 0; i < 12; i++) {
    const port = 45000 + Math.floor(Math.random() * 2000);
    const probe = net.createServer();
    const ok = await new Promise((res) => {
      probe.once('error', () => res(false));
      probe.once('listening', () => res(true));
      probe.listen(port, '127.0.0.1');
    });
    await new Promise((res) => probe.close(res));
    if (ok) return port;
  }
  throw new Error('no free port in 45000-46999');
}

async function listenRandom(opts) {
  const port = await freePort();
  const srv = createMultiServer({ ...opts, port, host: '127.0.0.1' });
  await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
  return srv;
}

(async () => {
  // ---------- C/09：显式 COLLATE bin 敏感，默认 CI 不变 ----------------------
  await t('audit12 C/09 显式 bin 排序规则列 UNIQUE/WHERE 大小写敏感且 schema 留存标记', async () => {
    const db = new Database(':memory:');
    try {
      await executeSQL(db, `CREATE TABLE s (id INT PRIMARY KEY, email VARCHAR(50) UNIQUE COLLATE utf8mb4_bin)`);
      await executeSQL(db, `INSERT INTO s VALUES (1, 'A@X.com')`);
      // bin：大小写变体不冲突，第二条应落库成功
      await executeSQL(db, `INSERT INTO s VALUES (2, 'a@x.com')`);
      const rows = (await executeSQL(db, `SELECT id, email FROM s ORDER BY id`)).rows;
      assert.strictEqual(rows.length, 2, 'bin 列上大小写变体应共存');

      const schema = await db.getTableSchema('s');
      assert.strictEqual(schema.email.collation, 'utf8mb4_bin', 'schema 应留存 collation 标记');

      // bin WHERE：等值按字节敏感，只命中精确小写那一行
      const eq = (await executeSQL(db, `SELECT id FROM s WHERE email = 'a@x.com'`)).rows;
      assert.deepStrictEqual(eq.map(r => r[0]), [2], 'bin 等值不应命中大小写变体');

      // 默认 CI 对照：不带 COLLATE，变体唯一冲突 1062，等值不区分大小写
      const db2 = new Database(':memory:');
      try {
        await executeSQL(db2, `CREATE TABLE u (id INT PRIMARY KEY, email VARCHAR(50) UNIQUE)`);
        await executeSQL(db2, `INSERT INTO u VALUES (1, 'Apple@X.com')`);
        let dup = null;
        try { await executeSQL(db2, `INSERT INTO u VALUES (2, 'apple@x.com')`); }
        catch (e) { dup = e.code; }
        assert.strictEqual(dup, 1062, '默认 CI 唯一校验应折叠大小写并判重');
        const ciHit = (await executeSQL(db2, `SELECT id FROM u WHERE email = 'apple@x.com'`)).rows;
        assert.deepStrictEqual(ciHit.map(r => r[0]), [1], '默认 CI 等值应不区分大小写');
      } finally {
        await db2.stop?.();
      }
    } finally {
      await db.stop?.();
    }
  });

  // ---------- D/05：跨协议 _id 不泄漏为 SQL 列，SQL 行兜底 _id ----------------
  if (!mongoAvailable) {
    console.log('skipped: mongodb / mysql2 驱动不在 NODE_PATH，D/05 用例跳过');
  } else {
    await t('audit12 D/05 Mongo 文档 _id 不进 SQL 结果集，SQL 写入行经 Mongo 读取带兜底 _id', async () => {
      const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
      const port = srv.address.port;
      let mp = null;
      let mc = null;
      try {
        mp = await mysql.createPool({ host: '127.0.0.1', port, user: 'root', connectionLimit: 2 });
        mc = new mongo.MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`);
        await mc.connect();
        const mcol = mc.db('default').collection('gid');

        await mcol.insertMany([{ n: 1, label: 'a' }, { n: 2, label: 'b' }]);

        const [sqlRows] = await mp.query('SELECT * FROM gid ORDER BY n');
        assert.ok(sqlRows.length === 2, 'SQL 应返回 Mongo 写入的两行');
        const cols = Object.keys(sqlRows[0]);
        assert.ok(!cols.includes('_id'), `SQL 结果集不应暴露保留列 _id，实际列：${JSON.stringify(cols)}`);
        assert.deepStrictEqual(cols.slice().sort(), ['label', 'n'], `SQL 列应为业务列，实际：${JSON.stringify(cols)}`);

        await mp.query("INSERT INTO gid (n, label) VALUES (3, 'c')");
        const mongoRows = await mcol.find({}).toArray();
        assert.strictEqual(mongoRows.length, 3);
        for (const doc of mongoRows) {
          assert.ok(doc._id !== undefined && doc._id !== null, '每条回读文档都应带有 _id');
        }
        const third = mongoRows.find(d => d.n === 3);
        assert.ok(third && third._id !== undefined, 'SQL 路径落库行回 Mongo 读取应带兜底 _id');
      } finally {
        if (mc) await mc.close();
        if (mp) await mp.end();
        await new Promise((res) => srv.close(res));
      }
    });
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
