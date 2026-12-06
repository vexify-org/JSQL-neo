/*
 * audit11 PR06 regression: A/06–A/09（跨库路由 / DCL 口径 / 事务特性子句 / 只读账号）。
 *   node test/audit11-pr06.test.js
 *
 * 覆盖：
 *   A/06 PG 解析并路由 `db.table` 跨库限定名，先过库级 ACL，无权回 42501/1044 而非 42P01。
 *   A/07 CREATE USER / GRANT / REVOKE / SET PASSWORD 统一回 0A000 未支持错误。
 *   A/08 SET TRANSACTION ISOLATION LEVEL / BEGIN ISOLATION LEVEL / READ ONLY 被接受并记录；
 *        不支持的隔离级别给明确 unsupported，而非 42601 语法错。
 *   A/09 只读账号（readOnly / role=readonly）在授权库内被拒绝写语句，授权读仍可用。
 */
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { createPgServer, PgConnection } = require(path.join(ROOT, 'lib', 'pg_server.js'));
const { createMysqlServer } = require(path.join(ROOT, 'lib', 'mysql_server.js'));
const { parseSQL, assertDclUnsupported, executeSQL } = require(path.join(ROOT, 'lib', 'sql.js'));

let passed = 0, failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('[OK]', name); }
  else { failed++; console.log('[FAIL]', name, extra !== undefined ? '→ ' + JSON.stringify(extra) : ''); }
}

(async () => {
  // ---- audit11 A/06：PG 跨库限定名路由 + ACL -------------------------------
  {
    const pg = createPgServer({
      port: 0, dataDir: ':memory:',
      auth: {
        admin: { password: 'secret', databases: ['shop', 'hr'] },
        bob: { password: 'bob123', databases: ['shop'] },
      },
    });
    const mkConn = (user, db) => {
      const c = Object.create(PgConnection.prototype);
      c.server = pg; c.user = user; c.database = db;
      return c;
    };
    const engShop = await pg._getEngine('shop');
    const engHr = await pg._getEngine('hr');
    await executeSQL(engShop, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT)');
    await executeSQL(engShop, "INSERT INTO t VALUES (1, 'shop-row')");
    await executeSQL(engHr, 'CREATE TABLE emp(id INT PRIMARY KEY, v TEXT)');
    await executeSQL(engHr, "INSERT INTO emp VALUES (1, 'hr-row')");

    // 受限用户引用未授权库 → 必须被 ACL 拒绝（42501，MySQL 口径 1044），不是 42P01 表不存在
    let denied = null;
    try { await mkConn('bob', 'shop')._routeEngine('SELECT id, v FROM hr.emp'); }
    catch (e) { denied = e; }
    ok('A/06 PG 受限用户跨库限定名被拒（42501/1044）',
      denied && denied.sqlState === '42501' && /Access denied/.test(denied.message), denied);

    // 授权用户跨库引用 → 路由到 hr 引擎并剥掉库前缀
    const routed = await mkConn('admin', 'shop')._routeEngine('SELECT id, v FROM hr.emp');
    ok('A/06 PG 授权用户跨库路由到对应库引擎并剥前缀',
      routed.engine === engHr && /\bemp\b/.test(routed.sql) && !routed.sql.includes('hr.'), routed.sql);

    // 本库表仍走当前库引擎
    const own = await mkConn('bob', 'shop')._routeEngine('SELECT id, v FROM t');
    ok('A/06 PG 本库表仍路由到当前库引擎', own.engine === engShop);
  }

  // ---- audit11 A/07：DCL 统一 unsupported 错误 -----------------------------
  {
    const dcl = [
      'GRANT ALL ON shop.* TO ro',
      'REVOKE ALL ON shop.* FROM ro',
      "CREATE USER 'rox'@'%' IDENTIFIED BY 'pw123'",
      "SET PASSWORD FOR 'rox'@'%' = 'x'",
    ];
    for (const sql of dcl) {
      let err = null;
      try { assertDclUnsupported(sql); } catch (e) { err = e; }
      ok(`A/07 DCL 统一 0A000 未支持：${sql.slice(0, 24)}`,
        err && err.sqlState === '0A000' && /auth/.test(err.message) && /mapping/.test(err.message), err && err.message);
    }
    // 解析层同样拦截 GRANT / REVOKE / CREATE USER，不再落「Expected SQL statement」桶
    for (const sql of ['GRANT ALL ON shop.* TO ro', 'REVOKE ALL ON shop.* FROM ro']) {
      let err = null;
      try { parseSQL(sql); } catch (e) { err = e; }
      ok(`A/07 解析层拦截 ${sql}`, err && err.sqlState === '0A000', err && err.message);
    }
    // 普通 DML/DQL 不受影响
    ok('A/07 普通 SELECT 仍可正常解析', parseSQL('SELECT id FROM t').type === 'select');
  }

  // ---- audit11 A/08：事务特性子句接受与记录 -------------------------------
  {
    ok('A/08 BEGIN ISOLATION LEVEL 子句被接受',
      parseSQL('BEGIN ISOLATION LEVEL REPEATABLE READ').type === 'begin');
    ok('A/08 START TRANSACTION READ ONLY 子句被接受',
      parseSQL('START TRANSACTION READ ONLY').type === 'begin');
    ok('A/08 SET SESSION CHARACTERISTICS 被接受',
      parseSQL('SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL READ COMMITTED').type === 'set');

    const pg = createPgServer({ port: 0, dataDir: ':memory:', noAuth: true });
    const mkConn = () => {
      const c = Object.create(PgConnection.prototype);
      c.server = pg; c.user = 'admin'; c.database = 'shop';
      c._guc = {};
      c._emitResult = () => {};
      return c;
    };
    // 不支持的级别 → 明确 unsupported，而不是 SET 语法错
    let bad = null;
    try { await mkConn()._applyTransactionSet('SERIALIZABLE'); } catch (e) { bad = e; }
    ok('A/08 不支持的隔离级别回明确 unsupported（ER_NOT_SUPPORTED）',
      bad && bad.code === 'ER_NOT_SUPPORTED', bad && bad.message);

    // 支持的级别落到引擎
    await mkConn()._applyTransactionSet('REPEATABLE READ');
    const eng = await pg._getEngine('shop');
    ok('A/08 支持的隔离级别记录到引擎', eng.getIsolationLevel() === 'REPEATABLE_READ');
  }

  // ---- audit11 A/09：只读账号写拦截 ---------------------------------------
  {
    const pg = createPgServer({
      port: 0, dataDir: ':memory:',
      auth: {
        admin: { password: 'secret', databases: ['shop'] },
        ro: { password: 'ro123', databases: ['shop'], readOnly: true },
      },
    });
    ok('A/09 PG 只读账号被识别', pg._isReadOnlyUser('ro') === true);
    ok('A/09 PG 管理员账号非只读', pg._isReadOnlyUser('admin') === false);

    const eng = await pg._getEngine('shop');
    await executeSQL(eng, 'CREATE TABLE t(id INT PRIMARY KEY, v TEXT)');
    await executeSQL(eng, "INSERT INTO t VALUES (1, 'seed')");

    const mkConn = (user) => {
      const c = Object.create(PgConnection.prototype);
      c.server = pg; c.user = user; c.database = 'shop';
      c._guc = {};
      c._emitResult = () => {};
      return c;
    };
    // 只读账号写语句必须被拒
    let writeDenied = null;
    try { await mkConn('ro')._executeSql("INSERT INTO t VALUES (2, 'ro-write')", [], null); }
    catch (e) { writeDenied = e; }
    ok('A/09 PG 只读账号写语句被拒（42501）',
      writeDenied && writeDenied.sqlState === '42501', writeDenied && writeDenied.message);

    // 授权账号读仍可用
    let captured = null;
    const adm = mkConn('admin');
    adm._emitResult = (res) => { captured = res; };
    await adm._executeSql('SELECT id, v FROM t', [], null);
    const rows = captured && captured.rows || [];
    ok('A/09 PG 授权账号读仍可用', Array.isArray(rows) && rows.length === 1, rows);

    // MySQL 侧只读标记识别
    const my = createMysqlServer({
      port: 0, dataDir: ':memory:',
      auth: { admin: { password: 's', databases: ['shop'] }, ro: { password: 'r', databases: ['shop'], readOnly: true } },
    });
    ok('A/09 MySQL 只读账号被识别', my._isReadOnlyUser('ro') === true);
    ok('A/09 MySQL 管理员账号非只读', my._isReadOnlyUser('admin') === false);
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
