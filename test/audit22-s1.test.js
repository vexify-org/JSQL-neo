/* audit22 S1 回归测试（A22-S1-01 .. A22-S1-16）
 *
 * 每条用例名带对应缺陷 ID；以本 worktree 源码为准（require('../index.js')），
 * 仅使用内置模块 + 仓库源码，不依赖外部驱动 / NODE_PATH。
 * 覆盖：外键约束名持久化、视图 CHECK OPTION、前缀索引、外键删除原子性、
 * SHOW TABLES 含视图、缺表 1146、CHECK 自省、被引用唯一约束名、SHOW INDEX LIKE、
 * 同列多外键、约束引用列存在性、SHOW FULL COLUMNS、DATETIME_PRECISION、
 * CREATE INDEX IF NOT EXISTS、ADD COLUMN AFTER 锚点、DROP PRIMARY KEY 守卫。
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

(async () => {
  // A22-S1-01：CONSTRAINT 外键约束名随 DDL 持久化，自省与 DROP FOREIGN KEY 均按声明名命中。
  await t('A22-S1-01 外键约束名持久化并按名可删', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE p(id INT PRIMARY KEY)');
    await run(db, 'CREATE TABLE c(pid INT, CONSTRAINT fk_c FOREIGN KEY(pid) REFERENCES p(id))');
    const c = db._tables['c'];
    assert.ok(c._foreignKeys.length >= 1, '外键已登记');
    assert.strictEqual(c._foreignKeys[0].name, 'fk_c');

    const kcu = await run(db, "SELECT CONSTRAINT_NAME FROM information_schema.key_column_usage WHERE TABLE_NAME='c'");
    assert.ok(rowsOf(kcu).some(r => r[0] === 'fk_c'), 'key_column_usage 含声明名 fk_c');
    const rc = await run(db, "SELECT CONSTRAINT_NAME FROM information_schema.referential_constraints WHERE TABLE_NAME='c'");
    assert.ok(rowsOf(rc).some(r => r[0] === 'fk_c'), 'referential_constraints 含声明名 fk_c');

    const drop = await run(db, 'ALTER TABLE c DROP FOREIGN KEY fk_c');
    assert.strictEqual(drop.ok, true);
    db.close();
  });

  // A22-S1-02：WITH CHECK OPTION 下，写回基表后不再满足视图谓词的行被 1369 拒绝，原行保持不变。
  await t('A22-S1-02 视图 CHECK OPTION 拒绝越界写回', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE vbase(id INT, v INT)');
    await run(db, 'CREATE VIEW vchk AS SELECT id, v FROM vbase WHERE v > 5 WITH CHECK OPTION');
    await run(db, 'INSERT INTO vbase VALUES(1, 10)');
    const err = await mustFail(db, 'UPDATE vchk SET v=1 WHERE id=1');
    assert.ok(err, '越界 UPDATE 被拒绝');
    assert.strictEqual(err.code, 1369);
    const after = await run(db, 'SELECT v FROM vbase WHERE id=1');
    assert.deepStrictEqual(rowsOf(after), [[10]], '基表行未被改写');
    db.close();
  });

  // A22-S1-03：前缀索引列定义 col(n) 的前缀长度留存到索引登记与 statistics.SUB_PART。
  await t('A22-S1-03 前缀索引长度保留并回显 SUB_PART', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE pf(a VARCHAR(10))');
    await run(db, 'CREATE INDEX pf_a ON pf(a(5))');
    const reg = [...db._indexRegistry].map(([, v]) => v);
    assert.ok(reg.length === 1);
    assert.deepStrictEqual(reg[0].columns, ['a']);
    assert.strictEqual(reg[0].prefixes && reg[0].prefixes.a, 5);
    const st = await run(db, "SELECT COLUMN_NAME, SUB_PART FROM information_schema.statistics WHERE TABLE_NAME='pf'");
    const row = rowsOf(st).find(r => r[0] === 'a');
    assert.ok(row, 'statistics 含该索引列');
    assert.strictEqual(row[1], 5);
    db.close();
  });

  // A22-S1-04：RESTRICT/NO ACTION 校验先于任何引用动作；被引用父行删除被 1451 拒绝，
  // 级联 / SET NULL 子行均保持原样（失败语句不留部分改动）。
  await t('A22-S1-04 外键父行删除先校验后级联，拒绝时子行原样', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE p(id INT PRIMARY KEY)');
    await run(db, 'CREATE TABLE c_del(pid INT, FOREIGN KEY(pid) REFERENCES p(id) ON DELETE CASCADE)');
    await run(db, 'CREATE TABLE c_null(pid INT, FOREIGN KEY(pid) REFERENCES p(id) ON DELETE SET NULL)');
    await run(db, 'CREATE TABLE c_restr(pid INT, FOREIGN KEY(pid) REFERENCES p(id) ON DELETE RESTRICT)');
    await run(db, 'INSERT INTO p VALUES(1)');
    await run(db, 'INSERT INTO c_del VALUES(1)');
    await run(db, 'INSERT INTO c_null VALUES(1)');
    await run(db, 'INSERT INTO c_restr VALUES(1)');
    const err = await mustFail(db, 'DELETE FROM p WHERE id=1');
    assert.ok(err, '删除被拒绝');
    assert.strictEqual(err.code, 1451);
    for (const [tbl, expect] of [['c_del', [1]], ['c_null', [1]], ['c_restr', [1]]]) {
      const r = await run(db, `SELECT * FROM ${tbl}`);
      assert.deepStrictEqual(rowsOf(r).map(x => x[0]), expect, `${tbl} 子行保持原样`);
    }
    db.close();
  });

  // A22-S1-05：SHOW TABLES 同时枚举基表与视图。
  await t('A22-S1-05 SHOW TABLES 包含视图', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE base(id INT)');
    await run(db, 'CREATE VIEW vv AS SELECT id FROM base');
    const r = await run(db, 'SHOW TABLES');
    const names = rowsOf(r).map(x => x[0]);
    assert.ok(names.includes('base'));
    assert.ok(names.includes('vv'), '视图 vv 出现在 SHOW TABLES');
    db.close();
  });

  // A22-S1-06：自省 / 建索引路径命中不存在的表时归 1146 ER_NO_SUCH_TABLE。
  await t('A22-S1-06 缺表自省归 1146', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t(a INT)');
    for (const sql of [
      'SHOW COLUMNS FROM nope_tbl',
      'DESCRIBE nope_tbl',
      'SHOW INDEX FROM nope_tbl',
      'SHOW CREATE TABLE nope_tbl',
      'CREATE INDEX ix_nope ON nope_tbl(a)',
    ]) {
      const err = await mustFail(db, sql);
      assert.ok(err, `应抛错: ${sql}`);
      assert.strictEqual(err.code, 1146, `${sql} => 1146, got ${err.code}`);
    }
    db.close();
  });

  // A22-S1-07：CHECK 约束出现在 table_constraints（含命名约束）。
  await t('A22-S1-07 CHECK 约束进入自省目录', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE tc(a INT, ck INT, CONSTRAINT tc_ck CHECK(ck > 0))');
    const tc = await run(db, "SELECT CONSTRAINT_NAME, CONSTRAINT_TYPE FROM information_schema.table_constraints WHERE TABLE_NAME='tc'");
    const ckRow = rowsOf(tc).find(r => r[1] === 'CHECK');
    assert.ok(ckRow, 'table_constraints 含 CHECK 行');
    assert.strictEqual(ckRow[0], 'tc_ck');
    const kcu = await run(db, "SELECT COLUMN_NAME FROM information_schema.key_column_usage WHERE TABLE_NAME='tc'");
    assert.ok(rowsOf(kcu).some(r => r[0] === 'ck'), 'CHECK 引用列列入 key_column_usage');
    db.close();
  });

  // A22-S1-08：引用主键时 UNIQUE_CONSTRAINT_NAME 为 PRIMARY（不再是被引用列名）。
  await t('A22-S1-08 被引用主键约束名回显 PRIMARY', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE p(id INT PRIMARY KEY)');
    await run(db, 'CREATE TABLE c(pid INT, FOREIGN KEY(pid) REFERENCES p(id))');
    const rc = await run(db, "SELECT UNIQUE_CONSTRAINT_NAME FROM information_schema.referential_constraints WHERE TABLE_NAME='c'");
    const row = rowsOf(rc)[0];
    assert.ok(row);
    assert.strictEqual(row[0], 'PRIMARY');
    db.close();
  });

  // A22-S1-09：SHOW INDEX ... LIKE 按索引列名过滤。
  await t('A22-S1-09 SHOW INDEX LIKE 过滤索引列', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t(lk INT, ab INT)');
    await run(db, 'CREATE INDEX ix_lk ON t(lk)');
    await run(db, 'CREATE INDEX ix_ab ON t(ab)');
    const all = await run(db, 'SHOW INDEX FROM t');
    assert.ok(rowsOf(all).length >= 2);
    const like = await run(db, "SHOW INDEX FROM t LIKE 'ab'");
    const cols = rowsOf(like).map(r => r[4]);
    assert.deepStrictEqual(cols, ['ab'], 'LIKE ab 只返回 ab 列索引行');
    db.close();
  });

  // A22-S1-10：同一子列可挂多个外键（分别引用不同父表），全部登记不互相覆盖。
  await t('A22-S1-10 同列多外键全部保留', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE p1(id INT PRIMARY KEY)');
    await run(db, 'CREATE TABLE p2(id INT PRIMARY KEY)');
    await run(db, 'CREATE TABLE c(pid INT, FOREIGN KEY(pid) REFERENCES p1(id), FOREIGN KEY(pid) REFERENCES p2(id))');
    const c = db._tables['c'];
    assert.strictEqual(c._foreignKeys.length, 2);
    const refs = c._foreignKeys.map(f => f.table).sort();
    assert.deepStrictEqual(refs, ['p1', 'p2']);
    // 两条外键都参与引用完整性：引用 p1(1) 不存在应被 1452 拒绝。
    const err = await mustFail(db, 'INSERT INTO c VALUES(1)');
    assert.ok(err);
    assert.strictEqual(err.code, 1452);
    db.close();
  });

  // A22-S1-11：PRIMARY KEY / UNIQUE 引用不存在的列在 DDL 阶段报 1054；ALTER ADD PRIMARY KEY 同口径。
  await t('A22-S1-11 约束引用未知列 DDL 阶段拒绝', async () => {
    const db = freshDb();
    let e1 = await mustFail(db, 'CREATE TABLE nk(a INT, PRIMARY KEY(nope))');
    assert.ok(e1); assert.strictEqual(e1.code, 1054);
    let e2 = await mustFail(db, 'CREATE TABLE nu(a INT, UNIQUE(nope))');
    assert.ok(e2); assert.strictEqual(e2.code, 1054);
    await run(db, 'CREATE TABLE ex(a INT)');
    let e3 = await mustFail(db, 'ALTER TABLE ex ADD PRIMARY KEY(nope)');
    assert.ok(e3); assert.strictEqual(e3.code, 1054);
    db.close();
  });

  // A22-S1-12：SHOW FULL COLUMNS 输出 Collation / Comment / Privileges 列；普通 SHOW COLUMNS 不带。
  await t('A22-S1-12 SHOW FULL COLUMNS 附加元信息列', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t(a INT, b VARCHAR(5))');
    const plain = await run(db, 'SHOW COLUMNS FROM t');
    assert.deepStrictEqual(colOf(plain), ['Field', 'Type', 'Null', 'Key', 'Default', 'Extra']);
    const full = await run(db, 'SHOW FULL COLUMNS FROM t');
    const cols = colOf(full);
    assert.ok(cols.includes('Collation'));
    assert.ok(cols.includes('Comment'));
    assert.ok(cols.includes('Privileges'));
    const bRow = rowsOf(full).find(r => r[0] === 'b');
    assert.ok(bRow);
    assert.strictEqual(bRow[2], 'utf8mb4_general_ci', '字符串列回显排序规则');
    db.close();
  });

  // A22-S1-13：时态列精度回显到 DATETIME_PRECISION（不再恒为 NULL）。
  await t('A22-S1-13 DATETIME_PRECISION 回显 fsp', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE dt(t timestamp(3), d datetime(6))');
    const r = await run(db, "SELECT COLUMN_NAME, DATETIME_PRECISION FROM information_schema.columns WHERE TABLE_NAME='dt'");
    const map = Object.fromEntries(rowsOf(r).map(x => [x[0], x[1]]));
    assert.strictEqual(map.t, 3);
    assert.strictEqual(map.d, 6);
    db.close();
  });

  // A22-S1-14：CREATE INDEX IF NOT EXISTS 已存在同名索引时静默跳过，不被解析器拒为 1064。
  await t('A22-S1-14 CREATE INDEX IF NOT EXISTS 守卫口径', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE t(a INT)');
    const first = await run(db, 'CREATE INDEX IF NOT EXISTS ix ON t(a)');
    assert.strictEqual(first.ok, true);
    const second = await run(db, 'CREATE INDEX IF NOT EXISTS ix ON t(a)');
    assert.strictEqual(second.ok, true);
    assert.strictEqual(second.skipped, true);
    db.close();
  });

  // A22-S1-15：ADD COLUMN ... AFTER <不存在的列> 报 1054，位置子句不被静默忽略。
  await t('A22-S1-15 AFTER 锚点列不存在报 1054', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE al(a INT, b INT)');
    const err = await mustFail(db, 'ALTER TABLE al ADD COLUMN c INT AFTER zzznope');
    assert.ok(err);
    assert.strictEqual(err.code, 1054);
    const ok = await run(db, 'ALTER TABLE al ADD COLUMN c INT AFTER b');
    assert.strictEqual(ok.ok, true);
    const cols = rowsOf(await run(db, 'SHOW COLUMNS FROM al')).map(x => x[0]);
    assert.deepStrictEqual(cols, ['a', 'b', 'c']);
    db.close();
  });

  // A22-S1-16：无主键表 DROP PRIMARY KEY 报 1091，不得静默成功。
  await t('A22-S1-16 无主键 DROP PRIMARY KEY 报 1091', async () => {
    const db = freshDb();
    await run(db, 'CREATE TABLE nopk(a INT)');
    const err = await mustFail(db, 'ALTER TABLE nopk DROP PRIMARY KEY');
    assert.ok(err);
    assert.strictEqual(err.code, 1091);
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
