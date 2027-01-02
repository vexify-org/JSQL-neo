/* audit23 S1 回归测试（A23-S1-01 .. A23-S1-15）
 *
 * 每条用例名带对应缺陷 ID；以本 worktree 源码为准（require('../index.js')）。
 * 只用 Node 内置 + 仓库自身代码，可独立 `node test/audit23-s1.test.js` 退出 0。
 */
const assert = require('assert');
const { Database, executeSQL } = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

function freshDb() { return new Database(':memory:'); }
async function run(db, sql, opts) {
  return executeSQL(db, sql, Object.assign({ safety: false }, opts));
}
async function mustFail(db, sql) {
  try { await run(db, sql); return null; }
  catch (e) { return e; }
}
const rowsOf = (res) => res.rows || [];
const colOf = (res) => res.columns || [];
const colNames = (res) => rowsOf(res).map(r => r[0]);

(async () => {
  // A23-S1-01：CHANGE COLUMN 改名到已存在列必须报 1060，不得覆盖原列定义与原行数据。
  await t('A23-S1-01 CHANGE COLUMN 重名目标列报 1060，保留原列与数据', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE rc(a INT, b VARCHAR(5))');
    await run(db, "INSERT INTO rc VALUES(1,'x')");
    const err = await mustFail(db, 'ALTER TABLE rc CHANGE COLUMN a b INT');
    assert.ok(err, 'CHANGE COLUMN 到同名应抛错');
    assert.strictEqual(err.code, 1060);
    assert.match(err.message, /Duplicate column name/);
    const schema = db._tables.rc._schema;
    assert.strictEqual(schema.b.type, 'string');
    assert.deepStrictEqual(rowsOf(await run(db, 'SELECT * FROM rc')), [[1, 'x']]);
    db.close();
  });

  // A23-S1-02：多子句 ALTER TABLE 语句级原子——任一子句失败，前面已生效的列变更必须回滚。
  await t('A23-S1-02 多子句 ALTER 失败整体回滚，不残留部分写入', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE tc(a INT)');
    const err = await mustFail(db, 'ALTER TABLE tc ADD COLUMN b INT, ADD COLUMN nope2 INT, DROP COLUMN zzznope');
    assert.ok(err);
    const cols = colNames(await run(db, 'SHOW COLUMNS FROM tc'));
    assert.deepStrictEqual(cols, ['a']);
    db.close();
  });

  // A23-S1-03：ALTER COLUMN ... SET DEFAULT / DROP DEFAULT 必须被接受并改写默认值。
  await t('A23-S1-03 ALTER COLUMN SET/DROP DEFAULT 生效', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE ta(a INT NOT NULL, b INT)');
    assert.ok((await run(db, 'ALTER TABLE ta ALTER COLUMN a SET DEFAULT 5')).ok);
    await run(db, 'INSERT INTO ta(b) VALUES(1)');
    assert.deepStrictEqual(rowsOf(await run(db, 'SELECT a FROM ta')), [[5]]);
    assert.ok((await run(db, 'ALTER TABLE ta ALTER COLUMN a DROP DEFAULT')).ok);
    assert.strictEqual(db._tables.ta._schema.a.default, undefined);
    db.close();
  });

  // A23-S1-04：ALTER TABLE t AUTO_INCREMENT=N 重置自增序列计数器。
  await t('A23-S1-04 AUTO_INCREMENT=N 重置自增计数器', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE ai(id INT PRIMARY KEY AUTO_INCREMENT, v INT)');
    await run(db, 'INSERT INTO ai(v) VALUES(1)');
    assert.strictEqual(db._tables.ai._autoIncrement, 1);
    assert.ok((await run(db, 'ALTER TABLE ai AUTO_INCREMENT=1000')).ok);
    assert.strictEqual(db._tables.ai._autoIncrement, 1000);
    db.close();
  });

  // A23-S1-05：尾随 ALGORITHM=.. / LOCK=.. 提示子句被接受，ADD COLUMN 照常生效。
  await t('A23-S1-05 ALTER 带 ALGORITHM/LOCK 子句，ADD COLUMN 生效', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t(a INT, b INT)');
    const res = await run(db, 'ALTER TABLE t ADD COLUMN c INT, ALGORITHM=INPLACE, LOCK=NONE');
    assert.ok(res.ok);
    const cols = colNames(await run(db, 'SHOW COLUMNS FROM t'));
    assert.deepStrictEqual(cols, ['a', 'b', 'c']);
    db.close();
  });

  // A23-S1-06：视图套视图 SELECT * 时，目录列名沿依赖展开为基表视图列，不退化为字面 "*"。
  await t('A23-S1-06 嵌套视图 SELECT * 目录展开为 x, y', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE vbase(x INT, y INT)');
    await run(db, 'CREATE VIEW v1 AS SELECT x, y FROM vbase');
    await run(db, 'CREATE VIEW v2 AS SELECT * FROM v1');
    const cols = colNames(await run(db, "SELECT COLUMN_NAME FROM information_schema.columns WHERE TABLE_NAME='v2'"));
    assert.deepStrictEqual(cols, ['x', 'y']);
    db.close();
  });

  // A23-S1-07：视图无别名表达式列不得被目录遗漏，回退生成表达式列名。
  await t('A23-S1-07 视图无别名表达式列进入目录（3 列）', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE vbase(x INT, y INT)');
    await run(db, 'CREATE VIEW v3 AS SELECT x, y+1 AS yp, x*2 FROM vbase');
    const cols = colNames(await run(db, "SELECT COLUMN_NAME FROM information_schema.columns WHERE TABLE_NAME='v3'"));
    assert.strictEqual(cols.length, 3);
    assert.deepStrictEqual(cols.slice(0, 2), ['x', 'yp']);
    assert.match(cols[2], /x\*2/);
    db.close();
  });

  // A23-S1-08：ALTER 复合外键必须显式拒绝（与建表路径一致），不得塌缩为首列半约束。
  await t('A23-S1-08 复合外键 ALTER 被拒绝且不登记半约束', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE pp(x INT, y INT, PRIMARY KEY(x,y))');
    await run(db, 'CREATE TABLE cc(px INT, py INT)');
    const err = await mustFail(db, 'ALTER TABLE cc ADD CONSTRAINT fkc FOREIGN KEY(px,py) REFERENCES pp(x,y)');
    assert.ok(err);
    assert.match(err.message, /Composite foreign key constraints are not supported/);
    assert.deepStrictEqual(db._tables.cc._foreignKeys, []);
    db.close();
  });

  // A23-S1-09：加外键前全量校验存量子行，违规旧行存在时拒绝加约束（1452）。
  await t('A23-S1-09 ADD FOREIGN KEY 存量子行违规报 1452', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE p7(id INT PRIMARY KEY)');
    await run(db, 'CREATE TABLE c7(pid INT)');
    await run(db, 'INSERT INTO c7 VALUES(99)');
    const err = await mustFail(db, 'ALTER TABLE c7 ADD CONSTRAINT fk7 FOREIGN KEY(pid) REFERENCES p7(id)');
    assert.ok(err);
    assert.strictEqual(err.code, 1452);
    assert.deepStrictEqual(db._tables.c7._foreignKeys, []);
    db.close();
  });

  // A23-S1-10：statistics.CARDINALITY 为索引列去重值计数，不再恒为 0。
  await t('A23-S1-10 statistics CARDINALITY 按去重值计数', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t1(id INT PRIMARY KEY AUTO_INCREMENT, v VARCHAR(20))');
    await run(db, "INSERT INTO t1(v) VALUES('a'),('b'),('c'),('d'),('e')");
    await run(db, 'CREATE INDEX ix_v ON t1(v)');
    const res = await run(db, "SELECT INDEX_NAME, COLUMN_NAME, CARDINALITY FROM information_schema.statistics WHERE TABLE_NAME='t1'");
    const byIdx = {};
    for (const [idx, , card] of rowsOf(res)) byIdx[idx] = card;
    assert.strictEqual(byIdx['PRIMARY'], 5);
    assert.strictEqual(byIdx['ix_v'], 5);
    db.close();
  });

  // A23-S1-11：复合主键在 statistics / SHOW INDEX 只披露一组 PRIMARY (a,b)，不重复成行。
  await t('A23-S1-11 复合主键不重复披露两组 PRIMARY', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE cu(a INT, b INT, UNIQUE KEY uab(a,b), PRIMARY KEY(a,b))');
    const res = await run(db, "SELECT INDEX_NAME, SEQ_IN_INDEX, COLUMN_NAME FROM information_schema.statistics WHERE TABLE_NAME='cu' ORDER BY INDEX_NAME, SEQ_IN_INDEX");
    const primary = rowsOf(res).filter(r => r[0] === 'PRIMARY');
    assert.deepStrictEqual(primary, [['PRIMARY', 1, 'a'], ['PRIMARY', 2, 'b']]);
    const uab = rowsOf(res).filter(r => r[0] === 'uab');
    assert.strictEqual(uab.length, 2);
    db.close();
  });

  // A23-S1-12：SHOW ENGINES / SHOW ENGINE STATUS 自省接线，返回结果集。
  await t('A23-S1-12 SHOW ENGINES / SHOW ENGINE STATUS 返回结果集', async () => {
    const db = freshDb();
    const engines = await run(db, 'SHOW ENGINES');
    assert.ok(engines.ok);
    assert.ok(rowsOf(engines).length >= 1);
    const engineStatus = await run(db, 'SHOW ENGINE STATUS');
    assert.ok(engineStatus.ok);
    assert.ok(rowsOf(engineStatus).length >= 1);
    const engineSingle = await run(db, 'SHOW ENGINE');
    assert.ok(engineSingle.ok);
    db.close();
  });

  // A23-S1-13：SHOW TABLE STATUS / SHOW PRIVILEGES 自省接线。
  await t('A23-S1-13 SHOW TABLE STATUS / SHOW PRIVILEGES 返回结果集', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE st(x INT, y INT)');
    await run(db, 'INSERT INTO st VALUES(1,2),(3,4)');
    const status = await run(db, 'SHOW TABLE STATUS');
    assert.ok(status.ok);
    const names = rowsOf(status).map(r => r[0]);
    assert.ok(names.includes('st'));
    const priv = await run(db, 'SHOW PRIVILEGES');
    assert.ok(priv.ok);
    assert.ok(rowsOf(priv).length >= 1);
    db.close();
  });

  // A23-S1-14：DROP CHECK / DROP CONSTRAINT 按名摘除命名 CHECK 约束，摘除后不再拦截。
  await t('A23-S1-14 DROP CHECK / DROP CONSTRAINT 摘除命名约束', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE ck(x INT, CONSTRAINT ck_pos CHECK(x>0))');
    assert.ok((await run(db, 'ALTER TABLE ck DROP CHECK ck_pos')).ok);
    // 重新建一个再走 DROP CONSTRAINT 路径，验证两条子句都可用。
    await run(db, 'CREATE TABLE ck2(x INT, CONSTRAINT ck_pos2 CHECK(x>0))');
    assert.ok((await run(db, 'ALTER TABLE ck2 DROP CONSTRAINT ck_pos2')).ok);
    const bad = await mustFail(db, 'INSERT INTO ck2 VALUES(-5)');
    assert.ok(bad === null, '摘除后 CHECK 不应再拦截 -5');
    db.close();
  });

  // A23-S1-15：对视图 SHOW COLUMNS / DESCRIBE / SHOW INDEX 不再误报表不存在。
  await t('A23-S1-15 视图可 SHOW COLUMNS / DESCRIBE，SHOW INDEX 为空集', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t(x INT, y VARCHAR(5))');
    await run(db, 'CREATE VIEW v AS SELECT x, y FROM t');
    const cols = await run(db, 'SHOW COLUMNS FROM v');
    assert.ok(cols.ok);
    assert.deepStrictEqual(colNames(cols), ['x', 'y']);
    const desc = await run(db, 'DESCRIBE v');
    assert.ok(desc.ok);
    assert.deepStrictEqual(colNames(desc), ['x', 'y']);
    const idx = await run(db, 'SHOW INDEX FROM v');
    assert.ok(idx.ok);
    assert.deepStrictEqual(rowsOf(idx), []);
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
