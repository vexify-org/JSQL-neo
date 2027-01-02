/* audit21 S1 回归测试（A21-S1-01 .. A21-S1-16）
 *
 * 每条用例名带对应缺陷 ID；以本 worktree 源码为准（require('../index.js')）。
 * 覆盖：INSERT 经可更新视图路由基表、事务内视图快照回滚、表/视图命名空间查重、
 * DDL 回声外键、UNSIGNED 下界、重复主键、DROP TABLE 多表清单、外键引用列唯一校验、
 * NOT NULL DEFAULT NULL、views 目录定义文本、索引列去重、ALTER ADD CONSTRAINT
 * PRIMARY/CHECK、DROP PRIMARY KEY 残留标记、建视图基表/列校验、DEFAULT NULL 回声、
 * ALTER ADD INDEX 同名查重。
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
  // A21-S1-01：INSERT 经可更新视图必须路由回基表；不可更新视图抛 1395。
  await t('A21-S1-01 INSERT 经可更新视图写入基表，不可更新视图拒绝', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE b(a INT, b TEXT)');
    await run(db, "INSERT INTO b VALUES(1, 'x')");
    await run(db, 'CREATE VIEW vv AS SELECT a, b FROM b');
    await run(db, "INSERT INTO vv(a, b) VALUES(2, 'y')");
    const sel = await run(db, 'SELECT * FROM b');
    assert.deepStrictEqual(rowsOf(sel), [[1, 'x'], [2, 'y']]);
    await run(db, 'CREATE VIEW vv2 AS SELECT a, COUNT(*) c FROM b GROUP BY a');
    const bad = await mustFail(db, 'INSERT INTO vv2 VALUES(3, 1)');
    assert.ok(bad, '不可更新视图应拒绝 INSERT');
    assert.strictEqual(bad.code, 1395);
    db.close();
  });

  // A21-S1-02：事务内 CREATE/DROP VIEW 必须进入快照，ROLLBACK 后撤销新建、恢复被删。
  await t('A21-S1-02 事务内视图登记随 ROLLBACK 还原', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE base(x INT)');
    await run(db, 'INSERT INTO base VALUES(1)');
    await run(db, 'CREATE VIEW keep AS SELECT x FROM base');
    await run(db, 'BEGIN');
    await run(db, 'CREATE VIEW leak AS SELECT x FROM base');
    await run(db, 'DROP VIEW keep');
    await run(db, 'ROLLBACK');
    assert.deepStrictEqual(Object.keys(db._views || {}), ['keep']);
    const leak = await mustFail(db, 'SELECT * FROM leak');
    assert.ok(leak, '回滚后 leak 视图不应可查');
    const keep = await run(db, 'SELECT * FROM keep');
    assert.deepStrictEqual(rowsOf(keep), [[1]]);
    db.close();
  });

  // A21-S1-03：表与视图共用命名空间，两个方向重名都报 1050。
  await t('A21-S1-03 表/视图跨命名空间查重（双向 1050）', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE v1(a INT)');
    const vOverT = await mustFail(db, 'CREATE VIEW v1 AS SELECT 1');
    assert.ok(vOverT);
    assert.strictEqual(vOverT.code, 1050);
    await run(db, 'CREATE VIEW v2 AS SELECT 1');
    const tOverV = await mustFail(db, 'CREATE TABLE v2(a INT)');
    assert.ok(tOverV);
    assert.strictEqual(tOverV.code, 1050);
    db.close();
  });

  // A21-S1-04：SHOW CREATE TABLE 回声必须输出 FOREIGN KEY / REFERENCES 子句。
  await t('A21-S1-04 DDL 回声披露外键约束', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE p(a INT PRIMARY KEY)');
    await run(db, 'CREATE TABLE c(pid INT, CONSTRAINT fk_c FOREIGN KEY(pid) REFERENCES p(a))');
    const echo = rowsOf(await run(db, 'SHOW CREATE TABLE c'))[0][1];
    assert.match(echo, /FOREIGN KEY/);
    assert.match(echo, /REFERENCES/);
    assert.match(echo, /`p` \(`a`\)/);
    db.close();
  });

  // A21-S1-05：UNSIGNED 列写入负数按越界（1264）拒绝。
  await t('A21-S1-05 UNSIGNED 列拒绝负数', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE u(a INT UNSIGNED)');
    const bad = await mustFail(db, 'INSERT INTO u VALUES(-5)');
    assert.ok(bad);
    assert.strictEqual(bad.code, 1264);
    db.close();
  });

  // A21-S1-06：同表两个 PRIMARY KEY 声明报 1068（表级 / 列级）。
  await t('A21-S1-06 重复主键声明报 1068', async () => {
    const db = freshDb();
    const tLevel = await mustFail(db, 'CREATE TABLE dpk(a INT, b INT, PRIMARY KEY(a), PRIMARY KEY(b))');
    assert.ok(tLevel);
    assert.strictEqual(tLevel.code, 1068);
    const cLevel = await mustFail(db, 'CREATE TABLE dpk2(a INT PRIMARY KEY, b INT PRIMARY KEY)');
    assert.ok(cLevel);
    assert.strictEqual(cLevel.code, 1068);
    db.close();
  });

  // A21-S1-07：DROP TABLE 支持逗号多表清单，逐表摘除。
  await t('A21-S1-07 DROP TABLE 多表清单逐表删除', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t1(a INT)');
    await run(db, 'CREATE TABLE t2(a INT)');
    await run(db, 'DROP TABLE t1, t2');
    const g1 = await mustFail(db, 'SELECT * FROM t1');
    const g2 = await mustFail(db, 'SELECT * FROM t2');
    assert.ok(g1 && g1.code === 1146);
    assert.ok(g2 && g2.code === 1146);
    db.close();
  });

  // A21-S1-08：外键只能引用父表主键/唯一列；非唯一普通列报 1215。
  await t('A21-S1-08 外键引用非唯一列拒绝（1215），引用主键放行', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE p2(id INT, u INT)');
    const bad = await mustFail(db, 'CREATE TABLE c3(pid INT, FOREIGN KEY(pid) REFERENCES p2(u))');
    assert.ok(bad);
    assert.strictEqual(bad.code, 1215);
    await run(db, 'CREATE TABLE p3(id INT PRIMARY KEY)');
    await run(db, 'CREATE TABLE c4(pid INT REFERENCES p3(id))');
    db.close();
  });

  // A21-S1-09：NOT NULL 列显式 DEFAULT NULL 是矛盾定义，报 1067。
  await t('A21-S1-09 NOT NULL DEFAULT NULL 报 1067', async () => {
    const db = freshDb();
    const bad = await mustFail(db, 'CREATE TABLE dn(a INT NOT NULL DEFAULT NULL)');
    assert.ok(bad);
    assert.strictEqual(bad.code, 1067);
    db.close();
  });

  // A21-S1-10：information_schema.views 披露 VIEW_DEFINITION / CHECK_OPTION / SECURITY_TYPE。
  await t('A21-S1-10 views 目录回显视图定义与检查选项', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE b(a INT, b TEXT)');
    await run(db, 'CREATE VIEW vv AS SELECT a, b FROM b WHERE a > 0');
    const star = await run(db, 'SELECT * FROM information_schema.views');
    assert.ok(colOf(star).includes('VIEW_DEFINITION'));
    assert.ok(colOf(star).includes('CHECK_OPTION'));
    assert.ok(colOf(star).includes('SECURITY_TYPE'));
    const def = rowsOf(await run(db, "SELECT TABLE_NAME, VIEW_DEFINITION, CHECK_OPTION FROM information_schema.views"));
    assert.strictEqual(def[0][0], 'vv');
    assert.ok(/SELECT/.test(def[0][1]));
    assert.ok(/FROM b/.test(def[0][1]));
    assert.strictEqual(def[0][2], 'NONE');
    db.close();
  });

  // A21-S1-11：索引列清单重复写同一列报 1072（表级 UNIQUE / CREATE INDEX）。
  await t('A21-S1-11 索引重复列拒绝（1072）', async () => {
    const db = freshDb();
    const tLevel = await mustFail(db, 'CREATE TABLE ux(a INT, UNIQUE KEY uk(a, a))');
    assert.ok(tLevel);
    assert.strictEqual(tLevel.code, 1072);
    await run(db, 'CREATE TABLE ix(a INT, b INT)');
    const cLevel = await mustFail(db, 'CREATE INDEX ix1 ON ix(a, a)');
    assert.ok(cLevel);
    assert.strictEqual(cLevel.code, 1072);
    db.close();
  });

  // A21-S1-12：ALTER ADD CONSTRAINT PRIMARY KEY / CHECK 被接受并生效。
  await t('A21-S1-12 ALTER ADD CONSTRAINT PRIMARY KEY / CHECK 生效', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE pk1(a INT)');
    await run(db, 'ALTER TABLE pk1 ADD CONSTRAINT pk1 PRIMARY KEY(a)');
    const pkDef = db._tables.pk1._schema.a;
    assert.strictEqual(pkDef.primaryKey, true);
    await run(db, 'CREATE TABLE ck1(a INT)');
    await run(db, 'ALTER TABLE ck1 ADD CONSTRAINT ck1 CHECK(a > 0)');
    const bad = await mustFail(db, 'INSERT INTO ck1 VALUES(-1)');
    assert.ok(bad);
    assert.strictEqual(bad.code, 3819);
    await run(db, 'INSERT INTO ck1 VALUES(5)');
    db.close();
  });

  // A21-S1-13：DROP PRIMARY KEY 一并摘除自增/唯一残留标记。
  await t('A21-S1-13 DROP PRIMARY KEY 清理 auto_increment/unique 残留', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE dp(id INT PRIMARY KEY AUTO_INCREMENT, v INT)');
    await run(db, 'INSERT INTO dp VALUES(NULL, 1)');
    await run(db, 'ALTER TABLE dp DROP PRIMARY KEY');
    const def = db._tables.dp._schema.id;
    assert.strictEqual(def.primaryKey, false);
    assert.strictEqual(def.unique, false);
    assert.strictEqual(def.autoIncrement, false);
    db.close();
  });

  // A21-S1-14：建视图 DDL 阶段校验基表/列存在，缺失报 1146 / 1054。
  await t('A21-S1-14 CREATE VIEW 校验基表/列存在', async () => {
    const db = freshDb();
    const noTable = await mustFail(db, 'CREATE VIEW ghost AS SELECT x FROM nope_table');
    assert.ok(noTable);
    assert.strictEqual(noTable.code, 1146);
    await run(db, 'CREATE TABLE bb(a INT)');
    const noCol = await mustFail(db, 'CREATE VIEW vg AS SELECT z FROM bb');
    assert.ok(noCol);
    assert.strictEqual(noCol.code, 1054);
    db.close();
  });

  // A21-S1-15：null 默认值回声为大写裸 token NULL，不得拼成小写 null。
  await t('A21-S1-15 DEFAULT NULL 回声为大写 NULL', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE nn(a INT, b TEXT DEFAULT NULL)');
    const echo = rowsOf(await run(db, 'SHOW CREATE TABLE nn'))[0][1];
    assert.match(echo, /DEFAULT NULL/);
    assert.doesNotMatch(echo, /default null/);
    db.close();
  });

  // A21-S1-16：ALTER ADD INDEX 同名报 1061，不覆盖旧索引登记。
  await t('A21-S1-16 ALTER ADD INDEX 同名拒绝（1061）', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE dn(a INT, b INT)');
    await run(db, 'CREATE INDEX ix ON dn(a)');
    const dup = await mustFail(db, 'ALTER TABLE dn ADD INDEX ix(b)');
    assert.ok(dup);
    assert.strictEqual(dup.code, 1061);
    assert.ok(db._indexRegistry.has('ix'), '旧索引登记不得被覆盖');
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
