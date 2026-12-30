/* audit20 S11 回归测试 — 插件系统 / XQL / nedb 兼容层（A20-S11-01..10）
 *
 * A20-S11-01 [P2] $elemMatch 内层裸算子 $ 键被顶层 match() 跳过，条件恒真。
 * A20-S11-02 [P2] $addToSet 复用既有数组引用，新增被浅拷贝 + 判等丢弃，affected=0。
 * A20-S11-03 [P2] 浅拷贝别名导致嵌套路径修饰符（$set/$inc/$unset/$push）被丢弃。
 * A20-S11-04 [P3] $addToSet 作用于标量字段静默改写成数组、原标量丢失。
 * A20-S11-05 [P3] 遗留修饰符 $pushAll 未在 allowed 集合，被静默忽略。
 * A20-S11-06 [P3] XQL ROUND 用 Math.round（半数朝 +∞），负半数舍入方向错误。
 * A20-S11-07 [P3] d.ts 声明运行时不存在的 Datastore.persistence 成员。
 * A20-S11-08 [P3] Datastore 运行时公开方法未在 d.ts 声明。
 * A20-S11-09 [P3] $currentDate 写入的 Date 经 JSON 序列化回读丢失类型。
 * A20-S11-10 [P3] unuse 后插件挂到引擎实例上的便捷方法残留为悬空引用。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const { Datastore } = require(path.join(ROOT, 'lib', 'nedb_compat'));
const { xql } = require(path.join(ROOT, 'lib', 'xql'));
const plugins = require(path.join(ROOT, 'lib', 'plugins'));
const { Database } = require(ROOT);

const dts = fs.readFileSync(path.join(ROOT, 'index.d.ts'), 'utf8');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

function dtsClassBlock(name) {
  const re = new RegExp(`export class ${name}\\b[\\s\\S]*?\\n  \\}\\n`);
  const m = dts.match(re);
  assert.ok(m, `index.d.ts 缺少 class ${name}`);
  return m[0];
}

async function newStore() {
  const d = new Datastore({});
  await d.loadDatabase();
  return d;
}

(async () => {
  // ---------- A20-S11-01 [P2]：$elemMatch 内层裸算子 ----------
  await t('A20-S11-01 $elemMatch 内层裸 $eq 算子生效，不再条件恒真', async () => {
    const d = await newStore();
    await d.insert([
      { _id: 'a', tags: ['x', 'y'] },
      { _id: 'b', tags: ['z'] },
      { _id: 'c', tags: ['x', 'w'] },
    ]);
    const got = (await d.find({ tags: { $elemMatch: { $eq: 'x' } } })).map(r => r._id).sort();
    assert.deepStrictEqual(got, ['a', 'c']);

    // 回归：内层为普通字段查询对象的 elemMatch 仍按字段匹配
    const d2 = await newStore();
    await d2.insert([
      { _id: 'p', items: [{ q: 'x' }] },
      { _id: 'q', items: [{ q: 'y' }] },
    ]);
    const got2 = (await d2.find({ items: { $elemMatch: { q: 'x' } } })).map(r => r._id);
    assert.deepStrictEqual(got2, ['p']);
  });

  // ---------- A20-S11-02 [P2]：$addToSet 数组引用别名 ----------
  await t('A20-S11-02 $addToSet 在副本上写回，标量与 $each 均 affected=1', async () => {
    const d = await newStore();
    await d.insert([{ _id: 'a', tags: ['x', 'y'] }]);
    const affected = await d.update({ _id: 'a' }, { $addToSet: { tags: 'blue' } }, {});
    const doc = await d.findOne({ _id: 'a' });
    assert.strictEqual(affected, 1);
    assert.deepStrictEqual(doc.tags, ['x', 'y', 'blue']);

    const d2 = await newStore();
    await d2.insert([{ _id: 'a', tags: ['x', 'y'] }]);
    const affected2 = await d2.update({ _id: 'a' }, { $addToSet: { tags: { $each: ['x', 'zz'] } } }, {});
    const doc2 = await d2.findOne({ _id: 'a' });
    assert.strictEqual(affected2, 1);
    assert.deepStrictEqual(doc2.tags, ['x', 'y', 'zz']);
  });

  // ---------- A20-S11-03 [P2]：嵌套路径修饰符被浅拷贝别名丢弃 ----------
  await t('A20-S11-03 嵌套路径 $set/$push/$unset/$inc 落库生效', async () => {
    let d, u, doc;

    d = await newStore();
    await d.insert([{ _id: 'a', meta: { n: 2, tags: ['x'] } }]);
    u = await d.update({ _id: 'a' }, { $set: { 'meta.n': 20 } }, {});
    doc = await d.findOne({ _id: 'a' });
    assert.strictEqual(u, 1);
    assert.deepStrictEqual(doc.meta, { n: 20, tags: ['x'] });

    d = await newStore();
    await d.insert([{ _id: 'a', meta: { n: 2, tags: ['x'] } }]);
    u = await d.update({ _id: 'a' }, { $set: { 'meta.deep': 30 } }, {});
    doc = await d.findOne({ _id: 'a' });
    assert.strictEqual(u, 1);
    assert.deepStrictEqual(doc.meta, { n: 2, tags: ['x'], deep: 30 });

    d = await newStore();
    await d.insert([{ _id: 'a', meta: { n: 2, tags: ['x'] } }]);
    u = await d.update({ _id: 'a' }, { $push: { 'meta.tags': 'y' } }, {});
    doc = await d.findOne({ _id: 'a' });
    assert.strictEqual(u, 1);
    assert.deepStrictEqual(doc.meta, { n: 2, tags: ['x', 'y'] });

    d = await newStore();
    await d.insert([{ _id: 'a', meta: { n: 2, tags: ['x'] } }]);
    u = await d.update({ _id: 'a' }, { $unset: { 'meta.n': '' } }, {});
    doc = await d.findOne({ _id: 'a' });
    assert.strictEqual(u, 1);
    assert.deepStrictEqual(doc.meta, { tags: ['x'] });

    d = await newStore();
    await d.insert([{ _id: 'a', meta: { n: 2, tags: ['x'] } }]);
    u = await d.update({ _id: 'a' }, { $inc: { 'meta.n': 5 } }, {});
    doc = await d.findOne({ _id: 'a' });
    assert.strictEqual(u, 1);
    assert.deepStrictEqual(doc.meta, { n: 7, tags: ['x'] });
  });

  // ---------- A20-S11-04 [P3]：$addToSet 标量字段 ----------
  await t('A20-S11-04 $addToSet 作用于标量字段报错且原标量保留', async () => {
    const d = await newStore();
    await d.insert([{ _id: 'a', name: 'red' }]);
    await assert.rejects(
      () => d.update({ _id: 'a' }, { $addToSet: { name: 'q' } }, {}),
      /non-array field/
    );
    const doc = await d.findOne({ _id: 'a' });
    assert.strictEqual(doc.name, 'red');
  });

  // ---------- A20-S11-05 [P3]：$pushAll 遗留修饰符 ----------
  await t('A20-S11-05 $pushAll 批量压入数组元素', async () => {
    const d = await newStore();
    await d.insert([{ _id: 'a', tags: ['x'] }]);
    const affected = await d.update({ _id: 'a' }, { $pushAll: { tags: ['y', 'z'] } }, {});
    const doc = await d.findOne({ _id: 'a' });
    assert.strictEqual(affected, 1);
    assert.deepStrictEqual(doc.tags, ['x', 'y', 'z']);

    // 回归：字段缺失时 $pushAll 新建数组
    const d2 = await newStore();
    await d2.insert([{ _id: 'a' }]);
    const u2 = await d2.update({ _id: 'a' }, { $pushAll: { tags: ['m', 'n'] } }, {});
    const doc2 = await d2.findOne({ _id: 'a' });
    assert.strictEqual(u2, 1);
    assert.deepStrictEqual(doc2.tags, ['m', 'n']);
  });

  // ---------- A20-S11-06 [P3]：XQL ROUND 半数远离零 ----------
  await t('A20-S11-06 XQL ROUND 半数远离零（-2.5 → -3，2.5 → 3）', async () => {
    const rows = [{ id: 1 }];
    assert.strictEqual(xql('SELECT ROUND(-2.5) r FROM t', { t: rows })[0].r, -3);
    assert.strictEqual(xql('SELECT ROUND(2.5) r FROM t', { t: rows })[0].r, 3);
    assert.strictEqual(xql('SELECT ROUND(-2.4) r FROM t', { t: rows })[0].r, -2);
    assert.strictEqual(xql('SELECT ROUND(2.4) r FROM t', { t: rows })[0].r, 2);
    assert.strictEqual(xql('SELECT ROUND(-2.56,1) r FROM t', { t: rows })[0].r, -2.6);
    assert.strictEqual(xql('SELECT ROUND(2.56,1) r FROM t', { t: rows })[0].r, 2.6);
  });

  // ---------- A20-S11-07 [P3]：d.ts 移除运行时不存在的 persistence 成员 ----------
  await t('A20-S11-07 d.ts 不再声明运行时不存在的 Datastore.persistence', async () => {
    const d = await newStore();
    assert.strictEqual(d.persistence, undefined);
    const block = dtsClassBlock('Datastore');
    assert.ok(!/persistence\s*:/.test(block), 'Datastore d.ts 不应再声明 persistence 成员');
    assert.ok(!block.includes('persistCachedDatabase'), 'Datastore d.ts 不应再声明 persistCachedDatabase');
  });

  // ---------- A20-S11-08 [P3]：Datastore d.ts 补齐运行时方法 ----------
  await t('A20-S11-08 Datastore d.ts 补齐 findOne/count/ensureIndex/removeIndex/getIndexes/stop', async () => {
    const d = await newStore();
    for (const m of ['findOne', 'count', 'ensureIndex', 'removeIndex', 'getIndexes', 'stop']) {
      assert.strictEqual(typeof d[m], 'function', `运行时缺少方法 ${m}`);
    }
    const block = dtsClassBlock('Datastore');
    for (const sig of ['findOne(', 'count(', 'ensureIndex(', 'removeIndex(', 'getIndexes(', 'stop(']) {
      assert.ok(block.includes(sig), `Datastore d.ts 缺少 ${sig}`);
    }
  });

  // ---------- A20-S11-09 [P3]：$currentDate 保留 Date 类型 ----------
  await t('A20-S11-09 $currentDate 回读为 Date 实例，直接插入的 Date 也保留类型', async () => {
    const d = await newStore();
    await d.insert([{ _id: 'a', x: 1 }]);
    await d.update({ _id: 'a' }, { $currentDate: { ts: true } }, {});
    const doc = await d.findOne({ _id: 'a' });
    assert.ok(doc.ts instanceof Date, `ts 应为 Date 实例，实际 typeof=${typeof doc.ts}`);

    // 回归：直接插入的 Date 对象往返不退化
    const now = new Date();
    const d2 = await newStore();
    await d2.insert([{ _id: 'b', at: now }]);
    const doc2 = await d2.findOne({ _id: 'b' });
    assert.ok(doc2.at instanceof Date, '直接插入的 Date 回读应为 Date 实例');
    assert.strictEqual(doc2.at.getTime(), now.getTime());
  });

  // ---------- A20-S11-10 [P3]：插件卸载摘除引擎便捷方法 ----------
  await t('A20-S11-10 unuse(xql) 摘除引擎便捷方法，可重复 use/unuse', async () => {
    const db = new Database(':memory:');
    try {
      db.use(plugins.xql());
      const retainedAfterUse = ['xql', 'xqlLoad', 'xqlIndex', 'xqlRefresh', 'xqlTables', 'xqlCollection', 'xqlClear']
        .filter(m => typeof db[m] === 'function');
      assert.strictEqual(retainedAfterUse.length, 7, 'use 后便捷方法应挂载到引擎');

      db.unuse('xql');
      const retained = ['xql', 'xqlLoad', 'xqlIndex', 'xqlRefresh', 'xqlTables', 'xqlCollection', 'xqlClear']
        .filter(m => typeof db[m] === 'function');
      assert.deepStrictEqual(retained, []);
      assert.strictEqual(db.plugin('xql'), null);

      // 卸载后重新 use 仍可用，再次 unuse 同样干净
      db.use(plugins.xql());
      assert.strictEqual(typeof db.xql, 'function');
      db.unuse('xql');
      const retained2 = ['xql', 'xqlLoad', 'xqlIndex', 'xqlRefresh', 'xqlTables', 'xqlCollection', 'xqlClear']
        .filter(m => typeof db[m] === 'function');
      assert.deepStrictEqual(retained2, []);
    } finally {
      db.close();
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
