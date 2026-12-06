/*
 * daily D6 · CLI / WebUI 冷启动回归（T1 剧本 1 / 8 / 9 抽样）
 *   node test/daily-d6-cli-webui.test.js
 *
 * 覆盖：
 *   1. serve 默认拒绝连接时，启动日志明确打印 --no-auth 提示（不再只给 1045）
 *   2. ui 未配 token、监听回环地址时同源页面可直接查询；跨源仍 401
 *   3. package.json bin 同时注册 jsql 与 jsql-neo 别名
 *   4. CSV 导入到全新库的报错含可照做的下一步（建表 / schema 文件 / CREATE TABLE）
 *
 * 全程用临时目录 + 本地子进程起 bin/jsql，不依赖外部 mysql/psql 客户端。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-d6-cli-webui-'));

let passed = 0;
let failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('[OK]   ' + name); }
  else { failed++; console.log('[FAIL] ' + name + ' -> ' + JSON.stringify(extra)); }
}

const env = Object.assign({}, process.env, {
  JSQL_NO_STAR_NAG: '1',
  JSQL_MR_PATH: path.join(TMP, 'jsqlmr'),
});

function cliSync(args) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env, timeout: 30000 });
}

function get(port, pathName, headers) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathName, headers: headers || {} }, (res) => {
      let body = '';
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', () => resolve({ status: 0, body: '' }));
  });
}

const waitFor = (pred, timeoutMs = 4000, interval = 60) => new Promise((resolve, reject) => {
  const t0 = Date.now();
  const tick = async () => {
    let matched = false;
    try { matched = await pred(); } catch (_) { matched = false; }
    if (matched) return resolve();
    if (Date.now() - t0 > timeoutMs) return reject(new Error('waitFor timeout'));
    setTimeout(tick, interval);
  };
  tick();
});

function spawnServe(args) {
  const child = spawn(process.execPath, [BIN, 'serve', ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  return { child, out: () => out };
}

(async () => {
  // ── 3. bin 别名：jsql 与 jsql-neo 都注册到同一入口 ─────────────────────
  const pkg = require(path.join(ROOT, 'package.json'));
  ok('bin 注册 jsql 入口', pkg.bin.jsql === './bin/jsql', pkg.bin);
  ok('bin 注册 jsql-neo 别名', pkg.bin['jsql-neo'] === './bin/jsql', pkg.bin);
  const ver = cliSync(['version']);
  ok('jsql version 退出码 0', ver.status === 0, { status: ver.status, stderr: ver.stderr });
  ok('version 输出语义化版本号', /^\d+\.\d+\.\d+/.test((ver.stdout || '').trim()), ver.stdout);

  // ── 1. serve 启动日志认证提示 ──────────────────────────────────────────
  const s1 = spawnServe(['--port', '3496', '--data-dir', path.join(TMP, 'serve1')]);
  await waitFor(() => /--no-auth/.test(s1.out()) && /默认拒绝/.test(s1.out()));
  ok('serve 默认拒绝时日志提示 --no-auth 与默认拒绝行为',
    /--no-auth/.test(s1.out()) && /默认拒绝/.test(s1.out()), s1.out());
  s1.child.kill('SIGTERM');

  const s2 = spawnServe(['--port', '3497', '--data-dir', path.join(TMP, 'serve2'), '--no-auth']);
  await waitFor(() => /no-auth/.test(s2.out()));
  ok('serve --no-auth 日志标注本地免认证', /no-auth/.test(s2.out()), s2.out());
  s2.child.kill('SIGTERM');

  // ── 2. ui 回环同源免 token，跨源仍 401 ───────────────────────────────
  const uiDir = path.join(TMP, 'ui');
  fs.mkdirSync(uiDir, { recursive: true });
  const ui = spawn(process.execPath, [BIN, 'ui', '--port', '3498', '--data-dir', uiDir],
    { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let uiOut = '';
  ui.stdout.on('data', (d) => { uiOut += d; });
  ui.stderr.on('data', (d) => { uiOut += d; });

  await waitFor(async () => {
    const r = await get(3498, '/api/databases');
    return r.status === 200;
  });
  const local = await get(3498, '/api/databases');
  ok('ui 同源（无 Origin）免 token 返回 200', local.status === 200, local.body);
  const cross = await get(3498, '/api/databases', { Origin: 'http://evil.example' });
  ok('ui 跨源请求仍 401', cross.status === 401, cross.body);
  ok('ui 启动日志提示 --auth-token', /--auth-token/.test(uiOut), uiOut);
  ui.kill('SIGTERM');

  // ── 4. CSV 导入全新库：报错含可执行下一步 ─────────────────────────────
  const csvDir = path.join(TMP, 'csv');
  fs.mkdirSync(csvDir, { recursive: true });
  const csv = path.join(csvDir, 'people.csv');
  fs.writeFileSync(csv, 'id,name,age\n1,Alice,30\n');
  const imp = cliSync(['import', csv, '--table', 'people', '--db', path.join(csvDir, 'fresh.json')]);
  const impMsg = (imp.stdout || '') + (imp.stderr || '');
  ok('CSV 全新库导入退出码 1', imp.status === 1, imp.status);
  ok('报错含可执行下一步（CREATE TABLE / schema.json）',
    /CREATE TABLE/.test(impMsg) && /schema\.json/.test(impMsg), impMsg);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
