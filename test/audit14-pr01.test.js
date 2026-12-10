/*
 * audit14 pr01 回归测试：B-01 / B-02 / B-03 / B-04 / B-07（绑定层五条 P2）。
 *   node test/audit14-pr01.test.js
 *
 * 覆盖（三引擎对象 API 直连，不依赖线协议驱动）：
 *   B-01 WASM 自增主键表显式重复主键在 insert 当次拒绝，不拖到下一次读才抛。
 *   B-02 beforeUpdate 钩子返回的改写 data 在 WASM / NATIVE 绑定层回写（纯 JS 已生效）。
 *   B-03 同实例并发 insert，每个调用按行序取回自己的主键，不再拿到 null。
 *   B-04 find 不传 limit 不做隐式 100 行截断，返回全部匹配行。
 *   B-07 对象/数组写进 string 标量列当次拒绝（1292），不再静默落库为 null。
 */
const assert = require('assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const Database = require(path.join(ROOT, 'lib', 'database'));
const WasmClient = require(path.join(ROOT, 'lib', 'wasm_client'));
const NativeClient = require(path.join(ROOT, 'lib', 'native_client'));

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`not ok - ${name}\n  ${(e && e.message) || e}`);
  }
}

function engineList() {
  const list = [
    { name: 'js', make: async () => new Database(':memory:') },
    { name: 'wasm', make: async () => { const d = new WasmClient.JSQL(); await d.start(); return d; } },
  ];
  if (NativeClient._nativeAvailable) {
    list.push({ name: 'native', make: async () => { const d = new NativeClient.JSQL(); await d.start(); return d; } });
  }
  return list;
}

async function closeDb(db) {
  if (db && typeof db.stop === 'function') await db.stop();
}

(async () => {
  // B-01：WASM 显式重复主键当次拒绝（纯 JS / NATIVE 早已即时拒绝，本条针对 WASM 残留路径）。
  await t('B-01 WASM 显式重复主键在 insert 当次抛 ER_DUP_ENTRY', async () => {
    const db = new WasmClient.JSQL();
    await db.start();
    await db.createTable('u', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      name: { type: 'string' },
    });
    await db.insert('u', { id: 1, name: 'A' });
    await assert.rejects(
      () => db.insert('u', { id: 1, name: 'DUP' }),
      /Duplicate entry/,
    );
    const rows = await db.find('u', {});
    assert.strictEqual(rows.length, 1, '重复主键不应产生第二行');
    await closeDb(db);
  });

  // B-02：beforeUpdate 改写 data 三引擎回写一致。
  for (const e of engineList()) {
    await t(`B-02 ${e.name} beforeUpdate 钩子返回的改写 data 回写`, async () => {
      const db = await e.make();
      await db.createTable('r', {
        id: { type: 'integer', primaryKey: true, autoIncrement: true },
        name: { type: 'string' },
      });
      db.on('beforeUpdate', (table, id, d) => ({ ...d, name: d.name + '-u' }));
      await db.insert('r', { name: 'RW' });
      await db.updateById('r', 1, { name: 'UP' });
      const row = (await db.find('r', {}))[0];
      assert.strictEqual(row.name, 'UP-u', 'beforeUpdate 改写后的 name 应落库');
      await closeDb(db);
    });
  }

  // B-03：并发 insert 各自取回主键，不出现 null 结果。
  for (const e of engineList()) {
    await t(`B-03 ${e.name} 并发 insert 按行序回传各自主键`, async () => {
      const db = await e.make();
      await db.createTable('c', {
        id: { type: 'integer', primaryKey: true, autoIncrement: true },
        name: { type: 'string' },
      });
      const res = await Promise.all(
        Array.from({ length: 20 }, (_, i) => db.insert('c', { name: `r${i}` })),
      );
      const ids = res.flat().map(String);
      assert.strictEqual(ids.length, 20, '每个并发调用都应回传一个主键');
      assert.ok(ids.every((x) => x !== 'null' && x !== 'undefined'), '主键不应为 null/undefined');
      assert.strictEqual(new Set(ids).size, 20, '回传主键应互不相同');
      assert.strictEqual(await db.count('c'), 20, '落库行数应为 20');
      await closeDb(db);
    });
  }

  // B-04：不传 limit 时返回全部匹配行；显式 limit 仍生效。
  for (const e of engineList()) {
    await t(`B-04 ${e.name} find 未传 limit 不截断到 100 行`, async () => {
      const db = await e.make();
      await db.createTable('t', {
        id: { type: 'integer', primaryKey: true, autoIncrement: true },
        name: { type: 'string' },
      });
      for (let i = 0; i < 120; i++) await db.insert('t', { name: `r${i}` });
      const all = await db.find('t', {});
      assert.strictEqual(all.length, 120, '未传 limit 应返回全部 120 行');
      const capped = await db.find('t', {}, { limit: 50 });
      assert.strictEqual(capped.length, 50, '显式 limit 仍应生效');
      await closeDb(db);
    });
  }

  // B-07：对象/数组写进 string 标量列当次拒绝（绑定层）。
  for (const e of engineList().filter((x) => x.name !== 'js')) {
    await t(`B-07 ${e.name} 对象/数组写入 string 列抛 1292`, async () => {
      const db = await e.make();
      await db.createTable('t', {
        id: { type: 'integer', primaryKey: true, autoIncrement: true },
        s: { type: 'string' },
        n: { type: 'integer' },
      });
      await assert.rejects(() => db.insert('t', { s: { a: 1 }, n: 1 }), /Truncated incorrect string value/);
      await assert.rejects(() => db.insert('t', { s: ['a', 'b'], n: 2 }), /Truncated incorrect string value/);
      assert.strictEqual(await db.count('t'), 0, '错配值不应落库');
      await closeDb(db);
    });
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
