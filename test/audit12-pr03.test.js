/* audit12 PR03 回归测试：audit12 切片 A 的 A/01、A/02、A/04、A/05、A/07
 * （WASM / NATIVE 绑定层缺陷，纯 JS 引擎为参照实现）。
 *
 * 经公共 API（createTable / insert / insertMany / find / updateById /
 * removeById / use 钩子）断言外部可观测行为，三引擎结果对齐：
 *  - A/01：对象 API insert 拒绝重复主键 / 重复唯一列 / 缺必填列，不静默落库；
 *  - A/02：NATIVE 更新 / 删除后触发 afterUpdate / afterDelete 后置钩子；
 *  - A/04：beforeInsert 钩子返回的改写数组在 WASM / NATIVE 落库生效；
 *  - A/05：对象 API 行结果不携带未在 schema 声明的 created_at / updated_at；
 *  - A/07：顶层 $or / $and 逻辑算子在 WASM / NATIVE 正确展开，不再静默空结果。
 */
const assert = require('assert');
const { Database, JSQL, NativeJSQL } = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

// 预留的随机端口区间 45000–46999：本套件进程内直跑引擎、不绑定 socket；
// 若后续接入需要监听端口的驱动，从此区间取号并按 withRetry 重试，避免 EADDRINUSE。
function randomPort() {
  return 45000 + Math.floor(Math.random() * 2000);
}
async function withRetry(fn, retries = 3) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try { return await fn(); }
    catch (e) {
      lastErr = e;
      if (!/EADDRINUSE|address in use/i.test(e && e.message)) throw e;
      await new Promise(r => setTimeout(r, 50 * (i + 1)));
    }
  }
  throw lastErr;
}

const engines = [
  ['JS', async () => new Database(':memory:')],
  ['WASM', async () => { const d = new JSQL(); await d.start(); return d; }],
  ['NATIVE', async () => { const d = new NativeJSQL(); await d.start(); return d; }],
];

async function teardown(db) {
  try { if (typeof db.stop === 'function') await db.stop(); else if (typeof db.close === 'function') await db.close(); } catch (_) { /* 忽略拆卸异常 */ }
}

(async () => {
  // ---------- A/01：主键 / 唯一 / 必填约束三引擎一致拒绝 ----------
  await t('audit12 A/01 重复主键/唯一列/缺必填列在 WASM/NATIVE 拒绝且不静默落库', async () => {
    for (const [label, make] of engines) {
      const db = await withRetry(make);
      try {
        await db.createTable('u', {
          id: { type: 'integer', primaryKey: true },
          email: { type: 'string', unique: true },
          name: { type: 'string', required: true },
        });
        await db.insert('u', { id: 1, email: 'a@x.com', name: 'one' });

        await assert.rejects(
          () => db.insert('u', { id: 1, email: 'x@x.com', name: 'dup-pk' }),
          /Duplicate entry '1' for key 'id'/,
          `${label} 重复主键必须拒绝`);
        await assert.rejects(
          () => db.insert('u', { id: 2, email: 'a@x.com', name: 'dup-uniq' }),
          /Duplicate entry 'a@x.com' for key 'email'/,
          `${label} 重复唯一列必须拒绝`);
        await assert.rejects(
          () => db.insert('u', { id: 3, email: 'c@x.com' }),
          /Column 'name' cannot be null/,
          `${label} 缺必填列必须拒绝`);

        const rows = await db.find('u', {});
        assert.strictEqual(rows.length, 1, `${label} 违规行不得落库`);
        assert.deepStrictEqual(
          { id: rows[0].id, email: rows[0].email, name: rows[0].name },
          { id: 1, email: 'a@x.com', name: 'one' },
          `${label} 仅保留首条合法行`);
      } finally {
        await teardown(db);
      }
    }
  });

  // ---------- A/02：NATIVE 更新 / 删除触发 afterUpdate / afterDelete ----------
  await t('audit12 A/02 NATIVE afterUpdate/afterDelete 后置钩子与 JS/WASM 一致触发', async () => {
    for (const [label, make] of engines) {
      const counts = { afterUpdate: 0, afterDelete: 0 };
      const db = await withRetry(make);
      try {
        db.use({
          name: 'hook-count',
          hooks: {
            afterUpdate() { counts.afterUpdate++; },
            afterDelete() { counts.afterDelete++; },
          },
        });
        await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
        await db.insert('t', { id: 1, v: 'a' });
        await db.updateById('t', 1, { v: 'b' });
        await db.removeById('t', 1);
        assert.strictEqual(counts.afterUpdate, 1, `${label} afterUpdate 应触发一次`);
        assert.strictEqual(counts.afterDelete, 1, `${label} afterDelete 应触发一次`);
      } finally {
        await teardown(db);
      }
    }
  });

  // ---------- A/04：beforeInsert 改写数组在绑定层落库生效 ----------
  await t('audit12 A/04 beforeInsert 返回的改写数组在 WASM/NATIVE 被采用', async () => {
    for (const [label, make] of engines) {
      const db = await withRetry(make);
      try {
        db.use({
          name: 'upper',
          hooks: {
            beforeInsert(table, data) {
              return data.map(r => ({ ...r, name: String(r.name).toUpperCase() }));
            },
          },
        });
        await db.createTable('t', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
        await db.insert('t', { id: 1, name: 'alice' });
        const rows = await db.find('t', {});
        assert.strictEqual(rows.length, 1, `${label} 应写入一行`);
        assert.strictEqual(rows[0].name, 'ALICE', `${label} 钩子改写必须落库`);
      } finally {
        await teardown(db);
      }
    }
  });

  // ---------- A/05：行结果不泄漏未声明的时间戳字段 ----------
  await t('audit12 A/05 WASM/NATIVE 行结果不携带未声明 created_at/updated_at', async () => {
    for (const [label, make] of engines) {
      const db = await withRetry(make);
      try {
        await db.createTable('t', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
        await db.insert('t', { id: 1, name: 'x' });
        const rows = await db.find('t', {});
        assert.strictEqual(rows.length, 1, `${label} 应写入一行`);
        assert.ok(!('created_at' in rows[0]), `${label} 不得泄漏 created_at`);
        assert.ok(!('updated_at' in rows[0]), `${label} 不得泄漏 updated_at`);
        assert.deepStrictEqual(rows[0], { id: 1, name: 'x' }, `${label} 行形状与 schema 一致`);
      } finally {
        await teardown(db);
      }
    }
  });

  // ---------- A/07：顶层 $or / $and 逻辑算子正确展开 ----------
  await t('audit12 A/07 顶层 $or/$and 在 WASM/NATIVE 正确匹配不再静默空结果', async () => {
    const rows = [
      { id: 1, name: 'a', age: 30, city: 'x' },
      { id: 2, name: 'b', age: 17, city: 'y' },
      { id: 3, name: 'c', age: 30, city: 'x' },
      { id: 4, name: 'd', age: 42, city: 'z' },
      { id: 5, name: 'e', age: 17, city: 'y' },
    ];
    for (const [label, make] of engines) {
      const db = await withRetry(make);
      try {
        await db.createTable('t', {
          id: { type: 'integer', primaryKey: true },
          name: { type: 'string' },
          age: { type: 'integer' },
          city: { type: 'string' },
        });
        await db.insertMany('t', rows);
        const ids = async f => (await db.find('t', f)).map(r => r.id);
        assert.deepStrictEqual(
          await ids({ $or: [{ age: 17 }, { city: 'z' }] }),
          [2, 4, 5],
          `${label} $or 应析取命中`);
        assert.deepStrictEqual(
          await ids({ $and: [{ age: 30 }, { city: 'x' }] }),
          [1, 3],
          `${label} $and 应合取命中`);
      } finally {
        await teardown(db);
      }
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
