/* ---- audit17 PR3：MongoDB 客户端旅程 5 条回归（U5-01/02/03/04/07）
 *
 * 全部走真实 createMultiServer + 官方 mongodb 驱动（TCP 直连）；
 * 驱动不在 NODE_PATH 时整组跳过，不计失败。端口区间 3921–3930。
 */
const path = require('path');
const net = require('net');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const { createMultiServer } = require(path.join(ROOT, 'lib', 'multiserver.js'));

// 驱动按需加载；缺失则用例 skip。
let mongo = null;
try { mongo = require('mongodb'); } catch (e) { mongo = null; }

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + ((e && e.message) || e)); }
}

function freePort() {
  return new Promise((res, rej) => {
    const probe = net.createServer();
    probe.once('error', () => rej(new Error('no free port in 3921-3930')));
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(() => res(port));
    });
  });
}

async function withServer(label, fn) {
  let srv, client;
  try {
    const port = await freePort();
    srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
    await new Promise((r, j) => srv.listen((e) => (e ? j(e) : r())));
    client = new mongo.MongoClient('mongodb://127.0.0.1:' + port + '/audit17pr3?directConnection=true');
    await client.connect();
    await fn(client.db('audit17pr3'));
    passed++; console.log('ok - ' + label);
  } catch (e) {
    failed++; console.error('not ok - ' + label + '\n  ' + ((e && e.message) || e));
  } finally {
    if (client) await client.close();
    if (srv) await new Promise((r) => srv.close(r));
  }
}

(async () => {
  if (!mongo) {
    console.log('  (skip: mongodb 驱动不可用，audit17 pr3 用例跳过)');
    process.exit(0);
  }

  // U5-01：BSON Int64 (>2^53) 无损往返，回读为 Long 实例且数值相等。
  await withServer('U5-01 Int64 无损往返回读 Long', async (db) => {
    const coll = db.collection('u5_long');
    await coll.deleteMany({});
    const src = mongo.Long.fromString('9007199254740993');
    await coll.insertOne({ n: src });
    const back = await coll.findOne({});
    assert.ok(back.n instanceof mongo.Long, 'Int64 回读应为 Long 实例，得到: ' + (back.n && back.n.constructor.name));
    assert.ok(back.n.equals(src), 'Int64 数值必须无损往返: ' + back.n.toString());
    assert.strictEqual(back.n.toString(), '9007199254740993');
  });

  // U5-02：$project 投影值为表达式对象时，未列出的原始字段必须裁剪。
  await withServer('U5-02 $project 表达式投影裁剪未列字段', async (db) => {
    const coll = db.collection('u5_proj');
    await coll.deleteMany({});
    await coll.insertOne({ a: 1, b: 2, c: 3 });
    const rows = await coll.aggregate([{ $project: { name: { $toUpper: '$a' } } }]).toArray();
    assert.strictEqual(rows.length, 1);
    const keys = Object.keys(rows[0]).sort();
    assert.deepStrictEqual(keys, ['_id', 'name'], '未列出字段 b/c 必须被裁剪: ' + JSON.stringify(rows[0]));
    assert.strictEqual(rows[0].name, '1');

    // 既有行为回归：纯 inclusion 投影仍只保留列出字段 + _id。
    const plain = await coll.aggregate([{ $project: { a: 1 } }]).toArray();
    assert.deepStrictEqual(Object.keys(plain[0]).sort(), ['_id', 'a']);
  });

  // U5-03：聚合文档表达式求值（$size/$arrayElemAt/$year/$month/$dayOfMonth/
  // $hour/$minute/$second/$substr/$mod）。
  await withServer('U5-03 聚合表达式求值', async (db) => {
    const coll = db.collection('u5_expr');
    await coll.deleteMany({});
    await coll.insertOne({ tags: [1, 2], when: new Date('2024-03-04T05:06:07Z'), s: 'hello' });
    const rows = await coll.aggregate([{ $project: {
      size: { $size: '$tags' },
      first: { $arrayElemAt: ['$tags', 0] },
      last: { $arrayElemAt: ['$tags', -1] },
      year: { $year: '$when' },
      month: { $month: '$when' },
      day: { $dayOfMonth: '$when' },
      hour: { $hour: '$when' },
      minute: { $minute: '$when' },
      second: { $second: '$when' },
      sub: { $substr: ['$s', 0, 2] },
      subCp: { $substrCP: ['$s', 1, 3] },
      rem: { $mod: [6, 4] },
    } }]).toArray();
    const r = rows[0];
    assert.strictEqual(r.size, 2, '$size');
    assert.strictEqual(r.first, 1, '$arrayElemAt 首元素');
    assert.strictEqual(r.last, 2, '$arrayElemAt 负下标');
    assert.strictEqual(r.year, 2024, '$year');
    assert.strictEqual(r.month, 3, '$month');
    assert.strictEqual(r.day, 4, '$dayOfMonth');
    assert.strictEqual(r.hour, 5, '$hour');
    assert.strictEqual(r.minute, 6, '$minute');
    assert.strictEqual(r.second, 7, '$second');
    assert.strictEqual(r.sub, 'he', '$substr');
    assert.strictEqual(r.subCp, 'ell', '$substrCP');
    assert.strictEqual(r.rem, 2, '$mod 6 % 4');
  });

  // U5-04：数组位置符 `$` 更新必须命中元素并正确计数。
  await withServer('U5-04 位置符 $ 更新命中元素', async (db) => {
    const coll = db.collection('u5_pos');
    await coll.deleteMany({});
    await coll.insertOne({ name: 'n1', scores: [80, 90] });
    const res = await coll.updateOne({ name: 'n1', scores: 90 }, { $set: { 'scores.$': 95 } });
    assert.strictEqual(res.matchedCount, 1, 'matchedCount 应为 1');
    assert.strictEqual(res.modifiedCount, 1, 'modifiedCount 应为 1');
    const doc = await coll.findOne({ name: 'n1' });
    assert.deepStrictEqual(doc.scores, [80, 95], '命中数组元素必须被改写');
  });

  // U5-07：`$ne: null` 不应匹配缺失字段的文档；$eq:null / $exists 语义不变。
  await withServer('U5-07 $ne:null 不匹配缺失字段', async (db) => {
    const coll = db.collection('u5_null');
    await coll.deleteMany({});
    await coll.insertMany([
      { name: 'a', email: 'a@x.com' },
      { name: 'b', email: null },
      { name: 'c' },
    ]);
    const ne = await coll.find({ email: { $ne: null } }).toArray();
    assert.deepStrictEqual(ne.map(d => d.name), ['a'], '$ne:null 不应匹配缺失字段文档');
    const eq = await coll.find({ email: null }).toArray();
    // A21-S6-03：Mongo 标准中 $eq:null 同时匹配显式 null 与字段缺失（b 显式 null、c 缺失）
    assert.deepStrictEqual(eq.map(d => d.name), ['b', 'c'], '$eq:null 匹配显式 null 与缺失字段');
    const ex = await coll.find({ email: { $exists: true } }).toArray();
    assert.deepStrictEqual(ex.map(d => d.name), ['a', 'b'], '$exists:true 包含显式 null 字段');
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
