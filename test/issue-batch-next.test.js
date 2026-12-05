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

  await t('#520 ORDER BY 相关子查询按外层行逐行重算', async () => {
    const db = mk();
    await db.query('CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT)');
    await db.query('CREATE TABLE b (id INTEGER PRIMARY KEY, aid INTEGER, tag TEXT)');
    await db.insert('a', [{id:1,name:'alice'},{id:2,name:'bob'},{id:3,name:'carol'},{id:4,name:'dave'}]);
    await db.insert('b', [{id:1,aid:1,tag:'p'},{id:2,aid:1,tag:'q'},{id:3,aid:3,tag:'r'},{id:4,aid:4,tag:'t1'}]);
    // count: alice=2, bob=0, carol=1, dave=1 → 降序 alice,carol,dave,bob
    const r = await db.query('SELECT name FROM a ORDER BY (SELECT COUNT(*) FROM b WHERE b.aid = a.id) DESC, name');
    assert.deepStrictEqual(r.rows.map(x => x[0]), ['alice','carol','dave','bob']);
    await db.stop();
  });

  await t('#520 ORDER BY 相关子查询升序', async () => {
    const db = mk();
    await db.query('CREATE TABLE o (id INT PRIMARY KEY, uid INT)');
    await db.query('CREATE TABLE u (id INT PRIMARY KEY, name TEXT)');
    await db.query("INSERT INTO u VALUES (1,'a'),(2,'b'),(3,'c')");
    await db.query('INSERT INTO o VALUES (1,1),(2,1),(3,2),(4,3),(5,3)');
    // count: a=2, b=1, c=2 → 升序 b(1),a(2),c(2)
    const r = await db.query('SELECT name FROM u ORDER BY (SELECT COUNT(*) FROM o WHERE o.uid=u.id) ASC, name');
    assert.deepStrictEqual(r.rows.map(x => x[0]), ['b','a','c']);
    await db.stop();
  });

  await t('#520 HAVING 相关子查询按分组行重算', async () => {
    const db = mk();
    await db.query('CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT)');
    await db.query('CREATE TABLE b (id INTEGER PRIMARY KEY, aid INTEGER)');
    await db.query("INSERT INTO a VALUES (1,'alice'),(2,'bob'),(3,'carol'),(4,'dave')");
    await db.query('INSERT INTO b VALUES (1,1),(2,1),(3,3),(4,4)');
    const r = await db.query('SELECT a.name FROM a WHERE a.id IN (SELECT aid FROM b) GROUP BY a.name HAVING (SELECT COUNT(*) FROM b WHERE b.aid = a.id) > 0');
    assert.deepStrictEqual(r.rows.map(x => x[0]).sort(), ['alice','carol','dave']);
    await db.stop();
  });

  await t('#520 GROUP BY 别名指向相关子查询按行重算', async () => {
    const db = mk();
    await db.query('CREATE TABLE a (id INTEGER PRIMARY KEY)');
    await db.query('CREATE TABLE b (id INTEGER PRIMARY KEY, aid INTEGER)');
    await db.query('INSERT INTO a VALUES (1),(2),(3),(4)');
    await db.query('INSERT INTO b VALUES (1,1),(2,1),(3,3),(4,4)');
    // 每行 g: id1=2, id2=0, id3=1, id4=1 → 分组 g=0:1行, g=1:2行, g=2:1行
    const r = await db.query('SELECT (SELECT COUNT(*) FROM b WHERE b.aid = a.id) g, COUNT(*) c FROM a GROUP BY g');
    const pairs = r.rows.map(x => [x[0], x[1]]).sort((p, q) => p[0] - q[0]);
    assert.deepStrictEqual(pairs, [[0,1],[1,2],[2,1]]);
    await db.stop();
  });

  await t('#520 延伸：聚合参数内相关子查询逐行重算', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE a (id INTEGER PRIMARY KEY)');
    await q(db, 'CREATE TABLE b (id INTEGER PRIMARY KEY, aid INTEGER)');
    await q(db, 'INSERT INTO a VALUES (1),(2),(3),(4)');
    await q(db, 'INSERT INTO b VALUES (1,1),(2,1),(3,3),(4,4)');
    // 每行 count: id1=2,id2=0,id3=1,id4=1 → SUM=4, AVG=1, MAX=2
    assert.deepStrictEqual(rows(await q(db, 'SELECT SUM((SELECT COUNT(*) FROM b WHERE b.aid=a.id)) FROM a')), [[4]]);
    assert.deepStrictEqual(rows(await q(db, 'SELECT AVG((SELECT COUNT(*) FROM b WHERE b.aid=a.id)) FROM a')), [[1]]);
    assert.deepStrictEqual(rows(await q(db, 'SELECT MAX((SELECT COUNT(*) FROM b WHERE b.aid=a.id)) FROM a')), [[2]]);
    await db.stop();
  });

  await t('#520 延伸：DISTINCT 投影相关子查询逐行重算', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE a (id INTEGER PRIMARY KEY, grp INT)');
    await q(db, 'CREATE TABLE b (id INTEGER PRIMARY KEY, aid INTEGER)');
    await q(db, 'INSERT INTO a VALUES (1,10),(2,10),(3,20),(4,20)');
    await q(db, 'INSERT INTO b VALUES (1,1),(2,1),(3,3),(4,4)');
    const r = rows(await q(db, 'SELECT DISTINCT (SELECT grp FROM a WHERE a.id=b.aid) g FROM b ORDER BY g'));
    assert.deepStrictEqual(r, [[10],[20]]);
    await db.stop();
  });

  await t('#520 延伸：窗口 ORDER BY 相关子查询逐行重算', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE a (id INTEGER PRIMARY KEY, name TEXT)');
    await q(db, 'CREATE TABLE b (id INTEGER PRIMARY KEY, aid INTEGER)');
    await q(db, "INSERT INTO a VALUES (1,'alice'),(2,'bob'),(3,'carol'),(4,'dave')");
    await q(db, 'INSERT INTO b VALUES (1,1),(2,1),(3,3),(4,4)');
    // count: alice=2,bob=0,carol=1,dave=1 → 降序 rn: alice=1,carol=2,dave=3,bob=4
    const r = rows(await q(db, 'SELECT name, ROW_NUMBER() OVER (ORDER BY (SELECT COUNT(*) FROM b WHERE b.aid=a.id) DESC) rn FROM a'));
    const m = Object.fromEntries(r);
    assert.deepStrictEqual(m, { alice:1, carol:2, dave:3, bob:4 });
    await db.stop();
  });

  await t('#520 延伸：非相关子查询作聚合参数', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE a (id INTEGER PRIMARY KEY)');
    await q(db, 'CREATE TABLE b (id INTEGER PRIMARY KEY, amt INT)');
    await q(db, 'INSERT INTO a VALUES (1),(2),(3),(4)');
    await q(db, 'INSERT INTO b VALUES (1,100),(2,200),(3,300),(4,400)');
    // (SELECT MAX(amt) FROM b)=400，每行一个 → SUM=1600, COUNT=4, AVG=400
    assert.deepStrictEqual(rows(await q(db, 'SELECT SUM((SELECT MAX(amt) FROM b)) FROM a')), [[1600]]);
    assert.deepStrictEqual(rows(await q(db, 'SELECT COUNT((SELECT MAX(amt) FROM b)) FROM a')), [[4]]);
    assert.deepStrictEqual(rows(await q(db, 'SELECT AVG((SELECT MAX(amt) FROM b)) FROM a')), [[400]]);
    await db.stop();
  });

  await t('#520 延伸：窗口 PARTITION BY 相关子查询逐行重算', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE a (id INTEGER PRIMARY KEY, grp INT)');
    await q(db, 'CREATE TABLE b (id INTEGER PRIMARY KEY, aid INTEGER, amt INT)');
    await q(db, 'INSERT INTO a VALUES (1,10),(2,10),(3,20),(4,20)');
    await q(db, 'INSERT INTO b VALUES (1,1,100),(2,1,200),(3,3,300),(4,4,400)');
    // PARTITION BY (SELECT a.grp FROM a WHERE a.id=b.aid)：b1/b2→grp10=300, b3/b4→grp20=700
    const r = rows(await q(db, 'SELECT b.id, SUM(b.amt) OVER (PARTITION BY (SELECT a.grp FROM a WHERE a.id=b.aid)) s FROM b ORDER BY b.id'));
    assert.deepStrictEqual(r, [[1,300],[2,300],[3,700],[4,700]]);
    await db.stop();
  });

  await t('DISTINCT + 整表聚合不与去重顺序冲突', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE t (id INT, dept TEXT)');
    await q(db, "INSERT INTO t VALUES (1,'A'),(2,'B'),(3,'A'),(4,'B'),(5,'C')");
    // 聚合输出天然单行，DISTINCT 去重块不得在聚合前逐行算 COUNT(*)→1
    assert.deepStrictEqual(rows(await q(db, 'SELECT DISTINCT COUNT(*) FROM t')), [[5]]);
    assert.deepStrictEqual(rows(await q(db, 'SELECT DISTINCT SUM(id) FROM t')), [[15]]);
    assert.deepStrictEqual(rows(await q(db, 'SELECT DISTINCT AVG(id) FROM t')), [[3]]);
    // 普通 DISTINCT 列不受影响
    assert.deepStrictEqual(rows(await q(db, 'SELECT DISTINCT dept FROM t ORDER BY dept')), [['A'],['B'],['C']]);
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
