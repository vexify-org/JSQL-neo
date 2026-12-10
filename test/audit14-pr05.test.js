/*
 * audit14 PR05 回归测试：E01 / E03 / E04 / E06 / E07
 *   node test/audit14-pr05.test.js
 *
 * 覆盖：
 *   E01 Mongo 唯一索引集合上更新非唯一字段不再误判 E11000 自撞；改后唯一键仍可正常
 *        与另一行冲突并回 11000。
 *   E03 Mongo 命令抛错回包保留底层错误码（1049），不再只带 errmsg。
 *   E04 Mongo dropDatabase 与 MySQL DROP DATABASE 对齐：摘共享引擎注册表、登记 _dropped，
 *        陈旧连接不得在已删库上复活/续写。
 *   E06 Redis SELECT 按连接维度记录当前库号，INFO keyspace 报实际库号，不跨连接串扰。
 *   E07 Redis SCAN COUNT 生效并按游标分批，未遍历完返回非 0 游标，遍历完回到 0。
 *
 * Mongo / Redis 用例需对应驱动；驱动不在 NODE_PATH 时该组用例 skip（不计失败）。
 */
const path = require('path');
const net = require('net');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const { createMultiServer } = require(path.join(ROOT, 'index.js'));

let mongo = null;
let mongoAvailable = true;
try { mongo = require('mongodb'); } catch (e) { mongoAvailable = false; }

let redis = null;
let redisAvailable = true;
try { redis = require('ioredis'); } catch (e) { redisAvailable = false; }

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

async function freePort() {
  for (let i = 0; i < 12; i++) {
    const port = 3650 + Math.floor(Math.random() * 10);
    const probe = net.createServer();
    const ok = await new Promise((res) => {
      probe.once('error', () => res(false));
      probe.once('listening', () => res(true));
      probe.listen(port, '127.0.0.1');
    });
    await new Promise((res) => probe.close(res));
    if (ok) return port;
  }
  throw new Error('no free port in 3650-3659');
}

(async () => {
  // ---------- E01：唯一索引自身不撞车（需 mongodb 驱动） ----------
  if (!mongoAvailable) {
    console.log('skipped: mongodb 驱动不在 NODE_PATH，E01 用例跳过');
  } else {
    await t('audit14 E01 唯一索引集合改非唯一字段不报 E11000，改后唯一键仍可冲突', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let mc = null;
      try {
        mc = new mongo.MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`,
          { serverSelectionTimeoutMS: 3000 });
        await mc.connect();
        const col = mc.db('e01').collection('u');
        await col.createIndex({ email: 1 }, { unique: true });
        await col.insertMany([{ email: 'a@x.com', n: 1 }, { email: 'b@x.com', n: 2 }]);

        // 只改 n，email 不变：不应撞唯一索引，n 落为 10
        const res = await col.updateOne({ email: 'a@x.com' }, { $set: { n: 10 } });
        assert.strictEqual(res.modifiedCount, 1, '自身更新应命中并改动一行');
        const row = await col.findOne({ email: 'a@x.com' });
        assert.strictEqual(row.n, 10, 'n 应更新为 10，实得 ' + row.n);

        // 改后唯一键撞另一行：仍必须回 11000
        let dup = null;
        try { await col.updateOne({ email: 'b@x.com' }, { $set: { email: 'a@x.com' } }); } catch (e) { dup = e; }
        assert.ok(dup, '与另一行唯一键冲突必须报错');
        assert.strictEqual(dup.code, 11000, `冲突码应为 11000，实得 ${dup.code}`);
      } finally {
        if (mc) await mc.close();
        await new Promise((res) => srv.close(() => res()));
      }
    });
  }

  // ---------- E03 / E04：错误码保留 + dropDatabase 删库守卫（需 mongodb 驱动） ----------
  if (!mongoAvailable) {
    console.log('skipped: mongodb 驱动不在 NODE_PATH，E03/E04 用例跳过');
  } else {
    await t('audit14 E03/E04 dropDatabase 摘引擎登记 _dropped，陈旧连接回 1049 且带错误码', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let mc = null;
      try {
        mc = new mongo.MongoClient(`mongodb://127.0.0.1:${port}/?directConnection=true`,
          { serverSelectionTimeoutMS: 3000 });
        await mc.connect();
        const col = mc.db('e04').collection('p');
        await col.insertOne({ x: 1 });

        await mc.db('e04').dropDatabase();
        // 共享注册表应已摘除，_dropped 应已登记
        assert.ok(!srv._engines.has('e04'), 'dropDatabase 后引擎应从注册表摘除');
        assert.ok(srv._dropped.has('e04'), 'dropDatabase 后应登记 _dropped');

        // 陈旧连接再次读写：必须被拒，且错误回包带 code=1049
        let stale = null;
        try { await col.insertOne({ x: 2 }); } catch (e) { stale = e; }
        assert.ok(stale, '陈旧连接写已删库必须报错');
        assert.strictEqual(stale.code, 1049, `错误码应为 1049，实得 ${stale.code}`);
      } finally {
        if (mc) await mc.close();
        await new Promise((res) => srv.close(() => res()));
      }
    });
  }

  // ---------- E06：Redis SELECT 按连接隔离（需 ioredis 驱动） ----------
  if (!redisAvailable) {
    console.log('skipped: ioredis 驱动不在 NODE_PATH，E06 用例跳过');
  } else {
    await t('audit14 E06 Redis SELECT 跨连接不串扰，INFO keyspace 报各自库号', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let r1 = null, r2 = null;
      try {
        r1 = new redis({ host: '127.0.0.1', port, lazyConnect: true });
        r2 = new redis({ host: '127.0.0.1', port, lazyConnect: true });
        await r1.connect(); await r2.connect();
        await r1.select(1); await r2.select(2);
        await r1.set('k1', 'a'); await r2.set('k2', 'b');

        const ks1 = (await r1.info('keyspace')).trim();
        const ks2 = (await r2.info('keyspace')).trim();
        assert.ok(ks1.includes('db1:'), `r1 应报 db1，实得 ${ks1}`);
        assert.ok(ks2.includes('db2:'), `r2 应报 db2，实得 ${ks2}`);
        assert.strictEqual(await r1.dbsize(), 1, 'r1 库 1 应有 1 键');
        assert.strictEqual(await r2.dbsize(), 1, 'r2 库 2 应有 1 键');
      } finally {
        if (r1) await r1.disconnect();
        if (r2) await r2.disconnect();
        await new Promise((res) => srv.close(() => res()));
      }
    });
  }

  // ---------- E07：Redis SCAN COUNT 分批 + 游标（需 ioredis 驱动） ----------
  if (!redisAvailable) {
    console.log('skipped: ioredis 驱动不在 NODE_PATH，E07 用例跳过');
  } else {
    await t('audit14 E07 Redis SCAN COUNT 按游标分批，翻完回到 0', async () => {
      const port = await freePort();
      const srv = createMultiServer({ port, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => srv.listen((e) => (e ? rej(e) : res())));
      let r = null;
      try {
        r = new redis({ host: '127.0.0.1', port, lazyConnect: true });
        await r.connect();
        for (let i = 1; i <= 5; i++) await r.set(`scan:${i}`, String(i));

        // COUNT 1：首批 1 键、游标非 0
        const first = await r.scan(0, 'COUNT', 1);
        assert.strictEqual(first[1].length, 1, `COUNT 1 首批应 1 键，实得 ${first[1].length}`);
        assert.notStrictEqual(String(first[0]), '0', '未遍历完游标不应为 0');

        // 沿游标翻完，累计应覆盖全部 5 键
        let cursor = '0';
        const seen = new Set();
        for (;;) {
          const [next, keys] = await r.scan(cursor, 'COUNT', 1);
          keys.forEach((k) => seen.add(k));
          cursor = String(next);
          if (cursor === '0') break;
        }
        assert.strictEqual(seen.size, 5, `翻完应覆盖 5 键，实得 ${seen.size}`);

        // 不带 COUNT：默认一批返回全部，游标回 0
        const all = await r.scan(0);
        assert.strictEqual(all[1].length, 5, '默认一批应返回全部 5 键');
        assert.strictEqual(String(all[0]), '0', '遍历完游标应回到 0');
      } finally {
        if (r) await r.disconnect();
        await new Promise((res) => srv.close(() => res()));
      }
    });
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
