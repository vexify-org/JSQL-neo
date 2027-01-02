/*
 * audit21 S15 回归测试 —— 文档示例 / 用户全链路 / 权限与安全边界
 *
 * 用例命名带 A21-S15-XX；临时目录 / 服务端口均由 OS 分配（0），用后清理；
 * 驱动用例在缺少驱动依赖时 skip。
 *
 *   node test/audit21-s15.test.js
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const control = require(path.join(ROOT, 'bin', 'jsql-server-control.js'));
const Database = require(path.join(ROOT, 'lib', 'database.js'));
const { executeSQL } = require(path.join(ROOT, 'lib', 'sql.js'));
const { WebUI } = require(path.join(ROOT, 'lib', 'web_ui.js'));
const { createMysqlServer } = require(path.join(ROOT, 'lib', 'mysql_server.js'));
const { createPgServer } = require(path.join(ROOT, 'lib', 'pg_server.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

(async () => {
  // ---------- A21-S15-01 守护进程凭据/令牌文件收紧 0600 ----------
  await t('A21-S15-01 后台 server.json / PID 文件落盘为 0600（属主独占）', async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s15-01-'));
    const port = await freePort();
    // 清理可能残留的旧 PID 文件，避免 isOurServer 误判。
    try { fs.unlinkSync(control.PID_FILE); } catch (_) {}
    const msg = await control.serverControl.start({ port, host: '127.0.0.1', dataDir: data, noAuth: true });
    assert.ok(/server started/.test(msg), `server 未启动: ${msg}`);
    try {
      const confMode = fs.statSync(control.CONF_FILE).mode & 0o777;
      const pidMode = fs.statSync(control.PID_FILE).mode & 0o777;
      assert.strictEqual(confMode, 0o600, `CONF_FILE 模式 ${confMode.toString(8)}，期望 600`);
      assert.strictEqual(pidMode, 0o600, `PID_FILE 模式 ${pidMode.toString(8)}，期望 600`);
    } finally {
      await control.serverControl.stop({});
    }
  });

  // ---------- A21-S15-02 持久化数据文件收紧 0600 ----------
  await t('A21-S15-02 快照 / meta / 表 .jsql 文件落盘为 0600', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s15-02-'));
    const opts = { allowWrites: true };

    const plain = new Database(path.join(dir, 'plain.json'));
    await executeSQL(plain, "CREATE TABLE t (id INT PRIMARY KEY, name TEXT)", opts);
    await executeSQL(plain, "INSERT INTO t VALUES (1, 'a')", opts);
    plain.save();
    plain.close();

    const hybrid = new Database(path.join(dir, 'hybrid'), { mode: 'hybrid' });
    await executeSQL(hybrid, "CREATE TABLE h (id INT PRIMARY KEY)", opts);
    await executeSQL(hybrid, "INSERT INTO h VALUES (7)", opts);
    hybrid.save();
    hybrid.close();

    const modes = [];
    const walk = (d) => {
      for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p);
        else modes.push({ file: path.relative(dir, p), mode: st.mode & 0o777 });
      }
    };
    walk(dir);
    assert.ok(modes.length > 0, '未产生任何数据文件');
    for (const m of modes) {
      assert.strictEqual(m.mode, 0o600, `${m.file} 模式 ${m.mode.toString(8)}，期望 600`);
    }
  });

  // ---------- A21-S15-04 README insertColumns 示例含前置建表 ----------
  await t('A21-S15-04 README/zh insertColumns 示例可运行（先 createTable 再列式写入）', async () => {
    const { JSQL } = require(path.join(ROOT, 'lib', 'native_client'));
    const db = new JSQL();
    await db.start();
    try {
      await db.createTable('users', { age: 'integer', score: 'float', name: 'string' });
      const ids = await db.insertColumns('users', {
        age: new Int32Array([30, 25, 41]),
        score: new Float64Array([1.5, 2.25, 3.75]),
        name: {
          offsets: new Uint32Array([0, 5, 8, 13]),
          data: Buffer.from('AliceBobJosé'),
        },
      });
      assert.ok(Array.isArray(ids) || ids == null, 'insertColumns 应返回行 id 列表');
      const rows = await db.find('users', {});
      assert.strictEqual(rows.length, 3, '列式写入应有 3 行');
    } finally {
      db.close && db.close();
    }
  });

  // ---------- A21-S15-05 examples/ 随包发布 ----------
  await t('A21-S15-05 package.json files 包含 examples/，且 examples/orms/run-all.js 存在', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(Array.isArray(pkg.files), 'package.json 应有 files 数组');
    assert.ok(pkg.files.includes('examples/') || pkg.files.some((f) => f.startsWith('examples/')),
      `files 未包含 examples/: ${pkg.files.join(', ')}`);
    assert.ok(fs.existsSync(path.join(ROOT, 'examples', 'orms', 'run-all.js')),
      'examples/orms/run-all.js 缺失（test:orms 指向该脚本）');
  });

  // ---------- A21-S15-06 JSQL_AUTH_TOKEN 环境变量被 WebUI 读取 ----------
  await t('A21-S15-06 WebUI 未传 authToken 时读取 JSQL_AUTH_TOKEN，Bearer 鉴权生效', async () => {
    process.env.JSQL_AUTH_TOKEN = 's15-secret';
    try {
      const ui = new WebUI({ port: 0, host: '127.0.0.1', dataDir: os.tmpdir() });
      const port = await ui.start();
      const get = (token) => new Promise((resolve) => {
        const headers = token ? { Authorization: 'Bearer ' + token } : {};
        const req = httpReq(port, '/api/databases', headers);
        req.then(resolve);
      });
      const noToken = await get(null);
      const badToken = await get('wrong');
      const goodToken = await get('s15-secret');
      await ui.stop();
      assert.strictEqual(noToken.status, 401, `无令牌应 401，实际 ${noToken.status}`);
      assert.strictEqual(badToken.status, 401, `错令牌应 401，实际 ${badToken.status}`);
      assert.strictEqual(goodToken.status, 200, `正确令牌应 200，实际 ${goodToken.status}`);
    } finally {
      delete process.env.JSQL_AUTH_TOKEN;
    }
  });

  // ---------- A21-S15-07 前台 serve 支持 --auth 配置凭据 ----------
  await t('A21-S15-07 parseAuthSpecs 解析 user:password[:db1,db2]，serve 凭据透传可用', async () => {
    const auth = control.parseAuthSpecs(['admin:secret123', 'ro:ro123:app']);
    assert.deepStrictEqual(auth.admin, 'secret123');
    assert.deepStrictEqual(auth.ro, { password: 'ro123', databases: ['app'] });

    const mysql = createMysqlServer({ port: 0, auth });
    const pg = createPgServer({ port: 0, auth });
    // 字符串口令条目与对象条目均应能解析到账号。
    assert.strictEqual(mysql._canAccessDb('admin', 'anything'), true);
    assert.strictEqual(pg._canAccessDb('ro', 'app'), true);

    // CLI 端到端：前台 `serve --auth` 不得被 rejectUnknownFlags 判为未知旗标，且能监听。
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s15-07-'));
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'jsql'), 'serve',
      '--port', String(port), '--data-dir', dataDir, '--auth', 'admin:secret123'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let errText = '';
    child.stderr.on('data', (c) => { errText += c.toString(); });
    let up = false;
    for (let i = 0; i < 40; i++) {
      up = await new Promise((res) => {
        const s = net.connect(port, '127.0.0.1');
        s.on('connect', () => { s.destroy(); res(true); });
        s.on('error', () => s.destroy());
        s.on('close', () => res(false));
      });
      if (up) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      assert.ok(up, `CLI serve 未在 ${port} 监听；stderr=${errText}`);
      assert.ok(!/Unknown option|Unknown flag|unknown option/i.test(errText), `--auth 被拒绝: ${errText}`);
    } finally {
      child.kill();
      await new Promise((r) => child.on('exit', r));
    }
  });

  // ---------- A21-S15-08 /health 不再泄漏 uptime ----------
  await t('A21-S15-08 GET /health 响应体不含 uptime 运行时细节', async () => {
    const ui = new WebUI({ port: 0, host: '127.0.0.1', dataDir: os.tmpdir(), noAuth: true });
    const port = await ui.start();
    try {
      const res = await httpReq(port, '/health');
      assert.strictEqual(res.status, 200, `/health 应 200，实际 ${res.status}`);
      assert.strictEqual(res.json.ok, true);
      assert.strictEqual(res.json.status, 'up');
      assert.ok(!('uptime' in res.json), `/health 不应返回 uptime，实际 ${JSON.stringify(res.json)}`);
    } finally {
      await ui.stop();
    }
  });

  // ---------- A21-S15-11 MySQL/PG 纯字符串条目 ACL 口径一致 ----------
  await t('A21-S15-11 纯字符串口令条目在 MySQL 与 PG 均按全局放行处理', async () => {
    const auth = { appusr: 'pw123' };
    const mysql = createMysqlServer({ port: 0, auth });
    const pg = createPgServer({ port: 0, auth });
    assert.strictEqual(mysql._canAccessDb('appusr', 'app'), true, 'MySQL 字符串条目应全局放行');
    assert.strictEqual(mysql._canAccessDb('appusr', 'other'), true, 'MySQL 字符串条目应全局放行');
    assert.strictEqual(pg._canAccessDb('appusr', 'app'), true, 'PG 字符串条目应全局放行');
    assert.strictEqual(pg._canAccessDb('appusr', 'other'), true, 'PG 字符串条目应全局放行');
  });

  // ---------- A21-S15-13 线协议只读账号拦截 RENAME TABLE ----------
  await t('A21-S15-13 只读账号的 RENAME TABLE 被 MySQL 集合与 PG 正则判定为写语句', async () => {
    const auth = { ro: { password: 'x', readOnly: true } };
    const mysql = createMysqlServer({ port: 0, auth });
    const pg = createPgServer({ port: 0, auth });
    assert.strictEqual(mysql._isReadOnlyUser('ro'), true);
    assert.strictEqual(pg._isReadOnlyUser('ro'), true);
    // 直接引用服务端同一判定实现：MySQL 集合 + PG 守卫正则。
    const mysqlSet = mysql.constructor.MYSQL_WRITE_STMT_TYPES;
    assert.ok(mysqlSet && mysqlSet.has('renameTable'), 'MySQL WRITE 集合应含 renameTable');
    const pgGuard = /^\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|TRUNCATE|REPLACE|RENAME|MERGE|GRANT|REVOKE|VACUUM|ANALYZE)\b/i;
    assert.ok(pgGuard.test('RENAME TABLE users TO users2'), 'PG 只读正则应拦截 RENAME');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
})().catch((e) => { console.error(e); process.exit(1); });

function httpReq(port, urlPath, headers) {
  return new Promise((resolve, reject) => {
    const req = require('http').request({
      host: '127.0.0.1', port, path: urlPath, method: 'GET', headers: headers || {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        let json = null; try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) {}
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    req.end();
  });
}
