/*
 * audit21 S13 回归测试：v6.12.0 VECTOR 向量检索专项。
 *   node test/audit21-s13.test.js
 *
 * 覆盖 A21-S13-01/02/03/04/06/07/08/09/10/11/12/13/14/15（S13-05 由 S14 修 d.ts，不在本文件）。
 * 07 为真实驱动用例：mysql2 / pg 不在 NODE_PATH 时整组跳过（不计失败）。
 */
'use strict';
const path = require('path');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const { Database, executeSQL } = require(path.join(ROOT, 'index.js'));
const { JSQL } = require(path.join(ROOT, 'lib', 'wasm_client.js'));

let mysql = null;
let pg = null;
let driversAvailable = true;
try {
  mysql = require('mysql2/promise');
  pg = require('pg');
} catch (_) {
  driversAvailable = false;
}

let passed = 0;
let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n  ') : e)); }
}

(async () => {
  // ---------- A21-S13-01：WASM 客户端接受数组 / TypedArray 向量写入 ----------
  await t('A21-S13-01 WASM 客户端接受数组与 Float64Array 向量写入并归一为规范串', async () => {
    const db = new JSQL({ modules: false });
    await db.start();
    await db.createTable('docs', { id: 'integer primary key', e: { type: 'vector', vectorDim: 2 } });
    await db.insert('docs', { id: 1, e: [0.6, 0.8] });
    await db.insert('docs', { id: 2, e: new Float64Array([1, 0]) });
    const rows = await db.find('docs', {}, { orderBy: { id: 'asc' } });
    const list = rows.rows || rows;
    assert.deepStrictEqual(list[0].e, '[0.6,0.8]');
    assert.deepStrictEqual(list[1].e, '[1,0]');
    await db.stop();
  });

  // ---------- A21-S13-02：export/import 保留向量类型与维度 ----------
  await t('A21-S13-02 行式 export/import 往返保留 vectorDim，坏维度串被拒', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
    await db.insert('v', { id: 1, e: [1, 0] });
    const dump = db.export();
    const db2 = new Database(':memory:');
    db2.import(dump);
    const sch = await db2.getTableSchema('v');
    assert.strictEqual(sch.e.type, 'vector');
    assert.strictEqual(sch.e.vectorDim, 2);
    await assert.rejects(() => db2.insert('v', { id: 2, e: '[1,2,3]' }), /dimension/i);
    db.close(); db2.close();
  });

  // ---------- A21-S13-03：DDL VECTOR(2,3) 多余参数被拒 ----------
  await t('A21-S13-03 VECTOR(n,m) 多余第二参数在建表时拒绝', async () => {
    const db = new Database(':memory:');
    await assert.rejects(() => db.query('CREATE TABLE x (e VECTOR(2,3))'), /Invalid VECTOR dimension/i);
    db.close();
  });

  // ---------- A21-S13-04：metric 显式 NULL 返回 NULL ----------
  await t('A21-S13-04 VECTOR_DISTANCE(..., NULL) 返回 NULL 而非默认 cosine', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
    await db.insert('v', { id: 1, e: [1, 0] });
    const r = await executeSQL(db, "SELECT VECTOR_DISTANCE(e, '[1,0]', NULL) FROM v", { safety: false });
    assert.strictEqual(r.rows[0][0], null);
    db.close();
  });

  // ---------- A21-S13-06：vectorSearch 缺列报错 ----------
  await t('A21-S13-06 vectorSearch 不存在的列抛 ER_BAD_FIELD_ERROR(1054)', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
    await db.insert('v', { id: 1, e: [1, 0] });
    await assert.rejects(
      () => db.vectorSearch('v', 'ghost_col', [1, 0]),
      (e) => e && (e.code === 'ER_BAD_FIELD_ERROR' || e.code === 1054)
    );
    db.close();
  });

  // ---------- A21-S13-08：vectorSearch 非向量列被拒 ----------
  await t('A21-S13-08 vectorSearch 作用于非 VECTOR 列抛 ER_VECTOR_INVALID', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE t (id INT PRIMARY KEY, note TEXT)');
    await db.insert('t', { id: 1, note: '[1, 0]' });
    await assert.rejects(
      () => db.vectorSearch('t', 'note', [1, 0]),
      (e) => e && e.code === 'ER_VECTOR_INVALID'
    );
    db.close();
  });

  // ---------- A21-S13-09：客户端简写/对象 schema 解析出 vector 与 vectorDim ----------
  await t('A21-S13-09 客户端 vector(n) 简写与对象 schema 保留 vectorDim，写入按维度校验', async () => {
    const shorthand = new JSQL({ modules: false });
    await shorthand.start();
    await shorthand.createTable('docs', { id: 'integer primary key', e: 'vector(2)' });
    let sch = shorthand._schemas.docs.e;
    assert.strictEqual(sch.type, 'vector');
    assert.strictEqual(sch.vectorDim, 2);
    await shorthand.insert('docs', { id: 1, e: [1, 0] });
    await assert.rejects(
      () => shorthand.insert('docs', { id: 2, e: '[1,2,3]' }),
      (e) => e && (e.code === 'ER_TRUNCATED_WRONG_VALUE' || e.code === 1292 || e.code === 'ER_VECTOR_DIMENSION')
    );
    await shorthand.stop();

    const obj = new JSQL({ modules: false });
    await obj.start();
    await obj.createTable('docs', { id: 'integer primary key', e: { type: 'vector', vectorDim: 2 } });
    sch = obj._schemas.docs.e;
    assert.strictEqual(sch.type, 'vector');
    assert.strictEqual(sch.vectorDim, 2);
    await obj.stop();
  });

  // ---------- A21-S13-10：k 只接受正整数 number ----------
  await t('A21-S13-10 vectorSearch 的 k 拒绝布尔与数字字符串', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
    await db.insert('v', { id: 1, e: [1, 0] });
    await assert.rejects(() => db.vectorSearch('v', 'e', [1, 0], { k: true }), /positive integer/i);
    await assert.rejects(() => db.vectorSearch('v', 'e', [1, 0], { k: '2' }), /positive integer/i);
    await assert.rejects(() => db.vectorSearch('v', 'e', [1, 0], { k: ' 2 ' }), /positive integer/i);
    db.close();
  });

  // ---------- A21-S13-11：字符串数字元素 / Buffer 被拒 ----------
  await t('A21-S13-11 parseVector 拒绝字符串数字元素与 Buffer', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
    await assert.rejects(() => db.insert('v', { id: 1, e: ['3', '4'] }), /not a number|INVALID/i);
    await assert.rejects(() => db.insert('v', { id: 2, e: Buffer.from([1, 2]) }), /not a number|INVALID|1292/i);
    db.close();
  });

  // ---------- A21-S13-12：信息 schema 暴露向量维度 ----------
  await t('A21-S13-12 information_schema 暴露 vectorDim（numeric_precision）', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(3))');
    const inf = await executeSQL(db,
      "SELECT data_type, numeric_precision FROM information_schema.columns WHERE table_name='v' AND column_name='e'",
      { safety: false });
    assert.strictEqual(inf.rows[0][0], 'vector');
    assert.strictEqual(inf.rows[0][1], 3);
    db.close();
  });

  // ---------- A21-S13-13：空表坏维度查询也被声明级校验拒绝 ----------
  await t('A21-S13-13 空表上维度不符的查询抛 ER_VECTOR_DIMENSION', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
    await assert.rejects(
      () => db.vectorSearch('v', 'e', [1, 2, 3]),
      (e) => e && e.code === 'ER_VECTOR_DIMENSION'
    );
    db.close();
  });

  // ---------- A21-S13-14：SHOW CREATE 保留 vector(n) 且可重放 ----------
  await t('A21-S13-14 SHOW CREATE TABLE 保留维度，回显 DDL 可重建', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE docs (id INT PRIMARY KEY, embedding VECTOR(3) NOT NULL)');
    const r = await executeSQL(db, 'SHOW CREATE TABLE docs', { safety: false });
    const ddl = r.rows[0][1];
    assert.match(ddl, /`embedding` vector\(3\)/);
    const db2 = new Database(':memory:');
    await db2.query(ddl); // 不抛错即重建成功
    db.close(); db2.close();
  });

  // ---------- A21-S13-15：向量列等值过滤接受数组目标 ----------
  await t('A21-S13-15 find 等值过滤传 JS 数组可命中已存向量', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
    await db.insert('v', { id: 1, e: [1, 0] });
    const byArray = await db.find('v', { e: [1, 0] });
    const list = byArray.rows || byArray;
    assert.strictEqual(list.length, 1);
    assert.deepStrictEqual(list[0].e, '[1,0]');
    db.close();
  });

  // ---------- A21-S13-07：线协议错误码映射（真实驱动，缺驱动则跳过） ----------
  if (driversAvailable) {
    await t('A21-S13-07 MySQL/PG 向量错误不再误判为 1064/42601', async () => {
      const { createMysqlServer } = require(path.join(ROOT, 'lib', 'mysql_server.js'));
      const { createPgServer } = require(path.join(ROOT, 'lib', 'pg_server.js'));
      const ms = createMysqlServer({ port: 3980, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => ms.listen((e) => (e ? rej(e) : res())));
      const mc = await mysql.createConnection({ host: '127.0.0.1', port: 3980, user: 'root' });
      await mc.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
      let myErr;
      try { await mc.query("INSERT INTO v VALUES (1, '[1,2,3]')"); } catch (e) { myErr = e; }
      assert(myErr, 'expected MySQL vector insert to fail');
      assert.notStrictEqual(myErr.errno, 1064);
      assert.strictEqual(myErr.errno, 1292);
      await mc.end(); ms.close();

      const ps = createPgServer({ port: 3981, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
      await new Promise((res, rej) => ps.listen((e) => (e ? rej(e) : res())));
      const pc = new pg.Client({ host: '127.0.0.1', port: 3981, user: 'postgres', database: 'postgres' });
      await pc.connect();
      await pc.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
      let pgErr;
      try { await pc.query("INSERT INTO v VALUES (1, '[1,2,3]')"); } catch (e) { pgErr = e; }
      assert(pgErr, 'expected PG vector insert to fail');
      assert.notStrictEqual(pgErr.code, '42601');
      assert.strictEqual(pgErr.code, '22023');
      await pc.end(); ps.close();
    });
  } else {
    console.log('skipped - A21-S13-07: mysql2/pg 不在 NODE_PATH');
  }

  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
