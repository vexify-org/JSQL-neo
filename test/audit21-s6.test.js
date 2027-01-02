/* audit21 S6 回归测试：Mongo 线协议 / mongodb 驱动 15 条缺陷（A21-S6-01..15）
 *
 * 运行：NODE_PATH=<含 mongodb 的 node_modules> node test/audit21-s6.test.js
 * 驱动不在 NODE_PATH 时可经环境变量 AUDIT_DRIVER_NODE_MODULES 指定驱动目录；本切片用例以服务直调
 * _dispatch / BSON 编解码为主，不强制依赖真实 mongodb 驱动。
 */
const assert = require('assert');
const net = require('net');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { createMongoServer, bsonDocument, bsonReadDocument } = require(path.join(ROOT, 'lib', 'mongo_server.js'));
const { ObjectId } = require(path.join(ROOT, 'lib', 'objectid.js'));

let mongodb = null;
try { mongodb = require('mongodb'); } catch (e) {
  const fallback = process.env.AUDIT_DRIVER_NODE_MODULES;
  if (fallback && fs.existsSync(fallback)) module.paths.push(fallback);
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

async function listenMongo(opts = {}) {
  const port = await freePort();
  const srv = createMongoServer(Object.assign({ port, host: '127.0.0.1', noAuth: true, dataDir: ':memory:' }, opts));
  await new Promise((res) => srv.listen(res));
  return srv;
}

async function seed(srv, db, coll, docs) {
  const eng = await srv._getEngine(db);
  await eng.createTable(coll, {});
  await eng.insert(coll, docs);
}

async function findIds(srv, db, coll, filter) {
  const rep = await srv._dispatch('find', { find: coll, $db: db, filter });
  return rep.cursor.firstBatch.map(r => r._id).sort((a, b) => String(a) < String(b) ? -1 : 1);
}

(async () => {
  // ---------- A21-S6-01：saslContinue 不得跳过 saslStart 绕过认证 ----------
  await t('A21-S6-01 跳过 saslStart 的 saslContinue 被拒(13)，成功 saslStart 后才可继续', async () => {
    const srv = await listenMongo({ noAuth: false, auth: { alice: { password: 'pw' } } });
    try {
      const sock = {};
      // 直接 saslContinue：无会话上下文，必须拒绝
      const gate = srv._authorize(sock, 'saslContinue', { saslContinue: 1 });
      assert.ok(gate && gate.code === 13, `应回 code 13，ACTUAL=${JSON.stringify(gate)}`);
      assert.strictEqual(srv._authed.get(sock), undefined);
      // 正确 saslStart（PLAIN: \0alice\0pw）
      const plain = Buffer.concat([Buffer.from([0]), Buffer.from('alice'), Buffer.from([0]), Buffer.from('pw')]).toString('base64');
      const start = srv._authorize(sock, 'saslStart', { mechanism: 'PLAIN', payload: plain });
      assert.strictEqual(start, null, `saslStart 应放行，ACTUAL=${JSON.stringify(start)}`);
      const cont = srv._authorize(sock, 'saslContinue', { saslContinue: 1 });
      assert.strictEqual(cont, null);
      assert.strictEqual(srv._authed.get(sock), true);
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-02：Decimal128 可被 $type decimal / 码 19 / number 泛化匹配 ----------
  await t('A21-S6-02 Decimal128 被 $type decimal、19、number 匹配', async () => {
    const srv = await listenMongo();
    try {
      await seed(srv, 't', 'd', [
        { _id: 1, a: { $numberLong: '7' } },
        { _id: 2, a: { $numberDecimal: '10.5' } },
        { _id: 3, a: 7 },
        { _id: 4, a: '7' },
      ]);
      assert.deepStrictEqual(await findIds(srv, 't', 'd', { a: { $type: 'decimal' } }), [2]);
      assert.deepStrictEqual(await findIds(srv, 't', 'd', { a: { $type: 19 } }), [2]);
      assert.deepStrictEqual(await findIds(srv, 't', 'd', { a: { $type: 'number' } }), [1, 2, 3]);
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-03：等值 null 同时匹配显式 null 与字段缺失 ----------
  await t('A21-S6-03 {v:null} 命中显式 null 与缺失字段文档', async () => {
    const srv = await listenMongo();
    try {
      await seed(srv, 't', 'q', [{ _id: 1, v: null }, { _id: 2 }, { _id: 3, v: 5 }]);
      assert.deepStrictEqual(await findIds(srv, 't', 'q', { v: null }), [1, 2]);
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-04：编码器识别 $oid/$date/$binary 扩展 JSON 标记 ----------
  await t('A21-S6-04 $oid/$date/$binary 编解码往返为 ObjectId/Date/Buffer', async () => {
    const buf = bsonDocument({
      oid: { $oid: '65b000000000000000000001' },
      dte: { $date: '2024-01-02T03:04:05.006Z' },
      bin: { $binary: { base64: 'AQID', subtype: 0 } },
    });
    const { value: back } = bsonReadDocument(buf, 0);
    assert.ok(back.oid instanceof ObjectId, `oid 应为 ObjectId，ACTUAL=${back.oid}`);
    assert.ok(back.dte instanceof Date, `dte 应为 Date，ACTUAL=${back.dte}`);
    assert.ok(Buffer.isBuffer(back.bin), `bin 应为 Buffer，ACTUAL=${back.bin}`);
    assert.deepStrictEqual(Array.from(back.bin), [1, 2, 3]);
  });

  // ---------- A21-S6-05：$currentDate timestamp 变体落 BSON Timestamp ----------
  await t('A21-S6-05 $currentDate {$type:timestamp} 落 $timestamp 标记', async () => {
    const srv = await listenMongo();
    try {
      await seed(srv, 't', 'm2', [{ _id: 1, a: 1 }]);
      await srv._dispatch('update', { update: 'm2', $db: 't', updates: [{ q: { _id: 1 }, u: { $currentDate: { ts: { $type: 'timestamp' } } } }] });
      const eng = await srv._getEngine('t');
      const row = (await eng.find('m2', {}))[0];
      assert.ok(row.ts && row.ts.$timestamp !== undefined, `应为 $timestamp 标记，ACTUAL=${JSON.stringify(row.ts)}`);
      assert.ok(typeof row.ts.$timestamp.t === 'number' && typeof row.ts.$timestamp.i === 'number');
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-06：distinct 去重后按值升序 ----------
  await t('A21-S6-06 distinct 结果按值升序去重返回', async () => {
    const srv = await listenMongo();
    try {
      await seed(srv, 't', 'd', [{ _id: 1, v: 'z' }, { _id: 2, v: 'a' }, { _id: 3, v: 'z' }]);
      const rep = await srv._dispatch('distinct', { distinct: 'd', $db: 't', key: 'v', query: {} });
      assert.deepStrictEqual(rep.values, ['a', 'z']);
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-07：$in/$nin 非数组操作数报 BadValue(2) ----------
  await t('A21-S6-07 $in 非数组操作数报 code 2，不静默漏匹配', async () => {
    const srv = await listenMongo();
    try {
      await seed(srv, 't', 'x', [{ _id: 1, t: 'x' }, { _id: 2, t: 'y' }]);
      let code = 0;
      try { await srv._dispatch('find', { find: 'x', $db: 't', filter: { t: { $in: 'x' } } }); }
      catch (e) { code = e.code || 0; }
      assert.strictEqual(code, 2, `应抛 code 2，ACTUAL=${code}`);
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-08：唯一索引按命名空间隔离，不跨库误拦截 ----------
  await t('A21-S6-08 其他库同名表唯一索引不误拦截本库更新', async () => {
    const srv = await listenMongo();
    try {
      await seed(srv, 'dbA', 'users', [{ _id: 1, email: 'a@x.com' }]);
      await srv._dispatch('createIndexes', { createIndexes: 'users', $db: 'dbA', indexes: [{ key: { email: 1 }, name: 'e', unique: true }] });
      await seed(srv, 'dbB', 'users', [{ _id: 1, email: 'x@y.com' }, { _id: 2, email: 'x@y.com' }]);
      const rep = await srv._dispatch('update', { update: 'users', $db: 'dbB', updates: [{ q: { email: 'x@y.com' }, u: { $set: { email: 'x@y.com' } } }] });
      assert.notStrictEqual(rep.code, 11000, `dbB 更新不应被 dbA 唯一索引误判 11000，ACTUAL=${JSON.stringify(rep)}`);
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-09：getParameter 回传所请求参数 ----------
  await t('A21-S6-09 getParameter 回传 featureCompatibilityVersion', async () => {
    const srv = await listenMongo();
    try {
      const rep = await srv._dispatch('getParameter', { getParameter: 1, $db: 't', parameter: 'featureCompatibilityVersion' });
      assert.strictEqual(rep.ok, 1);
      assert.ok(rep.featureCompatibilityVersion !== undefined, `应回传 featureCompatibilityVersion，ACTUAL=${JSON.stringify(rep)}`);
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-10：listDatabases sizeOnDisk/totalSize 不硬编码 ----------
  await t('A21-S6-10 listDatabases sizeOnDisk 不硬编码 1、totalSize 不等于库数量', async () => {
    const srv = await listenMongo();
    try {
      await srv._getEngine('dbA');
      await srv._getEngine('dbB');
      const rep = await srv._dispatch('listDatabases', { listDatabases: 1, $db: 't' });
      assert.strictEqual(rep.databases.length, 2);
      assert.ok(rep.databases.every(d => d.sizeOnDisk !== 1), '内存库 sizeOnDisk 不应硬编码 1');
      assert.notStrictEqual(rep.totalSize, rep.databases.length, 'totalSize 不应等于库数量');
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-11：ObjectId 无参构造 + getTimestamp/toHexString ----------
  await t('A21-S6-11 ObjectId 无参生成新 id，具备 getTimestamp/toHexString', async () => {
    const oid = new ObjectId();
    assert.ok(/^[0-9a-f]{24}$/.test(oid.toHexString()));
    assert.strictEqual(oid.toHexString(), oid.toString());
    const ts = oid.getTimestamp();
    assert.ok(ts instanceof Date && ts.getTime() > 0);
    const o2 = new ObjectId(oid.toHexString());
    assert.ok(oid.equals(o2));
  });

  // ---------- A21-S6-12：$type 27/28 匹配 MinKey/MaxKey ----------
  await t('A21-S6-12 $type 27 命中 MinKey、28 命中 MaxKey', async () => {
    const srv = await listenMongo();
    try {
      await seed(srv, 't', 'm', [{ _id: 1, k: { $minKey: 1 } }, { _id: 2, k: { $maxKey: 1 } }]);
      assert.deepStrictEqual(await findIds(srv, 't', 'm', { k: { $type: 27 } }), [1]);
      assert.deepStrictEqual(await findIds(srv, 't', 'm', { k: { $type: 28 } }), [2]);
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-13：regex x 模式剥离 # 注释 ----------
  await t('A21-S6-13 $regex x 模式剥离 # 注释后命中', async () => {
    const srv = await listenMongo();
    try {
      await seed(srv, 't', 'r', [{ _id: 1, s: 'ab' }]);
      const ids = await findIds(srv, 't', 'r', { s: { $regex: 'ab # comment', $options: 'x' } });
      assert.deepStrictEqual(ids, [1]);
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-14：未知更新修饰符错误码 BadValue(2) ----------
  await t('A21-S6-14 未知更新修饰符回 code 2（BadValue），不再兜底 9', async () => {
    const srv = await listenMongo();
    try {
      await seed(srv, 't', 'u', [{ _id: 1, n: 1 }]);
      const rep = await srv._dispatch('update', { update: 'u', $db: 't', updates: [{ q: { _id: 1 }, u: { $bogus: { n: 1 } } }] });
      assert.strictEqual(rep.code, 2, `应回 code 2，ACTUAL=${rep.code}`);
    } finally { await new Promise(r => srv.close(r)); }
  });

  // ---------- A21-S6-15：$in 列表正则元素参与匹配 ----------
  await t('A21-S6-15 $in 列表正则元素命中字段字符串', async () => {
    const srv = await listenMongo();
    try {
      await seed(srv, 't', 'p', [{ _id: 1, s: 'ab' }, { _id: 2, s: 'cd' }]);
      const ids = await findIds(srv, 't', 'p', { s: { $in: [/^ab/] } });
      assert.deepStrictEqual(ids, [1]);
    } finally { await new Promise(r => srv.close(r)); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
