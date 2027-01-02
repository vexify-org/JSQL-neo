// audit22 S13 回归测试（A22-S13-01 .. A22-S13-06）—— VECTOR 向量检索全链路。
// 仅使用 Node 内置模块 + 当前 worktree 源码，不依赖外部驱动 / NODE_PATH。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { Database, executeSQL } = require('../index.js');

let passed = 0;
let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) {
    failed++;
    console.error('not ok - ' + name + '\n  ' + (e && e.stack ? e.stack.split('\n').slice(0, 5).join('\n  ') : e));
  }
}

(async () => {
  // ---------- A22-S13-01：JS API 简写 'vector(n)' 被解析 ----------
  await t('A22-S13-01 createTable 简写 vector(3) 归一 type/vectorDim，维度校验生效，落库为紧凑 JSON 串', async () => {
    const db = new Database(':memory:');
    try {
      await db.createTable('t', { id: 'integer primary key', e: 'vector(3)' });
      const schema = db.getTableSchema('t');
      assert.strictEqual(schema.e.type, 'vector');
      assert.strictEqual(schema.e.vectorDim, 3);

      await db.insert('t', { id: 1, e: [1, 2, 3] });
      await assert.rejects(
        () => db.insert('t', { id: 2, e: [1, 2] }),
        (e) => e && e.code === 'ER_VECTOR_DIMENSION' && /expected 3, got 2/.test(e.message)
      );
      const rows = await db.find('t', {});
      assert.strictEqual(rows.length, 1);
      assert.strictEqual(typeof rows[0].e, 'string');
      assert.strictEqual(Array.isArray(rows[0].e), false);
      assert.strictEqual(rows[0].e, '[1,2,3]');
    } finally { db.close(); }
  });

  // ---------- A22-S13-02：DDL 阶段校验 VECTOR 默认值 ----------
  await t('A22-S13-02 维度不符 / 非法 JSON 的 VECTOR 默认值在建表时拒绝，合法默认值可落库', async () => {
    const db = new Database(':memory:');
    try {
      await assert.rejects(
        () => executeSQL(db, "CREATE TABLE b1 (id INT PRIMARY KEY, e VECTOR(3) DEFAULT '[1,2]')", { safety: false }),
        (e) => e && e.code === 'ER_VECTOR_DIMENSION'
      );
      await assert.rejects(
        () => executeSQL(db, "CREATE TABLE b2 (id INT PRIMARY KEY, e VECTOR(2) DEFAULT 'abc')", { safety: false }),
        (e) => e && e.code === 'ER_VECTOR_INVALID'
      );
      // 合法默认向量：建表成功，未显式给值时按默认值落库
      await executeSQL(db, "CREATE TABLE ok (id INT PRIMARY KEY, e VECTOR(2) DEFAULT '[1,1]')", { safety: false });
      await db.query('INSERT INTO ok (id) VALUES (1)');
      const rows = await db.find('ok', {});
      assert.strictEqual(rows[0].e, '[1,1]');
    } finally { db.close(); }
  });

  // ---------- A22-S13-03：CTAS / SELECT INTO 保留向量列类型与维度 ----------
  await t('A22-S13-03 CTAS 与 SELECT INTO 保留 VECTOR 类型和 vectorDim，错误维度被拒绝', async () => {
    const db = new Database(':memory:');
    try {
      await db.query('CREATE TABLE docs (id INT PRIMARY KEY, e VECTOR(3))');
      await db.query("INSERT INTO docs VALUES (1,'[1,0,0]')");

      await db.query('CREATE TABLE ctas AS SELECT id, e FROM docs');
      const ctasSchema = db.getTableSchema('ctas');
      assert.strictEqual(ctasSchema.e.type, 'vector');
      assert.strictEqual(ctasSchema.e.vectorDim, 3);
      await assert.rejects(
        () => db.query("INSERT INTO ctas VALUES (2, '[1,2]')"),
        (e) => e && e.code === 'ER_VECTOR_DIMENSION'
      );

      await db.query('SELECT id, e INTO snap FROM docs');
      const snapSchema = db.getTableSchema('snap');
      assert.strictEqual(snapSchema.e.type, 'vector');
      assert.strictEqual(snapSchema.e.vectorDim, 3);
    } finally { db.close(); }
  });

  // ---------- A22-S13-04：对象 schema 缺 vectorDim 时拒绝建表 ----------
  await t('A22-S13-04 对象 schema 向量列缺维度时建表报错；带 vectorDim/dimension/dim 别名可正常写入', async () => {
    const bad = new Database(':memory:');
    await assert.rejects(
      () => bad.createTable('t', { id: { type: 'integer', primaryKey: true }, e: { type: 'vector' } }),
      /dimension/i
    );
    bad.close();

    const db = new Database(':memory:');
    try {
      await db.createTable('a', { id: { type: 'integer', primaryKey: true }, e: { type: 'vector', vectorDim: 3 } });
      await db.insert('a', { id: 1, e: [1, 2, 3] });
      assert.strictEqual((await db.find('a', {}))[0].e, '[1,2,3]');

      const db2 = new Database(':memory:');
      await db2.createTable('b', { id: { type: 'integer', primaryKey: true }, e: { type: 'vector', dimension: 2 } });
      await db2.insert('b', { id: 1, e: [1, 2] });
      assert.strictEqual((await db2.find('b', {}))[0].e, '[1,2]');
      db2.close();
    } finally { db.close(); }
  });

  // ---------- A22-S13-05：index.d.ts 类型声明收录向量列 ----------
  await t('A22-S13-05 FieldType 含 vector，FieldDef 声明 vectorDim 字段', async () => {
    const dts = fs.readFileSync(path.join(__dirname, '..', 'index.d.ts'), 'utf8');
    const fieldTypeBlock = (dts.match(/export type FieldType[\s\S]*?;/) || [''])[0];
    assert.ok(/'vector'/.test(fieldTypeBlock), 'FieldType 联合类型应包含 \'vector\'');
    const fieldDefBlock = (dts.match(/export interface FieldDef[\s\S]*?\n  \}/) || [''])[0];
    assert.ok(/vectorDim\?:\s*number/.test(fieldDefBlock), 'FieldDef 应声明 vectorDim?: number');
  });

  // ---------- A22-S13-06：预处理占位符绑定数组 / TypedArray 向量 ----------
  await t('A22-S13-06 prepare 占位符绑定数组 / TypedArray 归一为紧凑 JSON 串；错误维度被拒绝；JSON 对象仍序列化', async () => {
    const db = new Database(':memory:');
    try {
      await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
      const prep = db.prepare('INSERT INTO v VALUES (?, ?)');
      await prep.run(1, [1, 1]);
      await prep.run(2, new Float64Array([0, 1]));
      await prep.run(3, new Int32Array([2, 3]));
      await assert.rejects(
        () => db.prepare('INSERT INTO v VALUES (?, ?)').run(4, [1, 2, 3]),
        (e) => e && e.code === 'ER_VECTOR_DIMENSION'
      );
      const rows = await db.find('v', {}, { orderBy: { id: 'asc' } });
      assert.deepStrictEqual(rows.map(r => r.e), ['[1,1]', '[0,1]', '[2,3]']);

      // 回归保护：普通对象（JSON 列）仍由 escapeValue 序列化为 JSON 入库
      await db.query('CREATE TABLE j (id INT, js JSON)');
      await executeSQL(db, 'INSERT INTO j (id, js) VALUES (?, ?)', [1, { name: 'A', nested: [1, 2] }]);
      const jRow = (await db.find('j', {}))[0];
      assert.deepStrictEqual(jRow.js, { name: 'A', nested: [1, 2] });
    } finally { db.close(); }
  });

  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
