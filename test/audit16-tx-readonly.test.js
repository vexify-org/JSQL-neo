/* audit16 PR03 事务 / 只读 / 状态机回归测试：
 *
 * D-01 (P2)：SQL `BEGIN` 开启的事务可经 JS API `db.commit()` / `db.rollback()` 收尾，
 *   反向（API `begin()` 后 SQL COMMIT/ROLLBACK）同样闭环；两条入口共用同一事务对象。
 * D-02 (P2)：READ ONLY 事务内 ALTER / CREATE INDEX / DROP INDEX / TRUNCATE / RENAME /
 *   DROP COLUMN 一律拒绝（1792），COMMIT 后 schema 不变。
 * D-07 (P3)：引擎方法 truncate() / renameTable() 同样挂只读守卫，绕过外层策略不可放行。
 * D-03 (P3)：事务内 CREATE INDEX 回滚后，`_indexRegistry` 不残留陈旧索引名，重开一致。
 * D-08 (P3)：语句失败后事务置可观测失败标记（MySQL 口径：语句级回滚、事务仍可继续），
 *   标记在 COMMIT / ROLLBACK 后清除；不阻塞后续语句。
 *
 * 口径依据：本仓既有契约（audit15-pr07 C-01、probe01-tx 第 8 组）在语句报错后允许后续
 * 语句继续执行并提交，即 MySQL 语句级回滚口径；本批按该口径保留继续能力，仅补可观测标记。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require(path.join('..', 'index.js'));
const { executeSQL } = require(path.join('..', 'lib', 'sql.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };

async function memDb(seed = true) {
  const db = new Database(':memory:');
  await executeSQL(db, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT)');
  if (seed) await executeSQL(db, "INSERT INTO t VALUES (1,'a')");
  return db;
}

const rows = async (db, sql) => (await executeSQL(db, sql)).rows;
const expectRO = async (db, sql, allowWrites) => {
  try {
    await executeSQL(db, sql, {}, allowWrites ? { allowWrites: true } : {});
    return null;
  } catch (e) {
    return e.code || String(e);
  }
};

(async () => {
  // ---------- D-01：SQL BEGIN ↔ JS API 双向闭环 ----------
  await t('D-01 SQL BEGIN 后 API commit() 收尾，行已提交', async () => {
    const db = await memDb();
    await executeSQL(db, 'BEGIN');
    await executeSQL(db, "INSERT INTO t VALUES (2,'x')");
    db.commit();
    assert.strictEqual(db.hasActiveTx(), false);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM t ORDER BY id'), [[1, 'a'], [2, 'x']]);
    db.close();
  });

  await t('D-01 SQL BEGIN 后 API rollback() 收尾，写入撤销', async () => {
    const db = await memDb();
    await executeSQL(db, 'BEGIN');
    await executeSQL(db, "INSERT INTO t VALUES (2,'y')");
    db.rollback();
    assert.strictEqual(db.hasActiveTx(), false);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM t ORDER BY id'), [[1, 'a']]);
    db.close();
  });

  await t('D-01 API begin() 后 SQL COMMIT 收尾', async () => {
    const db = await memDb();
    db.begin();
    await executeSQL(db, "INSERT INTO t VALUES (3,'z')");
    await executeSQL(db, 'COMMIT');
    assert.strictEqual(db.hasActiveTx(), false);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM t ORDER BY id'), [[1, 'a'], [3, 'z']]);
    db.close();
  });

  await t('D-01 API begin() 后 SQL ROLLBACK 收尾', async () => {
    const db = await memDb();
    db.begin();
    await executeSQL(db, "INSERT INTO t VALUES (4,'w')");
    await executeSQL(db, 'ROLLBACK');
    assert.strictEqual(db.hasActiveTx(), false);
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM t ORDER BY id'), [[1, 'a']]);
    db.close();
  });

  await t('D-01 无活动事务时 API commit()/rollback() 抛 1569', async () => {
    const db = await memDb();
    assert.throws(() => db.commit(), (e) => e.code === 1569);
    assert.throws(() => db.rollback(), (e) => e.code === 1569);
    db.close();
  });

  await t('D-01 保存点在统一事务对象下仍随事务回滚（回归）', async () => {
    const db = await memDb();
    await executeSQL(db, 'BEGIN');
    await executeSQL(db, "INSERT INTO t VALUES (2,'b')");
    await executeSQL(db, 'SAVEPOINT sp1');
    await executeSQL(db, "UPDATE t SET v='x' WHERE id=1");
    await executeSQL(db, 'ROLLBACK TO SAVEPOINT sp1');
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM t ORDER BY id'), [[1, 'a'], [2, 'b']]);
    await executeSQL(db, 'COMMIT');
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM t ORDER BY id'), [[1, 'a'], [2, 'b']]);
    db.close();
  });

  // ---------- D-02 / D-07：READ ONLY 守卫 ----------
  await t('D-02 RO 事务拦截 ALTER / CREATE INDEX / DROP INDEX / TRUNCATE / RENAME / DROP COLUMN', async () => {
    const dir = path.join(os.tmpdir(), 'audit16-ro-guard-' + Date.now());
    rmdir(dir);
    const db = new Database(dir);
    await executeSQL(db, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,'a')");
    await executeSQL(db, 'CREATE INDEX ix_v ON t(v)');
    await executeSQL(db, 'START TRANSACTION READ ONLY');
    assert.strictEqual(db._txReadOnly, true);

    const cases = [
      'ALTER TABLE t ADD COLUMN z INT',
      'CREATE INDEX ix_q ON t(v)',
      'DROP INDEX ix_v ON t',
      'TRUNCATE TABLE t',
      'ALTER TABLE t RENAME TO t2',
      'ALTER TABLE t DROP COLUMN v',
    ];
    for (const sql of cases) {
      const code = await expectRO(db, sql, true);
      assert.strictEqual(code, 1792, `应被 RO 守卫拒绝: ${sql} (got ${code})`);
    }
    await executeSQL(db, 'COMMIT');
    // COMMIT 后 schema / 索引不变
    const cols = await rows(db, 'SHOW COLUMNS FROM t');
    assert.deepStrictEqual(cols.map(c => c[0]), ['id', 'v']);
    const idx = await rows(db, 'SHOW INDEX FROM t');
    assert.ok(idx.some(r => r[2] === 'ix_v'), '原有索引应保留');
    db.close();
    rmdir(dir);
  });

  await t('D-07 引擎方法 truncate()/renameTable() 在 RO 事务内抛 1792', async () => {
    const db = await memDb(true);
    await executeSQL(db, 'START TRANSACTION READ ONLY');
    assert.throws(() => db.truncate('t'), (e) => e.code === 1792);
    await assert.rejects(() => db.renameTable('t', 't2'), (e) => e.code === 1792);
    await executeSQL(db, 'ROLLBACK');
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM t ORDER BY id'), [[1, 'a']]);
    db.close();
  });

  await t('D-02 正向：RO 事务内 SELECT 仍可用；可写事务内 DDL 生效（回归）', async () => {
    const db = await memDb(true);
    await executeSQL(db, 'START TRANSACTION READ ONLY');
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM t ORDER BY id'), [[1, 'a']]);
    await executeSQL(db, 'ROLLBACK');
    await executeSQL(db, 'BEGIN');
    await executeSQL(db, 'ALTER TABLE t ADD COLUMN z INT');
    await executeSQL(db, 'CREATE INDEX ix_q ON t(v)');
    await executeSQL(db, 'COMMIT');
    const cols = await rows(db, 'SHOW COLUMNS FROM t');
    assert.deepStrictEqual(cols.map(c => c[0]), ['id', 'v', 'z']);
    db.close();
  });

  // ---------- D-03：索引登记表回滚 ----------
  await t('D-03 CREATE INDEX 回滚后 _indexRegistry 无残留，重开一致', async () => {
    const dir = path.join(os.tmpdir(), 'audit16-idx-reg-' + Date.now());
    rmdir(dir);
    let db = new Database(dir);
    await executeSQL(db, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT)');
    await executeSQL(db, "INSERT INTO t VALUES (1,'a')");
    await executeSQL(db, 'BEGIN');
    await executeSQL(db, 'CREATE INDEX ix_v ON t(v)');
    await executeSQL(db, 'ROLLBACK');
    assert.deepStrictEqual([...db._indexRegistry.keys()], []);
    let idx = await rows(db, 'SHOW INDEX FROM t');
    assert.deepStrictEqual(idx.map(r => r[2]).filter(n => n !== 'PRIMARY'), []);
    db.close();

    db = new Database(dir);
    idx = await rows(db, 'SHOW INDEX FROM t');
    assert.deepStrictEqual(idx.map(r => r[2]).filter(n => n !== 'PRIMARY'), []);
    db.close();
    rmdir(dir);
  });

  // ---------- D-08：语句失败状态标记 ----------
  await t('D-08 语句失败后置 failed 标记，事务仍可继续，COMMIT 后清除', async () => {
    const db = await memDb(true);
    await executeSQL(db, 'BEGIN');
    let dupCode = null;
    try { await executeSQL(db, "INSERT INTO t VALUES (1,'dup')"); }
    catch (e) { dupCode = e.code; }
    assert.strictEqual(dupCode, 1062);
    let st = db.getTransactionState();
    assert.strictEqual(st.active, true);
    assert.strictEqual(st.failed, true);
    assert.ok(st.lastError, 'lastError 应保留失败上下文');
    // MySQL 口径：后续语句仍可执行并随事务提交
    await executeSQL(db, "INSERT INTO t VALUES (7,'ok')");
    await executeSQL(db, 'COMMIT');
    assert.deepStrictEqual(await rows(db, 'SELECT * FROM t ORDER BY id'), [[1, 'a'], [7, 'ok']]);
    st = db.getTransactionState();
    assert.strictEqual(st.active, false);
    assert.strictEqual(st.failed, false);
    assert.strictEqual(st.lastError, null);
    db.close();
  });

  await t('D-08 ROLLBACK 同样清除失败标记；新事务失败位复位', async () => {
    const db = await memDb(true);
    await executeSQL(db, 'BEGIN');
    try { await executeSQL(db, "INSERT INTO t VALUES (1,'dup')"); } catch (e) { /* 1062 */ }
    assert.strictEqual(db.getTransactionState().failed, true);
    await executeSQL(db, 'ROLLBACK');
    assert.strictEqual(db.getTransactionState().failed, false);
    await executeSQL(db, 'BEGIN');
    assert.strictEqual(db.getTransactionState().failed, false);
    await executeSQL(db, 'ROLLBACK');
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
