/* ---- audit16 pr01：DDL / 约束缺陷回归（5 条）
 *
 * A-06 (P1) CONSTRAINT uq UNIQUE KEY (y) 唯一约束此前被整段跳过，重复值静默落库
 * A-09 (P2) ALTER TABLE ... ADD INDEX（非唯一）静默不建，随后 DROP INDEX 报错
 * A-08 (P2) 外键 DDL 不校验引用表/列存在，悬空外键建表成功
 * A-10 (P3) ADD COLUMN ... AFTER/FIRST 位置子句被忽略
 * A-11 (P3) CHECK 约束不出现在 SHOW CREATE TABLE 回显
 *
 * 全部走公共 SQL API / :memory: 引擎，不依赖外部驱动或磁盘数据目录。
 */
const assert = require('assert');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { Database } = require(path.join(ROOT, 'index.js'));
const { executeSQL } = require(path.join(ROOT, 'lib', 'sql.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + (e && e.message)); }
}

async function freshDb() {
  const db = new Database(':memory:');
  return { db, exec: (sql) => executeSQL(db, sql, { safety: false }) };
}

(async () => {
  // ------------------------------------------------------------
  // A-06：CONSTRAINT ... UNIQUE KEY 唯一约束注册
  // ------------------------------------------------------------
  await t('A-06 CONSTRAINT uq UNIQUE KEY(y) 重复键被 1062 拒绝，重复行不落库', async () => {
    const { db, exec } = await freshDb();
    try {
      await exec('CREATE TABLE uq(x INT, y TEXT, CONSTRAINT uq_y UNIQUE KEY (y))');
      await exec("INSERT INTO uq(x,y) VALUES (1,'dup')");
      let rejected = null;
      try { await exec("INSERT INTO uq(x,y) VALUES (2,'dup')"); }
      catch (e) { rejected = e; }
      assert(rejected, '重复 y 应当被拒绝');
      assert.strictEqual(rejected.code, 1062, '错误码应为 1062 ER_DUP_ENTRY，实际 ' + rejected.code);
      const rows = (await exec('SELECT * FROM uq')).rows;
      assert.strictEqual(rows.length, 1, '重复行不得落库，实际 ' + JSON.stringify(rows));
    } finally { db.close(); }
  });

  await t('A-06 CONSTRAINT UNIQUE KEY(a,b) 复合唯一组查重生效', async () => {
    const { db, exec } = await freshDb();
    try {
      await exec('CREATE TABLE t(a INT, b INT, CONSTRAINT uq_ab UNIQUE KEY (a, b))');
      await exec('INSERT INTO t(a,b) VALUES (1,1)');
      let rejected = null;
      try { await exec('INSERT INTO t(a,b) VALUES (1,1)'); }
      catch (e) { rejected = e; }
      assert(rejected && rejected.code === 1062, '重复组合键应报 1062，实际 ' + (rejected && rejected.message));
    } finally { db.close(); }
  });

  await t('A-06 回归：表级裸 UNIQUE KEY(b) 唯一约束仍生效', async () => {
    const { db, exec } = await freshDb();
    try {
      await exec('CREATE TABLE t(a INT, b INT, UNIQUE KEY uq_b(b))');
      await exec('INSERT INTO t(a,b) VALUES (1,7)');
      let rejected = null;
      try { await exec('INSERT INTO t(a,b) VALUES (2,7)'); }
      catch (e) { rejected = e; }
      assert(rejected && rejected.code === 1062, '既有裸 UNIQUE 行为不得回退');
    } finally { db.close(); }
  });

  // ------------------------------------------------------------
  // A-09：ALTER TABLE ... ADD INDEX（非唯一）建索引并登记目录
  // ------------------------------------------------------------
  await t('A-09 ALTER ADD INDEX 建出普通二级索引、登记目录并可 DROP', async () => {
    const { db, exec } = await freshDb();
    try {
      await exec('CREATE TABLE t(a INT, b INT)');
      await exec('ALTER TABLE t ADD INDEX ix_b(b)');
      const tbl = db._tables['t'];
      assert(Object.keys(tbl._indexes || {}).includes('b'), 'table._indexes 应包含列 b');
      const reg = db._indexRegistry && db._indexRegistry.get('ix_b');
      assert(reg, '_indexRegistry 应登记 ix_b');
      assert.deepStrictEqual(reg.columns, ['b']);
      assert.strictEqual(reg.unique, false);
      const stats = (await exec("SELECT index_name FROM information_schema.statistics WHERE table_name='t'")).rows;
      // audit17 U3-02：未显式声明的主键（引擎补的隐式 id）不再作为可见 PRIMARY 索引暴露
      assert.deepStrictEqual(stats.map(r => r[0]), ['ix_b'], 'statistics 应只列出用户声明的 ix_b');
      await exec('ALTER TABLE t DROP INDEX ix_b');
      assert(!(db._indexRegistry && db._indexRegistry.has('ix_b')), 'DROP 后目录条目应清除');
      assert(!tbl._indexes['b'], 'DROP 后索引应移除');
    } finally { db.close(); }
  });

  await t('A-09 ALTER ADD UNIQUE INDEX 登记唯一索引并可 DROP', async () => {
    const { db, exec } = await freshDb();
    try {
      await exec('CREATE TABLE t(a INT, b INT)');
      await exec('ALTER TABLE t ADD UNIQUE INDEX ux_b(b)');
      const reg = db._indexRegistry && db._indexRegistry.get('ux_b');
      assert(reg && reg.unique === true, '唯一索引目录条目应标记 unique');
      await exec('ALTER TABLE t DROP INDEX ux_b');
      assert(!db._indexRegistry.has('ux_b'), 'DROP 后唯一索引目录条目应清除');
    } finally { db.close(); }
  });

  // ------------------------------------------------------------
  // A-08：外键 DDL 阶段校验引用表 / 引用列存在
  // ------------------------------------------------------------
  await t('A-08 引用不存在的父表建表即被拒（1215）', async () => {
    const { db, exec } = await freshDb();
    try {
      let rejected = null;
      try { await exec('CREATE TABLE c1(pid INT REFERENCES nope(id))'); }
      catch (e) { rejected = e; }
      assert(rejected, '悬空父表外键建表必须报错');
      assert(rejected.code === 1215 || /does not exist/i.test(rejected.message),
        '应报父表不存在(1215)，实际 ' + rejected.code + ' ' + rejected.message);
      assert(!db._tables['c1'], '失败的表不得落库');
    } finally { db.close(); }
  });

  await t('A-08 引用父表不存在的列建表即被拒（1054）', async () => {
    const { db, exec } = await freshDb();
    try {
      await exec('CREATE TABLE p(id INT PRIMARY KEY, name TEXT)');
      let rejected = null;
      try { await exec('CREATE TABLE c2(pid INT REFERENCES p(nocol))'); }
      catch (e) { rejected = e; }
      assert(rejected, '悬空引用列外键建表必须报错');
      assert(rejected.code === 1054 || /unknown column/i.test(rejected.message),
        '应报引用列不存在(1054)，实际 ' + rejected.code + ' ' + rejected.message);
      assert(!db._tables['c2'], '失败的表不得落库');
    } finally { db.close(); }
  });

  await t('A-08 合法父表外键与自引用外键仍可正常建表', async () => {
    const { db, exec } = await freshDb();
    try {
      await exec('CREATE TABLE p(id INT PRIMARY KEY, name TEXT)');
      await exec('CREATE TABLE ok(pid INT REFERENCES p(id))');
      await exec('CREATE TABLE self(id INT PRIMARY KEY, pid INT REFERENCES self(id))');
      assert(db._tables['ok'] && db._tables['self'], '合法 FK / 自引用 FK 应落库');
    } finally { db.close(); }
  });

  // ------------------------------------------------------------
  // A-10：ADD COLUMN ... AFTER / FIRST 列位置
  // ------------------------------------------------------------
  await t('A-10 ADD COLUMN AFTER a / FIRST 按声明位置落位', async () => {
    const { db, exec } = await freshDb();
    try {
      await exec('CREATE TABLE t(a INT, b INT)');
      await exec('ALTER TABLE t ADD COLUMN c INT AFTER a');
      await exec('ALTER TABLE t ADD COLUMN d INT FIRST');
      const cols = (await exec('SHOW COLUMNS FROM t')).rows.map(r => r[0]);
      // audit17 U3-02：引擎补的隐式 id 不再出现在 SHOW COLUMNS；用户列相对顺序必须为 d, a, c, b
      assert.deepStrictEqual(cols, ['d', 'a', 'c', 'b'], '列顺序实际 ' + JSON.stringify(cols));
    } finally { db.close(); }
  });

  // ------------------------------------------------------------
  // A-11：CHECK 约束出现在 SHOW CREATE TABLE 回显
  // ------------------------------------------------------------
  await t('A-11 SHOW CREATE TABLE 回显列级与命名表级 CHECK', async () => {
    const { db, exec } = await freshDb();
    try {
      await exec('CREATE TABLE ck(a INT, CHECK(a > 0), CONSTRAINT chk_b CHECK(a >= 1))');
      const ddl = (await exec('SHOW CREATE TABLE ck')).rows[0][1];
      assert(/CHECK\s*\(\s*a > 0\s*\)/.test(ddl), '回显缺列级 CHECK(a > 0): ' + ddl);
      assert(/CONSTRAINT `chk_b` CHECK\s*\(\s*a >= 1\s*\)/.test(ddl), '回显缺命名 CHECK: ' + ddl);
    } finally { db.close(); }
  });

  await t('A-11 CHECK 运行时仍拦截违例写入（3819）', async () => {
    const { db, exec } = await freshDb();
    try {
      await exec('CREATE TABLE ck(a INT, CHECK(a > 0), CONSTRAINT chk_b CHECK(a >= 1))');
      let rejected = null;
      try { await exec('INSERT INTO ck(a) VALUES (-1)'); }
      catch (e) { rejected = e; }
      assert(rejected && rejected.code === 3819, '违例 CHECK 应被 3819 拒绝，实际 ' + (rejected && rejected.message));
    } finally { db.close(); }
  });

  await t('A-11 回显 DDL 重建表后 CHECK 约束仍然生效', async () => {
    const db1 = new Database(':memory:');
    const exec1 = (sql) => executeSQL(db1, sql, { safety: false });
    await exec1('CREATE TABLE ck(a INT, CHECK(a > 0), CONSTRAINT chk_b CHECK(a >= 1))');
    const ddl = (await exec1('SHOW CREATE TABLE ck')).rows[0][1];
    db1.close();

    const db2 = new Database(':memory:');
    const exec2 = (sql) => executeSQL(db2, sql, { safety: false });
    await exec2(ddl);
    let rejected = null;
    try { await exec2('INSERT INTO ck(a) VALUES (-1)'); }
    catch (e) { rejected = e; }
    db2.close();
    assert(rejected && rejected.code === 3819, '重建表后 CHECK 应继续拦截违例，实际 ' + (rejected && rejected.message));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exit(1);
})().catch(e => { console.error(e); process.exit(1); });
