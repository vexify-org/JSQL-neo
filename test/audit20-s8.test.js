/* audit20 S8 回归测试：CLI 与后台服务控制 14 条缺陷（A20-S8-01 .. 14）
 *
 *   S8-01 [P2] server start 不校验端口取值，垃圾端口误报 started；
 *   S8-02 [P2] ui --auth-token 漏写值被置 true，API 请求在 Buffer.from(true) 处 500；
 *   S8-03 [P3] serve --host 漏写值静默通配绑定，横幅显示 true:port；
 *   S8-04 [P2] CSV 导入已存在表 warnings 被吞、退出码恒 0；
 *   S8-05 [P3] server start 端口占用错误裸透 EADDRINUSE errno；
 *   S8-06 [P3] CSV schema JSON 损坏时报裸语法错误，无文件路径上下文；
 *   S8-07 [P3] server start --config 缺失文件静默回落默认配置；
 *   S8-08 [P3] native status --json 被忽略，仍输出纯文本；
 *   S8-09 [P3] 未知短旗标在 ui/bench 被静默忽略，与 serve/redis 口径不一致；
 *   S8-10 [P3] tui --dialect 不校验取值，oracle/任意串被静默接受；
 *   S8-11 [P3] export 父路径为普通文件时裸抛 EEXIST；
 *   S8-12 [P3] version --help / --json 被忽略；
 *   S8-13 [P3] mod add 失败/重复仍先吐 JS 模块安全警告；
 *   S8-14 [P3] --port 0 临时分配端口后横幅仍打印 :0。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const { Database } = require(path.join(ROOT, 'index.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) { /* ignore */ } };

function makeEnv(extra = {}) {
  return Object.assign({}, process.env, {
    JSQL_NO_STAR_NAG: '1', JSQL_OFFLINE: '1', ...extra,
  });
}
// 每个用例独立 HOME，避免后台服务状态文件互相串扰。
function freshHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s8-home-'));
  return home;
}
function cli(args, extraEnv = {}, opts = {}) {
  const env = makeEnv(Object.assign({ HOME: extraEnv.HOME || freshHome() }, extraEnv));
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8', env, timeout: 30000, ...opts,
  });
}
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
function httpGet(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method: 'GET', headers }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

(async () => {
  // ---------- A20-S8-01 [P2] ----------
  await t('A20-S8-01 server start --port abc 在参数阶段被拒绝，不报 started；status 可读不裸抛 TypeError', async () => {
    const home = freshHome();
    const start = cli(['server', 'start', '--port', 'abc', '--no-auth'], { HOME: home });
    assert.notStrictEqual(start.status, 0, '非法端口应非 0 退出: ' + start.stdout + start.stderr);
    assert.ok(!/started/.test(start.stdout + start.stderr), '不应报 started: ' + start.stdout);
    assert.ok(/端口|port/i.test(start.stdout + start.stderr), '报错应指向端口取值');
    // 未拉起任何后台进程；status 给出可读提示而不是裸 Node 端口类型错误。
    const status = cli(['server', 'status'], { HOME: home });
    const statusOut = status.stdout + status.stderr;
    assert.ok(/not running|未运行/.test(statusOut), '未运行应明确提示: ' + statusOut);
    assert.ok(!/Port should be >= 0 and < 65536/.test(statusOut), '不应裸抛 Node 端口类型错误: ' + statusOut);
    rmdir(home);
  });

  // ---------- A20-S8-02 [P2] ----------
  await t('A20-S8-02 ui --auth-token 缺值被拒绝；已配令牌时未带/错令牌返回 401 而非 500', async () => {
    const home = freshHome();
    const r = cli(['ui', '--port', '3873', '--auth-token'], { HOME: home });
    assert.notStrictEqual(r.status, 0, '缺令牌值应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/auth-token/.test(r.stdout + r.stderr), '报错应指向 --auth-token');

    // 已配令牌：无 Bearer / 错令牌都应 401，鉴权比较不得在 Buffer.from(布尔) 处崩成 500。
    const { WebUI } = require(path.join(ROOT, 'lib', 'web_ui.js'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s8-ui-'));
    const ui = new WebUI({ port: 0, host: '127.0.0.1', dataDir: dir, authToken: 'secret-token' });
    try {
      const port = await ui.start();
      const noAuth = await httpGet(port, '/api/databases');
      assert.strictEqual(noAuth.status, 401, '无令牌应 401: ' + noAuth.status + ' ' + noAuth.body);
      const bad = await httpGet(port, '/api/databases', { Authorization: 'Bearer wrong' });
      assert.strictEqual(bad.status, 401, '错令牌应 401: ' + bad.status + ' ' + bad.body);
    } finally {
      await Promise.resolve(ui.stop()).catch(() => {});
      rmdir(dir); rmdir(home);
    }
  });

  // ---------- A20-S8-03 [P3] ----------
  await t('A20-S8-03 serve --host 缺值被拒绝，不静默通配绑定', async () => {
    const home = freshHome();
    const r = cli(['serve', '--host', '--port', '3879', '--no-auth'], { HOME: home });
    assert.notStrictEqual(r.status, 0, '缺 host 取值应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/host/.test(r.stdout + r.stderr), '报错应指向 --host');
    assert.ok(!/true:3879|\*:3879/.test(r.stdout), '横幅不应出现 host=true / 通配地址');
    rmdir(home);
  });

  // ---------- A20-S8-04 [P2] ----------
  await t('A20-S8-04 CSV 导入已存在表行级失败计入 warnings 并可见、非 0 退出', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s8-csv-'));
    const dbFile = path.join(dir, 'existing.json');
    const db = new Database(dbFile);
    await db.createTable('users', {
      id: { type: 'integer', primaryKey: true }, name: { type: 'string' }, score: { type: 'float' },
    });
    await db.insert('users', [{ id: 1, name: 'alice', score: 9.5 }, { id: 2, name: 'bob', score: 7.2 }]);
    await db.close();
    fs.writeFileSync(path.join(dir, 'dup.csv'), 'id,name,score\n1,dup,1.1\n2,dup,2.2\n');
    const home = freshHome();
    const r = cli(['import', 'dup.csv', '--table', 'users', '--db', dbFile], { HOME: home }, { cwd: dir });
    assert.notStrictEqual(r.status, 0, '整批 0 行失败不应静默退出 0: ' + r.stdout + r.stderr);
    assert.ok(/warning/i.test(r.stdout + r.stderr), '输出应展示 warning 计数: ' + r.stdout);
    const db2 = new Database(dbFile);
    const rows = await db2.find('users', {});
    await db2.close();
    assert.strictEqual(rows.length, 2, '重复主键行不应写入');
    rmdir(dir); rmdir(home);
  });

  // ---------- A20-S8-05 [P3] ----------
  await t('A20-S8-05 server start 端口占用翻译成可读提示，不裸透 EADDRINUSE errno', async () => {
    const occupied = await freePort();
    const holder = net.createServer(() => {});
    await new Promise(res => holder.listen(occupied, '127.0.0.1', res));
    try {
      const home = freshHome();
      const r = cli(['server', 'start', '--port', String(occupied), '--no-auth'], { HOME: home });
      assert.notStrictEqual(r.status, 0, '端口占用应非 0 退出: ' + r.stdout + r.stderr);
      const out = r.stdout + r.stderr;
      assert.ok(/占用|EADDRINUSE/.test(out), '应提示端口被占用: ' + out);
      assert.ok(!/listen EADDRINUSE: address already in use/.test(out), '不应裸透 Node errno: ' + out);
      rmdir(home);
    } finally {
      holder.close();
    }
  });

  // ---------- A20-S8-06 [P3] ----------
  await t('A20-S8-06 CSV schema JSON 损坏报错带文件路径与期望格式', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s8-schema-'));
    fs.writeFileSync(path.join(dir, 'bad.csv'), 'a,b\n1,x\n');
    fs.writeFileSync(path.join(dir, 'bad.csv.schema.json'), '{bad');
    const home = freshHome();
    const r = cli(['import', 'bad.csv', '--table', 'bad', '--db', 'out.json'], { HOME: home }, { cwd: dir });
    assert.notStrictEqual(r.status, 0, 'schema 损坏应非 0 退出: ' + r.stdout + r.stderr);
    const out = r.stdout + r.stderr;
    assert.ok(/bad\.csv\.schema\.json/.test(out), '报错应带 schema 文件路径: ' + out);
    assert.ok(/JSON|column-definition/i.test(out), '应说明期望 JSON 列定义对象: ' + out);
    rmdir(dir); rmdir(home);
  });

  // ---------- A20-S8-07 [P3] ----------
  await t('A20-S8-07 server start --config 缺失文件报错，不静默回落默认配置', async () => {
    const home = freshHome();
    const missing = path.join(os.tmpdir(), 'no-such-config.json');
    const r = cli(['server', 'start', '--port', '3870', '--no-auth', '--config', missing], { HOME: home });
    assert.notStrictEqual(r.status, 0, '缺失配置文件应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/config file not found/.test(r.stdout + r.stderr), '应提示配置文件未找到: ' + r.stdout + r.stderr);
    rmdir(home);
  });

  // ---------- A20-S8-08 [P3] ----------
  await t('A20-S8-08 native status --json 输出结构化 JSON（含 state/tag/sha256）', async () => {
    const home = freshHome();
    const r = cli(['native', 'status', '--json'], { HOME: home });
    assert.strictEqual(r.status, 0, 'native status 应退出 0: ' + r.stdout + r.stderr);
    let parsed = null;
    try { parsed = JSON.parse(r.stdout.trim()); } catch (_) { parsed = null; }
    assert.ok(parsed, '--json 应输出合法 JSON: ' + r.stdout);
    assert.ok(typeof parsed.state === 'string', '应含 state 字段: ' + r.stdout);
    assert.ok('installedTag' in parsed && 'installedSha256' in parsed, '应含 tag/sha256 字段');
    rmdir(home);
  });

  // ---------- A20-S8-09 [P3] ----------
  await t('A20-S8-09 未知短旗标在 ui / bench 同样报 Unknown option 并非 0 退出', async () => {
    const home = freshHome();
    const ui = cli(['ui', '-z', '--port', '3877'], { HOME: home });
    assert.notStrictEqual(ui.status, 0, 'ui -z 应非 0 退出: ' + ui.stdout + ui.stderr);
    assert.ok(/Unknown option/.test(ui.stdout + ui.stderr), '应报 Unknown option: ' + ui.stderr);
    const bench = cli(['bench', '-z'], { HOME: home });
    assert.notStrictEqual(bench.status, 0, 'bench -z 应非 0 退出: ' + bench.stdout + bench.stderr);
    assert.ok(/Unknown option/.test(bench.stdout + bench.stderr), '应报 Unknown option: ' + bench.stderr);
    rmdir(home);
  });

  // ---------- A20-S8-10 [P3] ----------
  await t('A20-S8-10 tui --dialect 非法值拒绝，白名单 mysql|pg', async () => {
    const home = freshHome();
    const oracle = cli(['tui', '--dialect', 'oracle'], { HOME: home }, { input: 'SELECT 1;\n\\q\n' });
    assert.notStrictEqual(oracle.status, 0, 'oracle 方言应被拒绝: ' + oracle.stdout + oracle.stderr);
    assert.ok(/mysql\|pg/.test(oracle.stdout + oracle.stderr), '应提示支持 mysql|pg: ' + oracle.stderr);
    const garbage = cli(['tui', '--dialect', 'garbage'], { HOME: home }, { input: 'SELECT 1;\n\\q\n' });
    assert.notStrictEqual(garbage.status, 0, 'garbage 方言应被拒绝: ' + garbage.stdout + garbage.stderr);
    rmdir(home);
  });

  // ---------- A20-S8-11 [P3] ----------
  await t('A20-S8-11 export 父级是普通文件时报可读路径错误，不裸抛 EEXIST', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s8-export-'));
    const db = new Database(path.join(dir, 'app.json'));
    await db.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    await db.insert('users', [{ id: 1, name: 'a' }]);
    await db.close();
    fs.writeFileSync(path.join(dir, 'afile'), '');
    const home = freshHome();
    const r = cli(['export', 'users', 'afile/x.json', '--db', 'app.json'], { HOME: home }, { cwd: dir });
    assert.notStrictEqual(r.status, 0, '路径非法应非 0 退出: ' + r.stdout + r.stderr);
    const out = r.stdout + r.stderr;
    assert.ok(/not a directory|父级/.test(out), '应说明父级不是目录: ' + out);
    assert.ok(!/EEXIST/.test(out), '不应裸抛 EEXIST: ' + out);
    rmdir(dir); rmdir(home);
  });

  // ---------- A20-S8-12 [P3] ----------
  await t('A20-S8-12 version --json 输出版本对象，version --help 显示用法', async () => {
    const home = freshHome();
    const j = cli(['version', '--json'], { HOME: home });
    assert.strictEqual(j.status, 0, 'version --json 应退出 0: ' + j.stdout + j.stderr);
    let parsed = null;
    try { parsed = JSON.parse(j.stdout.trim()); } catch (_) { parsed = null; }
    assert.ok(parsed && typeof parsed.version === 'string', '应输出版本对象: ' + j.stdout);
    const h = cli(['version', '--help'], { HOME: home });
    assert.strictEqual(h.status, 0, 'version --help 应退出 0: ' + h.stdout + h.stderr);
    assert.ok(/Usage: jsql version/.test(h.stdout), '应显示 version 用法: ' + h.stdout);
    rmdir(home);
  });

  // ---------- A20-S8-13 [P3] ----------
  await t('A20-S8-13 mod add 失败/重复路径不先吐 JS 模块安全警告', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s8-mod-'));
    fs.writeFileSync(path.join(dir, 'ok.js'), 'module.exports = { name: "okmod" };');
    fs.writeFileSync(path.join(dir, 'bad.js'), 'throw new Error("boom")');
    const home = freshHome();
    const modCfg = path.join(home, 'mod.config');
    const bad = cli(['mod', 'add', '--address', 'bad.js'], { HOME: home, JSQL_MOD_CONFIG: modCfg }, { cwd: dir });
    assert.strictEqual(bad.status, 1, '损坏模块应退出 1: ' + bad.stdout + bad.stderr);
    assert.ok(!/Warning: JS modules run in a restricted vm sandbox/.test(bad.stderr),
      '失败路径不应先吐安全警告: ' + bad.stderr);
    const first = cli(['mod', 'add', '--address', 'ok.js'], { HOME: home, JSQL_MOD_CONFIG: modCfg }, { cwd: dir });
    assert.strictEqual(first.status, 0, '首次添加应成功: ' + first.stdout + first.stderr);
    const dup = cli(['mod', 'add', '--address', 'ok.js'], { HOME: home, JSQL_MOD_CONFIG: modCfg }, { cwd: dir });
    assert.notStrictEqual(dup.status, 0, '重复注册应非 0 退出: ' + dup.stdout + dup.stderr);
    assert.ok(!/Warning: JS modules run in a restricted vm sandbox/.test(dup.stderr),
      '重复路径不应先吐安全警告: ' + dup.stderr);
    rmdir(dir); rmdir(home);
  });

  // ---------- A20-S8-14 [P3] ----------
  await t('A20-S8-14 serve/redis --port 0 横幅回显实际分配端口，不再打印 :0', async () => {
    for (const cmd of [['serve', '--no-auth'], ['redis']]) {
      const home = freshHome();
      const child = spawn(process.execPath, [BIN, ...cmd, '--port', '0'], {
        encoding: 'utf8', env: makeEnv({ HOME: home }),
      });
      let out = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { out += d; });
      await new Promise(res => setTimeout(res, 1200));
      child.kill('SIGTERM');
      await new Promise(res => child.once('exit', res));
      const m = out.match(/:(\d{2,5})\b/);
      assert.ok(m, '横幅应回显端口: ' + out);
      assert.notStrictEqual(m[1], '0', '不应回显临时端口 0: ' + out);
      const actual = Number(m[1]);
      assert.ok(actual > 0 && actual <= 65535, '实际端口应为有效端口: ' + out);
      rmdir(home);
    }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
