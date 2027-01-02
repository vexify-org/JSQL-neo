/*
 * audit22 S12 回归：多引擎一致性 / WASM / NATIVE / 绑定层。
 * 用法：node test/audit22-s12.test.js
 *
 * 覆盖清单内 13 条已接受缺陷（S12-05 / S12-12 / S12-16 已被 Organizer 去重剔除，不在本文件）：
 *   S12-01 重复 beginTx 守卫（ER_TRANSACTION_ACTIVE 1568）
 *   S12-02 无事务 commit/rollback 抛 ER_NO_TRANSACTION(1569)
 *   S12-03 count 缺表抛 ER_NO_SUCH_TABLE(1146)，不再误报 0 行
 *   S12-04 float/decimal/number 列字符串数值归一成 number
 *   S12-06 WASM 补 aggregate 列式聚合包装（与 NATIVE 对称）
 *   S12-07 NATIVE 补 createIndex/dropIndex 对象 API（与 WASM 对称）
 *   S12-08 过滤条件 {field: undefined} 不再被序列化成空约束命中整表
 *   S12-09 limit=0 与未传 limit 同口径（不截断）
 *   S12-10 纯 JS insert([]) 为 0 行 no-op；非对象行抛 TypeError
 *   S12-11 非法分页参数（负数/NaN/Infinity）三端统一抛错
 *   S12-13 建表/删表违例带 SQL 错误码（1050 / 1146）
 *   S12-14 补 inTransaction / hasActiveTx / getTransactionState 自省方法
 *   S12-15 读回行缺省列（无默认值、插入时未提供）与纯 JS 行形状一致，不回填 null
 *
 * 引擎口径：纯 JS Database 始终可用；WASM 绑定始终可用；NATIVE 绑定在预编译
 * 二进制不可用时整组跳过（沿用既有测试口径）。仅使用内置模块 + 仓库源码，
 * 全部内存引擎，不落临时文件。
 */
const assert = require('assert');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const Database = require(path.join(ROOT, 'lib', 'database.js'));
const WasmMod = require(path.join(ROOT, 'lib', 'wasm_client.js'));
const NativeMod = require(path.join(ROOT, 'lib', 'native_client.js'));
const { ErrorCodes } = require(path.join(ROOT, 'lib', 'errors.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + (e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n') : e)); }
}

const SCHEMA = {
  id: { type: 'integer', primaryKey: true, autoIncrement: true },
  name: { type: 'string' },
  age: { type: 'integer' },
  score: { type: 'float' },
  amt: { type: 'decimal' },
  note: { type: 'string', default: 'd' },
};

function expectCode(e, codeKey) {
  assert.ok(e, '应抛错');
  const expected = ErrorCodes[codeKey] ? ErrorCodes[codeKey].code : codeKey;
  assert.strictEqual(e.code, expected, `错误码应为 ${expected}（${codeKey}），实际 ${e.code}（消息: ${e.message}）`);
}

/* ---------------- 绑定层（WASM / NATIVE）共用场景 ---------------- */
async function bindingScenarios(label, JSQL) {
  await t(`[${label}] S12-01 重复 beginTx 抛 ER_TRANSACTION_ACTIVE`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('t', SCHEMA);
    await db.beginTx();
    let second = null;
    try { await db.beginTx(); } catch (e) { second = e; }
    expectCode(second, 'ER_TRANSACTION_ACTIVE');
    await db.rollback();
    await db.stop();
  });

  await t(`[${label}] S12-02 无事务 commit/rollback 抛 ER_NO_TRANSACTION`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('t', SCHEMA);
    let commitErr = null, rollbackErr = null;
    try { await db.commit(); } catch (e) { commitErr = e; }
    try { await db.rollback(); } catch (e) { rollbackErr = e; }
    expectCode(commitErr, 'ER_NO_TRANSACTION');
    expectCode(rollbackErr, 'ER_NO_TRANSACTION');
    await db.stop();
  });

  await t(`[${label}] S12-03 count 缺表抛 1146 而非 0 行`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('t', SCHEMA);
    let err = null;
    try { await db.count('ghost_table'); } catch (e) { err = e; }
    expectCode(err, 'ER_NO_SUCH_TABLE');
    await db.stop();
  });

  await t(`[${label}] S12-04 float/decimal 字符串数值读回为 number`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('t', SCHEMA);
    await db.insert('t', [{ name: 'a', age: '7', score: '9.5', amt: '9.99' }]);
    const row = (await db.find('t', { name: 'a' }))[0];
    assert.strictEqual(row.age, 7);
    assert.strictEqual(typeof row.age, 'number');
    assert.strictEqual(row.score, 9.5);
    assert.strictEqual(typeof row.score, 'number');
    assert.strictEqual(row.amt, 9.99);
    assert.strictEqual(typeof row.amt, 'number');
    await db.stop();
  });

  await t(`[${label}] S12-06 aggregate 列式聚合可用（SUM）`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('agg', SCHEMA);
    await db.insert('agg', [{ name: 'a', age: 10 }, { name: 'b', age: 20 }, { name: 'c', age: 30 }]);
    assert.strictEqual(typeof db.aggregate, 'function', 'aggregate 应暴露为方法');
    const sum = await db.aggregate('agg', 'SUM', 'age');
    assert.strictEqual(sum, 60, `SUM(age) 应为 60，实际 ${sum}`);
    await db.stop();
  });

  await t(`[${label}] S12-07 createIndex/dropIndex 对象 API 对称暴露`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('t', SCHEMA);
    assert.strictEqual(typeof db.createIndex, 'function', 'createIndex 应暴露为方法');
    assert.strictEqual(typeof db.dropIndex, 'function', 'dropIndex 应暴露为方法');
    const idx = await db.createIndex('t', ['name'], { name: 'ni' });
    assert.strictEqual(idx.name, 'ni');
    assert.deepStrictEqual(idx.columns, ['name']);
    const dropped = await db.dropIndex('t', 'ni');
    assert.strictEqual(dropped.dropped, true);
    await db.stop();
  });

  await t(`[${label}] S12-08 {field: undefined} 不命中整表`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('t', SCHEMA);
    await db.insert('t', [{ name: 'a' }, { name: 'b' }]);
    const byName = await db.find('t', { name: undefined });
    assert.strictEqual(byName.length, 0, `{name: undefined} 应返回 0 行，实际 ${byName.length}`);
    const byId = await db.find('t', { id: undefined });
    assert.strictEqual(byId.length, 0, `{id: undefined} 应返回 0 行，实际 ${byId.length}`);
    await db.stop();
  });

  await t(`[${label}] S12-09 limit=0 按无 limit 处理（返回全部）`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('t', SCHEMA);
    await db.insert('t', [{ name: 'a' }, { name: 'b' }, { name: 'c' }]);
    const rows = await db.find('t', {}, { limit: 0 });
    assert.strictEqual(rows.length, 3, `limit=0 应返回全部 3 行，实际 ${rows.length}`);
    await db.stop();
  });

  await t(`[${label}] S12-11 非法 limit/offset 抛错`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('t', SCHEMA);
    await db.insert('t', [{ name: 'a' }]);
    for (const [label2, opts] of [['limit -1', { limit: -1 }], ['offset NaN', { offset: NaN }], ['limit Infinity', { limit: Infinity }]]) {
      let err = null;
      try { await db.find('t', {}, opts); } catch (e) { err = e; }
      assert.ok(err, `${label2} 应抛错`);
      assert.ok(/non-negative|finite/i.test(err.message), `${label2} 错误消息: ${err.message}`);
    }
    await db.stop();
  });

  await t(`[${label}] S12-13 建表/删表违例带错误码 1050 / 1146`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('t', SCHEMA);
    let dup = null, dropMissing = null;
    try { await db.createTable('t', SCHEMA); } catch (e) { dup = e; }
    expectCode(dup, 'ER_TABLE_EXISTS_ERROR');
    try { await db.dropTable('ghost'); } catch (e) { dropMissing = e; }
    expectCode(dropMissing, 'ER_NO_SUCH_TABLE');
    await db.stop();
  });

  await t(`[${label}] S12-14 事务状态自省方法可用`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('t', SCHEMA);
    assert.strictEqual(typeof db.inTransaction, 'function');
    assert.strictEqual(typeof db.hasActiveTx, 'function');
    assert.strictEqual(typeof db.getTransactionState, 'function');
    const idle = db.getTransactionState();
    assert.strictEqual(idle.active, false);
    assert.strictEqual(db.inTransaction(), false);
    assert.strictEqual(db.hasActiveTx(), false);
    await db.beginTx();
    assert.strictEqual(db.inTransaction(), true);
    assert.strictEqual(db.hasActiveTx(), true);
    assert.strictEqual(db.getTransactionState().active, true);
    await db.rollback();
    assert.strictEqual(db.hasActiveTx(), false);
    await db.stop();
  });

  await t(`[${label}] S12-15 缺省列行形状与纯 JS 对齐（显式 null 保留，省略列不回填）`, async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('t', SCHEMA);
    await db.insert('t', [{ name: 'x', age: null, note: null }, { name: 'y' }]);
    const rows = await db.find('t', {}, { limit: 100 });
    const x = rows.find(r => r.name === 'x');
    const y = rows.find(r => r.name === 'y');
    // 显式传入 null 的列保留 null
    assert.strictEqual(x.age, null, '显式 null 的 age 应保留');
    assert.strictEqual(x.note, null, '显式 null 的 note 应保留');
    // 无默认值、插入时省略的 age 不回填；有默认值的 note 保留默认值
    assert.ok(!('age' in y), `省略列 age 不应出现在行内: ${JSON.stringify(y)}`);
    assert.strictEqual(y.note, 'd', `省略的默认列 note 应回默认值 'd'，实际 ${y.note}`);
    await db.stop();
  });
}

/* ---------------- 纯 JS 引擎场景 ---------------- */
async function jsScenarios() {
  await t('[JS] S12-10 insert([]) 为 0 行 no-op，非对象行抛 TypeError', async () => {
    const db = new Database(':memory:');
    await db.start();
    await db.createTable('t', SCHEMA);
    const empty = await db.insert('t', []);
    assert.deepStrictEqual(empty, []);
    assert.strictEqual(await db.count('t'), 0);
    for (const [label, bad] of [['null', null], ['undefined', undefined], ['number', 123]]) {
      let err = null;
      try { await db.insert('t', bad); } catch (e) { err = e; }
      assert.ok(err, `insert(${label}) 应抛错`);
      assert.ok(err instanceof TypeError, `应为 TypeError，实际 ${err.constructor.name}`);
    }
    assert.strictEqual(await db.count('t'), 0);
    await db.stop();
  });

  await t('[JS] S12-11 非法 limit/offset 抛错', async () => {
    const db = new Database(':memory:');
    await db.start();
    await db.createTable('t', SCHEMA);
    await db.insert('t', [{ name: 'a' }]);
    for (const [label, opts] of [['limit -1', { limit: -1 }], ['offset NaN', { offset: NaN }], ['limit Infinity', { limit: Infinity }]]) {
      let err = null;
      try { await db.find('t', {}, opts); } catch (e) { err = e; }
      assert.ok(err, `${label} 应抛错`);
      assert.ok(/finite non-negative/i.test(err.message), `${label} 错误消息: ${err.message}`);
    }
    await db.stop();
  });

  await t('[JS] S12-15 缺省列省略、显式 null 保留', async () => {
    const db = new Database(':memory:');
    await db.start();
    await db.createTable('t', SCHEMA);
    await db.insert('t', [{ name: 'x', age: null, note: null }, { name: 'y' }]);
    const rows = await db.find('t', {});
    const x = rows.find(r => r.name === 'x');
    const y = rows.find(r => r.name === 'y');
    assert.strictEqual(x.age, null);
    assert.strictEqual(x.note, null);
    assert.ok(!('age' in y), `省略列 age 不应出现在行内: ${JSON.stringify(y)}`);
    assert.strictEqual(y.note, 'd');
    await db.stop();
  });

  await t('[JS] S12-03 count 缺表抛 1146', async () => {
    const db = new Database(':memory:');
    await db.start();
    await db.createTable('t', SCHEMA);
    let err = null;
    try { await db.count('ghost_table'); } catch (e) { err = e; }
    expectCode(err, 'ER_NO_SUCH_TABLE');
    await db.stop();
  });

  await t('[JS] S12-04 float/decimal 字符串数值读回为 number', async () => {
    const db = new Database(':memory:');
    await db.start();
    await db.createTable('t', SCHEMA);
    await db.insert('t', [{ name: 'a', age: '7', score: '9.5', amt: '9.99' }]);
    const row = (await db.find('t', { name: 'a' }))[0];
    assert.strictEqual(row.age, 7);
    assert.strictEqual(typeof row.age, 'number');
    assert.strictEqual(row.score, 9.5);
    assert.strictEqual(typeof row.score, 'number');
    assert.strictEqual(row.amt, 9.99);
    assert.strictEqual(typeof row.amt, 'number');
    await db.stop();
  });
}

(async () => {
  await jsScenarios();
  await bindingScenarios('WASM', WasmMod.JSQL);

  if (NativeMod._nativeAvailable) {
    await bindingScenarios('NATIVE', NativeMod.JSQL);
  } else {
    console.log('  (skip: NATIVE 预编译二进制不可用，沿用既有测试口径整组跳过)');
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => {
  console.error('[FATAL]', e && e.stack ? e.stack.split('\n').slice(0, 3).join('\n') : e);
  process.exit(1);
});
