// audit9 pr08 回归测试：A9-E#7, A9-E#8, A9-F#2, A9-F#3, A9-F#4
// 聚合/兼容层组 —— 全部经公共 API（executeSQL / sqlite Database / nedb Datastore）断言外部可观测行为。
const assert = require('assert');
const { Database } = require('../index.js');
const { executeSQL } = require('../lib/sql.js');
const SqliteDatabase = require('../lib/sqlite_compat.js');
const { Datastore } = require('../lib/nedb_compat.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

const OPTS = { safety: false };
async function exec(db, sql) {
  try { return await executeSQL(db, sql, [], OPTS); }
  catch (e) { return { __error: e }; }
}
const isErr = (r) => r && r.__error;

(async () => {
// ---------- A9-E#7：分组查询中窗口聚合在塌缩前源行上求值 ----------
await t('audit9 A9-E#7 GROUP BY 后窗口 SUM 按全分区聚合（非代表行单行值）', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE t(a INT, v INT)');
  await exec(db, 'INSERT INTO t VALUES (1,10),(1,20),(1,30),(NULL,40),(NULL,50),(2,60)');
  const r = await exec(db, 'SELECT a, COUNT(*) g, SUM(v) OVER (PARTITION BY a) s FROM t GROUP BY a ORDER BY a');
  assert(!isErr(r), '查询不应报错: ' + (isErr(r) && r.__error.message));
  const byA = Object.fromEntries(r.rows.map(row => [String(row[0]), row]));
  assert.strictEqual(byA['null'][2], 90, 'NULL 分区 40+50=90');
  assert.strictEqual(byA['1'][2], 60, 'a=1 分区 10+20+30=60');
  assert.strictEqual(byA['2'][2], 60, 'a=2 分区 60');
  assert.strictEqual(byA['1'][1], 3, 'a=1 组行数 3');
  await db.close();
});

// ---------- A9-E#8：ALTER ADD UNIQUE INDEX 对存量重复行抛 ER_DUP_ENTRY ----------
await t('audit9 A9-E#8 对重复列追加唯一索引报 1062，重复行保留不被改写', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE t(a INT, b INT, v INT)');
  await exec(db, 'INSERT INTO t VALUES (1,1,1),(1,2,2)');
  const r = await exec(db, 'ALTER TABLE t ADD UNIQUE INDEX uq_a(a)');
  assert(isErr(r), '存量重复值上建唯一索引必须报错');
  assert.strictEqual(r.__error.code, 1062, 'ER_DUP_ENTRY = 1062');
  const rows = (await exec(db, 'SELECT * FROM t')).rows;
  assert.strictEqual(rows.length, 2, '报错后两行数据原样保留');
  await db.close();
});

// ---------- A9-F#2：sqlite Statement#run() 结果不泄漏内部 _stmt ----------
await t('audit9 A9-F#2 sqlite run() 结果只含 changes/lastInsertRowid，不挂 _stmt', async () => {
  const db = new SqliteDatabase(':memory:');
  db.exec('CREATE TABLE t(id INT, name TEXT)');
  const result = db.prepare('INSERT INTO t VALUES (?, ?)').run(1, 'a');
  assert(!('_stmt' in result), '结果对象不应暴露内部 _stmt 句柄');
  assert.deepStrictEqual(Object.keys(result).sort(), ['changes', 'lastInsertRowid']);
  assert(result.changes !== undefined && result.lastInsertRowid !== undefined);
  db.close();
});

// ---------- A9-F#3：nedb upsert 点号路径展开为嵌套对象 ----------
await t('audit9 A9-F#3 upsert 点号查询条件展开为嵌套字段，不写成字面键', async () => {
  const ds = new Datastore();
  await ds.insert({ _id: 'seed', name: 'x' });
  await ds.update({ 'profile.age': 99 }, { $set: { name: 'u' } }, { upsert: true });
  const all = await ds.find({});
  const upserted = all.find(d => d._id !== 'seed');
  assert(upserted, 'upsert 应新建一条文档');
  assert.deepStrictEqual(upserted.profile, { age: 99 });
  assert(!Object.prototype.hasOwnProperty.call(upserted, 'profile.age'), '不应残留字面点号键');
  await ds.stop();
});

// ---------- A9-F#4：nedb $push 对标量字段报类型不匹配，不吞掉原值 ----------
await t('audit9 A9-F#4 $push 到非数组标量字段报错，原标量保留', async () => {
  const ds = new Datastore();
  await ds.insert({ _id: '1', tags: 'scalar-string' });
  let err = null;
  try { await ds.update({ _id: '1' }, { $push: { tags: 'x' } }); }
  catch (e) { err = e; }
  assert(err, '对标量字段 $push 必须报错（类型不匹配），不能静默改写成数组');
  const doc = (await ds.find({ _id: '1' }))[0];
  assert.strictEqual(doc.tags, 'scalar-string', '原标量值不得被改写');
  await ds.stop();
});

console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
})();
