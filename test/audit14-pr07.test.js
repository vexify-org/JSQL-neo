/* ---- audit14 pr07：JSON 路径 3143 / 未知表 1146 / status 退出码 / serve 旗标 / 无表 DML 错误码 ----
 * 五条一修一回归：
 *   F02 JSON_EXTRACT 非法路径 → MySQL 8 3143（不再静默 NULL）
 *   F03 SELECT 不存在的表 → 1146（不再裸 Error）
 *   F05 `jsql server status` 未运行 → 非零退出码（systemctl 风格）
 *   F06 `jsql serve` 未知旗标 → 报错退出 1，不静默起服务
 *   F08 DELETE/UPDATE 不存在的表 → 先抛 1146，不被无-WHERE 守卫掩盖
 */
const assert = require('assert');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const { Database } = require(path.join(ROOT, 'index.js'));
const { executeSQL } = require(path.join(ROOT, 'lib/sql.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + (e && e.message)); }
}

const env = { ...process.env, JSQL_NO_STAR_NAG: '1' };

(async () => {
  const db = new Database(':memory:');
  await executeSQL(db, 'CREATE TABLE t(id INT PRIMARY KEY, j TEXT)');
  await executeSQL(db, "INSERT INTO t VALUES (1, '{\"a\":1}')");

  // ------------------------------------------------------------
  // F02：JSON 路径合法性
  // ------------------------------------------------------------
  await t('JSON_EXTRACT 合法但不存在的键返回 NULL（不误报 3143）', async () => {
    const r = await executeSQL(db, "SELECT JSON_EXTRACT(j, '$.nope') FROM t");
    assert.strictEqual(r.rows[0][0], null);
  });

  await t('JSON_EXTRACT 残缺括号路径 $[bad → 3143 Invalid JSON path', async () => {
    await assert.rejects(
      () => executeSQL(db, "SELECT JSON_EXTRACT(j, '$[bad') FROM t"),
      (e) => e.code === 3143 && /Invalid JSON path expression/.test(e.message)
    );
  });

  await t('JSON_EXTRACT 尾部空段 $.a. → 3143 Invalid JSON path', async () => {
    await assert.rejects(
      () => executeSQL(db, "SELECT JSON_EXTRACT(j, '$.a.') FROM t"),
      (e) => e.code === 3143
    );
  });

  await t('JSON_EXTRACT 合法嵌套路径 $.a 取值正确', async () => {
    const r = await executeSQL(db, "SELECT JSON_EXTRACT(j, '$.a') FROM t");
    assert.strictEqual(r.rows[0][0], 1);
  });

  // ------------------------------------------------------------
  // F03：SELECT 不存在的表归 1146
  // ------------------------------------------------------------
  await t('SELECT 不存在的表 → 1146 Table ... doesn\'t exist', async () => {
    await assert.rejects(
      () => executeSQL(db, 'SELECT * FROM nope'),
      (e) => e.code === 1146 && /Table 'nope' doesn't exist/.test(e.message)
    );
  });

  // ------------------------------------------------------------
  // F08：DELETE/UPDATE 不存在的表先抛 1146，不被无-WHERE 守卫掩盖
  // ------------------------------------------------------------
  await t('DELETE 不存在的表 → 1146，而不是 without WHERE 守卫', async () => {
    await assert.rejects(
      () => executeSQL(db, 'DELETE FROM nope', { safety: false }),
      (e) => e.code === 1146 && !/without WHERE/.test(e.message)
    );
  });

  await t('UPDATE 不存在的表 → 1146，而不是 without WHERE 守卫', async () => {
    await assert.rejects(
      () => executeSQL(db, "UPDATE nope SET k='x'", { safety: false }),
      (e) => e.code === 1146 && !/without WHERE/.test(e.message)
    );
  });

  // ------------------------------------------------------------
  // F05：`jsql server status` 未运行退出码非 0
  // ------------------------------------------------------------
  await t('`jsql server status` 未运行 → 退出码 1', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'jsql'), 'server', 'status'], { env, encoding: 'utf8' });
    assert.strictEqual(r.status, 1);
    assert.ok(/not running/.test(r.stdout), `stdout=${r.stdout}`);
  });

  // ------------------------------------------------------------
  // F06：`jsql serve` 未知旗标报错退出 1；合法旗标不被误拒
  // ------------------------------------------------------------
  await t('`jsql serve --bogus-flag` → 退出码 1，提示 Unknown option', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'jsql'), 'serve', '--port', '3673', '--bogus-flag'], { env, encoding: 'utf8' });
    assert.strictEqual(r.status, 1);
    assert.ok(/Unknown option/.test(r.stderr || r.stdout), `out=${r.stdout}${r.stderr}`);
  });

  await t('`jsql serve --no-auth --mysql-only` 合法旗标通过校验（不抛 Unknown option）', () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'jsql'), 'serve', '--port', '3674', '--no-auth', '--mysql-only'], { env, encoding: 'utf8', timeout: 1500 });
    // 服务会常驻，被 timeout 杀掉；只要不是旗标校验失败即可。
    const out = `${r.stdout}${r.stderr}`;
    assert.ok(!/Unknown option/.test(out), `out=${out}`);
  });

  db.stop();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
})();
