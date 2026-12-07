/*
 * #715 / #716 回归测试：
 *   #716 普通二级索引建有序 B-Tree，ORDER BY 复用索引顺序（不再全量排序）
 *   #715 深分页 / keyset：ORDER BY + OFFSET 只物化目标区间；范围谓词下推 B-Tree
 *
 *   node test/issue-715-716.test.js
 */
const assert = require('assert');
const { Database } = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

(async () => {
  const db = new Database(':memory:', { autoSave: false });
  const q = (sql) => db.query(sql);

  await db.createTable('t', {
    code: { type: 'string' },
    v: { type: 'integer' },
    dept: { type: 'string' },
  });
  const N = 5000;
  const rows = [];
  for (let i = 0; i < N; i++) rows.push({ code: 'c' + i, v: (i * 7919) % N, dept: 'd' + (i % 5) });
  await db.insertMany('t', rows);

  await t('#716 CREATE INDEX 同时建立有序 B-Tree（不只有哈希 Map）', async () => {
    await q('CREATE INDEX idx_v ON t(v)');
    const tbl = db._tables['t'];
    assert.ok(tbl._indexes['v'] instanceof Map, 'hash index missing');
    assert.ok(tbl._btrees['v'], 'ordered btree missing');
    assert.ok(typeof tbl._btrees['v'].entries === 'function', 'btree entries missing');
  });

  await t('#716 ORDER BY 升序与全排序一致', async () => {
    const all = await q('SELECT v FROM t ORDER BY v');
    const expect = all.rows.map(r => r[0]);
    const sample = await q('SELECT v FROM t ORDER BY v LIMIT 30');
    assert.deepStrictEqual(sample.rows.map(r => r[0]), expect.slice(0, 30));
    assert.deepStrictEqual(expect, expect.slice().sort((a, b) => a - b), 'not ascending');
  });

  await t('#716 ORDER BY DESC 与升序反向一致', async () => {
    const asc = (await q('SELECT v FROM t ORDER BY v')).rows.map(r => r[0]);
    const desc = (await q('SELECT v FROM t ORDER BY v DESC')).rows.map(r => r[0]);
    assert.deepStrictEqual(desc, asc.slice().reverse());
  });

  await t('#715 深分页各 offset 与全排序切片完全一致（升序）', async () => {
    const expect = (await q('SELECT v FROM t ORDER BY v')).rows.map(r => r[0]);
    for (const off of [0, 1, 999, 2500, N - 20]) {
      const got = (await q(`SELECT v FROM t ORDER BY v LIMIT 20 OFFSET ${off}`)).rows.map(r => r[0]);
      assert.deepStrictEqual(got, expect.slice(off, off + 20), `offset ${off} mismatch`);
    }
  });

  await t('#715 深分页 DESC 与全排序切片一致', async () => {
    const expect = (await q('SELECT v FROM t ORDER BY v DESC')).rows.map(r => r[0]);
    for (const off of [0, 100, 4000]) {
      const got = (await q(`SELECT v FROM t ORDER BY v DESC LIMIT 10 OFFSET ${off}`)).rows.map(r => r[0]);
      assert.deepStrictEqual(got, expect.slice(off, off + 10), `desc offset ${off} mismatch`);
    }
  });

  await t('#716 索引列 UPDATE 后排序仍正确', async () => {
    await db.createTable('m', {
      id: { type: 'integer', primaryKey: true },
      v: { type: 'integer' },
    });
    await db.insertMany('m', [{ id: 1, v: 5 }, { id: 2, v: 1 }, { id: 3, v: 3 }, { id: 4, v: 5 }]);
    await q('CREATE INDEX idx_mv ON m(v)');
    await q('UPDATE m SET v = 2 WHERE id = 1');
    const got = (await q('SELECT id, v FROM m ORDER BY v')).rows;
    assert.deepStrictEqual(got, [[2, 1], [1, 2], [3, 3], [4, 5]]);
    await q('DELETE FROM m WHERE id = 3');
    assert.deepStrictEqual((await q('SELECT id, v FROM m ORDER BY v')).rows, [[2, 1], [1, 2], [4, 5]]);
    await q("INSERT INTO m VALUES (5, 4)");
    assert.deepStrictEqual((await q('SELECT id, v FROM m ORDER BY v')).rows, [[2, 1], [1, 2], [5, 4], [4, 5]]);
  });

  await t('#716 NULL 排序：ASC 在前、DESC 在后，与 compareSqlValues 口径一致', async () => {
    await db.createTable('n', { v: { type: 'integer' }, tag: { type: 'string' } });
    await db.insertMany('n', [
      { v: 5, tag: 'a' }, { v: null, tag: 'b' }, { v: 1, tag: 'c' },
      { v: null, tag: 'd' }, { v: 3, tag: 'e' },
    ]);
    await q('CREATE INDEX idx_nv ON n(v)');
    assert.deepStrictEqual((await q('SELECT tag, v FROM n ORDER BY v')).rows,
      [['b', null], ['d', null], ['c', 1], ['e', 3], ['a', 5]]);
    assert.deepStrictEqual((await q('SELECT tag, v FROM n ORDER BY v DESC')).rows,
      [['a', 5], ['e', 3], ['c', 1], ['b', null], ['d', null]]);
  });

  // ---- #715 范围谓词下推 ----
  await db.createTable('r', { id: { type: 'integer', primaryKey: true }, v: { type: 'integer' } });
  const rrows = [];
  for (let i = 0; i < 1000; i++) rrows.push({ id: i + 1, v: i % 100 });
  await db.insertMany('r', rrows);
  await q('CREATE INDEX idx_rv ON r(v)');

  const cnt = async (sql) => (await q(sql)).rows.length;
  await t('#715 WHERE > / >= 下推后结果正确', async () => {
    assert.strictEqual(await cnt('SELECT id FROM r WHERE v > 50'), 490);
    assert.strictEqual(await cnt('SELECT id FROM r WHERE v >= 50'), 500);
    assert.strictEqual(await cnt('SELECT id FROM r WHERE 50 < v'), 490);
  });
  await t('#715 WHERE < / <= 下推后结果正确', async () => {
    assert.strictEqual(await cnt('SELECT id FROM r WHERE v < 50'), 500);
    assert.strictEqual(await cnt('SELECT id FROM r WHERE v <= 50'), 510);
  });
  await t('#715 BETWEEN / NOT BETWEEN 结果正确', async () => {
    assert.strictEqual(await cnt('SELECT id FROM r WHERE v BETWEEN 10 AND 20'), 110);
    assert.strictEqual(await cnt('SELECT id FROM r WHERE v NOT BETWEEN 10 AND 20'), 890);
  });
  await t('#715 同列范围合并（> AND <）与冲突条件回退正确', async () => {
    assert.strictEqual(await cnt('SELECT id FROM r WHERE v > 10 AND v < 20'), 90);
    assert.strictEqual(await cnt('SELECT id FROM r WHERE v >= 10 AND v <= 20'), 110);
    assert.strictEqual(await cnt('SELECT id FROM r WHERE v > 50 AND v > 80'), 190);
    assert.strictEqual(await cnt('SELECT id FROM r WHERE v = 50 AND v > 10'), 10);
    assert.strictEqual(await cnt('SELECT id FROM r WHERE v > 50 OR v < 10'), 590);
  });
  await t('#715 keyset 分页（WHERE v > last ORDER BY v LIMIT k）结果正确', async () => {
    const got = (await q('SELECT v FROM r WHERE v > 90 ORDER BY v LIMIT 5')).rows.map(x => x[0]);
    assert.deepStrictEqual(got, [91, 91, 91, 91, 91]);
    const page2 = (await q('SELECT v FROM r WHERE v > 91 ORDER BY v LIMIT 5')).rows.map(x => x[0]);
    assert.deepStrictEqual(page2, [92, 92, 92, 92, 92]);
  });
  await t('#716 无索引的普通列仍走通用排序（结果不受影响）', async () => {
    const got = (await q('SELECT id FROM r ORDER BY id DESC LIMIT 3')).rows.map(x => x[0]);
    assert.deepStrictEqual(got, [1000, 999, 998]);
  });

  await db.stop();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
})().catch(e => { console.error('FATAL', e); process.exit(1); });
