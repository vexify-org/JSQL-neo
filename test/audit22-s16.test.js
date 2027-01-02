/* audit22 S16 回归测试（A22-S16-01 .. 15，08 已去重剔除）
 *
 * 每条用例名带对应缺陷 ID；直接 require 本 worktree 源码（../index.js / ../lib/...）。
 * 仅用 Node 内置模块 + 仓库自身代码；内存库，测试末关闭。
 */
const assert = require('assert');
const { Database, executeSQL, parseSQL } = require('../index.js');
const ast = require('../lib/ast.js');
const { createError } = require('../lib/errors.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

function freshDb() { return new Database(':memory:'); }
async function run(db, sql) { return executeSQL(db, sql, { safety: false }); }

(async () => {
  // A22-S16-01：JOIN 未指定别名时本地同名列不被外键列覆盖；LEFT 未匹配行本地列保留。
  await t('A22-S16-01 JOIN 本地列优先，LEFT 未匹配行本地列不被 null 覆盖', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE a (id INT, code TEXT, lbl TEXT)');
    await run(db, 'CREATE TABLE b (id INT, code TEXT, txt TEXT)');
    await run(db, "INSERT INTO a VALUES (1,'LA','la'),(2,'B','lb')");
    await run(db, "INSERT INTO b VALUES (1,'FB','rb')");
    const a = db._ensureTable('a');
    const inner = a.where({}).join('b', 'id', 'id').get();
    assert.strictEqual(inner[0].code, 'LA');
    assert.strictEqual(inner[0].b_code, 'FB');
    const left = a.where({}).leftJoin('b', 'id', 'id').get();
    const unmatched = left[1];
    assert.strictEqual(unmatched.id, 2);
    assert.strictEqual(unmatched.code, 'B');
    db.close();
  });

  // A22-S16-02：链式 where 同字段操作符条件按 AND 合取，不被后一次覆盖。
  await t('A22-S16-02 链式 where 操作符条件 AND 合取', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t (id INT, n INT)');
    await run(db, 'INSERT INTO t VALUES (1,1),(2,2),(3,3)');
    const t = db._ensureTable('t');
    const rows = t.where({ n: { $gt: 1 } }).where({ n: { $lt: 3 } }).get().map(r => r.id);
    assert.deepStrictEqual(rows, [2]);
    db.close();
  });

  // A22-S16-03：orderBy 非法方向必须报错，不得静默落到 DESC。
  await t('A22-S16-03 orderBy 非法方向抛 1064', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t (id INT)');
    await run(db, 'INSERT INTO t VALUES (1),(2),(3)');
    const t = db._ensureTable('t');
    let err = null;
    try { t.where({}).orderBy('id', 'weird').get(); } catch (e) { err = e; }
    assert.ok(err, '非法方向应抛错');
    assert.strictEqual(err.code, 1064);
    db.close();
  });

  // A22-S16-04：groupBy 后 count() 返回分组数量，而非过滤行总数。
  await t('A22-S16-04 groupBy 后 count() 返回分组数', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE g (id INT, dept TEXT, n INT)');
    await run(db, "INSERT INTO g VALUES (1,'HR',5),(2,'HR',8),(3,'ENG',9),(4,'ENG',2),(5,'ENG',4)");
    const g = db._ensureTable('g');
    const groups = g.where({}).groupBy('dept').get();
    assert.strictEqual(g.where({}).groupBy('dept').count(), groups.length);
    assert.strictEqual(g.where({}).groupBy('dept').count(), 2);
    db.close();
  });

  // A22-S16-05：ast.columns 覆盖 INSERT 目标列清单与 UPDATE SET 目标列。
  await t('A22-S16-05 ast.columns 覆盖 INSERT 列表与 UPDATE SET 列', async () => {
    const ins = parseSQL('INSERT INTO g (id, dept) VALUES (1, "x")');
    assert.deepStrictEqual(ast.columns(ins).sort(), ['dept', 'id']);
    const upd = parseSQL("UPDATE g SET n = 2, dept = 'x' WHERE id = 1");
    const cols = ast.columns(upd);
    assert.ok(cols.includes('n') && cols.includes('dept') && cols.includes('id'));
  });

  // A22-S16-06：限定列拆出纯列名，点号前缀不进入列名集合。
  await t('A22-S16-06 ast.columns 限定列拆纯列名', async () => {
    const tree = parseSQL('SELECT orders.oid, items.name FROM orders JOIN items ON orders.oid = items.oid');
    const cols = ast.columns(tree);
    assert.ok(!cols.some(c => typeof c === 'string' && c.includes('.')));
    assert.deepStrictEqual(cols.sort(), ['name', 'oid']);
  });

  // A22-S16-07：transform/rewrite 的 visitor 只接收节点，null/原始值不回调。
  await t('A22-S16-07 transform/rewrite 不回调 primitive/null', async () => {
    const tree = parseSQL('SELECT a FROM t WHERE a > 1');
    const nodeOnly = (n) => n.type === 'column' && n.name === 'a' ? { ...n, name: 'b' } : undefined;
    assert.doesNotThrow(() => ast.transform(tree, nodeOnly));
    assert.doesNotThrow(() => ast.rewrite(tree, nodeOnly));
  });

  // A22-S16-09：未知错误码不归落成字符串 'UNKNOWN'，带数值 errno/sqlState。
  await t('A22-S16-09 未知错误码数值 code/errno/sqlState 口径一致', async () => {
    const known = createError('ER_NO_SUCH_TABLE', 't');
    assert.strictEqual(known.code, 1146);
    assert.strictEqual(known.errno, 1146);
    const unknown = createError('ER_NOT_A_REAL_KEY', 'x');
    assert.strictEqual(typeof unknown.code, 'number');
    assert.notStrictEqual(unknown.code, 'UNKNOWN');
    assert.notStrictEqual(unknown.errno, undefined);
    assert.notStrictEqual(unknown.sqlState, undefined);
    assert.strictEqual(unknown.details.codeKey, 'ER_NOT_A_REAL_KEY');
  });

  // A22-S16-10：隐式数组条件等价于 IN，匹配器与 toSQL 口径一致。
  await t('A22-S16-10 隐式数组条件按 IN 命中', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t (id INT, v TEXT)');
    await run(db, "INSERT INTO t VALUES (1,'a'),(2,'b'),(3,'c')");
    const t = db._ensureTable('t');
    const explicit = t.where({ id: { $in: [1, 3] } }).get().map(r => r.id);
    const implicit = t.where({ id: [1, 3] }).get().map(r => r.id);
    assert.deepStrictEqual(implicit, explicit);
    assert.deepStrictEqual(implicit, [1, 3]);
    const rendered = t.where({ id: [1, 3] }).toSQL();
    assert.match(rendered, /id IN \(1, 3\)/);
    db.close();
  });

  // A22-S16-11：未知窗口函数必须报错，不静默忽略。
  await t('A22-S16-11 未知窗口函数抛 ER_NOT_SUPPORTED', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE w (id INT, v INT)');
    await run(db, 'INSERT INTO w VALUES (1,30),(2,10),(3,20)');
    const w = db._ensureTable('w');
    let err = null;
    try { w.where({}).window('bogusFn', 'v').get(); } catch (e) { err = e; }
    assert.ok(err, '未知窗口函数应抛错');
    assert.strictEqual(err.code, 1235);
    db.close();
  });

  // A22-S16-12：缺失表 getTableSchema 统一抛 1146，不静默返回 null。
  await t('A22-S16-12 缺失表 getTableSchema 抛 1146', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE e (id INT)');
    let err = null;
    try { db.getTableSchema('zzz'); } catch (e) { err = e; }
    assert.ok(err, '缺失表应抛错');
    assert.strictEqual(err.code, 1146);
    db.close();
  });

  // A22-S16-13：distinct() 不传字段时按投影列去重。
  await t('A22-S16-13 distinct 无字段按投影列去重', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t (id INT, v TEXT)');
    await run(db, "INSERT INTO t VALUES (1,'a'),(2,'b'),(3,'a'),(4,'c')");
    const t = db._ensureTable('t');
    const rows = await t.where({}).select(['v']).distinct().get();
    assert.deepStrictEqual(rows.map(r => r.v), ['a', 'b', 'c']);
    db.close();
  });

  // A22-S16-14：负 limit/offset 必须被拒绝，不借 JS slice 负数语义截断。
  await t('A22-S16-14 负 limit/offset 抛错', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t (id INT)');
    await run(db, 'INSERT INTO t VALUES (1),(2),(3),(4)');
    const t = db._ensureTable('t');
    let e1 = null;
    try { t.where({}).limit(-2).get(); } catch (e) { e1 = e; }
    assert.ok(e1, '负 limit 应抛错');
    let e2 = null;
    try { t.where({}).offset(-1).get(); } catch (e) { e2 = e; }
    assert.ok(e2, '负 offset 应抛错');
    db.close();
  });

  // A22-S16-15：toSQL 渲染 UNION 分支与 DISTINCT 关键字。
  await t('A22-S16-15 toSQL 保留 UNION 与 DISTINCT', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE a (id INT, v TEXT)');
    await run(db, 'CREATE TABLE b (id INT, v TEXT)');
    await run(db, "INSERT INTO a VALUES (1,'x'),(2,'y')");
    await run(db, "INSERT INTO b VALUES (2,'y'),(3,'z')");
    const A = db._ensureTable('a');
    const B = db._ensureTable('b');
    const sql = A.where({}).union(B.where({})).toSQL();
    assert.match(sql, /UNION/i);
    assert.match(sql, /\bb\b/);
    const dsql = A.where({}).distinct().toSQL();
    assert.match(dsql, /SELECT DISTINCT/);
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
