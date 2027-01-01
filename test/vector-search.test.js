// v6.12.0 — built-in vector search: VECTOR(n) type, distance functions, KNN queries, JS API.
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../index.js');
const vector = require('../lib/vector.js');

let passed = 0;
let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + (e && e.stack ? e.stack.split('\n').slice(0, 4).join('\n  ') : e)); }
}
const approx = (a, b, eps = 1e-12) => assert.ok(Math.abs(a - b) <= eps, `expected ${b}, got ${a}`);

(async () => {
  // ---------- type parsing & validation ----------
  await t('VECTOR(3) column can be created; data round-trips as canonical JSON array', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE docs (id INT PRIMARY KEY, title TEXT, embedding VECTOR(3))');
    await db.query("INSERT INTO docs VALUES (1, 'cat', '[1, 0, 0]'), (2, 'dog', '[0,1,0]')");
    const r = await db.query('SELECT id, embedding FROM docs ORDER BY id');
    assert.deepStrictEqual(r.rows, [[1, '[1,0,0]'], [2, '[0,1,0]']]);
    await db.close();
  });

  await t('JS insert accepts arrays and TypedArrays, stored as JSON string', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
    await db.insert('v', { id: 1, e: [0.5, -1.25] });
    await db.insert('v', { id: 2, e: new Float64Array([3, 4]) });
    const rows = await db.find('v', {}, { orderBy: { id: 'asc' } }).catch(() => null);
    const r = await db.query('SELECT id, e FROM v ORDER BY id');
    assert.deepStrictEqual(r.rows, [[1, '[0.5,-1.25]'], [2, '[3,4]']]);
    await db.close();
  });

  await t('VECTOR requires a dimension and rejects invalid DDL', async () => {
    const db = new Database(':memory:');
    await assert.rejects(() => db.query('CREATE TABLE bad1 (e VECTOR)'), /dimension/i);
    await assert.rejects(() => db.query('CREATE TABLE bad2 (e VECTOR(0))'), /Invalid VECTOR dimension/i);
    await db.close();
  });

  await t('dimension mismatch on insert is rejected with ER_VECTOR_DIMENSION', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(3))');
    await assert.rejects(
      () => db.insert('v', { id: 1, e: [1, 2] }),
      (e) => e && e.code === 'ER_VECTOR_DIMENSION' && /expected 3, got 2/.test(e.message)
    );
    await assert.rejects(
      () => db.query("INSERT INTO v VALUES (2, '[1,2,3,4]')"),
      (e) => e && e.code === 'ER_VECTOR_DIMENSION'
    );
    assert.strictEqual(await db.count('v'), 0);
    await db.close();
  });

  await t('invalid vector values are rejected (not silently stored)', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
    for (const bad of ["'not-a-vector'", "'[1,NaN]'", "'[1,\"x\"]'", "'{}'", '42']) {
      await assert.rejects(
        () => db.query(`INSERT INTO v VALUES (1, ${bad})`),
        (e) => e && (e.code === 'ER_VECTOR_INVALID' || e.code === 'ER_TRUNCATED_WRONG_VALUE' || e.code === 1292 || e.codeKey === 'ER_TRUNCATED_WRONG_VALUE')
      );
    }
    await db.query('INSERT INTO v VALUES (1, NULL)');
    assert.strictEqual(await db.count('v'), 1);
    await db.close();
  });

  await t('UPDATE can rewrite a vector column and validates dimensions', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE v (id INT PRIMARY KEY, e VECTOR(2))');
    await db.query("INSERT INTO v VALUES (1, '[1,0]')");
    await db.query("UPDATE v SET e = '[0,1]' WHERE id = 1");
    assert.deepStrictEqual((await db.query('SELECT e FROM v')).rows, [['[0,1]']]);
    await assert.rejects(() => db.query("UPDATE v SET e = '[1,2,3]' WHERE id = 1"), /dimension/i);
    await db.close();
  });

  // ---------- distance functions ----------
  await t('L2 / cosine / inner product / norm / dims math is exact', async () => {
    const db = new Database(':memory:');
    const r = await db.query(
      "SELECT L2_DISTANCE('[0,0]', '[3,4]'), COSINE_SIMILARITY('[1,0]', '[1,1]'), " +
      "COSINE_DISTANCE('[1,0]', '[0,1]'), INNER_PRODUCT('[1,2,3]', '[4,5,6]'), " +
      "VECTOR_NORM('[3,4]'), VECTOR_DIMS('[1,2,3,4]')"
    );
    const row = r.rows[0];
    approx(row[0], 5);
    approx(row[1], Math.SQRT1_2);
    approx(row[2], 1);
    assert.strictEqual(row[3], 32);
    approx(row[4], 5);
    assert.strictEqual(row[5], 4);
    await db.close();
  });

  await t('VECTOR_DISTANCE supports cosine (default), l2, inner(dot) and rejects unknown metric', async () => {
    const db = new Database(':memory:');
    const r = await db.query(
      "SELECT VECTOR_DISTANCE('[1,0]', '[1,1]'), VECTOR_DISTANCE('[0,0]', '[3,4]', 'l2'), " +
      "VECTOR_DISTANCE('[1,2]', '[3,4]', 'dot')"
    );
    approx(r.rows[0][0], 1 - Math.SQRT1_2);
    approx(r.rows[0][1], 5);
    assert.strictEqual(r.rows[0][2], -(1 * 3 + 2 * 4)); // negative inner product: lower = closer
    await assert.rejects(
      () => db.query("SELECT VECTOR_DISTANCE('[1]', '[1]', 'manhattan')").then((x) => x.rows),
      /Unknown vector metric/i
    );
    await db.close();
  });

  await t('vector functions return NULL on NULL input and error on mismatched dimensions', async () => {
    const db = new Database(':memory:');
    const r = await db.query("SELECT VECTOR_DISTANCE(NULL, '[1,2]'), COSINE_SIMILARITY('[1,2]', NULL), VECTOR_NORM(NULL)");
    assert.deepStrictEqual(r.rows, [[null, null, null]]);
    await assert.rejects(
      () => db.query("SELECT L2_DISTANCE('[1,2]', '[1,2,3]')").then((x) => x.rows),
      /dimension mismatch/i
    );
    await db.close();
  });

  // ---------- KNN queries ----------
  await t('KNN via ORDER BY vector distance + LIMIT returns nearest rows in order', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE docs (id INT PRIMARY KEY, title TEXT, embedding VECTOR(3))');
    for (const [id, title, v] of [
      [1, 'cat', [1, 0, 0]], [2, 'dog', [0, 1, 0]], [3, 'cow', [0.9, 0.1, 0]], [4, 'fox', [0.7, 0.7, 0]],
    ]) await db.insert('docs', { id, title, embedding: v });
    const r = await db.query(
      "SELECT id, title FROM docs ORDER BY VECTOR_DISTANCE(embedding, '[1,0,0]', 'cosine') LIMIT 2"
    );
    assert.deepStrictEqual(r.rows, [[1, 'cat'], [3, 'cow']]);
    const rAlias = await db.query(
      "SELECT id, VECTOR_DISTANCE(embedding, '[1,0,0]', 'cosine') AS dist FROM docs ORDER BY dist LIMIT 2"
    );
    assert.deepStrictEqual(rAlias.rows.map(x => x[0]), [1, 3]);
    await db.close();
  });

  await t('distance threshold in WHERE filters rows', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE docs (id INT PRIMARY KEY, embedding VECTOR(2))');
    await db.query("INSERT INTO docs VALUES (1, '[1,0]'), (2, '[0,1]'), (3, NULL)");
    const r = await db.query(
      "SELECT id FROM docs WHERE VECTOR_DISTANCE(embedding, '[1,0]', 'l2') < 0.5 ORDER BY id"
    );
    assert.deepStrictEqual(r.rows, [[1]]); // NULL distance excluded (NULL → unknown in WHERE)
    await db.close();
  });

  await t('db.vectorSearch API: k / metric / filter and result shape', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE docs (id INT PRIMARY KEY, kind TEXT, embedding VECTOR(2))');
    for (const [id, kind, v] of [[1, 'a', [1, 0]], [2, 'a', [0.9, 0.1]], [3, 'b', [0, 1]], [4, 'a', [0, 0]]]) {
      await db.insert('docs', { id, kind, embedding: v });
    }
    const hits = await db.vectorSearch('docs', 'embedding', [1, 0], { k: 2, metric: 'l2', filter: { kind: 'a' } });
    assert.strictEqual(hits.length, 2);
    assert.strictEqual(hits[0].row.id, 1);
    approx(hits[0].distance, 0);
    assert.strictEqual(hits[1].row.id, 2);
    approx(hits[1].distance, Math.sqrt(0.01 + 0.01));
    // k defaults to 10; invalid k rejected
    assert.strictEqual((await db.vectorSearch('docs', 'embedding', [1, 0])).length, 4);
    await assert.rejects(() => db.vectorSearch('docs', 'embedding', [1, 0], { k: 0 }), /positive integer/i);
    await db.close();
  });

  // ---------- persistence & params ----------
  await t('vectors persist across reopen in file mode', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vec-'));
    const file = path.join(dir, 'vec.json');
    try {
      let db = new Database(file);
      await db.query('CREATE TABLE docs (id INT PRIMARY KEY, embedding VECTOR(2))');
      await db.insert('docs', { id: 1, embedding: [0.25, 0.75] });
      await db.save();
      await db.close();
      db = new Database(file);
      const r = await db.query("SELECT id, VECTOR_DISTANCE(embedding, '[0.25,0.75]', 'l2') AS d FROM docs");
      assert.strictEqual(r.rows[0][0], 1);
      approx(r.rows[0][1], 0);
      await db.close();
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  await t('prepared parameters accept JSON vector strings', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE docs (id INT PRIMARY KEY, embedding VECTOR(2))');
    await db.query('INSERT INTO docs VALUES (?, ?)', [1, '[0.6,0.8]']);
    const r = await db.query("SELECT COSINE_SIMILARITY(embedding, '[0.6,0.8]') FROM docs WHERE id = ?", [1]);
    approx(r.rows[0][0], 1);
    await db.close();
  });

  await t('lib/vector helpers are directly usable from JS', async () => {
    assert.deepStrictEqual(vector.parseVector('[1, 2, 3]'), [1, 2, 3]);
    assert.deepStrictEqual(vector.parseVector(new Float32Array([1, 2])), [1, 2]);
    assert.strictEqual(vector.normalizeVectorString([1, 2]), '[1,2]');
    approx(vector.cosineSimilarity([1, 0], [1, 1]), Math.SQRT1_2);
    approx(vector.l2Distance([0, 0], [3, 4]), 5);
    assert.throws(() => vector.parseVector('[1,2]', { dim: 3, label: 'e' }), /dimension/i);
  });

  await t('vector columns survive export / import round-trip', async () => {
    const db = new Database(':memory:');
    await db.query('CREATE TABLE docs (id INT PRIMARY KEY, embedding VECTOR(2))');
    await db.insert('docs', { id: 1, embedding: [1, 0] });
    const dump = db.export();
    const db2 = new Database(':memory:');
    db2.import(dump);
    const r = await db2.query("SELECT id, VECTOR_DISTANCE(embedding, '[1,0]', 'cosine') AS d FROM docs");
    assert.strictEqual(r.rows[0][0], 1);
    approx(r.rows[0][1], 0);
    await db.close();
    await db2.close();
  });

  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
