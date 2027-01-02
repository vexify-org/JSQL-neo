// audit23 S13 回归测试：向量 schema 维度归一、metric 错误信息别名、dimension/dim 别名归一。
'use strict';
const assert = require('assert');
const { Database } = require('../index.js');
const vector = require('../lib/vector.js');

let passed = 0;
let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n  ') : e)); }
}

(async () => {
  // A23-S13-01：对象 schema 中 vectorDim 为字符串等非数值时，维度比较先归一为数值；
  // 维度恰好匹配的向量不应被误拒，错误消息不得自相矛盾（"expected 3, got 3"）。
  await t('A23-S13-01 对象 schema vectorDim 字符串数值归一，匹配维度向量被接受', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: 'integer', e: { type: 'vector', vectorDim: '3' } });
    await db.insert('t', { id: 1, e: [1, 2, 3] });
    const r = await db.query('SELECT id, e FROM t ORDER BY id');
    assert.deepStrictEqual(r.rows, [[1, '[1,2,3]']]);
    // 维度不匹配仍按归一后的数值报错，消息一致
    await assert.rejects(() => db.insert('t', { id: 2, e: [1, 2] }),
      (e) => e && e.code === 'ER_VECTOR_DIMENSION' && /expected 3, got 2/.test(e.message));
    await db.close();
  });

  await t('A23-S13-01 非数值/非法维度在建表写入期被拒绝', () => {
    assert.throws(() => vector.parseVector('[1,2,3]', { dim: 'abc', label: 'e' }),
      (e) => e && e.code === 'ER_VECTOR_DIMENSION' && /Invalid vector dimension/i.test(e.message));
    assert.throws(() => vector.parseVector('[1,2,3]', { dim: 1.5, label: 'e' }),
      /Invalid vector dimension/i);
    assert.throws(() => vector.parseVector('[1,2,3]', { dim: 0, label: 'e' }),
      /Invalid vector dimension/i);
  });

  // A23-S13-04：未知 metric 错误信息列出代码实际接受的全部别名（cos/euclidean/ip 等）。
  await t('A23-S13-04 未知 metric 报错列出全部接受别名', () => {
    let msg = '';
    try {
      vector.resolveMetric('manhattan');
    } catch (e) {
      assert.strictEqual(e.code, 'ER_VECTOR_METRIC');
      msg = e.message;
    }
    assert.ok(msg, '未知 metric 应抛错');
    for (const alias of ['cosine', 'cos', 'l2', 'euclidean', 'inner', 'dot', 'ip']) {
      assert.ok(msg.includes(alias), `错误信息缺别名 ${alias}: ${msg}`);
    }
    // 别名仍可正常解析且与标准名距离结果一致
    assert.strictEqual(vector.resolveMetric('cos'), vector.resolveMetric('cosine'));
    assert.strictEqual(vector.resolveMetric('euclidean'), vector.resolveMetric('l2'));
    const q = [1, 0, 0], v = [0, 1, 0];
    assert.strictEqual(vector.resolveMetric('ip')(v, q), vector.resolveMetric('inner')(v, q));
    assert.strictEqual(vector.resolveMetric('dot')(v, q), vector.resolveMetric('inner')(v, q));
  });

  // A23-S13-05：dimension / dim 别名归一到标准字段 vectorDim，表定义/自省不残留别名键。
  await t('A23-S13-05 dimension 别名归一为 vectorDim', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: 'integer', e: { type: 'vector', dimension: 3 } });
    const schema = db.getTableSchema('t');
    assert.strictEqual(schema.e.vectorDim, 3);
    assert.strictEqual(schema.e.dimension, undefined);
    assert.strictEqual(schema.e.dim, undefined);
    await db.insert('t', { id: 1, e: [1, 2, 3] });
    const r = await db.query('SELECT id, e FROM t ORDER BY id');
    assert.deepStrictEqual(r.rows, [[1, '[1,2,3]']]);
    await db.close();
  });

  await t('A23-S13-05 dim 别名归一为 vectorDim 并按归一维度校验', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: 'integer', e: { type: 'vector', dim: 2 } });
    const schema = db.getTableSchema('t');
    assert.strictEqual(schema.e.vectorDim, 2);
    assert.strictEqual(schema.e.dim, undefined);
    assert.strictEqual(schema.e.dimension, undefined);
    await db.insert('t', { id: 2, e: [1, 2] });
    await assert.rejects(() => db.insert('t', { id: 3, e: [1, 2, 3] }), /dimension/i);
    await db.close();
  });

  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
