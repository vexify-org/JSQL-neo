// audit10 G10 pr10 回归测试：#658
// NativeJSQL 的 updateById / removeById 原先只入 opBuffer、函数无返回值，
// 调用方拿到 undefined，读 r.ok 会抛 Cannot read properties of undefined。
// 修复后与纯 JS Database / WASM 引擎形状一致：命中 { ok: true }，
// 未命中 { ok: false, error: 'not found' }。
const assert = require('assert');
const { NativeJSQL } = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

(async () => {
  // ---------- updateById：命中 / 未命中 ----------
  await t('#658 updateById 命中返回 {ok:true}，且目标行被更新', async () => {
    const db = new NativeJSQL();
    await db.start();
    await db.createTable('users', { id: 'integer primary key auto_increment', name: 'string', age: 'integer' });
    await db.insert('users', { name: 'Alice', age: 30 });

    const r = await db.updateById('users', 1, { age: 31 });
    assert(r !== undefined && r !== null, '返回值不能是 undefined/null');
    assert.strictEqual(typeof r, 'object', '返回值必须是结果对象');
    assert.strictEqual(r.ok, true, '命中应返回 ok: true');

    const row = await db.findById('users', 1);
    assert.strictEqual(row.age, 31, '更新必须落库');
    await db.stop();
  });

  await t('#658 updateById 未命中返回 {ok:false,error:"not found"}，非 undefined、非静默成功', async () => {
    const db = new NativeJSQL();
    await db.start();
    await db.createTable('users', { id: 'integer primary key auto_increment', name: 'string', age: 'integer' });
    await db.insert('users', { name: 'Alice', age: 30 });

    const r = await db.updateById('users', 999, { age: 1 });
    assert(r !== undefined && r !== null, '返回值不能是 undefined/null');
    assert.strictEqual(r.ok, false, '未命中应返回 ok: false');
    assert.strictEqual(r.error, 'not found', '未命中应带 not found 标识');

    const row = await db.findById('users', 1);
    assert.strictEqual(row.age, 30, '未命中不得改动存量行');
    await db.stop();
  });

  // ---------- removeById：命中 / 未命中 ----------
  await t('#658 removeById 命中返回 {ok:true}，且目标行被删除', async () => {
    const db = new NativeJSQL();
    await db.start();
    await db.createTable('users', { id: 'integer primary key auto_increment', name: 'string', age: 'integer' });
    await db.insert('users', { name: 'Alice', age: 30 });

    const r = await db.removeById('users', 1);
    assert(r !== undefined && r !== null, '返回值不能是 undefined/null');
    assert.strictEqual(typeof r, 'object', '返回值必须是结果对象');
    assert.strictEqual(r.ok, true, '命中应返回 ok: true');

    assert.strictEqual(await db.count('users'), 0, '删除必须落库');
    await db.stop();
  });

  await t('#658 removeById 未命中返回 {ok:false,error:"not found"}，非 undefined、非静默成功', async () => {
    const db = new NativeJSQL();
    await db.start();
    await db.createTable('users', { id: 'integer primary key auto_increment', name: 'string', age: 'integer' });
    await db.insert('users', { name: 'Alice', age: 30 });

    const r = await db.removeById('users', 999);
    assert(r !== undefined && r !== null, '返回值不能是 undefined/null');
    assert.strictEqual(r.ok, false, '未命中应返回 ok: false');
    assert.strictEqual(r.error, 'not found', '未命中应带 not found 标识');

    assert.strictEqual(await db.count('users'), 1, '未命中不得删除存量行');
    await db.stop();
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
