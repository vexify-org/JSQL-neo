/*
 * audit10 G4 回归测试：MySQL execute IN 数组 / Mongo upsert _id /
 * PG LIMIT-OFFSET 占位符 / PG $1::cast / PG 多语句结果数组。
 *
 * 承载缺陷：
 *   #668 mysql2 execute() 二进制预处理下 IN (?) 数组参数不展开，静默返回空；
 *   #669 Mongo upsert（update / findAndModify）插入文档不生成 _id、upsertedId 为 null；
 *   #670 PG 扩展协议 LIMIT $1 OFFSET $2 绑定占位符在解析期被拒（42601）；
 *   #671 PG $1::int 显式类型转换被命名占位符扫描误判（XX000）；
 *   #672 PG 简单协议多语句结果需归并为结果对象数组，每条语句 rows 可被填充。
 *
 * 全部经真实驱动（mysql2 / pg / mongodb）直连本机起的多协议服务断言外部可观测行为；
 * 驱动不在 NODE_PATH 时整组 skip（不计失败）。
 */
const assert = require('assert');
const { createMultiServer } = require('../lib/multiserver');

let mysql = null;
let pg = null;
let mongodb = null;
let driversAvailable = true;
try {
  mysql = require('mysql2/promise');
  pg = require('pg');
  mongodb = require('mongodb');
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

(async () => {
  if (!driversAvailable) {
    console.log('skipped: mysql2 / pg / mongodb 驱动不在 NODE_PATH，整组跳过');
    console.log('0 passed, 0 failed');
    process.exit(0);
  }

  const srv = createMultiServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
  await new Promise((r) => srv.listen(r));
  const port = srv.address.port;
  const base = { host: '127.0.0.1', port, user: 'root', password: '' };

  try {
    // ---------- #668：execute() 预处理路径与 query() 一样展开 IN 数组；标量不误展开 ----------
    await t('audit10 #668 execute() IN (?) 数组展开与 query() 一致，等值标量照常命中', async () => {
      const c = await mysql.createConnection(base);
      try {
        await c.query('CREATE DATABASE IF NOT EXISTS probe_g4_my');
        await c.query('USE probe_g4_my');
        await c.query('CREATE TABLE IF NOT EXISTS u1 (id INT, val INT)');
        await c.query('INSERT INTO u1 VALUES (1,11),(2,21),(3,30)');

        const q = await c.query('SELECT id, val FROM u1 WHERE id IN (?)', [[1, 3]]);
        const e = await c.execute('SELECT id, val FROM u1 WHERE id IN (?)', [[1, 3]]);
        assert.deepStrictEqual(q[0].map((r) => r.id).sort((a, b) => a - b), [1, 3]);
        // 修复后 execute 的数组绑定必须与文本 query 等价，命中 id 1、3 两行
        assert.deepStrictEqual(e[0].map((r) => r.id).sort((a, b) => a - b), [1, 3]);

        // 标量参数不被误展开：等值绑定仍只命中 id=2
        const eq = await c.execute('SELECT id, val FROM u1 WHERE id = ?', [2]);
        assert.deepStrictEqual(eq[0].map((r) => r.id), [2]);
      } finally {
        await c.end();
      }
    });

    // ---------- #669：upsert 新文档兜底生成 _id，upsertedId 非空，重复 upsert 不重复插入 ----------
    await t('audit10 #669 upsert 新文档含 _id 且 upsertedId 非空，findAndModify 同口径，重复 upsert 不产生第二条', async () => {
      const cl = new mongodb.MongoClient(`mongodb://127.0.0.1:${port}/probe_g4_mongo`);
      await cl.connect();
      try {
        const col = cl.db('probe_g4_mongo').collection('u1');
        await col.deleteMany({});

        const res = await col.updateOne({ name: 'nobody' }, { $set: { v: 1, cat: 'g' } }, { upsert: true });
        assert(res.upsertedId != null, 'updateOne upsertedId 必须非空');
        const doc = await col.findOne({ name: 'nobody' });
        assert(doc && doc._id !== undefined, '落库文档必须带 _id');

        // 重复 upsert 同一查询条件不得产生第二条文档
        await col.updateOne({ name: 'nobody' }, { $set: { v: 2 } }, { upsert: true });
        const all = await col.find({}).toArray();
        assert.strictEqual(all.length, 1, '重复 upsert 后仍只有一条文档');

        // findAndModify（findOneAndUpdate）upsert 路径同样兜底生成 _id
        const fm = await col.findOneAndUpdate({ name: 'fz' }, { $set: { a: 9 } }, { upsert: true, returnDocument: 'after' });
        const fmDoc = fm.value || fm;
        assert(fmDoc && fmDoc._id !== undefined, 'findOneAndUpdate 新文档必须带 _id');
      } finally {
        await cl.close();
      }
    });

    // ---------- #670：LIMIT $1 OFFSET $2 扩展协议绑定在解析期被接受 ----------
    await t('audit10 #670 LIMIT $1 OFFSET $2 绑定占位符返回分页行，不再 42601', async () => {
      const c = new pg.Client({ ...base, database: 'probe_g4_pg' });
      await c.connect();
      try {
        await c.query('CREATE TABLE IF NOT EXISTS pl2 (id INT, name VARCHAR(10))');
        await c.query("INSERT INTO pl2 VALUES (1,'a'),(2,'b'),(3,'c'),(4,'d')");

        const r = await c.query('SELECT id, name FROM pl2 ORDER BY id LIMIT $1 OFFSET $2', [2, 0]);
        assert.deepStrictEqual(r.rows.map((x) => Number(x.id)), [1, 2]);

        const lit = await c.query('SELECT id, name FROM pl2 ORDER BY id LIMIT 2 OFFSET 0');
        assert.deepStrictEqual(lit.rows.map((x) => Number(x.id)), [1, 2]);
      } finally {
        await c.end();
      }
    });

    // ---------- #671：$1::int 显式 cast 不再被当成命名参数 :int 拒绝 ----------
    await t('audit10 #671 $1::int 显式类型转换正常返回值', async () => {
      const c = new pg.Client({ ...base, database: 'probe_g4_pg' });
      await c.connect();
      try {
        const r = await c.query('SELECT $1::int AS x', [7]);
        assert.strictEqual(Number(r.rows[0].x), 7);
      } finally {
        await c.end();
      }
    });

    // ---------- #672：简单协议多语句归并为结果对象数组，每条语句 rows 可填充 ----------
    await t('audit10 #672 多语句简单查询返回结果对象数组，逐条 rows 可读取', async () => {
      const c = new pg.Client({ ...base, database: 'probe_g4_pg' });
      await c.connect();
      try {
        const multi = await c.query('SELECT 1 AS a; SELECT 2 AS b');
        assert(Array.isArray(multi), '多语句结果必须是结果对象数组');
        assert.strictEqual(multi.length, 2);
        const firstCol = (row) => row[Object.keys(row)[0]];
        assert.deepStrictEqual(multi.map((r) => Number(firstCol(r.rows[0]))), [1, 2]);
      } finally {
        await c.end();
      }
    });
  } finally {
    await new Promise((r) => srv.close(r));
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
