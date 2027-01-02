'use strict';
/* audit23 S12 回归测试（A23-S12-01 / 02 / 04 / 05 / 06 / 07 / 08 / 09）
 *
 * 覆盖：日期/时间戳列归一跨引擎一致、TRUNCATE 重置自增序号、无主键表对象 API
 * 不再静默空操作、复合主键按元组判重、未知列类型三端一致拒绝、列存小数 SUM/AVG
 * 定点精度、更新负载按 schema 白名单裁剪、insertMany 回包为行对象数组。
 *
 * 只用 Node 内置 + 本仓库代码；`node test/audit23-s12.test.js` 独立运行 EXIT 0。
 * WASM / NATIVE 绑定层在当前环境不可用时自动跳过对应断言，纯 JS 路径始终覆盖。
 */

const assert = require('assert');
const { Database } = require('../index.js');
const WasmClient = require('../lib/wasm_client.js');
const NativeClient = require('../lib/native_client.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

async function openJs() {
  const db = new Database(':memory:');
  await db.start();
  return db;
}

async function tryOpenWasm() {
  try {
    const db = new WasmClient.JSQL({ modules: false });
    await db.start();
    return db;
  } catch (e) {
    return null;
  }
}

async function tryOpenNative() {
  try {
    const db = new NativeClient.JSQL({ modules: false });
    await db.start();
    return db;
  } catch (e) {
    return null;
  }
}

async function engines() {
  const list = [{ name: 'JS', db: await openJs() }];
  const wasm = await tryOpenWasm();
  if (wasm) list.push({ name: 'WASM', db: wasm });
  if (NativeClient._nativeAvailable) {
    const nat = await tryOpenNative();
    if (nat) list.push({ name: 'NATIVE', db: nat });
  }
  return list;
}

const DATE_SCHEMA = {
  id: 'integer primary key autoincrement',
  d: 'date',
  dt: 'datetime',
  ts: 'timestamp',
};

(async () => {
  /* A23-S12-01：Date 对象 / 日期字符串写入 date / datetime / timestamp 列，
   * 三引擎按列类型归一（date=YYYY-MM-DD、datetime=YYYY-MM-DD HH:MM:SS、
   * timestamp=epoch 秒数 number），不再一律落 ISO 字符串。 */
  await t('A23-S12-01 日期/时间戳列归一跨引擎一致', async () => {
    const list = await engines();
    for (const { name, db } of list) {
      await db.createTable('t', DATE_SCHEMA);
      await db.insert('t', {
        d: new Date('2024-03-15T08:30:45.123Z'),
        dt: new Date('2024-03-15T08:30:45.123Z'),
        ts: new Date('2024-03-15T08:30:45.123Z'),
      });
      const rows = await db.find('t', {});
      assert.strictEqual(rows.length, 1, `${name} 应回 1 行`);
      const r = rows[0];
      assert.strictEqual(r.d, '2024-03-15', `${name} date 列应为 YYYY-MM-DD`);
      assert.strictEqual(r.dt, '2024-03-15 08:30:45', `${name} datetime 列应为 YYYY-MM-DD HH:MM:SS`);
      assert.strictEqual(typeof r.ts, 'number', `${name} timestamp 列应为 epoch 秒数 number`);
      assert.strictEqual(r.ts, 1710491445, `${name} timestamp epoch 秒数不符`);
      await db.stop();
    }
  });

  await t('A23-S12-01 非法日期在各引擎均拒绝（1292）', async () => {
    const js = await openJs();
    await js.createTable('bad', { d: 'date' });
    let jsErr = null;
    try { await js.insert('bad', { d: 'not-a-date' }); } catch (e) { jsErr = e; }
    assert.ok(jsErr, '纯 JS 非法日期应抛错');
    assert.strictEqual(jsErr.code, 1292);
    await js.stop();

    const wasm = await tryOpenWasm();
    if (wasm) {
      await wasm.createTable('bad', { d: 'date' });
      let wErr = null;
      try { await wasm.insert('bad', { d: 'not-a-date' }); } catch (e) { wErr = e; }
      assert.ok(wErr, 'WASM 非法日期应抛错');
      assert.strictEqual(wErr.code, 1292);
      await wasm.stop();
    }
  });

  /* A23-S12-02：TRUNCATE 清空后自增序号重置，下一条 id = 1（对齐 MySQL 语义 / 纯 JS）。 */
  await t('A23-S12-02 TRUNCATE 后自增序号重置为 1', async () => {
    const list = await engines();
    for (const { name, db } of list) {
      await db.createTable('t', { id: 'integer primary key autoincrement', v: 'integer' });
      await db.insert('t', { v: 10 });
      await db.insert('t', { v: 20 });
      const removed = await db.truncate('t');
      assert.strictEqual(removed, 2, `${name} truncate 应返回删除行数 2`);
      await db.insert('t', { v: 100 });
      const rows = await db.find('t', {});
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].id, 1, `${name} truncate 后下一条自增 id 应为 1`);
      await db.stop();
    }
  });

  /* A23-S12-04：无主键表走对象 API（update / removeWhere / truncate）不得静默空操作。 */
  await t('A23-S12-04 无主键表 update/removeWhere/truncate 生效', async () => {
    const list = await engines();
    for (const { name, db } of list) {
      await db.createTable('np', { name: 'string', age: 'integer' });
      await db.insert('np', { name: 'x', age: 1 });
      await db.insert('np', { name: 'y', age: 2 });

      const updated = await db.update('np', { name: 'x' }, { age: 99 });
      assert.strictEqual(updated, 1, `${name} update 应命中 1 行`);
      let rows = await db.find('np', { name: 'x' });
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(rows[0].age, 99, `${name} 无主键表更新未落库`);

      const removed = await db.removeWhere('np', { name: 'y' });
      assert.strictEqual(removed.ok, true);
      assert.strictEqual(removed.count, 1, `${name} removeWhere 应删除 1 行`);
      rows = await db.find('np', {});
      assert.strictEqual(rows.length, 1);

      const truncated = await db.truncate('np');
      assert.strictEqual(truncated, 1, `${name} truncate 应清空剩余 1 行`);
      rows = await db.find('np', {});
      assert.strictEqual(rows.length, 0);
      await db.stop();
    }
  });

  /* A23-S12-05：复合主键按 (a,b) 元组判重，第二列不同不得被误判为重复；重复元组拒绝 1062。 */
  await t('A23-S12-05 复合主键按元组判重', async () => {
    const composite = {
      a: { type: 'string', primaryKey: true },
      b: { type: 'integer', primaryKey: true },
      v: 'integer',
    };
    const list = await engines();
    for (const { name, db } of list) {
      await db.createTable('cp', composite);
      await db.insert('cp', { a: 'x', b: 1, v: 10 });
      await db.insert('cp', { a: 'x', b: 2, v: 20 });
      let rows = await db.find('cp', {});
      assert.strictEqual(rows.length, 2, `${name} 复合主键两行都应落库`);

      let dupErr = null;
      try { await db.insert('cp', { a: 'x', b: 1, v: 30 }); } catch (e) { dupErr = e; }
      assert.ok(dupErr, `${name} 重复复合元组应拒绝`);
      assert.strictEqual(dupErr.code, 1062, `${name} 重复元组应为 ER_DUP_ENTRY 1062`);
      rows = await db.find('cp', {});
      assert.strictEqual(rows.length, 2, `${name} 重复元组不得落库`);
      await db.stop();
    }
  });

  /* A23-S12-06：未知列类型三端一致在建表期拒绝（1064）。 */
  await t('A23-S12-06 未知列类型建表一致拒绝', async () => {
    const js = await openJs();
    let jsErr = null;
    try { await js.createTable('bad', { a: { type: 'bogus_type' } }); } catch (e) { jsErr = e; }
    assert.ok(jsErr, '纯 JS 未知列类型应抛错');
    assert.strictEqual(jsErr.code, 1064);
    await js.stop();

    const wasm = await tryOpenWasm();
    if (wasm) {
      let wErr = null;
      try { await wasm.createTable('bad', { a: { type: 'bogus_type' } }); } catch (e) { wErr = e; }
      assert.ok(wErr, 'WASM 未知列类型应抛错');
      assert.strictEqual(wErr.code, 1064);
      await wasm.stop();
    }
  });

  /* A23-S12-07：列存快路径 SUM/AVG 定点十进制，不出现 1.1+2.2 浮点尾差。 */
  await t('A23-S12-07 列存 SUM/AVG 小数精度与行存一致', async () => {
    const db = await openJs();
    await db.createTable('cf', { g: 'string', f: 'float' });
    await db.insert('cf', [
      { g: 'a', f: 1.1 }, { g: 'a', f: 2.2 },
      { g: 'b', f: 3.3 }, { g: 'b', f: 4.4 },
    ]);
    await db.convertToColumnar('cf');
    const res = await db.query(
      'SELECT g, SUM(f) s, AVG(f) af FROM cf GROUP BY g ORDER BY g'
    );
    const rows = res.rows || [];
    assert.strictEqual(rows.length, 2);
    const a = rows[0], b = rows[1];
    assert.strictEqual(a[0], 'a');
    assert.strictEqual(Number(a[1]), 3.3, 'a 组 SUM 应为 3.3');
    assert.strictEqual(Number(a[2]), 1.65, 'a 组 AVG 应为 1.65');
    assert.strictEqual(b[0], 'b');
    assert.strictEqual(Number(b[1]), 7.7, 'b 组 SUM 应为 7.7');
    assert.strictEqual(Number(b[2]), 3.85, 'b 组 AVG 应为 3.85');
    await db.stop();
  });

  /* A23-S12-08：更新负载按 schema 白名单裁剪，未声明字段不并入行（三端行形状一致）。 */
  await t('A23-S12-08 更新未知列被裁剪不落库', async () => {
    const list = await engines();
    for (const { name, db } of list) {
      await db.createTable('up', { id: 'integer primary key autoincrement', name: 'string', age: 'integer' });
      await db.insert('up', { name: 'x', age: 1 });
      await db.update('up', { id: 1 }, { age: 99, ghost: 'z' });
      await db.updateById('up', 1, { ghost2: 1 });
      const rows = await db.find('up', {});
      assert.strictEqual(rows.length, 1);
      const r = rows[0];
      assert.strictEqual(r.age, 99);
      assert.ok(!('ghost' in r), `${name} 未声明字段 ghost 不得并入行`);
      assert.ok(!('ghost2' in r), `${name} 未声明字段 ghost2 不得并入行`);
      await db.stop();
    }
  });

  /* A23-S12-09：insertMany 回包为插入后的行对象数组（与纯 JS 一致），不是 id 标量数组。 */
  await t('A23-S12-09 insertMany 返回行对象数组', async () => {
    const list = await engines();
    for (const { name, db } of list) {
      await db.createTable('im', { id: 'integer primary key autoincrement', name: 'string', age: 'integer' });
      const inserted = await db.insertMany('im', [{ name: 'a', age: 1 }, { name: 'b', age: 2 }]);
      assert.ok(Array.isArray(inserted), `${name} insertMany 应回数组`);
      assert.strictEqual(inserted.length, 2);
      for (const row of inserted) {
        assert.ok(row && typeof row === 'object', `${name} 回包元素应为行对象`);
        assert.ok(typeof row.id === 'number' || typeof row.id === 'bigint', `${name} 行对象应带主键 id`);
      }
      assert.strictEqual(inserted[0].name, 'a');
      assert.strictEqual(inserted[0].age, 1);
      assert.strictEqual(inserted[1].name, 'b');
      assert.strictEqual(inserted[1].age, 2);
      await db.stop();
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
