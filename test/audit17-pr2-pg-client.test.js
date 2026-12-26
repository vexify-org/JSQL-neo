/*
 * audit17 PR2 回归测试 —— PostgreSQL 客户端旅程 5 条缺陷修复。
 *
 * 运行：NODE_PATH=<drivers/node_modules> node test/audit17-pr2-pg-client.test.js
 * 全部经真实 pg 驱动直连本机 createPgServer 起的 PG 线服务；驱动不在 NODE_PATH
 * 时整组跳过（不计失败）。
 *
 * 覆盖：
 *   U4-01 (P2) INSERT/UPDATE/DELETE ... RETURNING 的返回行经 RowDescription +
 *              DataRow 回传（简单查询与扩展参数化协议两条路径）；
 *   U4-03 (P2) SHOW server_version / transaction_isolation / search_path 回结果集，
 *              未识别参数按 PG 规范报 42704（不再兜底 XX000）；
 *   U4-04 (P2) current_database() 返回连接库名、current_schema() 返回 public；
 *   U4-06 (P3) 结构性/语法错误（SELECT WHERE / SELECT FROM x）归 42601，
 *              不再被列引用校验误报成 42703；
 *   U4-07 (P3) ::NUMERIC 未声明标度时保留小数（1.5 不再四舍五入成 2），
 *              DECIMAL(p,s) 既有按标度舍入行为不变。
 */
const path = require('path');
const assert = require('assert');
const { createPgServer } = require(path.join(__dirname, '..', 'lib', 'pg_server.js'));

let pg = null;
let driversAvailable = true;
try {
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

function startServer() {
  return new Promise((resolve) => {
    const srv = createPgServer({ port: 0, host: '127.0.0.1', dataDir: ':memory:', noAuth: true });
    srv.listen(() => resolve(srv));
  });
}

async function withClient(srv, fn) {
  const c = new pg.Client({ host: '127.0.0.1', port: srv.address.port, user: 'u', database: 'app' });
  await c.connect();
  try {
    await fn(c);
  } finally {
    await c.end();
  }
}

(async () => {
  if (!driversAvailable) {
    console.log('skipped: pg 驱动不在 NODE_PATH，整组跳过');
    console.log('0 passed, 0 failed');
    process.exit(0);
  }

  // ---------- U4-01：RETURNING 结果行回传（简单 + 扩展协议） ------------------
  await t('audit17 U4-01 INSERT/UPDATE/DELETE ... RETURNING 回传受影响行', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE rt (id SERIAL PRIMARY KEY, n INT, label TEXT)');

        // 简单查询：INSERT ... RETURNING
        const ins = await c.query("INSERT INTO rt (n, label) VALUES (1, 'a') RETURNING id, n, label");
        assert.strictEqual(ins.rows.length, 1, 'INSERT RETURNING 应回一行');
        assert.strictEqual(Number(ins.rows[0].id), 1);
        assert.strictEqual(Number(ins.rows[0].n), 1);
        assert.strictEqual(ins.rows[0].label, 'a');
        assert.strictEqual(ins.rowCount, 1);

        // 扩展协议（参数化）：INSERT ... RETURNING
        const insP = await c.query('INSERT INTO rt (n, label) VALUES ($1, $2) RETURNING id, n, label', [2, 'b']);
        assert.strictEqual(insP.rows.length, 1, '参数化 INSERT RETURNING 应回一行');
        assert.strictEqual(insP.rows[0].label, 'b');

        // UPDATE ... RETURNING
        const upd = await c.query("UPDATE rt SET label='y' WHERE id=1 RETURNING id, label");
        assert.strictEqual(upd.rows.length, 1);
        assert.strictEqual(upd.rows[0].label, 'y');
        assert.strictEqual(upd.rowCount, 1);

        // DELETE ... RETURNING
        const del = await c.query('DELETE FROM rt WHERE id=2 RETURNING id, label');
        assert.strictEqual(del.rows.length, 1);
        assert.strictEqual(Number(del.rows[0].id), 2);
        assert.strictEqual(del.rowCount, 1);
      });
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- U4-03：SHOW 常见 GUC 结果集；未知参数 42704 -------------------
  await t('audit17 U4-03 SHOW server_version/transaction_isolation/search_path 回结果集，未知参数 42704', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        const ver = await c.query('SHOW server_version');
        assert.strictEqual(ver.rows.length, 1);
        assert.match(String(ver.rows[0].server_version), /^\d+\.\d+/, 'server_version 应为 PG 风格版本号');

        const iso = await c.query('SHOW transaction_isolation');
        assert.strictEqual(iso.rows.length, 1);
        assert.strictEqual(iso.rows[0].transaction_isolation, 'read committed');

        const sp = await c.query('SHOW search_path');
        assert.strictEqual(sp.rows.length, 1);
        assert.strictEqual(sp.rows[0].search_path, 'public');

        let err = null;
        try {
          await c.query('SHOW bogus_guc_xyz');
        } catch (e) {
          err = e;
        }
        assert(err, '未知 GUC 必须报错');
        assert.strictEqual(err.code, '42704');
      });
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- U4-04：current_database() / current_schema() ---------------
  await t('audit17 U4-04 current_database() 返回连接库名，current_schema() 返回 public', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        const db = await c.query('SELECT current_database() AS db');
        assert.strictEqual(db.rows[0].db, 'app');

        const sch = await c.query('SELECT current_schema() AS sch');
        assert.strictEqual(sch.rows[0].sch, 'public');
      });
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- U4-06：语法错误归 42601，真实缺列仍归 42703 --------------------
  await t('audit17 U4-06 SELECT WHERE / SELECT FROM x 归 42601；真实缺列仍 42703', async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        await c.query('CREATE TABLE sx (id INT, name TEXT)');

        const expectCode = async (sql, code) => {
          let err = null;
          try {
            await c.query(sql);
          } catch (e) {
            err = e;
          }
          assert(err, `必须报错: ${sql}`);
          assert.strictEqual(err.code, code, `SQL: ${sql} 期望 ${code}，实际 ${err.code}`);
        };

        await expectCode('SELECT WHERE', '42601');
        await expectCode('SELECT FROM sx', '42601');
        // 对照：真实缺列仍是 undefined_column 42703
        await expectCode('SELECT ghost_col FROM sx', '42703');
      });
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  // ---------- U4-07：NUMERIC 无标度保留小数；DECIMAL(p,s) 舍入不变 ----------
  await t("audit17 U4-07 '1.5'::NUMERIC 保留小数；DECIMAL(10,2) 按标度四舍五入", async () => {
    const srv = await startServer();
    try {
      await withClient(srv, async (c) => {
        const n = await c.query("SELECT '1.5'::NUMERIC AS n");
        assert.strictEqual(String(n.rows[0].n), '1.5');

        const n2 = await c.query("SELECT '123.456'::DECIMAL(10,2) AS n");
        assert.strictEqual(String(n2.rows[0].n), '123.46');
      });
    } finally {
      await new Promise((res) => srv.close(res));
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
