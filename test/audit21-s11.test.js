/* audit21 S11 回归测试 — 插件 / XQL / nedb 兼容 / sqlite & default 兼容层（A21-S11-01..16）
 *
 * A21-S11-01 [P3] $rename 同名自引用（a → a）不应做写删，原样保留。
 * A21-S11-02 [P2] upsert 非修饰符替换分支丢失查询等值种子条件。
 * A21-S11-03 [P2] readonly 连接多语句写守卫只看首词，后续 CREATE/INSERT 绕过。
 * A21-S11-04 [P3] $in/$nin 传入非数组静默退化为不匹配，应拒绝。
 * A21-S11-05 [P3] $push/$addToSet 的 $each 非数组被静默拆分/丢弃，应拒绝。
 * A21-S11-06 [P3] $bit 非数值现有值被 Number()||0 兜底归零，应拒绝。
 * A21-S11-07 [P3] $currentDate 非法取值（false 等）被静默忽略，应拒绝。
 * A21-S11-08 [P3] 不可变 _id 守卫只在 $set，$unset/$rename 旁路可绕过。
 * A21-S11-09 [P3] 反序列化到非空目标库未检查，静默覆盖既有表。
 * A21-S11-10 [P3] backup() 目标仅支持文件名、返回普通描述对象而非 Backup 句柄。
 * A21-S11-11 [P3] XQL SUM/AVG 遇字符串做拼接而非数值聚合。
 * A21-S11-12 [P3] beforeTruncate 已声明却从不触发。
 * A21-S11-13 [P3] applyTo 之后再 enable 的模块不安装到运行中引擎。
 * A21-S11-14 [P3] $pullAll/$pushAll 非数组载荷静默按空列表处理。
 * A21-S11-15 [P3] $max 把 null 当 0 比较，null 未视为最低类型。
 * A21-S11-16 [P3] unsafeMode/defaultSafeIntegers 是空桩，开关不产生效果。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const ROOT = path.join(__dirname, '..');

const { Datastore } = require(path.join(ROOT, 'lib', 'nedb_compat'));
const { xql } = require(path.join(ROOT, 'lib', 'xql'));
const SqliteDatabase = require(path.join(ROOT, 'lib', 'sqlite_compat'));
const { Database, ModuleManager } = require(ROOT);

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

async function newStore() {
  const d = new Datastore({});
  await d.loadDatabase();
  return d;
}

(async () => {
  // ---------- A21-S11-01：$rename 同名自引用 ----------
  await t('A21-S11-01 $rename 同名自引用原样保留', async () => {
    const d = await newStore();
    await d.insert({ _id: 'a', name: 'x' });
    await d.update({ _id: 'a' }, { $rename: { name: 'name' } });
    const r = await d.findOne({ _id: 'a' });
    assert.deepStrictEqual(r, { _id: 'a', name: 'x' });
    await d.stop();
  });

  // ---------- A21-S11-02：upsert 替换分支保留等值种子 ----------
  await t('A21-S11-02 upsert 非修饰符替换保留查询等值条件', async () => {
    const d = await newStore();
    await d.update({ name: 'bob', age: 30 }, { name: 'bob', city: 'NY' }, { upsert: true });
    const r = await d.findOne({});
    assert.strictEqual(r.age, 30, '等值种子 age 应随 upsert 落库');
    assert.strictEqual(r.city, 'NY');
    await d.stop();
  });

  // ---------- A21-S11-03：readonly 多语句写守卫 ----------
  await t('A21-S11-03 readonly 多语句中的写语句被拒绝', async () => {
    const db = new SqliteDatabase(':memory:', { readonly: true });
    let threw = false;
    try {
      db.exec('SELECT 1; CREATE TABLE t1(a INTEGER); INSERT INTO t1 VALUES (7)');
    } catch (e) { threw = true; }
    assert.ok(threw, 'readonly 堆叠写语句必须抛 SQLITE_READONLY');
    db.close();
  });

  // ---------- A21-S11-04：$in/$nin 非数组 ----------
  await t('A21-S11-04 $in/$nin 非数组被拒绝', async () => {
    const d = await newStore();
    await d.insert({ name: 'x' });
    await assert.rejects(() => d.find({ name: { $in: 'x' } }).toArray());
    await assert.rejects(() => d.find({ name: { $nin: 5 } }).toArray());
    await d.stop();
  });

  // ---------- A21-S11-05：$each 非数组 ----------
  await t('A21-S11-05 $push/$addToSet 的 $each 非数组被拒绝', async () => {
    const d1 = await newStore();
    await d1.insert({ tags: ['a'] });
    await assert.rejects(() => d1.update({ tags: 'a' }, { $addToSet: { tags: { $each: 'zz' } } }));
    await d1.stop();

    const d2 = await newStore();
    await d2.insert({ tags: ['a'] });
    await assert.rejects(() => d2.update({ tags: 'a' }, { $push: { tags: { $each: 'zz' } } }));
    await d2.stop();
  });

  // ---------- A21-S11-06：$bit 非数值 ----------
  await t('A21-S11-06 $bit 非数值字段被拒绝', async () => {
    const d = await newStore();
    await d.insert({ flags: 'abc' });
    await assert.rejects(() => d.update({ flags: 'abc' }, { $bit: { flags: { or: 5 } } }));
    await d.stop();
  });

  // ---------- A21-S11-07：$currentDate 非法取值 ----------
  await t('A21-S11-07 $currentDate 非法取值被拒绝，合法取值仍写 Date', async () => {
    const d = await newStore();
    await d.insert({ a: 1 });
    await assert.rejects(() => d.update({ a: 1 }, { $currentDate: { ts: false } }));
    await d.update({ a: 1 }, { $currentDate: { ts: true } }, {});
    const r = await d.findOne({ a: 1 });
    assert.ok(r.ts instanceof Date, '合法 $currentDate 应写 Date 实例');
    await d.stop();
  });

  // ---------- A21-S11-08：_id 守卫旁路 ----------
  await t('A21-S11-08 $unset/$rename 触碰 _id 被拒绝', async () => {
    const d1 = await newStore();
    await d1.insert({ _id: 'keep', n: 1 });
    await assert.rejects(() => d1.update({ _id: 'keep' }, { $unset: { _id: '' } }));
    await d1.stop();

    const d2 = await newStore();
    await d2.insert({ _id: 'orig', name: 'x' });
    await assert.rejects(() => d2.update({ _id: 'orig' }, { $rename: { name: '_id' } }));
    await d2.stop();
  });

  // ---------- A21-S11-09：反序列化非空库 ----------
  await t('A21-S11-09 反序列化到非空目标库被拒绝', async () => {
    const src = new SqliteDatabase(':memory:');
    src.exec('CREATE TABLE x(a INTEGER)');
    const dump = src.serialize();
    const dst = new SqliteDatabase(':memory:');
    dst.exec('CREATE TABLE y(b INTEGER)');
    let threw = false;
    try { dst.deserialize(dump); } catch (e) { threw = true; }
    assert.ok(threw, '目标库非空时反序列化必须报错');
    src.close();
    dst.close();
  });

  // ---------- A21-S11-10：backup 句柄形状 ----------
  await t('A21-S11-10 backup 目标可为 Database 实例，返回带 step/finish 句柄', async () => {
    const src = new SqliteDatabase(':memory:');
    src.exec('CREATE TABLE t(a INTEGER)');
    src.prepare('INSERT INTO t VALUES (7)').run();
    const target = new SqliteDatabase(':memory:');
    await src.backup(target);
    assert.deepStrictEqual(target.prepare('SELECT * FROM t').all(), [{ a: 7 }]);

    const res = await src.backup(':memory:');
    assert.strictEqual(typeof res.step, 'function');
    assert.strictEqual(typeof res.finish, 'function');
    res.step();
    res.finish();
    src.close();
    target.close();
  });

  // ---------- A21-S11-11：XQL 聚合数值化 ----------
  await t('A21-S11-11 XQL SUM/AVG 按数值聚合，不做字符串拼接', async () => {
    const rows = [{ a: 1, v: '10' }, { a: 2, v: '20' }, { a: 3, v: 30 }];
    const sum = xql('SELECT SUM(v) s FROM t', { t: rows })[0];
    const avg = xql('SELECT AVG(v) a FROM t', { t: rows })[0];
    assert.strictEqual(typeof sum.s, 'number');
    assert.strictEqual(sum.s, 60);
    assert.ok(Math.abs(avg.a - 20) < 1e-9);
  });

  // ---------- A21-S11-12：beforeTruncate 触发 ----------
  await t('A21-S11-12 beforeTruncate 与 afterTruncate 均触发', async () => {
    const db = new Database(':memory:', { modules: false });
    await db.start();
    const fired = [];
    db.use({
      name: 'a21-s11-probe',
      hooks: {
        beforeTruncate: () => fired.push('before'),
        afterTruncate: () => fired.push('after'),
      },
    });
    await db.createTable('t', { name: { type: 'string' } });
    await db.insert('t', [{ name: 'x' }]);
    db.truncate('t');
    assert.ok(fired.includes('before'), 'beforeTruncate 已触发: ' + JSON.stringify(fired));
    assert.ok(fired.includes('after'));
    await db.stop();
  });

  // ---------- A21-S11-13：后启用模块装载到运行中引擎 ----------
  await t('A21-S11-13 applyTo 之后 enable 的模块装载到运行中引擎', async () => {
    const tmp = os.tmpdir();
    process.chdir(tmp);
    const modFile = path.join(tmp, 'a21-s11-late-mod.js');
    const cfg = path.join(tmp, 'a21-s11-late.config.json');
    fs.rmSync(cfg, { force: true });
    fs.writeFileSync(modFile, "module.exports = { name: 'late-mod', install(engine) { engine.__lateMod = true; } };\n");
    try {
      const mgr = new ModuleManager(cfg);
      mgr.add(modFile);
      const db = new Database(':memory:', { modules: false });
      await db.start();
      mgr.applyTo(db);
      mgr.enable('late-mod');
      assert.strictEqual(db.__lateMod, true);
      await db.stop();
    } finally {
      fs.rmSync(cfg, { force: true });
      fs.rmSync(modFile, { force: true });
    }
  });

  // ---------- A21-S11-14：pullAll/pushAll 非数组 ----------
  await t('A21-S11-14 $pullAll/$pushAll 非数组载荷被拒绝', async () => {
    const d1 = await newStore();
    await d1.insert({ tags: ['a', 'b'] });
    await assert.rejects(() => d1.update({}, { $pullAll: { tags: 'a' } }));
    await d1.stop();

    const d2 = await newStore();
    await d2.insert({ tags: ['a'] });
    await assert.rejects(() => d2.update({ tags: 'a' }, { $pushAll: { tags: 'b' } }));
    await d2.stop();
  });

  // ---------- A21-S11-15：$max null 最低类型 ----------
  await t('A21-S11-15 $max 把 null 视为最低类型', async () => {
    const d = await newStore();
    await d.insert({ x: null });
    await d.update({}, { $max: { x: -5 } }, { multi: true });
    const r = await d.findOne({});
    assert.strictEqual(r.x, -5);
    await d.stop();
  });

  // ---------- A21-S11-16：空桩开关落地 ----------
  await t('A21-S11-16 unsafeMode/defaultSafeIntegers 开关可读回', async () => {
    const db = new SqliteDatabase(':memory:');
    db.unsafeMode();
    db.defaultSafeIntegers = true;
    assert.strictEqual(db._unsafeMode, true);
    assert.strictEqual(db.defaultSafeIntegers, true);
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
