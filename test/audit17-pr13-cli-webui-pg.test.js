/* audit17 PR13 回归测试：CLI / WebUI / PG 协议 5 条 P3 缺陷
   U2-08 jsql update --dry-run 离线也打印将执行的安装命令并退出 0；
   U7-06 优雅停止（WebUI stop / jsql server stop）后数据目录不残留 *.lock；
   U7-07 --mysql-only 端口对 PG / Mongo 首包回可读协议错误，MySQL 客户端正常；
   U7-08 WebUI 配 --auth-token 时页面提供 token 输入与 Authorization 头注入；
   U4-12 CREATE/DROP DATABASE 经 PG 返回 0A000 feature_not_supported（不再 XX000）。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const env = Object.assign({}, process.env, { JSQL_NO_STAR_NAG: '1', JSQL_OFFLINE: '1', JSQL_NO_YAGGS: '1' });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* ignore */ } };
const cliSync = (args, extraEnv = {}) => spawnSync(process.execPath, [BIN, ...args], {
  encoding: 'utf8', env: Object.assign({}, env, extraEnv), timeout: 30000,
});
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function findLocks(dir) {
  const out = [];
  const walk = (d) => {
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      let st; try { st = fs.statSync(p); } catch (_) { continue; }
      if (st.isDirectory()) walk(p);
      else if (f.endsWith('.lock')) out.push(p);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out;
}

(async () => {
  // ---------- U2-08 ----------
  await t('audit17 U2-08 离线 jsql update --dry-run 退出 0 并打印将执行命令', async () => {
    const r = cliSync(['update', '--dry-run'], { JSQL_OFFLINE: '1' });
    const out = r.stdout + r.stderr;
    assert.strictEqual(r.status, 0, '离线 dry-run 应成功退出: ' + out);
    assert.ok(/将执行: .*install -g jsql-neo@latest/.test(out), '应打印安装命令: ' + out);
    assert.ok(/dry-run/.test(out), '应标明 dry-run');
    const j = cliSync(['update', '--check', '--json'], { JSQL_OFFLINE: '1' });
    let parsed; try { parsed = JSON.parse(j.stdout); } catch (_) { parsed = null; }
    assert.ok(parsed && parsed.command && /install -g jsql-neo@latest/.test(parsed.command), 'check --json 离线结果应带 command 模板');
  });

  // ---------- U7-06 WebUI stop ----------
  await t('audit17 U7-06 WebUI 优雅 stop 等待 db.stop 并清除 .lock', async () => {
    const { WebUI } = require('../lib/web_ui');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-pr13-ui-'));
    fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
    const ui = new WebUI({ port: 0, host: '127.0.0.1', dataDir: dir });
    const port = await ui.start();
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/query`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ db: 'app', sql: 'CREATE TABLE t(id INT PRIMARY KEY, name TEXT)' }),
      });
      assert.strictEqual(r.status, 200);
      assert.ok(findLocks(dir).length > 0, '查询后应短暂存在 app.lock');
      await ui.stop();
      assert.deepStrictEqual(findLocks(dir), [], 'ui.stop() 返回后不应残留 .lock');
    } finally { try { await ui.stop(); } catch (_) {} rmdir(dir); }
  });

  // ---------- U7-06 jsql server stop ----------
  await t('audit17 U7-06 jsql server start/stop 后数据目录不残留 .lock', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-pr13-home-'));
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-pr13-data-'));
    const port = await freePort();
    const senv = Object.assign({}, env, { HOME: home, JSQL_OFFLINE: '1' });
    try {
      const st = spawnSync(process.execPath, [BIN, 'server', 'start', '--port', String(port), '--data-dir', data, '--no-auth'], { encoding: 'utf8', env: senv, timeout: 15000 });
      assert.strictEqual(st.status, 0, 'server start 失败: ' + st.stdout + st.stderr);
      let mysql = null;
      try { mysql = require('mysql2/promise'); } catch (_) {}
      if (mysql) {
        const c = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
        await c.query('CREATE DATABASE IF NOT EXISTS app');
        await c.query('USE app');
        await c.query('CREATE TABLE IF NOT EXISTS t(id INT PRIMARY KEY, name TEXT)');
        await c.end();
        // 只有真的连上去建了库，服务端才会为该库建 Database 并产生 .lock；
        // 驱动缺失时没有客户端连接，跳过「运行中应有 .lock」这一条。
        assert.ok(findLocks(data).length > 0, '运行中应有 .lock');
      }
      const sp = spawnSync(process.execPath, [BIN, 'server', 'stop'], { encoding: 'utf8', env: senv, timeout: 15000 });
      assert.strictEqual(sp.status, 0, 'server stop 失败: ' + sp.stdout + sp.stderr);
      assert.deepStrictEqual(findLocks(data), [], 'server stop 后不应残留 .lock');
    } finally {
      spawnSync(process.execPath, [BIN, 'server', 'stop'], { encoding: 'utf8', env: senv, timeout: 10000 });
      rmdir(home); rmdir(data);
    }
  });

  // ---------- U7-07 --mysql-only ----------
  await t('audit17 U7-07 --mysql-only 对 PG/Mongo 回可读协议错误，MySQL 正常连接', async () => {
    let pg, mongodb, mysql;
    try { pg = require('pg'); } catch (_) {}
    try { mongodb = require('mongodb'); } catch (_) {}
    try { mysql = require('mysql2/promise'); } catch (_) {}
    if (!pg || !mongodb || !mysql) { console.log('  (skip: drivers 不在 NODE_PATH)'); return; }
    const port = await freePort();
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-pr13-myonly-'));
    const child = spawn(process.execPath, [BIN, 'serve', '--port', String(port), '--no-auth', '--mysql-only', '--data-dir', data], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', d => { log += d; });
    child.stderr.on('data', d => { log += d; });
    try {
      for (let i = 0; i < 60 && !/MySQL server on/.test(log); i++) await sleep(100);
      assert.ok(/MySQL server on/.test(log), 'mysql-only 服务未启动: ' + log);
      // PG：应收到可读 FATAL 而不是 "Unknown authenticationOk message type"
      let pgErr = null;
      const pc = new pg.Client({ host: '127.0.0.1', port, user: 'root', database: 'postgres', connectionTimeoutMillis: 3000 });
      try { await pc.connect(); } catch (e) { pgErr = e; }
      try { await pc.end(); } catch (_) {}
      assert.ok(pgErr, 'PG 应连接失败');
      assert.ok(/仅提供 MySQL Wire Protocol/.test(pgErr.message), 'PG 错误应可读: ' + pgErr.message);
      assert.ok(!/Unknown authenticationOk/.test(pgErr.message), '不应抛裸协议解析错误: ' + pgErr.message);
      // Mongo：应收到 OP_MSG 错误而不是 OOM/超时
      let mErr = null;
      const mc = new mongodb.MongoClient(`mongodb://127.0.0.1:${port}/`, { serverSelectionTimeoutMS: 3000 });
      try { await mc.connect(); } catch (e) { mErr = e; }
      try { await mc.close(); } catch (_) {}
      assert.ok(mErr, 'Mongo 应连接失败');
      assert.ok(/仅提供 MySQL Wire Protocol/.test(String(mErr.message)), 'Mongo 错误应可读: ' + mErr.message);
      // MySQL：仍需正常可用
      const c = await mysql.createConnection({ host: '127.0.0.1', port, user: 'root' });
      const [rows] = await c.query('SELECT 1 AS x');
      await c.end();
      assert.strictEqual(Number(rows[0].x), 1, 'MySQL 连接应正常');
    } finally {
      child.kill('SIGTERM');
      await Promise.race([new Promise(r => child.once('exit', r)), sleep(3000)]);
      try { child.kill('SIGKILL'); } catch (_) {}
    }
  });

  // ---------- U7-08 WebUI auth-token front-end ----------
  await t('audit17 U7-08 WebUI 页面含 token 输入条并给请求加 Authorization（不泄漏 token）', async () => {
    const { WebUI } = require('../lib/web_ui');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-pr13-auth-'));
    const ui = new WebUI({ port: 0, host: '127.0.0.1', dataDir: dir, authToken: 'secret123' });
    const port = await ui.start();
    try {
      // A22-S15-02：匿名 GET / 已回 401；校验控制台页面标记需带令牌取包。
      const page = await (await fetch(`http://127.0.0.1:${port}/`, { headers: { Authorization: 'Bearer secret123' } })).text();
      assert.ok(/id="authbar"/.test(page) && /id="token"/.test(page), '页面应有 token 输入条');
      assert.ok(/localStorage\.getItem\('jsql_auth_token'\)/.test(page), '页面应从 localStorage 读取令牌');
      assert.ok(/Authorization['"]\s*\]\s*=\s*'Bearer '\s*\+\s*authToken/.test(page), 'q() 应注入 Bearer 头');
      assert.ok(!page.includes('secret123'), 'HTML 不得内嵌服务端 token');
      const unauth = await fetch(`http://127.0.0.1:${port}/api/databases`);
      assert.strictEqual(unauth.status, 401, '无 token API 仍应 401');
    } finally { await ui.stop(); rmdir(dir); }
  });

  // ---------- U4-12 PG CREATE/DROP DATABASE 0A000 ----------
  await t('audit17 U4-12 PG CREATE/DROP DATABASE 回 0A000 feature_not_supported', async () => {
    let pg;
    try { pg = require('pg'); } catch (_) { console.log('  (skip: pg 驱动不在 NODE_PATH)'); return; }
    const port = await freePort();
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-pr13-pg-'));
    const child = spawn(process.execPath, [BIN, 'serve', '--port', String(port), '--no-auth', '--data-dir', data], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    child.stdout.on('data', d => { log += d; });
    child.stderr.on('data', d => { log += d; });
    try {
      for (let i = 0; i < 60 && !/multi-protocol server on/.test(log); i++) await sleep(100);
      assert.ok(/multi-protocol server on/.test(log), '多协议服务未启动: ' + log);
      const c = new pg.Client({ host: '127.0.0.1', port, user: 'root', database: 'postgres' });
      await c.connect();
      try {
        await c.query('CREATE DATABASE demo2');
        assert.fail('CREATE DATABASE 应报错');
      } catch (e) {
        assert.strictEqual(e.code, '0A000', 'SQLSTATE 应为 0A000: ' + e.code + ' ' + e.message);
        assert.ok(/CREATE DATABASE is not supported/.test(e.message), 'message 应清晰: ' + e.message);
      }
      try {
        await c.query('DROP DATABASE demo2');
        assert.fail('DROP DATABASE 应报错');
      } catch (e) {
        assert.strictEqual(e.code, '0A000', 'SQLSTATE 应为 0A000: ' + e.code);
      }
      await c.end();
    } finally {
      child.kill('SIGTERM');
      await Promise.race([new Promise(r => child.once('exit', r)), sleep(3000)]);
      try { child.kill('SIGKILL'); } catch (_) {}
      rmdir(data);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
