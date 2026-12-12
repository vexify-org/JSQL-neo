// audit15 pr05 回归测试：Mongo 聚合累加器表达式参数 / 旧式位置符 $ / $push $sort /
// $pullAll / TTL expireAfterSeconds。
// Mongo 用例走真实 socket（同进程起 multi server，端口 3670–3675）；驱动不可用时
// Mongo 用例整体 skip（不计失败），nedb 兼容层用例不依赖驱动照常执行。
const assert = require('assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');

let mongo = null;
try { mongo = require('mongodb'); }
catch (e) {
  try { mongo = require('/home/user/Doubao/chats/38455305058274562/audit10/drivers/node_modules/mongodb'); }
  catch (e2) { mongo = null; }
}
const { Datastore } = require(path.join(ROOT, 'lib', 'nedb_compat'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

async function boot(port) {
  const { createMultiServer } = require(path.join(ROOT, 'index.js'));
  const srv = await createMultiServer({ port, noAuth: true, dataDir: ':memory:' });
  await new Promise(r => srv.listen(r));
  const client = new mongo.MongoClient(`mongodb://127.0.0.1:${port}/probe`,
    { directConnection: true, serverSelectionTimeoutMS: 3000 });
  await client.connect();
  return { srv, client, db: client.db('probe') };
}

const groupById = (rows) => Object.fromEntries(rows.map(r => [r._id, r]));

(async () => {
  // ------------------------------------------------------------
  // E-01：$group 累加器参数为聚合表达式对象时整列丢弃
  // ------------------------------------------------------------
  await t('E-01 $sum{$multiply} / $push{doc} / $avg{$add} / $min 表达式参数正确求值', async () => {
    if (!mongo) { console.log('  (skip: mongodb 驱动不可用)'); return; }
    const { srv, client, db } = await boot(3670);
    try {
      const g = db.collection('sales');
      await g.insertMany([
        { cat: 'a', item: 'x', qty: 2, price: 10 },
        { cat: 'a', item: 'y', qty: 3, price: 4 },
        { cat: 'b', item: 'z', qty: 1, price: 100 },
      ]);
      const r = await g.aggregate([{
        $group: {
          _id: '$cat',
          total: { $sum: { $multiply: ['$qty', '$price'] } },
          pushed: { $push: { name: '$item', q: '$qty' } },
          avgQty: { $avg: { $add: ['$qty', 1] } },
          minPrice: { $min: '$price' },
        },
      }]).toArray();
      const by = groupById(r);
      assert.deepStrictEqual(by.a.total, 32, 'a 组 $sum 乘积和应为 32: ' + JSON.stringify(by.a));
      assert.deepStrictEqual(by.a.pushed, [{ name: 'x', q: 2 }, { name: 'y', q: 3 }]);
      assert.deepStrictEqual(by.a.avgQty, 3.5, 'a 组 $avg($qty+1) 应为 3.5');
      assert.deepStrictEqual(by.a.minPrice, 4);
      assert.deepStrictEqual(by.b.total, 100);
      assert.deepStrictEqual(by.b.pushed, [{ name: 'z', q: 1 }]);
      assert.deepStrictEqual(by.b.avgQty, 2);
      assert.deepStrictEqual(by.b.minPrice, 100);
    } finally { await client.close(); srv.close(); }
  });

  await t('E-01 回归：字段引用字符串形参（$sum:\'$qty\'）仍按字段累加', async () => {
    if (!mongo) { console.log('  (skip: mongodb 驱动不可用)'); return; }
    const { srv, client, db } = await boot(3670);
    try {
      const g = db.collection('qty');
      await g.insertMany([{ cat: 'a', qty: 2 }, { cat: 'a', qty: 3 }, { cat: 'b', qty: 1 }]);
      const r = await g.aggregate([{ $group: { _id: '$cat', s: { $sum: '$qty' } } }]).toArray();
      const by = groupById(r);
      assert.strictEqual(by.a.s, 5);
      assert.strictEqual(by.b.s, 1);
    } finally { await client.close(); srv.close(); }
  });

  // ------------------------------------------------------------
  // E-02：旧式位置符 items.$.qty 更新定位到查询命中的数组元素
  // ------------------------------------------------------------
  await t('E-02 裸 $ 位置符更新命中元素（matched 1 / modified 1，目标元素改写）', async () => {
    if (!mongo) { console.log('  (skip: mongodb 驱动不可用)'); return; }
    const { srv, client, db } = await boot(3671);
    try {
      const p = db.collection('items');
      await p.insertOne({ items: [{ sku: 'a', qty: 1 }, { sku: 'b', qty: 2 }] });
      const res = await p.updateOne({ 'items.sku': 'b' }, { $set: { 'items.$.qty': 99 } });
      assert.strictEqual(res.matchedCount, 1);
      assert.strictEqual(res.modifiedCount, 1);
      const rows = await p.find().toArray();
      assert.deepStrictEqual(rows[0].items, [{ sku: 'a', qty: 1 }, { sku: 'b', qty: 99 }]);
    } finally { await client.close(); srv.close(); }
  });

  await t('E-02 反向：查询未命中任何数组元素时不报错、不改写（modified 0）', async () => {
    if (!mongo) { console.log('  (skip: mongodb 驱动不可用)'); return; }
    const { srv, client, db } = await boot(3671);
    try {
      const p = db.collection('items2');
      await p.insertOne({ items: [{ sku: 'a', qty: 1 }, { sku: 'b', qty: 2 }] });
      const res = await p.updateOne({ 'items.sku': 'zzz' }, { $set: { 'items.$.qty': 99 } });
      assert.strictEqual(res.matchedCount, 0);
      assert.strictEqual(res.modifiedCount, 0);
      const rows = await p.find().toArray();
      assert.deepStrictEqual(rows[0].items, [{ sku: 'a', qty: 1 }, { sku: 'b', qty: 2 }]);
    } finally { await client.close(); srv.close(); }
  });

  await t('E-02 回归：普通下标路径 $set 与现代 $[] 位置更新不受影响', async () => {
    if (!mongo) { console.log('  (skip: mongodb 驱动不可用)'); return; }
    const { srv, client, db } = await boot(3671);
    try {
      const p = db.collection('items3');
      await p.insertOne({ items: [{ sku: 'a', qty: 1 }, { sku: 'b', qty: 2 }] });
      await p.updateOne({}, { $set: { 'items.0.qty': 7 } });
      const rows = await p.find().toArray();
      assert.strictEqual(rows[0].items[0].qty, 7);
      await p.updateMany({}, { $set: { 'items.$[].qty': 0 } });
      const rows2 = await p.find().toArray();
      assert.deepStrictEqual(rows2[0].items.map(x => x.qty), [0, 0]);
    } finally { await client.close(); srv.close(); }
  });

  // ------------------------------------------------------------
  // E-04：$push 的 $sort 修饰符（标量方向 / 字段映射）
  // ------------------------------------------------------------
  await t('E-04 $sort:1 拼接后整组升序；$sort:-1 降序', async () => {
    if (!mongo) { console.log('  (skip: mongodb 驱动不可用)'); return; }
    const { srv, client, db } = await boot(3672);
    try {
      const asc = db.collection('tagsAsc');
      await asc.insertOne({ tags: [3, 1, 2] });
      await asc.updateOne({}, { $push: { tags: { $each: [5, 0], $sort: 1 } } });
      assert.deepStrictEqual((await asc.find().toArray())[0].tags, [0, 1, 2, 3, 5]);

      const desc = db.collection('tagsDesc');
      await desc.insertOne({ tags: [3, 1, 2] });
      await desc.updateOne({}, { $push: { tags: { $each: [5, 0], $sort: -1 } } });
      assert.deepStrictEqual((await desc.find().toArray())[0].tags, [5, 3, 2, 1, 0]);
    } finally { await client.close(); srv.close(); }
  });

  await t('E-04 对象数组按字段映射 $sort:{v:1} 排序', async () => {
    if (!mongo) { console.log('  (skip: mongodb 驱动不可用)'); return; }
    const { srv, client, db } = await boot(3672);
    try {
      const p = db.collection('objs');
      await p.insertOne({ list: [{ v: 3 }, { v: 1 }] });
      await p.updateOne({}, { $push: { list: { $each: [{ v: 0 }], $sort: { v: 1 } } } });
      assert.deepStrictEqual((await p.find().toArray())[0].list, [{ v: 0 }, { v: 1 }, { v: 3 }]);
    } finally { await client.close(); srv.close(); }
  });

  await t('E-04 回归：$sort 与 $slice 叠加时先排序再裁剪', async () => {
    if (!mongo) { console.log('  (skip: mongodb 驱动不可用)'); return; }
    const { srv, client, db } = await boot(3672);
    try {
      const p = db.collection('sliceSort');
      await p.insertOne({ tags: [3, 1, 2] });
      await p.updateOne({}, { $push: { tags: { $each: [5, 0], $sort: 1, $slice: 3 } } });
      assert.deepStrictEqual((await p.find().toArray())[0].tags, [0, 1, 2]);
    } finally { await client.close(); srv.close(); }
  });

  // ------------------------------------------------------------
  // E-05：$pullAll 逐值深相等移除列表元素（Mongo 路径 + nedb 兼容层）
  // ------------------------------------------------------------
  await t('E-05 Mongo 路径 $pullAll 移除等于给定列表的全部元素', async () => {
    if (!mongo) { console.log('  (skip: mongodb 驱动不可用)'); return; }
    const { srv, client, db } = await boot(3673);
    try {
      const m = db.collection('arr');
      await m.insertOne({ arr: [1, 2, 3, 4, 2] });
      await m.updateOne({}, { $pullAll: { arr: [2, 4] } });
      assert.deepStrictEqual((await m.find().toArray())[0].arr, [1, 3]);
    } finally { await client.close(); srv.close(); }
  });

  await t('E-05 nedb 兼容层 $pullAll 同口径过滤', async () => {
    const ds = new Datastore({ filename: ':memory:' });
    await ds.loadDatabase();
    await ds.insert({ arr: [1, 2, 3, 4, 2] });
    await ds.update({}, { $pullAll: { arr: [2, 4] } }, {});
    const rows = await ds.find({}).toArray();
    assert.deepStrictEqual(rows[0].arr, [1, 3]);
    await ds.stop();
  });

  await t('E-05 反向：待移除值不存在时数组原样保留；对象元素按深相等移除', async () => {
    const ds = new Datastore({ filename: ':memory:' });
    await ds.loadDatabase();
    await ds.insert({ arr: [1, 2, 3] });
    await ds.update({}, { $pullAll: { arr: [99] } }, {});
    assert.deepStrictEqual((await ds.find({}).toArray())[0].arr, [1, 2, 3]);

    await ds.insert({ arr: [{ tags: ['a'] }, { tags: ['b'] }] });
    await ds.update({}, { $pullAll: { arr: [{ tags: ['b'] }] } }, { multi: true });
    const rows = await ds.find({}).toArray();
    const obj = rows.find(r => Array.isArray(r.arr) && typeof r.arr[0] === 'object');
    assert.deepStrictEqual(obj.arr, [{ tags: ['a'] }]);
    await ds.stop();
  });

  // ------------------------------------------------------------
  // E-06：TTL 索引 expireAfterSeconds 登记 / 回传 / 过期过滤
  // ------------------------------------------------------------
  await t('E-06 listIndexes 回传 expireAfterSeconds；无该选项的索引不带此字段', async () => {
    if (!mongo) { console.log('  (skip: mongodb 驱动不可用)'); return; }
    const { srv, client, db } = await boot(3674);
    try {
      const t = db.collection('events');
      await t.insertOne({ ts: new Date() });
      await t.createIndex({ ts: 1 }, { name: 'ts_ttl', expireAfterSeconds: 3600 });
      const idx = await t.listIndexes().toArray();
      const ttl = idx.find(i => i.name === 'ts_ttl');
      assert(ttl, '应存在 ts_ttl 索引: ' + JSON.stringify(idx));
      assert.strictEqual(ttl.expireAfterSeconds, 3600);
      const idIdx = idx.find(i => i.name === '_id_');
      assert.strictEqual(idIdx.expireAfterSeconds, undefined);
    } finally { await client.close(); srv.close(); }
  });

  await t('E-06 读路径过滤已过期文档，未过期文档保留', async () => {
    if (!mongo) { console.log('  (skip: mongodb 驱动不可用)'); return; }
    const { srv, client, db } = await boot(3674);
    try {
      const t = db.collection('ttlDocs');
      await t.createIndex({ ts: 1 }, { name: 'ts_ttl', expireAfterSeconds: 60 });
      const expired = new Date(Date.now() - 7200 * 1000);
      const recent = new Date();
      await t.insertMany([{ ts: expired, tag: 'old' }, { ts: recent, tag: 'new' }]);
      const rows = await t.find().toArray();
      assert.strictEqual(rows.length, 1, '过期文档应被读路径过滤: ' + JSON.stringify(rows));
      assert.strictEqual(rows[0].tag, 'new');
    } finally { await client.close(); srv.close(); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
