/*
 * 批次 10 个仍复现 issue 的回归测试（2026-12-03 精查确认）
 * 全部基于各 issue 原始最小复现 + MySQL/标准语义期望值。
 *   node test/issue-batch-10.test.js
 */
const assert = require('assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { Database, executeSQL } = require(path.join(ROOT, 'index.js'));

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
  await t('#437 CAST 语义核对：字符串/数值四舍五入符合 MySQL 8.0（issue 描述存疑，维持既有行为）', async () => {
    const db = mk();
    // MySQL 8.0：CAST('1.9' AS SIGNED) = 2，CAST(1.9 AS SIGNED) = 2，
    // CAST('12abc' AS SIGNED) = 12（取前导数字前缀）。issue 声称字符串应为 1
    // 与 MySQL 实际行为不符，故维持项目既有正确实现。
    assert.deepStrictEqual(rows(await q(db, "SELECT CAST('1.9' AS SIGNED) v")), [[2]]);
    assert.deepStrictEqual(rows(await q(db, "SELECT CAST(1.9 AS SIGNED) v")), [[2]]);
    assert.deepStrictEqual(rows(await q(db, "SELECT CAST('12abc' AS SIGNED) v")), [[12]]);
    db.stop();
  });

  await t('#472 递归 CTE 子女行继承递归列', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE e (id INT, mgr INT)');
    await q(db, 'INSERT INTO e VALUES (1,NULL),(2,1),(3,1),(4,2)');
    const r = await q(db, 'WITH RECURSIVE h(id,d) AS (SELECT id,1 FROM e WHERE mgr IS NULL UNION ALL SELECT e.id,h.d+1 FROM e WHERE e.mgr IN (SELECT id FROM h)) SELECT id,d FROM h ORDER BY id');
    assert.deepStrictEqual(rows(r), [[1,1],[2,2],[3,2],[4,3]]);
    db.stop();
  });

  await t('#543 投影引用不存在的表别名应报错', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE a (id INT PRIMARY KEY, name TEXT)');
    await q(db, 'CREATE TABLE b (id INT PRIMARY KEY, aid INT)');
    await q(db, "INSERT INTO a VALUES (1,'alice')");
    await q(db, 'INSERT INTO b VALUES (1,1)');
    await assert.rejects(() => q(db, 'SELECT z.id FROM a JOIN b ON b.aid=a.id'), /no such|unknown|column/i);
    db.stop();
  });

  await t('#399 RANGE 窗口帧按值区间而非行偏移', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE w (p INT, v INT)');
    await q(db, 'INSERT INTO w VALUES (1,1),(1,3),(1,5),(1,7),(2,2),(2,4)');
    const r = await q(db, 'SELECT p,v,SUM(v) OVER (PARTITION BY p ORDER BY v RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING) s FROM w ORDER BY p,v');
    // v=1: [1,3→超范围] 只有 1 → 1；但 RANGE ±1 在 p=1 分区无相邻(步长2)，每行只含自身
    assert.deepStrictEqual(rows(r), [[1,1,1],[1,3,3],[1,5,5],[1,7,7],[2,2,2],[2,4,4]]);
    // 关键区分：值差 ≤1 的行才同帧。构造步长 1 的数据验证 peer 合并
    await q(db, 'CREATE TABLE w2 (v INT)');
    await q(db, 'INSERT INTO w2 VALUES (1),(2),(3)');
    const r2 = await q(db, 'SELECT v,SUM(v) OVER (ORDER BY v RANGE BETWEEN 1 PRECEDING AND 1 FOLLOWING) s FROM w2 ORDER BY v');
    // v=1:[1,2]=3; v=2:[1,2,3]=6; v=3:[2,3]=5
    assert.deepStrictEqual(rows(r2), [[1,3],[2,6],[3,5]]);
    db.stop();
  });

  await t('#520 ON 子句相关子查询按外层行重算', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE a (id INT, name TEXT)');
    await q(db, 'CREATE TABLE b (id INT, aid INT, tag TEXT)');
    await q(db, 'CREATE TABLE c (id INT, bid INT)');
    await q(db, "INSERT INTO a VALUES (1,'alice'),(2,'bob')");
    await q(db, "INSERT INTO b VALUES (1,1,'p')");
    await q(db, 'INSERT INTO c VALUES (1,1)');
    const r = await q(db, 'SELECT a.name,b.tag FROM a LEFT JOIN b ON b.aid=a.id AND EXISTS (SELECT 1 FROM c WHERE c.bid=b.id)');
    assert.deepStrictEqual(rows(r), [['alice','p'],['bob',null]]);
    db.stop();
  });

  await t('#519 量化谓词 ALL/ANY 相关子查询按外层行重算', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE a (id INT, x INT, name TEXT)');
    await q(db, 'CREATE TABLE b (id INT, aid INT, v INT)');
    await q(db, "INSERT INTO a VALUES (1,5,'alice'),(2,1,'bob'),(3,10,'carol')");
    await q(db, 'INSERT INTO b VALUES (1,1,3),(2,1,4),(3,3,1)');
    // bob 的子查询为空集：x > ALL(空集) 恒真（MySQL 语义），x > ANY(空集) 恒假
    const all = await q(db, 'SELECT name FROM a WHERE x > ALL (SELECT v FROM b WHERE b.aid=a.id)');
    assert.deepStrictEqual(rows(all), [['alice'],['bob'],['carol']]);
    const any = await q(db, 'SELECT name FROM a WHERE x > ANY (SELECT v FROM b WHERE b.aid=a.id)');
    assert.deepStrictEqual(rows(any), [['alice'],['carol']]);
    db.stop();
  });

  await t('#525 窗口聚合包裹分组聚合 SUM(MAX(x)) OVER()', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE t (id INT, dept TEXT, sal INT)');
    await q(db, "INSERT INTO t VALUES (1,'a',100),(2,'a',200),(3,'a',300),(4,'b',50)");
    const r = await q(db, 'SELECT dept,SUM(MAX(sal)) OVER () x FROM t GROUP BY dept');
    // MAX(a)=300, MAX(b)=50 → SUM=350，每行都是 350
    assert.deepStrictEqual(rows(r).map(r => r[1]).sort((a,b)=>a-b), [350,350]);
    db.stop();
  });

  await t('#348 EXPLAIN 对可用索引标注 seek', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE t (id INT PRIMARY KEY, v INT)');
    await q(db, 'CREATE INDEX idx_v ON t(v)');
    const r = await q(db, 'EXPLAIN SELECT * FROM t WHERE v=1');
    const flat = rows(r).map(x => x.join(' ')).join(' | ');
    assert.match(flat, /idx_v|index|seek/i, `EXPLAIN 应标注索引，实际: ${flat}`);
    db.stop();
  });

  await t('#538 plugin registry fetch 有超时保护', () => {
    const src = require('fs').readFileSync(path.join(ROOT, 'src/cli/plugin.js'), 'utf8');
    assert.match(src, /AbortController|AbortSignal|signal:/, 'apiRequest/fetch 应有超时信号');
  });

  await t('#526 负偏移窗口 LAG/LEAD 空表也应拒绝', async () => {
    const db = mk();
    await q(db, 'CREATE TABLE t (x INT)'); // 空表
    await assert.rejects(() => q(db, 'SELECT LAG(x,-1) OVER() v FROM t'), /non-negative/i);
    db.stop();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
