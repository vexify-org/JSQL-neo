// audit9 pr07 回归测试：A9-D#8, A9-E#3, A9-E#4, A9-E#5, A9-E#6
// 索引/事务/兼容层组 —— 全部经公共 API（executeSQL / Database）断言外部可观测行为。
const assert = require('assert');
const { Database } = require('../index.js');
const { executeSQL } = require('../lib/sql.js');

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
// ---------- A9-D#8：begin() 与 beginTx() 两套事务状态互不感知 ----------
await t('audit9 A9-D#8 beginTx 事务内再 begin() 抛 ER_TRANSACTION_ACTIVE', async () => {
  const db = new Database(':memory:');
  await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
  await db.insert('t', { id: 1, v: 'a' });
  await db.beginTx();
  let thrown = null;
  try { db.begin(); } catch (e) { thrown = e; }
  assert(thrown, '嵌套 begin() 必须抛错');
  assert.strictEqual(thrown.code, 1568, 'ER_TRANSACTION_ACTIVE = 1568');
  // audit16 D-01：两条入口共用同一事务对象，beginTx 后 _transaction 即共享描述符。
  assert.strictEqual(!!db._transaction, true);
  assert.strictEqual(db.hasActiveTx(), true);
  await db.rollbackTx();
  await db.close();
});

// ---------- A9-E#3：DROP COLUMN 清退引用被删列的复合唯一组 ----------
await t('audit9 A9-E#3 DROP COLUMN 后悬空复合唯一组登记被移除', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE cu(x INT, y INT, v INT, UNIQUE(x,y))');
  await exec(db, 'INSERT INTO cu VALUES (1,1,10)');
  const before = db._tables['cu']._uniqueIndexes || [];
  assert.strictEqual(before.length, 1, '建表后应登记 1 个复合唯一组');
  await exec(db, 'ALTER TABLE cu DROP COLUMN x');
  const after = db._tables['cu']._uniqueIndexes || [];
  assert.strictEqual(after.length, 0, '删列后引用 x 的唯一组必须同步移除');
  // 剩余列上的写入不应被悬空旧组静默拦截
  const r = await exec(db, 'INSERT INTO cu VALUES (1,20)');
  assert(!isErr(r), '删除 x 后插入不应报错: ' + (isErr(r) && r.__error.message));
  const rows = (await exec(db, 'SELECT * FROM cu')).rows;
  assert.strictEqual(rows.length, 2);
  await db.close();
});

// ---------- A9-E#4：NTILE 桶数必须为正整数 ----------
await t('audit9 A9-E#4 NTILE(0) / NTILE(负数) / NTILE(非整数) 均报错', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE r(id INT, v INT)');
  await exec(db, 'INSERT INTO r VALUES (1,10),(2,20),(3,20),(4,30),(5,30)');
  for (const bad of ['NTILE(0)', 'NTILE(-3)', 'NTILE(2.5)']) {
    const r = await exec(db, `SELECT id, ${bad} OVER (ORDER BY id) n FROM r`);
    assert(isErr(r), `${bad} 必须报错`);
  }
  // 合法正整数桶数仍正常工作
  const ok = await exec(db, 'SELECT id, NTILE(2) OVER (ORDER BY id) n FROM r');
  assert(!isErr(ok), 'NTILE(2) 不应报错: ' + (isErr(ok) && ok.__error.message));
  assert.strictEqual(ok.rows.length, 5);
  await db.close();
});

// ---------- A9-E#5：投影侧 ONLY_FULL_GROUP_BY 校验 ----------
await t('audit9 A9-E#5 投影裸非分组列报 1055，分组列/聚合列正常', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE r(id INT, v INT)');
  await exec(db, 'INSERT INTO r VALUES (1,10),(2,20),(3,20),(4,30)');
  const bad = await exec(db, 'SELECT id, v, COUNT(*) FROM r GROUP BY v');
  assert(isErr(bad), 'id 未分组也非聚合，必须报 1055');
  assert.strictEqual(bad.__error.code, 1055);
  const good = await exec(db, 'SELECT v, COUNT(*) FROM r GROUP BY v');
  assert(!isErr(good), '分组列 + 聚合列不应报错: ' + (isErr(good) && good.__error.message));
  assert.strictEqual(good.rows.length, 3);
  await db.close();
});

// ---------- A9-E#6：ALTER ADD INDEX 指向未知列归一为 1054 ----------
await t('audit9 A9-E#6 ADD UNIQUE INDEX 未知列抛 ER_BAD_FIELD_ERROR(1054) 而非 TypeError', async () => {
  const db = new Database(':memory:');
  await exec(db, 'CREATE TABLE t(a INT, b INT)');
  const r = await exec(db, 'ALTER TABLE t ADD UNIQUE INDEX uq_nope(nope)');
  assert(isErr(r), '未知列必须报错');
  assert.strictEqual(r.__error.code, 1054, '应归一为 ER_BAD_FIELD_ERROR / 1054，而非裸 TypeError');
  await db.close();
});

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
