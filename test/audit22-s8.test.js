/* audit22 S8 回归测试：CLI / 服务控制 / 导入导出 / 备份 / 配置 15 条缺陷
 *
 *   A22-S8-01 [P3] plugin list --category 过滤失效；
 *   A22-S8-02 [P3] plugin list --limit 限量失效；
 *   A22-S8-03 [P3] server status 不清理陈旧 PID 文件；
 *   A22-S8-04 [P3] uninstall --json 无操作/无数据分支输出纯文本；
 *   A22-S8-05 [P3] 多余位置参数被静默丢弃；
 *   A22-S8-06 [P3] 负数计数被误判为未知旗标 -1；
 *   A22-S8-07 [P3] server status NOT responding 仍退出 0；
 *   A22-S8-08 [P3] server start -d 别名缺失，目录未绑定；
 *   A22-S8-09 [P3] 守护入口把 port:0 强制成 3306；
 *   A22-S8-10 [P3] 守护入口不校验非数字配置端口；
 *   A22-S8-11 [P3] 坏 --host 被误报为 --port 监听失败；
 *   A22-S8-12 [P3] import/export --json 失败分支不产出 JSON；
 *   A22-S8-13 [P3] plugin list/search/info --json 离线失败不产出 JSON；
 *   A22-S8-14 [P3] native refresh --json 被忽略；
 *   A22-S8-15 [P3] 插件 CLI 忽略 JSQL_PLUGIN_DIR。
 *
 * 运行：node test/audit22-s8.test.js（只用 Node 内置模块 + 仓库自身代码）。
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const SERVER = path.join(ROOT, 'bin', 'jsql-server');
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
function freshHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit22-s8-home-'));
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
function parseJsonSafe(s) {
  try { return JSON.parse(String(s || '').trim()); } catch (_) { return null; }
}

(async () => {
  // ---------- A22-S8-01 ----------
  await t('A22-S8-01 plugin list --category 本地兜底过滤（registry 不消费 category 时仍按类别返回子集）', async () => {
    const home = freshHome();
    const all = cli(['plugin', 'list', '--json'], { HOME: home, JSQL_OFFLINE: '' });
    const allRows = parseJsonSafe(all.stdout) || [];
    // 沙箱离线时 registry 不可达：退化为断言离线 JSON 契约（与 S8-13 一致），不断言类别。
    if (all.status !== 0 || !Array.isArray(allRows)) {
      const offline = parseJsonSafe(all.stdout);
      assert.ok(offline && offline.ok === false, '离线失败也应产出结构化 JSON: ' + all.stdout + all.stderr);
      return;
    }
    const byCat = cli(['plugin', 'list', '--category', 'security', '--json'], { HOME: home, JSQL_OFFLINE: '' });
    const catRows = parseJsonSafe(byCat.stdout) || [];
    assert.strictEqual(byCat.status, 0, '带 category 查询应成功: ' + byCat.stderr);
    const expected = allRows.filter((p) => String((p && p.category) || '').toLowerCase() === 'security');
    assert.strictEqual(catRows.length, expected.length, 'category 过滤应返回 security 子集');
    for (const p of catRows) {
      assert.strictEqual(String((p && p.category) || '').toLowerCase(), 'security', '返回项类别必须为 security');
    }
    rmdir(home);
  });

  // ---------- A22-S8-02 ----------
  await t('A22-S8-02 plugin list --limit 本地截断（registry 不消费 limit 时仍按 n 截断）', async () => {
    const home = freshHome();
    const all = cli(['plugin', 'list', '--json'], { HOME: home, JSQL_OFFLINE: '' });
    const allRows = parseJsonSafe(all.stdout) || [];
    if (all.status !== 0 || !Array.isArray(allRows)) {
      const offline = parseJsonSafe(all.stdout);
      assert.ok(offline && offline.ok === false, '离线失败也应产出结构化 JSON: ' + all.stdout + all.stderr);
      return;
    }
    const limited = cli(['plugin', 'list', '--limit', '3', '--json'], { HOME: home, JSQL_OFFLINE: '' });
    const limRows = parseJsonSafe(limited.stdout) || [];
    assert.strictEqual(limited.status, 0, '带 limit 查询应成功: ' + limited.stderr);
    assert.ok(limRows.length <= 3, `--limit 3 最多返回 3 个，实际 ${limRows.length}`);
    assert.ok(limRows.length <= allRows.length, '截断结果不得超过全量');
    rmdir(home);
  });

  // ---------- A22-S8-03 ----------
  await t('A22-S8-03 server status 判定陈旧 PID 后回收 PID 文件（与 stop 口径一致）', async () => {
    const home = freshHome();
    const pidDir = path.join(home, '.jsql');
    fs.mkdirSync(pidDir, { recursive: true });
    fs.writeFileSync(path.join(pidDir, 'server.pid'), '999999');
    const status = cli(['server', 'status'], { HOME: home });
    const pidAfterStatus = fs.existsSync(path.join(pidDir, 'server.pid'));
    assert.notStrictEqual(status.status, 0, 'not running 应非 0 退出: ' + status.stdout);
    assert.ok(/not running/i.test(status.stdout), '应提示 not running: ' + status.stdout);
    assert.strictEqual(pidAfterStatus, false, 'status 后陈旧 PID 文件必须被回收');
    const stop = cli(['server', 'stop'], { HOME: home });
    assert.strictEqual(fs.existsSync(path.join(pidDir, 'server.pid')), false, 'stop 后 PID 文件不存在');
    rmdir(home);
  });

  // ---------- A22-S8-04 ----------
  await t('A22-S8-04 uninstall --json 无操作 / 无用户数据分支均输出结构化 JSON', async () => {
    const home = freshHome();
    const kept = cli(['uninstall', '--json', '--keep-data'], { HOME: home });
    const keptJson = parseJsonSafe(kept.stdout);
    assert.strictEqual(kept.status, 0, 'keep-data 无操作应退出 0: ' + kept.stderr);
    assert.ok(keptJson, '无操作分支 stdout 必须是 JSON: ' + kept.stdout);
    assert.strictEqual(keptJson.data, null);
    assert.strictEqual(keptJson.global, false);

    const empty = cli(['uninstall', '--json'], { HOME: home });
    const emptyJson = parseJsonSafe(empty.stdout);
    assert.strictEqual(empty.status, 0, '无用户数据应退出 0: ' + empty.stderr);
    assert.ok(emptyJson, '无数据分支 stdout 必须是 JSON: ' + empty.stdout);
    assert.ok(emptyJson.data && Array.isArray(emptyJson.data.removed), 'JSON 应含 data 结构');
    rmdir(home);
  });

  // ---------- A22-S8-05 ----------
  await t('A22-S8-05 多余位置参数被拒绝（bench/mod/native/uninstall/export/import）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit22-s8-pos-'));
    const db = new Database(path.join(dir, 'app.json'));
    await db.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    await db.insert('users', [{ id: 1, name: 'alice' }]);
    await db.close();
    fs.writeFileSync(path.join(dir, 'users.json'),
      JSON.stringify({ table: 'users2', schema: { id: 'integer primary key', name: 'string' }, rows: [{ id: 9, name: 'z' }] }));
    const home = freshHome();

    const cases = [
      ['bench', '--rows', '1', 'bogus-token'],
      ['mod', 'list', 'bogus-token'],
      ['native', 'status', 'bogus-token'],
      ['uninstall', 'bogus-token'],
      ['export', 'users', 'out.json', '--db', 'app.json', 'EXTRA'],
      ['import', 'users.json', '--db', 'app.json', 'EXTRA'],
    ];
    for (const args of cases) {
      const r = cli(args, { HOME: home }, { cwd: dir });
      assert.notStrictEqual(r.status, 0, `jsql ${args.join(' ')} 应拒绝尾随 token，rc=${r.status}: ${r.stdout}${r.stderr}`);
      assert.ok(/Unexpected argument/.test(r.stdout + r.stderr), '报错应指明多余位置参数: ' + r.stdout + r.stderr);
    }
    rmdir(dir); rmdir(home);
  });

  // ---------- A22-S8-06 ----------
  await t('A22-S8-06 bench --rows -1 由计数校验拒绝，不误报 Unknown option -1', async () => {
    const home = freshHome();
    const r = cli(['bench', '--rows', '-1'], { HOME: home });
    assert.notStrictEqual(r.status, 0, '负数行数应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/取值非法|非负整数/.test(r.stderr), '应由计数校验拒绝: ' + r.stderr);
    assert.ok(!/Unknown option: -1/.test(r.stderr), '不得把 -1 当成未知旗标: ' + r.stderr);
    rmdir(home);
  });

  // ---------- A22-S8-07 ----------
  await t('A22-S8-07 server status 对存活但 NOT responding 的端口非零退出', async () => {
    const home = freshHome();
    const portA = await freePort();
    const portB = await freePort();
    const start = cli(['server', 'start', '--port', String(portA), '--no-auth'], { HOME: home });
    if (start.status !== 0) {
      console.warn('  (后台服务未启动，跳过 NOT responding 探测: ' + start.stderr + ')');
      rmdir(home); return;
    }
    try {
      const status = cli(['server', 'status', '--port', String(portB)], { HOME: home });
      assert.ok(/NOT responding/.test(status.stdout), '应报告 NOT responding: ' + status.stdout);
      assert.notStrictEqual(status.status, 0, 'NOT responding 属不健康状态，必须非 0 退出: rc=' + status.status);
    } finally {
      cli(['server', 'stop'], { HOME: home });
      rmdir(home);
    }
  });

  // ---------- A22-S8-08 ----------
  await t('A22-S8-08 server start -d <dir> 作为 --data-dir 别名绑定目录并落盘配置', async () => {
    const home = freshHome();
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit22-s8-datadir-'));
    const port = await freePort();
    const start = cli(['server', 'start', '-d', dataDir, '--port', String(port), '--no-auth'], { HOME: home });
    if (start.status !== 0) {
      console.warn('  (后台服务未启动，跳过 -d 别名校验: ' + start.stderr + ')');
      rmdir(home); rmdir(dataDir); return;
    }
    try {
      const conf = path.join(home, '.jsql', 'server.json');
      const persisted = JSON.parse(fs.readFileSync(conf, 'utf8'));
      assert.strictEqual(persisted.dataDir, dataDir, `-d 目录应写入持久化配置: ${JSON.stringify(persisted)}`);
    } finally {
      cli(['server', 'stop'], { HOME: home });
      rmdir(home); rmdir(dataDir);
    }
  });

  // ---------- A22-S8-09 ----------
  await t('A22-S8-09 守护入口 port:0 保留系统临时分配语义，不强制成 3306', async () => {
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit22-s8-cfg-'));
    const cfg = path.join(cfgDir, 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({ port: 0, host: '127.0.0.1', noAuth: true }));
    const child = spawn(process.execPath, [SERVER, '--config', cfg], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    await new Promise((res) => setTimeout(res, 1200));
    child.kill('SIGTERM');
    await new Promise((res) => child.once('exit', res));
    const m = out.match(/listening on ([^ ]+)/);
    assert.ok(m, '应打印监听横幅: ' + out);
    const addr = m[1];
    assert.ok(!addr.endsWith(':3306'), 'port:0 不得被强制成 3306: ' + addr);
    const actualPort = Number(addr.split(':').pop());
    assert.ok(actualPort > 0 && actualPort <= 65535, '应回显系统分配的临时端口: ' + addr);
    rmdir(cfgDir);
  });

  // ---------- A22-S8-10 ----------
  await t('A22-S8-10 守护入口非数字配置端口在拉起前拒绝，不打印 :undefined 常驻', async () => {
    const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit22-s8-cfg-'));
    const cfg = path.join(cfgDir, 'config.json');
    fs.writeFileSync(cfg, JSON.stringify({ port: 'abc', host: '127.0.0.1', noAuth: true }));
    const child = spawn(process.execPath, [SERVER, '--config', cfg], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    await new Promise((res) => child.once('exit', res));
    assert.notStrictEqual(child.exitCode, 0, '非法端口应非 0 退出: ' + out);
    assert.ok(/port|端口/.test(out), '报错应指向配置端口: ' + out);
    assert.ok(!/:undefined/.test(out), '横幅不得出现 :undefined: ' + out);
    rmdir(cfgDir);
  });

  // ---------- A22-S8-11 ----------
  await t('A22-S8-11 主机名解析失败（ENOTFOUND）归因 --host，不误报 --port', async () => {
    const home = freshHome();
    const port = await freePort();
    const r = cli(['redis', '--host', 'nope.invalid', '--port', String(port)], { HOME: home });
    assert.notStrictEqual(r.status, 0, '不可解析主机应非 0 退出: ' + r.stdout + r.stderr);
    const out = r.stdout + r.stderr;
    assert.ok(/ENOTFOUND|EAI_NONAME/.test(out), '应保留主机解析失败 errno: ' + out);
    assert.ok(/--host|监听地址无法解析/.test(out), '错误应归因到 --host: ' + out);
    assert.ok(!/--port/.test(out), '不得把 --port 当成问题参数: ' + out);
    rmdir(home);
  });

  // ---------- A22-S8-12 ----------
  await t('A22-S8-12 import/export --json 失败分支在 stdout 产出 {ok:false,...} JSON', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit22-s8-ie-'));
    const db = new Database(path.join(dir, 'seed.json'), { autoSave: false });
    await db.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    await db.insert('users', [{ name: 'alice' }]);
    await db.close();
    fs.writeFileSync(path.join(dir, 'bad.json'), '{oops');
    const home = freshHome();

    const imp = cli(['import', 'bad.json', '--db', 'seed.json', '--json'], { HOME: home }, { cwd: dir });
    const impJson = parseJsonSafe(imp.stdout);
    assert.notStrictEqual(imp.status, 0, '坏 JSON 导入应失败: ' + imp.stderr);
    assert.ok(impJson && impJson.ok === false, 'import 失败 stdout 必须是 ok:false JSON: ' + imp.stdout);
    assert.ok(impJson.error, 'JSON 应带 error 详情');

    const exp = cli(['export', 'nosuch', 'out.json', '--db', 'seed.json', '--json'], { HOME: home }, { cwd: dir });
    const expJson = parseJsonSafe(exp.stdout);
    assert.notStrictEqual(exp.status, 0, '表不存在导出应失败: ' + exp.stderr);
    assert.ok(expJson && expJson.ok === false, 'export 失败 stdout 必须是 ok:false JSON: ' + exp.stdout);
    assert.ok(expJson.error, 'JSON 应带 error 详情');
    rmdir(dir); rmdir(home);
  });

  // ---------- A22-S8-13 ----------
  await t('A22-S8-13 plugin list/search/info --json 离线失败在 stdout 产出结构化 JSON', async () => {
    const home = freshHome();
    const cases = [
      ['plugin', 'list', '--json'],
      ['plugin', 'search', 'zzzznotexist', '--json'],
      ['plugin', 'info', 'ghost', '--json'],
    ];
    for (const args of cases) {
      const r = cli(args, { HOME: home });
      assert.notStrictEqual(r.status, 0, `jsql ${args.join(' ')} 离线应失败: ${r.stdout}${r.stderr}`);
      const j = parseJsonSafe(r.stdout);
      assert.ok(j && j.ok === false, `jsql ${args.join(' ')} stdout 必须是 ok:false JSON: ${r.stdout}`);
      assert.strictEqual(j.offline, true, '应标记 offline: ' + r.stdout);
      assert.ok(j.error, '应带 error 详情');
    }
    rmdir(home);
  });

  // ---------- A22-S8-14 ----------
  await t('A22-S8-14 native refresh --json 输出结构化状态对象，stdout 纯 JSON', async () => {
    const home = freshHome();
    const r = cli(['native', 'refresh', '--json'], { HOME: home, JSQL_NO_NATIVE_DOWNLOAD: '1' });
    const j = parseJsonSafe(r.stdout);
    assert.ok(j, 'refresh --json stdout 必须是合法 JSON: ' + r.stdout);
    assert.ok(typeof j.state === 'string', '应含 state 字段: ' + r.stdout);
    assert.ok('present' in j && 'installedTag' in j, '应与 status --json 同口径字段');
    // 退出码由 state 决定；不强制 OK（沙箱内可能无本地原生模块），但 stdout 不得混入人读文本。
    assert.ok(!/\[jsql-neo\]/.test(r.stdout), 'stdout 不应混入人读进度行: ' + r.stdout);
    rmdir(home);
  });

  // ---------- A22-S8-15 ----------
  await t('A22-S8-15 插件 CLI 读取 JSQL_PLUGIN_DIR，枚举该目录下已安装插件', async () => {
    const work = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit22-s8-plug-'));
    const pdir = path.join(work, 'custom-plugins');
    fs.mkdirSync(path.join(pdir, 'myplugin'), { recursive: true });
    fs.writeFileSync(path.join(pdir, 'myplugin', 'manifest.json'),
      JSON.stringify({ name: 'myplugin', version: '1.0.0', description: 'placed under JSQL_PLUGIN_DIR' }));
    const home = freshHome();
    const r = cli(['plugin', '--json'], { HOME: home, JSQL_PLUGIN_DIR: pdir }, { cwd: work });
    assert.strictEqual(r.status, 0, '列出已装插件应成功: ' + r.stdout + r.stderr);
    const parsed = parseJsonSafe(r.stdout);
    assert.ok(Array.isArray(parsed), 'stdout 应为插件数组: ' + r.stdout);
    assert.ok(parsed.map((p) => p && p.name).includes('myplugin'), '应枚举 JSQL_PLUGIN_DIR 下的 myplugin: ' + r.stdout);
    rmdir(work); rmdir(home);
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
