/* audit23 S11 回归测试 — sqlite_compat / nedb_compat / XQL / v1 兼容层
 *
 * A23-S11-01 readonly 连接 PRAGMA 赋值经 exec()/pragma() 两条路径均应被守卫拦截。
 * A23-S11-02 Database 暴露 clearFunctions()/clearAggregates()。
 * A23-S11-03 对象形式聚合缺少/非函数 step/result 在注册期抛 TypeError。
 * A23-S11-04 nedb $type / $mod 分支可命中。
 * A23-S11-05 nedb insert 非对象入参抛 TypeError。
 * A23-S11-06 new Datastore(filename) 位置参数生效。
 * A23-S11-07 Cursor.skip 负数归一化为 0，不再 slice(-1) 取尾条。
 * A23-S11-08 XQL 聚合/取负/二元投影列别名互不覆盖。
 * A23-S11-10 v1 import 顶层数组被拒绝，不建下标表名。
 * A23-S11-11 Statement.iterate() 不先经 this.all() 物化全量。
 * A23-S11-12 transaction().deferred/immediate/exclusive/default 返回不同变体。
 * A23-S11-13 表名 raw 不被原型 raw 访问器遮蔽。
 * A23-S11-14 未知 pragma 报错，不静默回退 0。
 * A23-S11-15 XQL Collection.insert 拒绝标量/null/字符串。
 * A23-S11-16 nedb ensureIndex 缺 fieldName 抛参数错误。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const Database = require(path.join(ROOT, 'lib', 'sqlite_compat.js'));
const { Datastore } = require(path.join(ROOT, 'lib', 'nedb_compat'));
const { xql, Collection } = require(path.join(ROOT, 'lib', 'xql'));
const { compatV1 } = require(ROOT);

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
  // ---------- A23-S11-01：readonly PRAGMA 写操作两条路径拦截 ----------
  await t('A23-S11-01 readonly 连接 PRAGMA 赋值被 exec()/pragma() 拒绝', () => {
    const db = new Database(':memory:', { readonly: true });
    try {
      assert.throws(() => db.exec('PRAGMA user_version = 7'), /readonly/i);
      assert.throws(() => db.pragma('user_version = 9'), /readonly/i);
      // 只读查询不受影响
      assert.strictEqual(db.pragma('user_version', { simple: true }), 0);
    } finally {
      db.close();
    }
  });

  // ---------- A23-S11-02：clearFunctions/clearAggregates 公开可达 ----------
  await t('A23-S11-02 Database 暴露 clearFunctions()/clearAggregates() 并可调用', () => {
    const db = new Database(':memory:');
    try {
      assert.strictEqual(typeof db.clearFunctions, 'function');
      assert.strictEqual(typeof db.clearAggregates, 'function');
      db.function('f', () => 1);
      db.aggregate('g', vals => vals.reduce((s, v) => s + v, 0));
      assert.strictEqual(db.clearFunctions(), db);
      assert.strictEqual(db.clearAggregates(), db);
    } finally {
      db.close();
    }
  });

  // ---------- A23-S11-03：聚合对象规格校验 ----------
  await t('A23-S11-03 聚合对象缺 step/result 或非函数时注册期抛 TypeError', () => {
    const db = new Database(':memory:');
    try {
      assert.throws(() => db.aggregate('bad', {}), /step.*result|Invalid aggregate/i);
      assert.throws(() => db.aggregate('bad2', { step: 'not-a-fn', result: () => 0 }), /step.*result|Invalid aggregate/i);
      assert.throws(() => db.aggregate('bad3', { step: () => {}, result: 'x' }), /step.*result|Invalid aggregate/i);
    } finally {
      db.close();
    }
  });

  // ---------- A23-S11-04：$type / $mod ----------
  await t('A23-S11-04 $type:string 与 $mod:[2,0] 正确命中', async () => {
    const d = await newStore();
    await d.insert({ a: 'x' });
    await d.insert({ a: 2 });
    const typeRes = await d.find({ a: { $type: 'string' } });
    const modRes = await d.find({ a: { $mod: [2, 0] } });
    assert.strictEqual(typeRes.length, 1);
    assert.strictEqual(typeRes[0].a, 'x');
    assert.strictEqual(modRes.length, 1);
    assert.strictEqual(modRes[0].a, 2);
  });

  // ---------- A23-S11-05：insert 非对象入参 ----------
  await t('A23-S11-05 nedb insert 字符串/数字/布尔抛 TypeError', async () => {
    const d = await newStore();
    await assert.rejects(() => d.insert('hello'), TypeError);
    await assert.rejects(() => d.insert(42), TypeError);
    await assert.rejects(() => d.insert(true), TypeError);
    const rows = await d.find({});
    assert.strictEqual(rows.length, 0);
  });

  // ---------- A23-S11-06：构造器位置 filename ----------
  await t('A23-S11-06 new Datastore(filename) 位置参数解析为 filename', () => {
    const ds = new Datastore('data.db');
    assert.strictEqual(ds.filename, 'data.db');
    const dsOpt = new Datastore({ filename: 'data.db' });
    assert.strictEqual(dsOpt.filename, 'data.db');
  });

  // ---------- A23-S11-07：skip 负数归一化 ----------
  await t('A23-S11-07 skip(-1) 归一化为 0，不再返回最后一条', async () => {
    const d = await newStore();
    await d.insert({ k: 'a' });
    await d.insert({ k: 'b' });
    await d.insert({ k: 'c' });
    const res = await d.find().skip(-1);
    assert.strictEqual(res.length, 3);
    assert.deepStrictEqual(res.map(r => r.k), ['a', 'b', 'c']);
  });

  // ---------- A23-S11-08：XQL 投影别名冲突 ----------
  await t('A23-S11-08 聚合/取负投影列保留不同别名，互不覆盖', () => {
    xql.load('t_s11_08', [{ age: 1 }, { age: 2 }]);
    const rows = xql('SELECT SUM(age), COUNT(age), -age FROM t_s11_08');
    const keys = rows[0] ? Object.keys(rows[0]) : [];
    assert.strictEqual(keys.length, 3);
    assert.ok(keys.includes('SUM(age)'));
    assert.ok(keys.includes('COUNT(age)'));
    assert.ok(keys.some(k => /age/.test(k) && /-/.test(k)));
  });

  // ---------- A23-S11-10：v1 import 数组拒绝 ----------
  await t('A23-S11-10 v1 import 顶层数组抛 TypeError，不建下标表', () => {
    const db = new compatV1.Database(':memory:');
    try {
      assert.throws(() => db.import([{ id: 1 }]), TypeError);
      assert.deepStrictEqual(db.getTables(), []);
    } finally {
      db.close();
    }
  });

  // ---------- A23-S11-11：iterate 不先物化全量 ----------
  await t('A23-S11-11 iterate() 懒加载，源码不经 this.all() 物化；逐行产出正确', () => {
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'sqlite_compat.js'), 'utf8');
    const m = src.match(/iterate\([^)]*\)\s*{([\s\S]*?)\n  }/);
    assert.ok(m, 'iterate() 方法未找到');
    assert.ok(!/this\.all\s*\(/.test(m[1]), 'iterate() 仍先调用 this.all() 物化全量');

    const db = new Database(':memory:');
    try {
      db.exec('CREATE TABLE t (a INT)');
      db.exec('INSERT INTO t VALUES (1),(2)');
      const it = db.prepare('SELECT a FROM t').iterate();
      const rows = [];
      for (const r of it) rows.push(r.a);
      assert.deepStrictEqual(rows, [1, 2]);
    } finally {
      db.close();
    }
  });

  // ---------- A23-S11-12：事务变体 ----------
  await t('A23-S11-12 deferred/immediate/exclusive/default 为不同变体并记录模式', () => {
    const db = new Database(':memory:');
    try {
      const base = db.transaction(() => {});
      const def = base.deferred();
      const imm = base.immediate();
      const exc = base.exclusive();
      const dflt = base.default();
      assert.notStrictEqual(def, base);
      assert.notStrictEqual(imm, base);
      assert.notStrictEqual(exc, base);
      assert.notStrictEqual(dflt, base);
      assert.notStrictEqual(def, imm);
      assert.notStrictEqual(imm, exc);
      assert.strictEqual(def._beginMode, 'DEFERRED');
      assert.strictEqual(imm._beginMode, 'IMMEDIATE');
      assert.strictEqual(exc._beginMode, 'EXCLUSIVE');
      assert.strictEqual(dflt._beginMode, '');
    } finally {
      db.close();
    }
  });

  // ---------- A23-S11-13：raw 表名不被访问器遮蔽 ----------
  await t('A23-S11-13 表名 raw 绑定表代理，不被原型 raw 访问器遮蔽', () => {
    const db = new compatV1.Database(':memory:');
    try {
      db.createTable('raw', { id: { type: 'integer' } });
      assert.notStrictEqual(db.raw, db._db);
      assert.strictEqual(db.raw, db.getTable('raw'));
    } finally {
      db.close();
    }
  });

  // ---------- A23-S11-14：未知 pragma ----------
  await t('A23-S11-14 未知 pragma 抛错，已知 pragma 正常返回', () => {
    const db = new Database(':memory:');
    try {
      assert.throws(() => db.pragma('nosuchpragma'), /unknown pragma/i);
      assert.throws(() => db.pragma('nosuchpragma', { simple: true }), /unknown pragma/i);
      assert.strictEqual(db.pragma('user_version', { simple: true }), 0);
    } finally {
      db.close();
    }
  });

  // ---------- A23-S11-15：XQL insert 标量拒绝 ----------
  await t('A23-S11-15 Collection.insert 拒绝 number/null/string，对象文档正常', () => {
    const c = new Collection('t_s11_15', [{ a: 1 }]);
    assert.throws(() => c.insert(42), TypeError);
    assert.throws(() => c.insert(null), TypeError);
    assert.throws(() => c.insert('x'), TypeError);
    assert.strictEqual(c.rows.length, 1);
    c.insert({ a: 2 });
    assert.strictEqual(c.rows.length, 2);
  });

  // ---------- A23-S11-16：ensureIndex 缺 fieldName ----------
  await t('A23-S11-16 ensureIndex 缺 fieldName 抛参数错误且不登记索引', async () => {
    const d = await newStore();
    await assert.rejects(() => d.ensureIndex({ unique: true }), /fieldName/i);
    const indexes = await d.getIndexes();
    assert.strictEqual(indexes.length, 0);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
