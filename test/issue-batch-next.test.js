/*
 * 批次 issue 回归测试（2026-12-04 精查确认仍复现的项）
 *   node test/issue-batch-next.test.js
 *
 * 覆盖：
 *   #354 jsql import *.json 用原生 JSON.parse 导致 BigInt marker 不还原 + 不剥 BOM
 *   #542 嵌套两层的相关 IN 子查询不随外层行重算
 *   #415/#416 ALTER TABLE RENAME/MODIFY 约束迁移（已修，防止回退）
 */
const assert = require('assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { Database, executeSQL } = require(path.join(ROOT, 'index.js'));
const migrate = require(path.join(ROOT, 'lib/migrate.js'));
const bigintJson = require(path.join(ROOT, 'lib/bigint_json.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}
const mk = () => new Database(':memory:', { autoSave: false });
async function q(db, s) {
  const r = await executeSQL(db, s, { safety: false });
  if (r.error) throw new Error(r.error);
  return r;
}
const rows = (r) => r.rows;

(async () => {
  await t('#354 bigintJson.parse 剥 UTF-8 BOM', async () => {
    const obj = { a: 1, b: 'x' };
    const text = bigintJson.stringify(obj);
    const parsed = bigintJson.parse('\ufeff' + text);
    assert.deepStrictEqual(parsed, obj);
  });

  await t('#354 importFromJSON 字符串路径还原 >2^53 BigInt', async () => {
    const seed = mk();
    await seed.createTable('t', { id: { type: 'integer', primaryKey: true }, n: { type: 'integer' } });
    await seed.insert('t', { id: 1, n: 9007199254740993n });
    const text = bigintJson.stringify(await migrate.exportTableToJSON(seed, 't'));
    await seed.stop();

    const db = mk();
    await migrate.importFromJSON(db, text);   // CLI 新路径：直接传文本
    const got = await db.find('t');
    assert.strictEqual(typeof got[0].n, 'bigint');
    assert.strictEqual(got[0].n, 9007199254740993n);
    await db.stop();
  });

  await t('#354 importFromJSON 带 BOM 文本也能导入', async () => {
    const seed = mk();
    await seed.createTable('t', { id: { type: 'integer', primaryKey: true }, n: { type: 'integer' } });
    await seed.insert('t', { id: 1, n: 7 });
    const text = bigintJson.stringify(await migrate.exportTableToJSON(seed, 't'));
    await seed.stop();
    const db = mk();
    await migrate.importFromJSON(db, '\ufeff' + text);
    assert.strictEqual((await db.find('t'))[0].n, 7);
    await db.stop();
  });

  await t('#542 嵌套两层相关 IN 子查询随外层行重算（EXISTS）', async () => {
    const db = mk();
    await db.query('CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT)');
    await db.query('CREATE TABLE b (id INTEGER PRIMARY KEY, aid INTEGER)');
    await db.insert('a', [{id:1,name:'alice'},{id:2,name:'bob'},{id:3,name:'carol'},{id:4,name:'dave'}]);
    await db.insert('b', [{id:1,aid:1},{id:2,aid:1},{id:3,aid:3},{id:4,aid:4}]);
    const r = await db.query('SELECT name FROM a WHERE EXISTS (SELECT 1 FROM b WHERE b.id IN (SELECT id FROM b WHERE b.aid = a.id))');
    const names = r.rows.map(x => x[0]);
    assert.deepStrictEqual(names, ['alice','carol','dave']);
    await db.stop();
  });

  await t('#542 嵌套两层相关 IN 子查询（标量子查询写法）', async () => {
    const db = mk();
    await db.query('CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT)');
    await db.query('CREATE TABLE b (id INTEGER PRIMARY KEY, aid INTEGER)');
    await db.insert('a', [{id:1,name:'alice'},{id:2,name:'bob'},{id:3,name:'carol'},{id:4,name:'dave'}]);
    await db.insert('b', [{id:1,aid:1},{id:2,aid:1},{id:3,aid:3},{id:4,aid:4}]);
    const r = await db.query('SELECT name FROM a WHERE (SELECT COUNT(*) FROM b WHERE b.id IN (SELECT id FROM b WHERE b.aid = a.id)) > 0');
    const names = r.rows.map(x => x[0]);
    assert.deepStrictEqual(names, ['alice','carol','dave']);
    await db.stop();
  });

  await t('#415 RENAME COLUMN 迁移 DEFAULT（防回退）', async () => {
    const db = mk();
    await q(db, "CREATE TABLE u(id INT PRIMARY KEY, name TEXT DEFAULT 'anon')");
    await q(db, "INSERT INTO u VALUES (1,'x')");
    await q(db, 'ALTER TABLE u RENAME COLUMN name TO username');
    await q(db, 'INSERT INTO u(id) VALUES (2)');
    assert.deepStrictEqual(rows(await q(db, 'SELECT id,username FROM u ORDER BY id')), [[1,'x'],[2,'anon']]);
    await db.stop();
  });

  await t('#416 MODIFY COLUMN 清除旧 CHECK（防回退）', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE t(id INT PRIMARY KEY, age INT CHECK (age >= 0))');
    await q(db, 'INSERT INTO t VALUES (1,10)');
    await q(db, 'ALTER TABLE t MODIFY age TEXT');
    await q(db, 'INSERT INTO t(id,age) VALUES (2,-5)');
    assert.strictEqual(rows(await q(db, "SELECT age FROM t WHERE id=2"))[0][0], '-5');
    await db.stop();
  });

  console.log(`\n通过 ${passed}，失败 ${failed}`);
  process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error(e); process.exit(1); });
