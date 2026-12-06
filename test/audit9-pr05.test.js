/*
 * audit9 pr05 回归测试：Mongo hello connectionId、负数 skip、delete limit 校验，
 * 以及 JS API insert 的 schema 白名单裁剪、非有限数值（NaN/±Infinity）拒绝。
 *
 * 基线 49cc619 复现：
 *   - hello/isMaster 的 connectionId 恒为 1；
 *   - find 负数 skip 被静默归零、全量返回；
 *   - delete limit 非 0/1 静默按全删处理；
 *   - insert 表外未知键（幽灵列）原样落库；
 *   - number/float 列放行 NaN/Infinity/-Infinity，快照往返后静默变 null。
 */
const assert = require('assert');
const Database = require('../lib/database');
const { createMongoServer } = require('../lib/mongo_server.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

(async () => {
  // ---------- A9-C#6：hello/isMaster 返回真实连接标识 ----------
  await t('audit9 A9-C#6 hello connectionId 返回真实 connId', async () => {
    const srv = createMongoServer({ port: 0, dataDir: ':memory:' });
    try {
      const h1 = await srv._dispatch('hello', { hello: 1, $db: 'test' }, 11);
      const h2 = await srv._dispatch('hello', { hello: 1, $db: 'test' }, 22);
      assert.strictEqual(h1.connectionId, 11);
      assert.strictEqual(h2.connectionId, 22);
    } finally { srv.close(); }
  });

  // ---------- A9-C#7：find 负数 skip 报错，合法 skip 仍生效 ----------
  await t('audit9 A9-C#7 find 负数 skip 被拒绝（code 2），合法 skip 照常切片', async () => {
    const srv = createMongoServer({ port: 0, dataDir: ':memory:' });
    try {
      const eng = await srv._getEngine('test');
      await eng.createTable('c', {});
      await srv._dispatch('insert', { insert: 'c', $db: 'test', documents: [1, 2, 3, 4, 5].map((n) => ({ _id: n, n })) });
      const bad = await srv._dispatch('find', { find: 'c', $db: 'test', filter: {}, skip: -2 });
      assert.strictEqual(bad.ok, 0);
      assert.strictEqual(bad.code, 2);
      const good = await srv._dispatch('find', { find: 'c', $db: 'test', filter: {}, skip: 2 });
      assert.deepStrictEqual(good.cursor.firstBatch.map((d) => d._id), [3, 4, 5]);
    } finally { srv.close(); }
  });

  // ---------- A9-C#10：delete limit 非 0/1 报错，不静默全删 ----------
  await t('audit9 A9-C#10 delete limit=2 报非法参数，记录保留', async () => {
    const srv = createMongoServer({ port: 0, dataDir: ':memory:' });
    try {
      const eng = await srv._getEngine('test');
      await eng.createTable('c', {});
      await srv._dispatch('insert', { insert: 'c', $db: 'test', documents: [3, 4, 5].map((n) => ({ _id: n })) });
      const r = await srv._dispatch('delete', { delete: 'c', $db: 'test', deletes: [{ q: {}, limit: 2 }] });
      assert.strictEqual(r.ok, 0);
      assert.strictEqual(r.code, 2);
      const rem = await srv._dispatch('find', { find: 'c', $db: 'test', filter: {} });
      assert.deepStrictEqual(rem.cursor.firstBatch.map((x) => x._id), [3, 4, 5]);
    } finally { srv.close(); }
  });

  // ---------- A9-H#4：insert 按 schema 白名单裁剪幽灵列 ----------
  await t('audit9 A9-H#4 insert 表外未知键不落库', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      name: { type: 'string' },
    });
    await db.insert('t', { name: 'alice', hacker: 'ghost', nested: { x: 1 } });
    const rows = await db.find('t', {});
    const row = rows[0];
    assert.strictEqual(row.name, 'alice');
    assert.ok(!Object.prototype.hasOwnProperty.call(row, 'hacker'), '幽灵列 hacker 不应落库');
    assert.ok(!Object.prototype.hasOwnProperty.call(row, 'nested'), '幽灵列 nested 不应落库');
    await db.close();
  });

  // ---------- A9-H#5：数值列拒绝 NaN / ±Infinity，有限值照常写入 ----------
  await t('audit9 A9-H#5 float 列拒绝 NaN/Infinity/-Infinity（1292）', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      f: { type: 'float' },
    });
    for (const bad of [NaN, Infinity, -Infinity]) {
      let threw = false;
      let code = null;
      try { await db.insert('t', { f: bad }); }
      catch (e) { threw = true; code = e.code; }
      assert.ok(threw, `f=${String(bad)} 应被拒绝`);
      assert.strictEqual(code, 1292);
    }
    await db.insert('t', { f: 3.14 });
    const rows = await db.find('t', {});
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].f, 3.14);
    await db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
