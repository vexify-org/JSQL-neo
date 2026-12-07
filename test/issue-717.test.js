/*
 * #717 回归测试：memory（WASM）引擎接受 CREATE INDEX（会话内登记），
 * 不再抛「引擎不支持」；CREATE UNIQUE INDEX 明确拒绝。
 *
 *   node test/issue-717.test.js
 */
const assert = require('assert');
const { JSQL } = require('../index.js');
const { executeSQL } = require('../lib/sql.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

(async () => {
  let db;
  try {
    db = new JSQL();
    await db.createTable('t', { v: { type: 'integer' }, s: { type: 'string' } });
    await db.insertMany('t', [{ v: 2, s: 'b' }, { v: 1, s: 'a' }, { v: 3, s: 'c' }]);
  } catch (e) {
    console.log('SKIP: WASM engine unavailable:', e.message);
    return;
  }
  const q = (sql) => executeSQL(db, sql, { safety: false });

  await t('#717 CREATE INDEX 不再抛「引擎不支持」', async () => {
    const r = await q('CREATE INDEX idx_v ON t(v)');
    assert.ok(r.ok, 'not ok');
    assert.match(r.message, /Index 'idx_v' created/);
  });

  await t('#717 索引定义在会话内可见', async () => {
    assert.ok(db._indexDefs instanceof Map);
    assert.ok(db._indexDefs.has('idx_v'), 'idx_v not registered');
    assert.deepStrictEqual(db._indexDefs.get('idx_v').columns, ['v']);
  });

  await t('#717 多列 CREATE INDEX 正常', async () => {
    const r = await q('CREATE INDEX idx_vs ON t(v, s)');
    assert.ok(r.ok);
    assert.deepStrictEqual(db._indexDefs.get('idx_vs').columns, ['v', 's']);
  });

  await t('#717 CREATE UNIQUE INDEX 明确拒绝（不静默忽略约束）', async () => {
    let err = null;
    try { await q('CREATE UNIQUE INDEX uq_v ON t(v)'); } catch (e) { err = e; }
    assert.ok(err, 'expected error');
    assert.match(err.message, /UNIQUE INDEX is not supported/);
  });

  await t('#717 DROP INDEX 清除会话内登记', async () => {
    const r = await q('DROP INDEX idx_v ON t');
    assert.ok(r.ok);
    assert.ok(!db._indexDefs.has('idx_v'), 'idx_v still registered');
    assert.ok(db._indexDefs.has('idx_vs'), 'idx_vs should remain');
  });

  await t('#717 建索引不影响查询正确性', async () => {
    const r = await q('SELECT v FROM t ORDER BY v');
    assert.deepStrictEqual(r.rows.map(x => x[0]), [1, 2, 3]);
  });

  await db.stop();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
})().catch(e => { console.error('FATAL', e); process.exit(1); });
