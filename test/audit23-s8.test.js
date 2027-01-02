/* audit23 S8 回归测试：CLI / 后台服务控制 / 迁移导入 / TUI 批处理 / 卸载器 15 条缺陷
 *
 *   A23-S8-01 裸 server start 不继承上一次实例的 auth 凭据与 dataDir
 *   A23-S8-02 已有实例时再次 start 回显现有 host:port，并提示本次参数未生效
 *   A23-S8-03 .sql dump 导入接收 --overwrite，同名表先重建再导入
 *   A23-S8-04 TUI 批处理未知 meta 命令错误走 stderr（与 SQL 错误同流）
 *   A23-S8-05 uninstaller 豁免显式 env 指定路径的命名守卫
 *   A23-S8-06 守护入口拒绝未知位置参数并给用法
 *   A23-S8-07 守护入口 --config 缺取值报错，不静默回落默认 3306
 *   A23-S8-08 server start --auth 缺取值显式中止，不拉起服务
 *   A23-S8-09 CSV 单列引号空字段 "" 作为空字符串行保留
 *   A23-S8-10 TUI 完整性判断跳过行注释与块注释区间
 *   A23-S8-11 renderTable 折叠单元格内嵌换行，边框对齐
 *   A23-S8-12 update 失败文案走 stderr，stdout 不被污染
 *   A23-S8-13 TUI 历史加载剥掉 CRLF 行尾残留回车
 *   A23-S8-14 多余右括号（parens<0）判为未配平、语句不完整
 *   A23-S8-15 状态目录被普通文件占用时给出可读路径错误，不裸吐 EEXIST
 *
 * 仅使用 Node 内置模块 + 本仓库源码；`node test/audit23-s8.test.js` 独立退出 0。
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const DAEMON = path.join(ROOT, 'bin', 'jsql-server');

let passed = 0;
let failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mkdtemp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a23-s8-'));

function makeEnv(extra = {}) {
  return Object.assign({}, process.env, {
    JSQL_NO_STAR_NAG: '1',
    JSQL_OFFLINE: '1',
  }, extra);
}

function cli(args, extraEnv = {}, opts = {}) {
  const env = makeEnv(extraEnv);
  const r = spawnSync(process.execPath, [BIN, ...args], {
    env, encoding: 'utf8', timeout: 30000, ...opts,
  });
  return { code: r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

(async () => {
  // ── A23-S8-01 裸重启不继承旧 auth / dataDir ──────────────────────────
  await t('A23-S8-01 裸 server start 不继承上一次的 auth 与 dataDir', async () => {
    const home = mkdtemp();
    const d1 = path.join(home, 'data-one');
    fs.mkdirSync(d1, { recursive: true });
    const p1 = await freePort();
    cli(['server', 'start', '--port', String(p1), '--auth', 'alice:secret123', '--data-dir', d1], { HOME: home });
    await sleep(900);
    cli(['server', 'stop'], { HOME: home });
    await sleep(300);

    const p2 = await freePort();
    cli(['server', 'start', '--port', String(p2)], { HOME: home });
    await sleep(900);
    try {
      const conf = JSON.parse(fs.readFileSync(path.join(home, '.jsql', 'server.json'), 'utf8'));
      assert.ok(!conf.auth, `旧 auth 不应残留: ${JSON.stringify(conf)}`);
      assert.ok(!conf.dataDir, `旧 dataDir 不应残留: ${JSON.stringify(conf)}`);
    } finally {
      cli(['server', 'stop'], { HOME: home });
      await sleep(300);
    }
  });

  // ── A23-S8-02 重复 start 回显现有 host:port 并提示参数未生效 ──────────
  await t('A23-S8-02 已有实例再次 start 回显现有 host:port 并说明本次参数被忽略', async () => {
    const home = mkdtemp();
    const p1 = await freePort();
    cli(['server', 'start', '--port', String(p1), '--no-auth'], { HOME: home });
    await sleep(900);
    const p2 = await freePort();
    try {
      const second = cli(['server', 'start', '--port', String(p2)], { HOME: home });
      assert.match(second.out, new RegExp(`127\\.0\\.0\\.1:${p1}`), '应回显现有实例监听端口');
      assert.match(second.out, /未生效|忽略/, '应提示本次启动参数未生效');
    } finally {
      cli(['server', 'stop'], { HOME: home });
      await sleep(300);
    }
  });

  // ── A23-S8-03 .sql 导入接收 --overwrite ─────────────────────────────
  await t('A23-S8-03 .sql dump --overwrite 重建同名表并导入，不报 Table already exists', async () => {
    const work = mkdtemp();
    fs.writeFileSync(path.join(work, 'a.sql'),
      'CREATE TABLE t (id integer primary key, v string);\nINSERT INTO t VALUES (1, \'x\');\n');
    fs.writeFileSync(path.join(work, 'b.sql'),
      'CREATE TABLE t (id integer primary key, v string);\nINSERT INTO t VALUES (2, \'y\');\n');
    const first = cli(['import', 'a.sql', '--db', './db.json'], { HOME: work }, { cwd: work });
    assert.ok(!/error\(s\)/.test(first.out), first.out);
    const second = cli(['import', 'b.sql', '--db', './db.json', '--overwrite'], { HOME: work }, { cwd: work });
    assert.ok(!/error\(s\)/.test(second.out), `第二次导入不应有错误: ${second.out}`);
    assert.ok(!/Table already exists/.test(second.err), second.err);
  });

  // ── A23-S8-04 未知 meta 错误走 stderr ───────────────────────────────
  await t('A23-S8-04 批处理未知 meta 命令错误进入 stderr 而非 stdout', () => {
    const { TUIShell } = require('../lib/tui.js');
    const stdout = [];
    const stderr = [];
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a) => stdout.push(a.join(' '));
    console.error = (...a) => stderr.push(a.join(' '));
    try {
      const t = new TUIShell({ dbName: 'default', batch: true });
      t._meta('\\bogus', true);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
    assert.ok(stderr.some((s) => /unknown meta command/.test(s)), '错误应在 stderr');
    assert.ok(!stdout.some((s) => /unknown meta command/.test(s)), '错误不应进 stdout');
  });

  // ── A23-S8-05 显式 env 配置豁免命名守卫 ─────────────────────────────
  await t('A23-S8-05 JSQL_MOD_CONFIG 显式自定义路径通过安全校验并纳入清理目标', () => {
    const U = require('../lib/uninstaller.js');
    const home = mkdtemp();
    const prevHome = process.env.HOME;
    const prevMod = process.env.JSQL_MOD_CONFIG;
    const modFile = path.join(home, 'myapp', 'custom-mods.json');
    fs.mkdirSync(path.dirname(modFile), { recursive: true });
    fs.writeFileSync(modFile, '{}');
    try {
      process.env.HOME = home;
      process.env.JSQL_MOD_CONFIG = modFile;
      const targets = U.collectTargets();
      const resolved = path.resolve(modFile);
      const tg = targets.find((x) => x.path === resolved);
      assert.ok(tg, '显式 env 模块配置应被收集为清理目标');
      assert.doesNotThrow(() => U.assertSafeTarget(tg), '显式 env 路径不应被命名守卫拒绝');
      const res = U.removeData({ dryRun: true });
      assert.ok(res.removed.includes(resolved), 'dry-run 应纳入该显式路径');
    } finally {
      process.env.HOME = prevHome;
      if (prevMod === undefined) delete process.env.JSQL_MOD_CONFIG;
      else process.env.JSQL_MOD_CONFIG = prevMod;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // ── A23-S8-06 守护入口拒绝未知位置参数 ───────────────────────────────
  await t('A23-S8-06 jsql-server 未知位置参数报错并给用法，不静默启动', async () => {
    const work = mkdtemp();
    const cfg = path.join(work, 'cfg.json');
    fs.writeFileSync(cfg, JSON.stringify({ port: await freePort(), host: '127.0.0.1', noAuth: true }));
    const r = spawnSync(process.execPath, [DAEMON, '--config', cfg, 'bogus-extra-arg'], {
      env: makeEnv({ HOME: work }), encoding: 'utf8', timeout: 3000,
    });
    assert.notStrictEqual(r.status, 0, '未知位置参数应非 0 退出');
    assert.match((r.stderr || '') + (r.stdout || ''), /unknown argument/, '应提示 unknown argument');
  });

  // ── A23-S8-07 --config 缺取值报错 ───────────────────────────────────
  await t('A23-S8-07 jsql-server --config 缺取值报错，不静默回落默认 3306', () => {
    const r = spawnSync(process.execPath, [DAEMON, '--config'], {
      env: makeEnv({ HOME: mkdtemp() }), encoding: 'utf8', timeout: 3000,
    });
    assert.notStrictEqual(r.status, 0, '缺取值应非 0 退出');
    const out = (r.stderr || '') + (r.stdout || '');
    assert.match(out, /requires a value/, '应提示 --config 需要取值');
    assert.ok(!/listening on 127\.0\.0\.1:3306/.test(out), '不应静默用默认配置启动');
  });

  // ── A23-S8-08 --auth 缺取值中止启动 ─────────────────────────────────
  await t('A23-S8-08 server start --auth 缺取值中止命令，不拉起后台服务', async () => {
    const home = mkdtemp();
    const p = await freePort();
    const started = cli(['server', 'start', '--port', String(p), '--auth'], { HOME: home });
    await sleep(800);
    const status = cli(['server', 'status'], { HOME: home });
    try {
      assert.ok(!/server started \(pid/.test(started.out + started.err), '不应出现已启动回执');
      assert.match(status.out, /not running/, '不应有实例在运行');
    } finally {
      cli(['server', 'stop'], { HOME: home });
      await sleep(300);
    }
  });

  // ── A23-S8-09 CSV 单列引号空字段保留 ────────────────────────────────
  await t('A23-S8-09 CSV 单列引号空字段 "" 作为空字符串行保留', () => {
    const mig = require('../lib/migrate.js');
    assert.deepStrictEqual(mig.parseCSV('v\n""\n'), [['v'], ['']]);
    assert.deepStrictEqual(mig.parseCSV('a,b\n,x\n'), [['a', 'b'], ['', 'x']]);
  });

  // ── A23-S8-10 注释区间内引号不翻转字符串状态 ────────────────────────
  await t('A23-S8-10 TUI 完整性判断跳过行/块注释，注释内单引号不误判', () => {
    const { TUIShell } = require('../lib/tui.js');
    const t = new TUIShell({ dbName: 'default', batch: true });
    assert.strictEqual(t._statementComplete("-- it's a trailing note\nSELECT 1;"), true);
    assert.strictEqual(t._statementComplete("SELECT 1 /* note x' y */;"), true);
  });

  // ── A23-S8-11 单元格内嵌换行折叠、边框对齐 ──────────────────────────
  await t('A23-S8-11 renderTable 折叠单元格内嵌换行，每个物理行都有左右边框', () => {
    const { renderTable } = require('../lib/tui.js');
    const out = renderTable(['note'], [['line1\nline2']], 40);
    assert.ok(out.includes('line1 line2'), '换行应折叠为空格');
    const dataLines = out.split('\n').filter((l) => !l.startsWith('+'));
    for (const l of dataLines) {
      assert.match(l, /^\| /, `数据行应有左侧边框: ${JSON.stringify(l)}`);
      assert.ok(!/line2 \|$/.test(l) || l.includes('line1 line2'), '不应出现裸露的第二物理行');
    }
  });

  // ── A23-S8-12 update 失败走 stderr ─────────────────────────────────
  await t('A23-S8-12 jsql update 失败文案进入 stderr，stdout 不被污染', () => {
    const home = mkdtemp();
    const r = spawnSync(process.execPath, [BIN, 'update'], {
      env: makeEnv({ HOME: home, JSQL_OFFLINE: '1' }), encoding: 'utf8', timeout: 30000,
    });
    assert.notStrictEqual(r.status, 0);
    assert.ok(!/更新失败|离线模式/.test(r.stdout || ''), '失败文案不应进 stdout');
    assert.match(r.stderr || '', /更新失败|离线模式/);
  });

  // ── A23-S8-13 历史文件 CRLF 剥回车 ─────────────────────────────────
  await t('A23-S8-13 TUI 历史加载剥掉 CRLF 行尾残留回车', () => {
    const home = mkdtemp();
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = home;
      fs.writeFileSync(path.join(home, '.jsql-history'), 'SELECT 1\r\nSELECT 2\r\n');
      // 清模块缓存，让 HISTORY_FILE 指向临时 HOME
      const tuiPath = require.resolve('../lib/tui.js');
      delete require.cache[tuiPath];
      const { TUIShell } = require('../lib/tui.js');
      const t = new TUIShell({ dbName: 'default', batch: true });
      assert.deepStrictEqual(t.history, ['SELECT 1', 'SELECT 2']);
    } finally {
      process.env.HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // ── A23-S8-14 多余右括号判未配平 ───────────────────────────────────
  await t('A23-S8-14 多余右括号（parens<0）判为语句未完整', () => {
    const { TUIShell } = require('../lib/tui.js');
    const t = new TUIShell({ dbName: 'default', batch: true });
    assert.strictEqual(t._statementComplete('SELECT * FROM t WHERE a IN (1,2)) ;'), false);
  });

  // ── A23-S8-15 状态目录被文件占用翻译为可读错误 ──────────────────────
  await t('A23-S8-15 状态目录被普通文件占用时报可读路径错误，不裸吐 EEXIST', async () => {
    const home = mkdtemp();
    fs.writeFileSync(path.join(home, '.jsql'), '');
    const p = await freePort();
    const r = cli(['server', 'start', '--port', String(p), '--no-auth'], { HOME: home });
    assert.notStrictEqual(r.code, 0);
    assert.ok(!/EEXIST/.test(r.err), '不应透出 EEXIST errno');
    assert.ok(!/mkdir/.test(r.err), '不应透出 mkdir 系统调用');
    assert.match(r.err, /不是目录/, '应指明状态目录不是目录');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
})();
