/* audit20 S6 回归测试：Mongo 线协议 + Mongo API/驱动 14 条缺陷（A20-S6-01..14）
 *
 * 运行：NODE_PATH=/home/user/Doubao/chats/38455305058274562/audit10/drivers/node_modules node test/audit20-s6.test.js
 * 驱动不在 NODE_PATH 时回退审计工作区共享驱动目录；直连 _dispatch 用例不依赖驱动。
 */
const assert = require('assert');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { createMultiServer } = require(path.join(ROOT, 'lib', 'multiserver.js'));
const { createMongoServer } = require(path.join(ROOT, 'lib', 'mongo_server.js'));

// --- 真实驱动解析：先走 NODE_PATH / 安装目录，再回退审计工作区共享驱动目录 ---
let mongodb = null;
try {
  mongodb = require('mongodb');
} catch (e) {
  const fallback = '/home/user/Doubao/chats/38455305058274562/audit10/drivers/node_modules';
  if (fs.existsSync(fallback)) module.paths.push(fallback);
  try { mongodb = require('mongodb'); } catch (e2) { mongodb = null; }
}

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function listenMulti(dataDir) {
  const port = await freePort();
  const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: dataDir || ':memory:', noAuth: true });
  await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
  return srv;
}

async function listenMongo() {
  const port = await freePort();
  const srv = createMongoServer({ port, host: '127.0.0.1', noAuth: true, dataDir: ':memory:' });
  await new Promise((res) => srv.listen(res));
  return srv;
}

async function connectDriver(port, dbName) {
  const client = new mongodb.MongoClient(`mongodb://127.0.0.1:${port}/${dbName}?directConnection=true`);
  await client.connect();
  return client;
}

(async () => {
  // ---------- A20-S6-01：Mongo 索引定义重启后持久化，唯一约束不丢失 ----------
  await t('A20-S6-01 唯一/二级索引随集合持久化，重启后重复键仍被 11000 拦截', async () => {
    if (!mongodb) return console.log('  skipped: mongodb 驱动不在路径');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s6-01-'));
    let srv = await listenMulti(dir);
    try {
      let client = await connectDriver(srv.port, 's601');
      const coll = client.db('s601').collection('uniq');
      await coll.insertOne({ email: 'a@x' });
      await coll.createIndex({ email: 1 }, { unique: true });
      let names = (await coll.listIndexes().toArray()).map((x) => x.name);
      assert.ok(names.includes('email_1'), `重启前应有 email_1: ${names}`);
      await client.close();
      await new Promise((r) => srv.close(r));

      // 同目录重启
      srv = await listenMulti(dir);
      client = await connectDriver(srv.port, 's601');
      const coll2 = client.db('s601').collection('uniq');
      names = (await coll2.listIndexes().toArray()).map((x) => x.name);
      assert.ok(names.includes('email_1'), `重启后仍应有 email_1: ${names}`);
      let dup = null;
      try { await coll2.insertOne({ email: 'a@x' }); } catch (e) { dup = e.code; }
      assert.strictEqual(dup, 11000, `重启后重复 email 应被 11000 拦截，ACTUAL=${dup}`);
      await client.close();
    } finally {
      await new Promise((r) => srv.close(r));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
    }
  });

  // ---------- A20-S6-02：Int64/Decimal128 等值/范围/$in 查询 ----------
  await t('A20-S6-02 Long/Decimal128 等值/范围/$in 查询正确命中', async () => {
    if (!mongodb) return console.log('  skipped: mongodb 驱动不在路径');
    const srv = await listenMulti(':memory:');
    try {
      const client = await connectDriver(srv.port, 's602');
      const c = client.db('s602').collection('longs');
      await c.deleteMany({});
      const Long = mongodb.Long, Decimal128 = mongodb.Decimal128;
      await c.insertMany([
        { _id: 1, lng: Long.fromString('9007199254740993'), dec: new Decimal128('10.5') },
        { _id: 2, lng: Long.fromString('5'), dec: new Decimal128('2.5') },
      ]);
      const ids = async (f) => (await c.find(f).toArray()).map((r) => r._id).join(',');
      assert.strictEqual(await ids({ lng: Long.fromString('5') }), '2');
      assert.strictEqual(await ids({ lng: { $gt: Long.fromString('100') } }), '1');
      assert.strictEqual(await ids({ lng: { $lt: Long.fromString('100') } }), '2');
      assert.strictEqual(await ids({ lng: { $gte: Long.fromString('100') } }), '1');
      assert.strictEqual(await ids({ lng: { $lte: Long.fromString('100') } }), '2');
      assert.strictEqual(await ids({ lng: { $in: [Long.fromString('5')] } }), '2');
      assert.strictEqual(await ids({ dec: { $gt: new Decimal128('5') } }), '1');
      assert.strictEqual(await ids({ dec: new Decimal128('2.5') }), '2');
      await client.close();
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-03：$divide 除零返回 null ----------
  await t('A20-S6-03 $divide 除零返回 null，不按除数 1 兜底', async () => {
    if (!mongodb) return console.log('  skipped: mongodb 驱动不在路径');
    const srv = await listenMulti(':memory:');
    try {
      const client = await connectDriver(srv.port, 's603');
      const c = client.db('s603').collection('d');
      await c.deleteMany({});
      await c.insertOne({ a: 6 });
      const rows = await c.aggregate([{ $project: { d: { $divide: ['$a', 0] }, ok: { $divide: ['$a', 2] } } }]).toArray();
      assert.strictEqual(rows[0].d, null);
      assert.strictEqual(rows[0].ok, 3);
      await client.close();
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-04：$concat 遇 null 返回 null ----------
  await t('A20-S6-04 $concat 任一操作数 null 时整体返回 null', async () => {
    if (!mongodb) return console.log('  skipped: mongodb 驱动不在路径');
    const srv = await listenMulti(':memory:');
    try {
      const client = await connectDriver(srv.port, 's604');
      const c = client.db('s604').collection('c');
      await c.deleteMany({});
      await c.insertOne({ a: 'Hello', x: null });
      const rows = await c.aggregate([{ $project: { s: { $concat: ['$a', '-', '$x'] } } }]).toArray();
      assert.strictEqual(rows[0].s, null);
      await client.close();
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-05：部分唯一索引 partialFilterExpression 生效 ----------
  await t('A20-S6-05 部分唯一索引豁免文档可重复，受约束文档重复被 11000', async () => {
    if (!mongodb) return console.log('  skipped: mongodb 驱动不在路径');
    const srv = await listenMulti(':memory:');
    try {
      const client = await connectDriver(srv.port, 's605');
      const c = client.db('s605').collection('partial');
      await c.deleteMany({});
      await c.createIndex({ email: 1 }, { unique: true, partialFilterExpression: { v: { $gt: 5 } } });
      await c.insertOne({ email: 'x@y', v: 1 });
      let exempt = null;
      try { await c.insertOne({ email: 'x@y', v: 2 }); } catch (e) { exempt = e.code; }
      assert.strictEqual(exempt, null, `豁免重复 email 应允许插入，ACTUAL=${exempt}`);
      await c.insertOne({ email: 'z@y', v: 10 });
      let constrained = null;
      try { await c.insertOne({ email: 'z@y', v: 11 }); } catch (e) { constrained = e.code; }
      assert.strictEqual(constrained, 11000, `受约束重复 email 应被 11000，ACTUAL=${constrained}`);
      await client.close();
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-06：schemaless 集合同字段跨类型可落库 ----------
  await t('A20-S6-06 Mongo 集合同字段标量/数组/对象/字符串跨类型不被 1292 拒绝', async () => {
    if (!mongodb) return console.log('  skipped: mongodb 驱动不在路径');
    const srv = await listenMulti(':memory:');
    try {
      const client = await connectDriver(srv.port, 's606');
      const db = client.db('s606');
      const a = db.collection('mixed_a');
      await a.deleteMany({});
      await a.insertOne({ v: 'scalar' });
      await a.insertOne({ v: [1, 2] });
      assert.strictEqual(await a.countDocuments({}), 2);

      const c2 = db.collection('mixed_c');
      await c2.deleteMany({});
      await c2.insertOne({ v: 'scalar' });
      await c2.insertOne({ v: { x: 1 } });
      assert.strictEqual(await c2.countDocuments({}), 2);

      const d = db.collection('mixed_d');
      await d.deleteMany({});
      await d.insertOne({ v: 5 });
      await d.insertOne({ v: 'five' });
      assert.strictEqual(await d.countDocuments({}), 2);
      await client.close();
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-07：count skip 非法参数校验 ----------
  await t('A20-S6-07 count 命令 skip 负数/非整数回 code 2 错误，不静默置 0', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'c', $db: 'test', documents: [1, 2, 3].map((i) => ({ _id: i })) });
      const neg = await srv._dispatch('count', { count: 'c', $db: 'test', query: {}, skip: -2 });
      assert.strictEqual(neg.ok, 0);
      assert.strictEqual(neg.code, 2);
      const str = await srv._dispatch('count', { count: 'c', $db: 'test', query: {}, skip: 'x' });
      assert.strictEqual(str.ok, 0);
      assert.strictEqual(str.code, 2);
      const fNeg = await srv._dispatch('find', { find: 'c', $db: 'test', filter: {}, skip: -1 });
      assert.strictEqual(fNeg.ok, 0);
      assert.strictEqual(fNeg.code, 2);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-08：握手回包公告 compression ----------
  await t('A20-S6-08 hello/ismaster 回包公告 compression: [zlib]', async () => {
    const srv = await listenMongo();
    try {
      for (const cmd of ['hello', 'ismaster']) {
        const r = await srv._dispatch(cmd, { [cmd]: 1, $db: 'admin' });
        assert.ok(Array.isArray(r.compression) && r.compression.includes('zlib'),
          `${cmd} 回包应含 compression:['zlib']，ACTUAL=${JSON.stringify(r.compression)}`);
      }
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-09：未知算子/$text/$where 显式报错 ----------
  await t('A20-S6-09 未知查询算子/$text/$where 报错（code 2），不 vacuous 命中全表', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'u', $db: 'test', documents: [{ v: 1 }, { v: 2 }] });
      const expectErr = async (body) => {
        let reply = null;
        try { reply = await srv._dispatch('find', body); }
        catch (e) { assert.strictEqual(e.code, 2, `应回 code 2，ACTUAL=${e.code}`); return; }
        assert.strictEqual(reply.ok, 0, `应报错，ACTUAL=${JSON.stringify(reply)}`);
        assert.strictEqual(reply.code, 2);
      };
      await expectErr({ find: 'u', $db: 'test', filter: { v: { $frobnicate: 1 } } });
      await expectErr({ find: 'u', $db: 'test', filter: { $text: { $search: 'x' } } });
      await expectErr({ find: 'u', $db: 'test', filter: { $where: 'this.v > 1' } });
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-10：getMore 自带 batchSize 覆盖游标登记值 ----------
  await t('A20-S6-10 getMore batchSize 覆盖 find 登记批量，本批只取 1 条', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'c', $db: 'test', documents: [1, 2, 3, 4, 5].map((i) => ({ _id: i, v: i })) });
      const f = await srv._dispatch('find', { find: 'c', $db: 'test', filter: {}, batchSize: 2 });
      const cid = f.cursor.id;
      assert.strictEqual(f.cursor.firstBatch.length, 2);
      const g1 = await srv._dispatch('getMore', { getMore: cid, $db: 'test', collection: 'c', batchSize: 1 });
      assert.strictEqual(g1.cursor.nextBatch.length, 1);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-11：renameCollection/collStats/dbStats/explain 基础命令 ----------
  await t('A20-S6-11 renameCollection/collStats/dbStats/explain 不再回 59 未知命令', async () => {
    const srv = await listenMongo();
    try {
      await srv._dispatch('insert', { insert: 'c', $db: 'test', documents: [{ _id: 1 }] });
      const rename = await srv._dispatch('renameCollection', { renameCollection: 'test.c', to: 'test.d', $db: 'test' });
      assert.strictEqual(rename.ok, 1, `renameCollection 应 ok:1，ACTUAL=${JSON.stringify(rename)}`);
      const after = await srv._dispatch('find', { find: 'd', $db: 'test', filter: {} });
      assert.strictEqual(after.cursor.firstBatch.length, 1, 'rename 后目标集合应有 1 条文档');

      const collStats = await srv._dispatch('collStats', { collStats: 'd', $db: 'test' });
      assert.strictEqual(collStats.ok, 1);
      assert.strictEqual(collStats.count, 1);
      const dbStats = await srv._dispatch('dbStats', { dbStats: 1, $db: 'test' });
      assert.strictEqual(dbStats.ok, 1);
      assert.ok(typeof dbStats.collections === 'number');
      const explain = await srv._dispatch('explain', { explain: { find: 'd', filter: {} }, $db: 'test' });
      assert.strictEqual(explain.ok, 1);
      assert.ok(explain.queryPlanner);
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-12：listCollections filter / nameOnly ----------
  await t('A20-S6-12 listCollections 按 filter.name 收敛，nameOnly 仅回 name/type', async () => {
    if (!mongodb) return console.log('  skipped: mongodb 驱动不在路径');
    const srv = await listenMulti(':memory:');
    try {
      const client = await connectDriver(srv.port, 's612');
      const db = client.db('s612');
      await db.collection('alpha').insertOne({});
      await db.collection('beta').insertOne({});
      await db.collection('gamma').insertOne({});
      const filtered = await db.listCollections({ name: 'alpha' }).toArray();
      assert.deepStrictEqual(filtered.map((x) => x.name), ['alpha']);
      const nameOnly = await db.listCollections({}, { nameOnly: true }).toArray();
      for (const entry of nameOnly) {
        assert.deepStrictEqual(Object.keys(entry).sort(), ['name', 'type'].sort(),
          `nameOnly 仅应含 name/type，ACTUAL=${Object.keys(entry)}`);
      }
      await client.close();
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-13：listIndexes 回显 unique/sparse/partialFilterExpression ----------
  await t('A20-S6-13 listIndexes 回显 unique/sparse/partialFilterExpression 选项', async () => {
    if (!mongodb) return console.log('  skipped: mongodb 驱动不在路径');
    const srv = await listenMulti(':memory:');
    try {
      const client = await connectDriver(srv.port, 's613');
      const c = client.db('s613').collection('ix');
      await c.deleteMany({});
      await c.insertOne({ email: 'a@x', v: 1 });
      await c.createIndex({ email: 1 }, { unique: true, sparse: true, partialFilterExpression: { v: { $gt: 0 } } });
      const li = await c.listIndexes().toArray();
      const idx = li.find((x) => x.name === 'email_1');
      assert.ok(idx, 'listIndexes 应返回 email_1');
      assert.strictEqual(idx.unique, true);
      assert.strictEqual(idx.sparse, true);
      assert.deepStrictEqual(idx.partialFilterExpression, { v: { $gt: 0 } });
      await client.close();
    } finally { await new Promise((r) => srv.close(r)); }
  });

  // ---------- A20-S6-14：未实现聚合表达式显式报错，不透传表达式骨架 ----------
  await t('A20-S6-14 未识别聚合表达式报 40324，不把表达式对象当字段值下发', async () => {
    if (!mongodb) return console.log('  skipped: mongodb 驱动不在路径');
    const srv = await listenMulti(':memory:');
    try {
      const client = await connectDriver(srv.port, 's614');
      const c = client.db('s614').collection('a');
      await c.deleteMany({});
      await c.insertOne({ a: new Date('2024-03-15T08:30:00Z') });
      let err = null;
      try {
        await c.aggregate([{ $project: { f: { $dateToString: { format: '%Y', date: '$a' } } } }]).toArray();
      } catch (e) { err = e; }
      assert.ok(err, '未实现聚合表达式应报错');
      assert.strictEqual(err.code, 40324);
      await client.close();
    } finally { await new Promise((r) => srv.close(r)); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
