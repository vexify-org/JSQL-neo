/* audit22 S11 回归测试 — 插件系统 / XQL / nedb_compat / sqlite_compat / mod / 兼容层
 *
 * A22-S11-01 [P2] XQL hash 索引 `!=` 把等值候选行当不等候选返回，补集被整段漏掉。
 * A22-S11-02 [P2] sqlite readonly 守卫只在 run() 检查，get/all/iterate/columns 绕过落库。
 * A22-S11-03 [P2] nedb upsert 插入分支未传 isInsert，$setOnInsert 字段被跳过。
 * A22-S11-04 [P3] 共享钩子函数引用被一方卸载时连带摘除另一方登记项。
 * A22-S11-05 [P3] 非函数钩子被 registerHook 静默忽略，既不登记也不报错。
 * A22-S11-06 [P3] disableAll() 不回挂 _appliedEngines 卸载运行引擎上的模块钩子。
 * A22-S11-07 [P3] 依赖插件被卸载后，依赖方仍继续运行，未级联阻断。
 * A22-S11-08 [P3] UPDATE/DELETE 后 lastInsertRowid 被重置为 0。
 * A22-S11-09 [P3] nedb findOne 忽略 projection。
 * A22-S11-10 [P3] audit 插件 afterUpdate/afterDelete 条目缺变更行数 count。
 * A22-S11-11 [P3] validation maxLength 只对字符串取值，数组/对象/数字超长被放行。
 * A22-S11-12 [P3] v1 import() 非数组载荷被静默折成空列表清空既有数据。
 * A22-S11-13 [P3] v1 inferSchema 把 Date 实例归为 object，日期列类型丢失。
 * A22-S11-14 [P3] v1 import() 对已有表整表替换，既有数据被清空而不是合并。
 * A22-S11-15 [P3] ModApi.depends 非字符串/数组入参抛原生 TypeError，未包装业务错误。
 *
 * 运行：node test/audit22-s11.test.js（仅 Node 内置模块 + 仓库源码）
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { Database } = require(ROOT + '/index.js');
const SqliteDatabase = require(ROOT + '/lib/sqlite_compat.js');
const { Datastore } = require(ROOT + '/lib/nedb_compat.js');
const { ModuleManager, ModApi } = require(ROOT + '/lib/mod.js');
const { xql, Collection } = require(ROOT + '/lib/xql');
const v1 = require(ROOT + '/lib/compat/v1');
const auditPlugin = require(ROOT + '/lib/plugins/audit');
const validationPlugin = require(ROOT + '/lib/plugins/validation');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

// 临时目录（sqlite 文件库）；模块管理器要求模块文件落在 cwd 之内，
// 因此模块文件放在 test/.tmp-audit22-s11，用例结束统一清理。
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit22-s11-'));
const modSandboxDir = path.join(ROOT, 'test', '.tmp-audit22-s11');
fs.rmSync(modSandboxDir, { recursive: true, force: true });
fs.mkdirSync(modSandboxDir, { recursive: true });
process.chdir(ROOT);

(async () => {
  // ---------- A22-S11-01 [P2]：hash 索引 `!=` 补集 ----------
  await t('A22-S11-01 hash 索引 != 返回正确补集，不再恒为空集', () => {
    const rows = [
      { id: 1, score: 10 },
      { id: 2, score: 30 },
      { id: 3, score: 20 },
      { id: 4, score: 30 },
      { id: 5, score: 40 },
    ];
    const noIndex = xql('FROM t WHERE id != 3', rows).map(r => r.id);
    const c = new Collection('t', rows);
    c.index('id', 'hash');
    const indexed = c.query('FROM t WHERE id != 3').map(r => r.id);
    assert.deepStrictEqual(noIndex, [1, 2, 4, 5]);
    assert.deepStrictEqual(indexed, [1, 2, 4, 5]);
  });

  // ---------- A22-S11-02 [P2]：readonly 全模式拒绝写 ----------
  await t('A22-S11-02 readonly 连接 get/all/iterate/columns 拒绝写语句', () => {
    const file = path.join(tmpDir, 'ro.db');
    fs.rmSync(file, { force: true });
    const w = new SqliteDatabase(file);
    w.exec('CREATE TABLE t (a INTEGER)');
    w.prepare('INSERT INTO t VALUES (1)').run();
    w.close();

    const ro = new SqliteDatabase(file, { readonly: true });
    const expectRejected = (label, fn) => {
      let code = null;
      try { fn(); } catch (e) { code = e.code; }
      assert.strictEqual(code, 'SQLITE_READONLY', `${label} 应被 SQLITE_READONLY 拒绝`);
    };
    expectRejected('run', () => ro.prepare('INSERT INTO t VALUES (?)').run(7));
    expectRejected('get', () => ro.prepare('INSERT INTO t VALUES (?)').get(8));
    expectRejected('all', () => ro.prepare('INSERT INTO t VALUES (?)').all(9));
    expectRejected('iterate', () => ro.prepare('INSERT INTO t VALUES (?)').iterate(10));
    expectRejected('columns', () => ro.prepare('INSERT INTO t VALUES (?)').columns());
    const rows = ro.prepare('SELECT * FROM t').all().map(r => r.a);
    assert.deepStrictEqual(rows, [1]);
    ro.close();
  });

  // ---------- A22-S11-03 [P2]：upsert $setOnInsert ----------
  await t('A22-S11-03 upsert 插入分支保留 $setOnInsert 字段', async () => {
    const ds = new Datastore();
    await ds.insert({ a: 1, keep: 'seed' });
    await ds.update(
      { a: 99 },
      { $setOnInsert: { a: 99, x: 'should-exist' } },
      { upsert: true }
    );
    const doc = await ds.findOne({ a: 99 });
    assert.ok(doc, 'upsert 后文档应存在');
    assert.strictEqual(doc.x, 'should-exist');
  });

  // ---------- A22-S11-04 [P3]：共享钩子引用不过度摘除 ----------
  await t('A22-S11-04 卸载共享钩子的一方不影响另一方登记项', async () => {
    const db = new Database(':memory:');
    await db.start();
    await db.createTable('t', { a: { type: 'integer' } });
    const calls = { n: 0 };
    const shared = () => { calls.n++; };
    db.use({ name: 'a', hooks: { afterInsert: shared } });
    db.use({ name: 'b', hooks: { afterInsert: shared } });
    await db.insert('t', [{ a: 1 }]);
    assert.strictEqual(calls.n, 2);
    db.unuse('a');
    await db.insert('t', [{ a: 2 }]);
    assert.strictEqual(calls.n, 3, 'b 的共享钩子应仍触发');
    db.close();
  });

  // ---------- A22-S11-05 [P3]：非函数钩子报错 ----------
  await t('A22-S11-05 非函数钩子注册时明确报错，不静默忽略', async () => {
    const db = new Database(':memory:');
    await db.start();
    await db.createTable('t', { a: { type: 'integer' } });
    assert.throws(
      () => db.use({ name: 'bad', hooks: { afterInsert: 'not-a-function' } }),
      /must be a function/
    );
    assert.ok(!db._plugins.some(p => p.name === 'bad'), '失败插件不应留在引擎清单');
    db.close();
  });

  // ---------- A22-S11-06 [P3]：disableAll 对称卸载 ----------
  await t('A22-S11-06 disableAll 从运行引擎摘除模块钩子/插件', async () => {
    const modFile = path.join(modSandboxDir, 'm1.js');
    fs.writeFileSync(modFile, `jsql.mod.nameset('m1');
const calls = { n: 0 };
jsql.mod.on('afterInsert', function(){ calls.n++; });
jsql.mod.install(function(db, ctx){ db.__calls = calls; });`);
    const cfg = path.join(modSandboxDir, 'config.json');
    const mgr = new ModuleManager(cfg);
    mgr.add(modFile);
    mgr.enable('m1');
    const db = new Database(':memory:');
    await db.start();
    await db.createTable('t', { a: { type: 'integer' } });
    mgr.applyTo(db);

    await db.insert('t', [{ a: 1 }]);
    const callsRef = db.__calls;
    assert.strictEqual(callsRef.n, 1);
    assert.strictEqual((db._hooks.afterInsert || []).length, 1);

    mgr.disableAll();
    assert.strictEqual((db._hooks.afterInsert || []).length, 0, '钩子应从运行引擎摘除');
    assert.deepStrictEqual(db._plugins.map(p => p.name), []);
    assert.deepStrictEqual(mgr.list().map(m => m.enabled), [false]);

    await db.insert('t', [{ a: 2 }]);
    assert.strictEqual(callsRef.n, 1, '禁用后钩子不得再次执行');
    db.close();
  });

  // ---------- A22-S11-07 [P3]：依赖失效级联卸载 ----------
  await t('A22-S11-07 卸载依赖插件后，依赖方被级联卸载不再运行', async () => {
    const db = new Database(':memory:');
    await db.start();
    await db.createTable('t', { a: { type: 'integer' } });
    const dep = { n: 0 }, child = { n: 0 };
    db.use({ name: 'dep', hooks: { afterInsert: () => dep.n++ } });
    db.use({ name: 'child', depends: ['dep'], hooks: { afterInsert: () => child.n++ } });
    await db.insert('t', [{ a: 1 }]);
    assert.strictEqual(dep.n, 1);
    assert.strictEqual(child.n, 1);
    db.unuse('dep');
    await db.insert('t', [{ a: 2 }]);
    assert.strictEqual(child.n, 1, '依赖方应随依赖卸载而停止');
    assert.ok(!db._plugins.some(p => p.name === 'child'), 'child 应从引擎清单移除');
    db.close();
  });

  // ---------- A22-S11-08 [P3]：lastInsertRowid 保留 ----------
  await t('A22-S11-08 UPDATE/DELETE 后 lastInsertRowid 保留最近 INSERT 的 rowid', () => {
    const db = new SqliteDatabase(':memory:');
    db.exec('CREATE TABLE t (a INTEGER)');
    const ins = db.prepare('INSERT INTO t VALUES (?)').run(1);
    assert.strictEqual(ins.lastInsertRowid, 1);
    const upd = db.prepare('UPDATE t SET a = 2 WHERE a = 1').run();
    assert.strictEqual(upd.lastInsertRowid, 1);
    const del = db.prepare('DELETE FROM t WHERE a = 999').run();
    assert.strictEqual(del.lastInsertRowid, 1);
    db.close();
  });

  // ---------- A22-S11-09 [P3]：findOne projection ----------
  await t('A22-S11-09 findOne 支持 projection 投影', async () => {
    const ds = new Datastore();
    await ds.insert({ a: 1, b: 'x', c: [1, 2] });
    const doc = await ds.findOne({ a: 1 }, { b: 1, _id: 0 });
    assert.deepStrictEqual(doc, { b: 'x' });
  });

  // ---------- A22-S11-10 [P3]：audit 条目带 count ----------
  await t('A22-S11-10 audit update/delete 条目写入变更行数 count', async () => {
    const db = new Database(':memory:');
    await db.start();
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true },
      v: { type: 'integer' },
    });
    db.use(auditPlugin.audit({ limit: 100 }));
    await db.insert('t', [{ id: 1, v: 1 }, { id: 2, v: 2 }]);
    await db.update('t', { v: 1 }, { v: 3 });
    await db.delete('t', { v: 2 });
    const entries = db.plugin('audit').entries();
    const upd = entries.find(e => e.op === 'update');
    const del = entries.find(e => e.op === 'delete');
    assert.ok(upd, 'update 审计条目应存在');
    assert.ok(del, 'delete 审计条目应存在');
    assert.strictEqual(upd.count, 1);
    assert.strictEqual(del.count, 1);
    db.close();
  });

  // ---------- A22-S11-11 [P3]：maxLength 覆盖非字符串 ----------
  await t('A22-S11-11 validation maxLength 校验数组长度', async () => {
    const vdb = new Database(':memory:');
    await vdb.start();
    vdb.use(validationPlugin.validation({ strict: true }));
    await vdb.createTable('u', {
      name: { type: 'string', maxLength: 3 },
      tags: { type: 'array', maxLength: 2 },
    });
    let threw = null;
    try { await vdb.insert('u', [{ name: 'ab', tags: [1, 2, 3, 4] }]); }
    catch (e) { threw = e; }
    assert.ok(threw, '数组超长应被拒绝');
    assert.match(threw.message, /ER_VALIDATION/);
    const rows = await vdb.find('u', {});
    assert.strictEqual(rows.length, 0);
    vdb.close();
  });

  // ---------- A22-S11-12 [P3]：import 非数组拒绝 ----------
  await t('A22-S11-12 v1 import 非数组 rows 抛错，不清空既有数据', () => {
    const db = new v1.Database(':memory:');
    db.createTable('t', { v: { type: 'integer' } });
    db.t.insert({ v: 1 });
    assert.throws(() => db.import({ t: 'not-an-array' }), /must be an array/);
    assert.deepStrictEqual(db.t._rows.map(r => r.v), [1]);
    db.close();
  });

  // ---------- A22-S11-13 [P3]：inferSchema Date ----------
  await t('A22-S11-13 inferSchema 将 Date 实例推断为 datetime', () => {
    const schema = v1._inferSchema([{ id: 1, at: new Date(), ok: true }]);
    assert.strictEqual(schema.at.type, 'datetime');
    assert.strictEqual(schema.ok.type, 'boolean');
    assert.strictEqual(schema.id.type, 'integer');
  });

  // ---------- A22-S11-14 [P3]：import 合并既有行 ----------
  await t('A22-S11-14 v1 import 合并进已有表，不整表替换清空', () => {
    const db = new v1.Database(':memory:');
    db.createTable('t', { v: { type: 'integer' } });
    db.t.insert({ v: 1 });
    db.t.insert({ v: 2 });
    db.import({ t: [{ v: 99 }] });
    assert.deepStrictEqual(db.t._rows.map(r => r.v), [1, 2, 99]);
    db.close();
  });

  // ---------- A22-S11-15 [P3]：depends 入参类型守卫 ----------
  await t('A22-S11-15 ModApi.depends 非字符串/数组抛业务错误而非原生 TypeError', () => {
    const collector = { hooks: {}, depends: null };
    const api = new ModApi(collector);
    let err = null;
    try { api.depends(5); } catch (e) { err = e; }
    assert.ok(err, '应抛错');
    assert.notStrictEqual(err.constructor.name, 'TypeError', '不应是原生 TypeError');
    assert.match(err.message, /depends: dependency names/);
    // 字符串 / 数组入参仍正常工作
    const ok = new ModApi({ hooks: {}, depends: null });
    ok.depends('a');
    ok.depends(['b', 'c']);
    assert.deepStrictEqual(ok._collector.depends, ['a', 'b', 'c']);
  });

  // 清理临时目录
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  try { fs.rmSync(modSandboxDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch(e => {
  console.error('fatal', e);
  process.exit(1);
});
