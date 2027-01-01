/* audit20 S1 回归测试（A20-S1-01 .. A20-S1-16）
 *
 * 每条用例名带对应缺陷 ID；以本 worktree 源码为准（require('../index.js') / '../lib/sql.js')。
 * 覆盖：CTAS 空结果建表、同名索引拒绝、视图随列改名、CHECK 未知列拒绝、复合唯一元数据、
 * RENAME TABLE 独立语句、约束目录目录、唯一索引去重、ENGINE 名、多 AUTO_INCREMENT 拒绝、
 * TRUNCATE 缺表、索引前缀/USING 子句、视图列自省、ALTER ADD/DROP FOREIGN KEY、
 * IF NOT EXISTS 告警、外键列 MUL 与 statistics 自省。
 */
const assert = require('assert');
const { Database, executeSQL } = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

function freshDb() {
  return new Database(':memory:');
}
async function run(db, sql, opts) {
  return executeSQL(db, sql, Object.assign({ safety: false }, opts));
}
async function mustFail(db, sql) {
  try { await run(db, sql); return null; }
  catch (e) { return e; }
}
const rowsOf = (res) => res.rows || [];
const colOf = (res) => res.columns || [];

(async () => {
  // A20-S1-01：CTAS 空结果集也必须建出带列的表，不得落成 0 列退化表。
  await t('A20-S1-01 CTAS 空结果集保留 SELECT 列，可继续 INSERT/SELECT', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE src(a INT, b TEXT)');
    await run(db, 'CREATE TABLE empty AS SELECT a, b FROM src WHERE 1=0');
    const sel = await run(db, 'SELECT a, b FROM empty');
    assert.deepStrictEqual(colOf(sel), ['a', 'b']);
    await run(db, "INSERT INTO empty(a, b) VALUES (1, 'x')");
    const after = await run(db, 'SELECT a, b FROM empty');
    assert.deepStrictEqual(rowsOf(after), [['1', 'x']]);
    db.close();
  });

  // A20-S1-02：同名索引名必须拒绝（1061），不得静默覆盖旧登记、残留孤儿物理索引。
  await t('A20-S1-02 同名 CREATE INDEX 报 1061，不覆盖旧索引登记', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE dn(a INT, b INT)');
    await run(db, 'CREATE INDEX ix ON dn(a)');
    const err = await mustFail(db, 'CREATE INDEX ix ON dn(b)');
    assert.ok(err, '第二次同名 CREATE INDEX 应抛错');
    assert.strictEqual(err.code, 1061);
    assert.match(err.message, /Duplicate key name/);
    db.close();
  });

  // A20-S1-03：RENAME COLUMN 必须同步改写依赖视图 AST 中的列引用，视图不得指向陈旧列名。
  await t('A20-S1-03 RENAME COLUMN 同步更新视图列引用，SELECT 仍可用', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE vc(a INT, b INT)');
    await run(db, 'INSERT INTO vc VALUES (1, 2)');
    await run(db, 'CREATE VIEW vv AS SELECT a, b FROM vc');
    await run(db, 'ALTER TABLE vc RENAME COLUMN b TO bb');
    const sel = await run(db, 'SELECT * FROM vv');
    assert.deepStrictEqual(colOf(sel), ['a', 'bb']);
    assert.deepStrictEqual(rowsOf(sel), [[1, 2]]);
    const astCols = db._views.vv.select.columns.map(c => c.scalar && c.scalar.name);
    assert.deepStrictEqual(astCols, ['a', 'bb']);
    db.close();
  });

  // A20-S1-04：CHECK 引用未知列在 DDL 阶段拒绝（1054），不得静默空转。
  await t('A20-S1-04 CHECK 引用未知列拒绝（列级/表级），合法 CHECK 放行', async () => {
    const db = freshDb();
    const badCol = await mustFail(db, 'CREATE TABLE ck2(a INT CHECK(z > 0))');
    assert.strictEqual(badCol.code, 1054);
    const badTbl = await mustFail(db, 'CREATE TABLE ck3(a INT, CONSTRAINT ck3 CHECK(z > 0))');
    assert.strictEqual(badTbl.code, 1054);
    await run(db, 'CREATE TABLE ck4(a INT CHECK(a > 0))');
    const badRow = await mustFail(db, 'INSERT INTO ck4(a) VALUES (-1)');
    assert.ok(badRow, '合法 CHECK 仍应对违规行生效');
    db.close();
  });

  // A20-S1-05：复合 UNIQUE 组必须进入索引/元数据自省，重复键判重生效。
  await t('A20-S1-05 复合 UNIQUE(a,b) 可自省，重复键报 1062', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE ug(a INT, b INT, UNIQUE(a,b))');
    await run(db, 'INSERT INTO ug VALUES (1, 1)');
    const dup = await mustFail(db, 'INSERT INTO ug VALUES (1, 1)');
    assert.strictEqual(dup.code, 1062);
    const idx = await run(db, 'SHOW INDEX FROM ug');
    const cols = rowsOf(idx).map(r => r[4]);
    assert.ok(cols.includes('a') && cols.includes('b'), `应披露复合唯一组 a,b: ${JSON.stringify(rowsOf(idx))}`);
    db.close();
  });

  // A20-S1-06：独立 RENAME TABLE 语句（含 TO 子句）真正改名。
  await t('A20-S1-06 RENAME TABLE old TO new 生效，旧表名不可用', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE r1(a INT)');
    await run(db, 'RENAME TABLE r1 TO r2');
    await run(db, 'INSERT INTO r2 VALUES (7)');
    const sel = await run(db, 'SELECT a FROM r2');
    assert.deepStrictEqual(rowsOf(sel), [[7]]);
    const oldGone = await mustFail(db, 'SELECT * FROM r1');
    assert.ok(oldGone, '旧表名 r1 应不可用');
    db.close();
  });

  // A20-S1-07：KEY_COLUMN_USAGE / REFERENTIAL_CONSTRAINTS / TABLE_CONSTRAINTS 有行。
  await t('A20-S1-07 约束目录三张视图披露主键/唯一/外键约束', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE p(id INT PRIMARY KEY)');
    await run(db, 'CREATE TABLE f(id INT, pid INT REFERENCES p(id), UNIQUE(id))');
    const kcu = rowsOf(await run(db, 'SELECT CONSTRAINT_NAME, COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE'));
    const rc = rowsOf(await run(db, 'SELECT CONSTRAINT_NAME, REFERENCED_TABLE_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS'));
    const tc = rowsOf(await run(db, 'SELECT CONSTRAINT_NAME, CONSTRAINT_TYPE FROM information_schema.TABLE_CONSTRAINTS'));
    const kcuNames = kcu.map(r => r[0]);
    assert.ok(kcuNames.includes('PRIMARY'), `KCU 缺主键: ${JSON.stringify(kcu)}`);
    assert.ok(kcuNames.includes('id'), `KCU 缺唯一约束: ${JSON.stringify(kcu)}`);
    assert.ok(kcuNames.includes('FK_pid'), `KCU 缺外键: ${JSON.stringify(kcu)}`);
    assert.ok(rc.length >= 1, `RC 缺外键行: ${JSON.stringify(rc)}`);
    assert.ok(tc.some(r => r[1] === 'PRIMARY KEY'), `TC 缺主键: ${JSON.stringify(tc)}`);
    assert.ok(tc.some(r => r[1] === 'UNIQUE'), `TC 缺唯一: ${JSON.stringify(tc)}`);
    assert.ok(tc.some(r => r[1] === 'FOREIGN KEY'), `TC 缺外键: ${JSON.stringify(tc)}`);
    db.close();
  });

  // A20-S1-08：同一列清单的唯一索引不得在 SHOW INDEX / DDL 回声里重复出两行。
  await t('A20-S1-08 列级 UNIQUE 与命名 UNIQUE INDEX 去重为单行', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE ix2(a INT, b INT)');
    await run(db, 'CREATE UNIQUE INDEX u1 ON ix2(b)');
    const idx = rowsOf(await run(db, 'SHOW INDEX FROM ix2'));
    const u1Rows = idx.filter(r => r[2] === 'u1');
    assert.strictEqual(u1Rows.length, 1, `u1 应只出现一次: ${JSON.stringify(idx)}`);
    const ddl = rowsOf(await run(db, 'SHOW CREATE TABLE ix2'));
    assert.ok(/UNIQUE KEY `u1`/.test(ddl[0][1]), `DDL 回声缺 u1: ${JSON.stringify(ddl)}`);
    db.close();
  });

  // A20-S1-09：information_schema.tables.ENGINE 回 JSQL，不得回写 InnoDB。
  await t('A20-S1-09 目录 ENGINE 列回 JSQL', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE eng(a INT)');
    const res = await run(db, "SELECT TABLE_NAME, ENGINE FROM information_schema.tables WHERE TABLE_NAME='eng'");
    assert.deepStrictEqual(rowsOf(res), [['eng', 'JSQL']]);
    db.close();
  });

  // A20-S1-10：一张表至多一个 AUTO_INCREMENT 列，第二个在 DDL 阶段拒绝（1075）。
  await t('A20-S1-10 双 AUTO_INCREMENT 列报 1075', async () => {
    const db = freshDb();
    const err = await mustFail(db, 'CREATE TABLE twoai(a INT AUTO_INCREMENT, b INT AUTO_INCREMENT)');
    assert.ok(err, '双自增列应抛错');
    assert.strictEqual(err.code, 1075);
    db.close();
  });

  // A20-S1-11：TRUNCATE 不存在的表报 1146，不得静默成功。
  await t('A20-S1-11 TRUNCATE 缺表报 1146', async () => {
    const db = freshDb();
    const err = await mustFail(db, 'TRUNCATE TABLE nope_tbl');
    assert.ok(err, '缺表 TRUNCATE 应抛错');
    assert.strictEqual(err.code, 1146);
    db.close();
  });

  // A20-S1-12：索引列前缀长度 (n) 与 USING 子句可解析，索引正常落登记。
  await t('A20-S1-12 CREATE INDEX 解析前缀长度与 USING 子句', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE ip(a VARCHAR(20), b VARCHAR(20))');
    await run(db, 'CREATE INDEX ix_prefix ON ip(a(10))');
    await run(db, 'CREATE INDEX ix_using USING BTREE ON ip(b)');
    const idx = rowsOf(await run(db, 'SHOW INDEX FROM ip'));
    const names = idx.map(r => r[2]);
    assert.ok(names.includes('ix_prefix'), `缺 ix_prefix: ${JSON.stringify(idx)}`);
    assert.ok(names.includes('ix_using'), `缺 ix_using: ${JSON.stringify(idx)}`);
    db.close();
  });

  // A20-S1-13：视图列进入 information_schema.columns；views 目录披露真实视图。
  await t('A20-S1-13 视图列出现在 columns 与 views 目录', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE v1(a INT, b TEXT)');
    await run(db, 'CREATE VIEW vv AS SELECT a, b FROM v1');
    const cols = rowsOf(await run(db, "SELECT COLUMN_NAME FROM information_schema.columns WHERE TABLE_NAME='vv'"));
    assert.deepStrictEqual(cols.map(r => r[0]), ['a', 'b']);
    const views = rowsOf(await run(db, "SELECT TABLE_NAME FROM information_schema.views WHERE TABLE_NAME='vv'"));
    assert.deepStrictEqual(views.map(r => r[0]), ['vv']);
    db.close();
  });

  // A20-S1-14：ALTER ADD / DROP FOREIGN KEY 真正登记与摘除。
  await t('A20-S1-14 ALTER ADD/DROP FOREIGN KEY 登记并摘除外键', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE p(id INT PRIMARY KEY)');
    await run(db, 'CREATE TABLE c1(id INT, pid INT)');
    await run(db, 'ALTER TABLE c1 ADD CONSTRAINT fk_c1 FOREIGN KEY(pid) REFERENCES p(id)');
    const fk = db.c1._foreignKeys.find(x => x.name === 'fk_c1');
    assert.ok(fk, 'ADD FOREIGN KEY 应登记外键');
    assert.strictEqual(fk.table, 'p');
    assert.strictEqual(fk.refField, 'id');
    assert.ok(db.c1._schema.pid.foreignKey);
    await run(db, 'ALTER TABLE c1 DROP FOREIGN KEY fk_c1');
    assert.strictEqual(db.c1._foreignKeys.length, 0);
    assert.ok(!db.c1._schema.pid.foreignKey);
    const dropMissing = await mustFail(db, 'ALTER TABLE c1 DROP FOREIGN KEY fk_c1');
    assert.ok(dropMissing, '摘除不存在的外键应抛错');
    db.close();
  });

  // A20-S1-15：CREATE TABLE IF NOT EXISTS 跳过已存在表时回 1050 告警。
  await t('A20-S1-15 IF NOT EXISTS 跳过已存在表带 1050 warning', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE ie(a INT)');
    const res = await run(db, 'CREATE TABLE IF NOT EXISTS ie(b INT)');
    assert.strictEqual(res.skipped, true);
    assert.ok(Array.isArray(res.warnings) && res.warnings.length >= 1, `应带 warning: ${JSON.stringify(res.warnings)}`);
    assert.strictEqual(res.warnings[0].code, 1050);
    db.close();
  });

  // A20-S1-16：外键列在 columns 目录标 MUL，statistics 披露外键自动索引。
  await t('A20-S1-16 外键列 COLUMN_KEY=MUL，statistics 有外键索引行', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE p(id INT PRIMARY KEY)');
    await run(db, 'CREATE TABLE f2(pid INT REFERENCES p(id))');
    const cols = rowsOf(await run(db, "SELECT COLUMN_NAME, COLUMN_KEY FROM information_schema.columns WHERE TABLE_NAME='f2'"));
    assert.deepStrictEqual(cols, [['pid', 'MUL']]);
    const stats = rowsOf(await run(db, "SELECT INDEX_NAME, COLUMN_NAME FROM information_schema.statistics WHERE TABLE_NAME='f2'"));
    assert.ok(stats.some(r => r[1] === 'pid'), `statistics 缺外键索引: ${JSON.stringify(stats)}`);
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
