/* audit12 pr01 回归测试：audit12 C/02、C/04、D/04、D/06、D/08
 * 经公共 API / 真实 socket / 驱动断言外部可观测行为：
 *   C/02 MySQL 线协议 OK 包 lenenc：>2^32 主键不再 RangeError(1105)，>2^53 insertId 精度不丢；
 *   C/04 外键违反现行码 1452（子行引用缺父键）/ 1451（删除被引用父行），不再用 1216/1217；
 *   D/04 EOF 处语法错误消息渲染 end of statement，不再出现字面 'null'；
 *   D/06 PG 列值数不匹配归 42601，不再落 XX000；
 *   D/08 MySQL OK 包携带 mysql_info，驱动 changedRows 区分改值/未变行。
 * 驱动不在 NODE_PATH 时线协议整组 skip（不计失败）；直连 Database 用例始终执行。
 */
const assert = require('assert');
const { Database, executeSQL, createMultiServer } = require('../index.js');

let mysql = null;
let pg = null;
let driversAvailable = true;
try {
  mysql = require('mysql2/promise');
  pg = require('pg');
} catch (e) {
  driversAvailable = false;
}

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`not ok - ${name}\n  ${(e && e.message) || e}`);
  }
}

async function exec(db, sql) {
  try { return await executeSQL(db, sql, [], { safety: false }); }
  catch (e) { return { __error: e }; }
}
const isErr = (r) => r && r.__error;

(async () => {
  // ---------- C/04：外键违反回现行码 1452 / 1451（直连引擎，不依赖驱动） ----------
  await t('audit12 C/04 引用缺父键报 1452，删除被引用父行报 1451', async () => {
    const db = new Database(':memory:');
    await exec(db, 'CREATE TABLE cat (id INT PRIMARY KEY, name VARCHAR(20))');
    await exec(db, 'CREATE TABLE prod (id INT PRIMARY KEY, cat_id INT, name VARCHAR(20), ' +
      'CONSTRAINT fk_cat FOREIGN KEY (cat_id) REFERENCES cat(id) ON DELETE RESTRICT)');
    await exec(db, 'INSERT INTO cat VALUES (1, \'book\')');
    await exec(db, 'INSERT INTO prod VALUES (10, 1, \'novel\')');

    const u = await exec(db, 'UPDATE prod SET cat_id = 999 WHERE id = 10');
    assert(isErr(u), '引用不存在父键必须报错');
    assert.strictEqual(u.__error.code, 1452, 'ER_NO_REFERENCED_ROW_2 = 1452');

    const d = await exec(db, 'DELETE FROM cat WHERE id = 1');
    assert(isErr(d), '删除被引用父行必须报错');
    assert.strictEqual(d.__error.code, 1451, 'ER_ROW_IS_REFERENCED_2 = 1451');
    await db.close();
  });

  if (!driversAvailable) {
    console.log('skipped: mysql2 / pg 驱动不在 NODE_PATH，线协议用例整组跳过');
    console.log(`${passed} passed, ${failed} failed`);
    process.exitCode = failed ? 1 : 0;
    return;
  }

  const srv = createMultiServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
  await new Promise((r) => srv.listen(r));
  const port = srv.address.port;
  const base = { host: '127.0.0.1', port, user: 'root', password: '' };

  try {
    // ---------- C/02：>2^32 / >2^53 BIGINT 主键插入成功，insertId 精确回传 ----------
    await t('audit12 C/02 超 32/53 位 BIGINT 主键插入不抛 1105，insertId 保精度', async () => {
      const conn = await mysql.createConnection({ ...base, bigNumberStrings: true });
      try {
        await conn.query('DROP TABLE IF EXISTS big');
        await conn.query('CREATE TABLE big (id BIGINT PRIMARY KEY, note VARCHAR(20))');
        for (const v of ['4294967295', '4294967296', '9007199254740993']) {
          let res = null, err = null;
          try { [res] = await conn.query('INSERT INTO big VALUES (?, ?)', [v, 'n' + v]); }
          catch (e) { err = e; }
          assert(!err, `插入 ${v} 不应报错: ${err && err.sqlMessage}`);
          assert.strictEqual(String(res.insertId), v, `insertId 必须精确回传 ${v}`);
        }
      } finally {
        await conn.end();
      }
    });

    // ---------- D/08：OK 包 info 段驱动出 changedRows（改值 1 / 未变 0 / 插入 0） ----------
    await t('audit12 D/08 ODKU 改值行 changedRows=1，未变行与插入行 changedRows=0', async () => {
      const conn = await mysql.createConnection(base);
      try {
        await conn.query('CREATE TABLE oc (id INT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(20), v INT)');
        let [r] = await conn.query("INSERT INTO oc (name, v) VALUES ('a', 1)");
        assert.strictEqual(r.affectedRows, 1);
        assert.strictEqual(r.changedRows, 0);
        assert(/Changed: 0/.test(r.info), `info 应含 Changed: 0，实际 ${r.info}`);

        [r] = await conn.query("INSERT INTO oc (id, name, v) VALUES (1, 'a', 100) ON DUPLICATE KEY UPDATE v = VALUES(v)");
        assert.strictEqual(r.affectedRows, 2);
        assert.strictEqual(r.changedRows, 1, '值实际变更的行 changedRows 必须为 1');
        assert(/Changed: 1/.test(r.info), `info 应含 Changed: 1，实际 ${r.info}`);

        [r] = await conn.query("INSERT INTO oc (id, name, v) VALUES (1, 'a', 100) ON DUPLICATE KEY UPDATE v = VALUES(v)");
        assert.strictEqual(r.affectedRows, 0);
        assert.strictEqual(r.changedRows, 0, '值未变的行 changedRows 必须为 0');
        assert(/Changed: 0/.test(r.info), `info 应含 Changed: 0，实际 ${r.info}`);
      } finally {
        await conn.end();
      }
    });

    // ---------- D/04：EOF 缺括号消息用 end of statement，不再渲染 'null' ----------
    await t('audit12 D/04 EOF 处缺括号消息为 end of statement，不出现字面 null（MY/PG）', async () => {
      const conn = await mysql.createConnection(base);
      try {
        await conn.query('CREATE TABLE e (id INT PRIMARY KEY, name VARCHAR(20))');
        let myErr = null;
        try { await conn.query('SELECT * FROM e WHERE (id = 1'); }
        catch (e) { myErr = e; }
        assert(myErr, '缺括号语句必须报错');
        assert.strictEqual(myErr.errno, 1064);
        assert(!/\'null\'/.test(myErr.message), `消息不应渲染字面 'null': ${myErr.message}`);
        assert(/end of statement/.test(myErr.message), `消息应回贴 end of statement: ${myErr.message}`);
      } finally {
        await conn.end();
      }

      const pgPool = new pg.Pool({ host: '127.0.0.1', port, user: 'root', max: 1 });
      try {
        let pgErr = null;
        try { await pgPool.query('SELECT * FROM e WHERE (id = 1'); }
        catch (e) { pgErr = e; }
        assert(pgErr, 'PG 缺括号语句必须报错');
        assert.strictEqual(pgErr.code, '42601');
        assert(!/\'null\'/.test(pgErr.message), `PG 消息不应渲染字面 'null': ${pgErr.message}`);
        assert(/end of statement/.test(pgErr.message), `PG 消息应回贴 end of statement: ${pgErr.message}`);
      } finally {
        await pgPool.end();
      }
    });

    // ---------- D/06：PG 列值数不匹配归 42601；MySQL 侧仍 1136/21S01 ----------
    await t('audit12 D/06 PG 列值数不匹配归 42601，不再落 XX000', async () => {
      const conn = await mysql.createConnection(base);
      try {
        await conn.query('CREATE TABLE vc (a INT, b INT, c INT)');
        let myErr = null;
        try { await conn.query('INSERT INTO vc (a, b) VALUES (1)'); }
        catch (e) { myErr = e; }
        assert(myErr, 'MySQL 列值数不匹配必须报错');
        assert.strictEqual(myErr.errno, 1136);
        assert.strictEqual(myErr.sqlState, '21S01');
      } finally {
        await conn.end();
      }

      const pgPool = new pg.Pool({ host: '127.0.0.1', port, user: 'root', max: 1 });
      try {
        let pgErr = null;
        try { await pgPool.query('INSERT INTO vc (a, b) VALUES (1)'); }
        catch (e) { pgErr = e; }
        assert(pgErr, 'PG 列值数不匹配必须报错');
        assert.strictEqual(pgErr.code, '42601', `PG SQLSTATE 应为 42601，实际 ${pgErr.code}`);
        assert.notStrictEqual(pgErr.code, 'XX000');
      } finally {
        await pgPool.end();
      }
    });
  } finally {
    await new Promise((r) => srv.close(r));
  }

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
