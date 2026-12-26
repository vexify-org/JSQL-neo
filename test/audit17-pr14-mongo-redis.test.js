/* audit17 PR14 回归测试：Mongo / Redis 5 条 P3 缺陷
   U5-05 $setOnInsert 仅 upsert 插入分支生效，已有文档更新时忽略；
   U5-06 官方驱动 session.withTransaction / 带 txnNumber 的会话写入回 IllegalOperation(20)；
   U5-08 $unwind 标量字段 includeArrayIndex 为 0；
   U6-03 EXPIRE 先校验秒数，缺失键 + 非法秒数也报整数错误；
   U6-07 内联命令支持引号外反斜杠转义空格/引号/反斜杠。 */
const assert = require('assert');
const net = require('net');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { createMultiServer } = require(path.join(ROOT, 'lib', 'multiserver.js'));

let mongo = null;
try { mongo = require('mongodb'); } catch (_) { mongo = null; }

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + ((e && e.stack) || e)); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function listenRandom(opts = {}) {
  const port = await freePort();
  const srv = createMultiServer({ ...opts, port, host: '127.0.0.1' });
  await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
  return srv;
}
function inlineExchange(port, lines) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let buf = '';
    sock.on('data', d => { buf += d.toString('utf8'); });
    sock.once('error', reject);
    sock.once('connect', async () => {
      for (const line of lines) {
        sock.write(line + '\r\n');
        await sleep(60);
      }
      const out = buf;
      sock.destroy();
      resolve(out);
    });
  });
}
const respBulk = (s) => '$' + Buffer.byteLength(s) + '\r\n' + s + '\r\n';

(async () => {
  // ---------- Mongo ----------
  if (mongo) {
    await t('audit17 U5-05 $setOnInsert 更新已有文档忽略、upsert 插入分支写入', async () => {
      const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
      const client = new mongo.MongoClient('mongodb://127.0.0.1:' + srv.address.port + '/app?directConnection=true');
      try {
        await client.connect();
        const coll = client.db('app').collection('soi');
        await coll.insertOne({ name: 'a' });
        const r1 = await coll.updateOne({ name: 'a' }, { $set: { v: 2 }, $setOnInsert: { once: 1 } });
        assert.strictEqual(r1.matchedCount, 1);
        const d1 = await coll.findOne({ name: 'a' });
        assert.strictEqual(d1.v, 2);
        assert.strictEqual(d1.once, undefined, '已有文档不应写入 $setOnInsert 字段');
        const r2 = await coll.updateOne({ name: 'b' }, { $set: { v: 1 }, $setOnInsert: { once: 1 } }, { upsert: true });
        assert.strictEqual(r2.upsertedCount, 1);
        const d2 = await coll.findOne({ name: 'b' });
        assert.strictEqual(d2.v, 1);
        assert.strictEqual(d2.once, 1, 'upsert 插入分支应写入 $setOnInsert 字段');
      } finally {
        await client.close().catch(() => {});
        await new Promise(r => srv.close(r));
      }
    });

    await t('audit17 U5-06 带 txnNumber 的会话更新与 withTransaction 均回 code 20 且不落库', async () => {
      const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
      const client = new mongo.MongoClient('mongodb://127.0.0.1:' + srv.address.port + '/app?directConnection=true');
      try {
        await client.connect();
        const db = client.db('app');
        const coll = db.collection('txn');
        await coll.insertOne({ name: 'n1', tx: 0 });
        // 直接模拟驱动 8 的会话写入：lsid + txnNumber（无 autocommit/startTransaction）
        let rawErr = null;
        try {
          await db.command({
            update: 'txn',
            updates: [{ q: { name: 'n1' }, u: { $set: { tx: 1 } } }],
            lsid: { id: Buffer.alloc(16, 7) },
            txnNumber: 1,
          });
        } catch (e) { rawErr = e; }
        assert.ok(rawErr, '带 txnNumber 的写入应报错');
        assert.strictEqual(rawErr.code, 20);
        assert.ok(/transactions not supported/i.test(rawErr.message));
        const afterRaw = await coll.findOne({ name: 'n1' });
        assert.strictEqual(afterRaw.tx, 0, '被拦截的会话写入不得落库');
        // 官方驱动 withTransaction（显式传入 session，驱动会带 autocommit:false）
        const session = client.startSession();
        let txErr = null;
        try {
          await session.withTransaction(async () => {
            await coll.updateOne({ name: 'n1' }, { $set: { tx: 2 } }, { session });
          });
        } catch (e) { txErr = e; }
        await session.endSession();
        assert.ok(txErr, 'withTransaction 应报错');
        // 服务端返回 IllegalOperation(20)；驱动 7 对写命令 code 20 会包装成 retryable writes 提示，
        // 原始错误保留在 originalError.code。
        const origCode = txErr.code || (txErr.originalError && txErr.originalError.code);
        assert.ok(origCode === 20 || /transactions not supported/i.test(txErr.message) || /does not support retryable writes/i.test(txErr.message), '错误应为 code 20 / 驱动拦截: ' + txErr.message);
        const afterTx = await coll.findOne({ name: 'n1' });
        assert.strictEqual(afterTx.tx, 0, 'withTransaction 内的写入不得落库');
      } finally {
        await client.close().catch(() => {});
        await new Promise(r => srv.close(r));
      }
    });

    await t('audit17 U5-08 $unwind 标量字段 includeArrayIndex 为 0', async () => {
      const srv = await listenRandom({ dataDir: ':memory:', noAuth: true });
      const client = new mongo.MongoClient('mongodb://127.0.0.1:' + srv.address.port + '/app?directConnection=true');
      try {
        await client.connect();
        const coll = client.db('app').collection('uw');
        // 先写数组文档让列类型推断为 array（与真实包含数组的集合一致），再写标量/缺字段文档
        await coll.insertMany([{ name: 'a', tag: ['p', 'q'] }, { name: 's', tag: 'x' }, { name: 'm' }]);
        const rows = await coll.aggregate([
          { $unwind: { path: '$tag', includeArrayIndex: 'i', preserveNullAndEmptyArrays: true } },
          { $sort: { name: 1, i: 1 } },
        ]).toArray();
        const s = rows.find(r => r.name === 's');
        assert.strictEqual(s.i, 0, '标量展开下标应为 0');
        assert.strictEqual(s.tag, 'x');
        assert.deepStrictEqual(rows.filter(r => r.name === 'a').map(r => r.i), [0, 1]);
        assert.strictEqual(rows.find(r => r.name === 'm').i, null, '缺失字段 preserve 时下标仍应为 null');
      } finally {
        await client.close().catch(() => {});
        await new Promise(r => srv.close(r));
      }
    });
  } else {
    console.log('  (skip mongo 用例：mongodb 驱动不在 NODE_PATH)');
  }

  // ---------- Redis ----------
  const rsrv = await listenRandom({ dataDir: ':memory:', noAuth: true });
  try {
    const rport = rsrv.address.port;
    await t('audit17 U6-03 EXPIRE 缺失键也先校验秒数（abc / 1.5 报整数错误）', async () => {
      const out1 = await inlineExchange(rport, ['EXPIRE no_such_key abc']);
      assert.ok(/^-ERR value is not an integer or out of range/m.test(out1), '缺失键非法秒数应报整数错误: ' + JSON.stringify(out1));
      const out2 = await inlineExchange(rport, ['EXPIRE no_such_key 1.5']);
      assert.ok(/^-ERR value is not an integer or out of range/m.test(out2), '浮点秒数应报整数错误: ' + JSON.stringify(out2));
      const out3 = await inlineExchange(rport, ['SET exk v', 'EXPIRE exk abc']);
      assert.ok(/value is not an integer or out of range/.test(out3), '存在键非法秒数同样报错: ' + JSON.stringify(out3));
      const out4 = await inlineExchange(rport, ['EXPIRE no_such_key 10']);
      assert.ok(/^:0/m.test(out4), '缺失键合法秒数应回 :0: ' + JSON.stringify(out4));
    });

    await t('audit17 U6-07 内联命令支持反斜杠转义空格/引号/反斜杠', async () => {
      const out = await inlineExchange(rport, [
        'SET e2 a\\ b',
        'GET e2',
        'SET e3 "x y"',
        'GET e3',
        'SET e4 a\\\\b',
        'GET e4',
        'SET e5 "a\\"b"',
        'GET e5',
      ]);
      assert.ok(out.includes(respBulk('a b')), 'a\\ b 应写入 "a b": ' + JSON.stringify(out));
      assert.ok(out.includes(respBulk('x y')), '引号空格回归: ' + JSON.stringify(out));
      assert.ok(out.includes(respBulk('a\\b')), 'a\\\\b 应写入 "a\\b": ' + JSON.stringify(out));
      assert.ok(out.includes(respBulk('a"b')), '引号内 \\" 应写入 a"b: ' + JSON.stringify(out));
      assert.ok(!/ERR syntax error/.test(out), '不应出现 syntax error: ' + JSON.stringify(out));
    });
  } finally {
    await new Promise(r => rsrv.close(r));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
