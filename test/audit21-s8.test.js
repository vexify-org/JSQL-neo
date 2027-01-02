/* audit21 S8 回归测试：CLI / server 控制 / 导入导出 / 迁移备份 切片 14 条缺陷
 *
 *   A21-S8-01  字符串旗标缺值不再被解析成布尔 true，命令按默认值静默继续
 *   A21-S8-02  server start --no-auth 与 --auth 互斥，矛盾配置不得落盘
 *   A21-S8-03  --config 损坏 JSON 在 control 层报错退出，不静默回落默认
 *   A21-S8-04  bench 非法计数报错还原原始输入，不再只显示 'NaN'
 *   A21-S8-05  plugin uninstall/remove <name> 走到卸载分支，不再误报未知动作
 *   A21-S8-06  离线提示不再硬编码 JSQL_OFFLINE=1
 *   A21-S8-07  ui --no-auth / --allow-origin / --max-body 被接受，不被未知旗标清单拒绝
 *   A21-S8-08  jsql-server 未知旗标/位置参数报错退出，不再静默忽略
 *   A21-S8-09  裸 `jsql` 打印帮助，不再静默退出 0
 *   A21-S8-10  update/version/native 等命令的未知短旗标被拒绝
 *   A21-S8-11  serve --json 输出机器可读 JSON，不再只打纯文本横幅
 *   A21-S8-12  server start 失败后回滚本次写出的 server.json，不留陈旧配置
 *   A21-S8-13  mod add 损坏 JSON 模块报错带文件路径上下文，不透裸 SyntaxError
 *   A21-S8-15  TUI 非 TTY 批处理 stdout 不泄漏提示符 ANSI 转义
 *
 * 说明：S8-14（bench 二次运行 Table already exists）与 audit16 J-08 同根因，历史遗留，本轮不修、不覆盖。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const SERVER = path.join(ROOT, 'bin', 'jsql-server');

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
  return fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a21-s8-home-'));
}
function cli(args, extraEnv = {}, opts = {}) {
  const env = makeEnv(Object.assign({ HOME: extraEnv.HOME || freshHome() }, extraEnv));
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8', env, timeout: 30000, ...opts,
  });
}
// 拉起常驻子进程，收集 stdout/stderr；waitMs 后由调用方/收尾统一 kill。
function spawnCli(args, extraEnv = {}) {
  const env = makeEnv(Object.assign({ HOME: extraEnv.HOME || freshHome() }, extraEnv));
  const child = spawn(process.execPath, [BIN, ...args], { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'] });
  const state = { out: '' };
  child.stdout.on('data', d => { state.out += d; });
  child.stderr.on('data', d => { state.out += d; });
  return { child, state };
}
function killChild(child) {
  try { child.kill('SIGTERM'); } catch (_) {}
  return new Promise(res => child.once('exit', res));
}

(async () => {
  // ---------- A21-S8-01 [P2] ----------
  await t('A21-S8-01 import/redis/tui 字符串旗标缺值被拒绝，不按默认值继续', async () => {
    const home = freshHome();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a21-s8-dir-'));
    const jsonFile = path.join(dir, 'in.json');
    fs.writeFileSync(jsonFile, '{"users":{"schema":{"id":"integer"},"rows":[{"id":1}]}}');

    const imp = cli(['import', jsonFile, '--db'], { HOME: home }, { cwd: dir });
    assert.notStrictEqual(imp.status, 0, 'import --db 缺值应非 0: ' + imp.stdout + imp.stderr);
    assert.ok(/--db 缺少取值/.test(imp.stderr), '报错应指向 --db: ' + imp.stderr);

    const redis = cli(['redis', '--data-dir'], { HOME: home });
    assert.notStrictEqual(redis.status, 0, 'redis --data-dir 缺值应非 0: ' + redis.stdout + redis.stderr);
    assert.ok(/--data-dir 缺少取值/.test(redis.stderr), '报错应指向 --data-dir: ' + redis.stderr);

    const tui = cli(['tui', '--db'], { HOME: home }, { input: 'SELECT 1;\n' });
    assert.notStrictEqual(tui.status, 0, 'tui --db 缺值应非 0: ' + tui.stdout + tui.stderr);
    assert.ok(/--db 缺少取值/.test(tui.stderr), '报错应指向 --db: ' + tui.stderr);

    rmdir(home); rmdir(dir);
  });

  // ---------- A21-S8-02 [P2] ----------
  await t('A21-S8-02 --no-auth 与 --auth 同时指定被拒绝，矛盾配置不落盘', async () => {
    const home = freshHome();
    const r = cli(['server', 'start', '--port', '3951', '--no-auth', '--auth', 'alice:secret123'], { HOME: home });
    assert.notStrictEqual(r.status, 0, '互斥组合应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/不能同时指定|互斥/.test(r.stderr), '应提示 no-auth/auth 互斥: ' + r.stderr);
    assert.ok(!fs.existsSync(path.join(home, '.jsql', 'server.json')), '不得写出矛盾配置 server.json');
    rmdir(home);
  });

  // ---------- A21-S8-03 [P3] ----------
  await t('A21-S8-03 --config 损坏 JSON 报错退出，不静默回落默认', async () => {
    const home = freshHome();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a21-s8-dir-'));
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{ broken');
    const r = cli(['server', 'start', '--config', bad, '--port', '3952'], { HOME: home });
    assert.notStrictEqual(r.status, 0, '损坏配置应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/不是有效 JSON|invalid JSON/i.test(r.stderr), '应报配置 JSON 语法错误: ' + r.stderr);
    assert.ok(!fs.existsSync(path.join(home, '.jsql', 'server.json')), '失败路径不得写出 server.json');
    rmdir(home); rmdir(dir);
  });

  // ---------- A21-S8-04 [P3] ----------
  await t('A21-S8-04 bench 非法计数报错保留原始输入', async () => {
    const home = freshHome();
    const r = cli(['bench', '--rows', 'abc'], { HOME: home });
    assert.notStrictEqual(r.status, 0, '非法行数应非 0: ' + r.stdout + r.stderr);
    assert.ok(/'abc'/.test(r.stderr), '报错应显示原始值 abc: ' + r.stderr);
    assert.ok(!/NaN/.test(r.stderr), '报错不应只显示 NaN: ' + r.stderr);
    rmdir(home);
  });

  // ---------- A21-S8-05 [P3] ----------
  await t('A21-S8-05 plugin uninstall/remove 走到卸载分支，不误报未知动作', async () => {
    const home = freshHome();
    for (const sub of [['uninstall', 'demo'], ['remove', 'demo']]) {
      const r = cli(['plugin', sub[0], sub[1]], { HOME: home });
      assert.notStrictEqual(r.status, 0, sub[0] + ' 应非 0（插件未安装）: ' + r.stdout + r.stderr);
      assert.ok(!/Unknown plugin action: demo/.test(r.stderr), '动作/位置参数未混淆: ' + r.stderr);
      assert.ok(/not installed|未安装|installed/i.test(r.stderr), '应落到插件未安装提示: ' + r.stderr);
    }
    rmdir(home);
  });

  // ---------- A21-S8-06 [P3] ----------
  await t('A21-S8-06 离线提示不硬编码 JSQL_OFFLINE=1', async () => {
    const home = freshHome();
    const r = cli(['plugin', 'list'], { HOME: home, JSQL_OFFLINE: 'true' });
    assert.notStrictEqual(r.status, 0, '离线应拦截联网命令: ' + r.stdout + r.stderr);
    assert.ok(/离线模式已开启/.test(r.stderr), '应为中性离线表述: ' + r.stderr);
    assert.ok(!/JSQL_OFFLINE=1/.test(r.stderr), '不应硬编码 =1: ' + r.stderr);
    rmdir(home);
  });

  // ---------- A21-S8-07 [P3] ----------
  await t('A21-S8-07 ui --no-auth/--allow-origin/--max-body 被接受', async () => {
    const home = freshHome();
    const { child, state } = spawnCli(['ui', '--no-auth', '--allow-origin', 'https://example.com', '--max-body', '1048576', '--port', '3956'], { HOME: home });
    await new Promise(res => setTimeout(res, 3000));
    await killChild(child);
    assert.ok(!/Unknown option/.test(state.out), '三个旗标不应被拒为未知选项: ' + state.out);
    assert.ok(/web UI|8080|3956/i.test(state.out), 'WebUI 应进入启动路径: ' + state.out);
    rmdir(home);
  });

  // ---------- A21-S8-08 [P3] ----------
  await t('A21-S8-08 jsql-server 未知旗标/参数报错退出', async () => {
    const home = freshHome();
    const r = spawnSync(process.execPath, [SERVER, '--port', '3955'], {
      encoding: 'utf8', env: makeEnv({ HOME: home }), timeout: 10000,
    });
    rmdir(home);
    assert.notStrictEqual(r.status, 0, '未知旗标应非 0 退出: ' + r.stdout + r.stderr);
    assert.ok(/unknown argument/i.test(r.stderr), '应报 unknown argument: ' + r.stderr);
  });

  // ---------- A21-S8-09 [P3] ----------
  await t('A21-S8-09 裸 jsql 打印帮助而非静默退出', async () => {
    const home = freshHome();
    const r = cli([], { HOME: home });
    assert.strictEqual(r.status, 0, '空命令退出码应为 0: ' + r.stdout + r.stderr);
    assert.ok(/Commands:/i.test(r.stdout), '应打印命令清单帮助: ' + r.stdout);
    rmdir(home);
  });

  // ---------- A21-S8-10 [P3] ----------
  await t('A21-S8-10 update/version/native 未知短旗标被拒绝', async () => {
    const home = freshHome();
    for (const args of [['update', '-z'], ['version', '-z'], ['native', '-z']]) {
      const r = cli(args, { HOME: home });
      assert.notStrictEqual(r.status, 0, args.join(' ') + ' 应非 0: ' + r.stdout + r.stderr);
      assert.ok(/Unknown option/.test(r.stderr), '应报 Unknown option: ' + r.stderr);
    }
    rmdir(home);
  });

  // ---------- A21-S8-11 [P3] ----------
  await t('A21-S8-11 serve --json 输出结构化 JSON', async () => {
    const home = freshHome();
    const { child, state } = spawnCli(['serve', '--json', '--port', '3957'], { HOME: home });
    await new Promise(res => setTimeout(res, 3000));
    await killChild(child);
    const line = state.out.split(/\r?\n/).find(l => l.trim().startsWith('{'));
    assert.ok(line, 'stdout 应有 JSON 对象: ' + state.out);
    const parsed = JSON.parse(line);
    assert.strictEqual(parsed.ok, true, 'JSON ok=true: ' + line);
    assert.ok(Array.isArray(parsed.protocols) && parsed.protocols.length >= 2, 'JSON 含协议清单: ' + line);
    rmdir(home);
  });

  // ---------- A21-S8-12 [P3] ----------
  await t('A21-S8-12 server start 失败回滚 server.json，不留陈旧配置', async () => {
    const home = freshHome();
    const holder = net.createServer(() => {});
    await new Promise((res, rej) => { holder.once('error', rej); holder.listen(3950, '127.0.0.1', res); });

    const r = cli(['server', 'start', '--port', '3950'], { HOME: home });
    assert.notStrictEqual(r.status, 0, '端口占用应非 0: ' + r.stdout + r.stderr);
    assert.ok(/EADDRINUSE|占用/.test(r.stdout + r.stderr), '应提示端口占用: ' + r.stdout + r.stderr);
    assert.ok(!fs.existsSync(path.join(home, '.jsql', 'server.json')), '失败后不得残留 server.json: ' + home);

    holder.close();
    rmdir(home);
  });

  // ---------- A21-S8-13 [P3] ----------
  await t('A21-S8-13 mod add 损坏 JSON 模块报错带文件路径上下文', async () => {
    const home = freshHome();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a21-s8-dir-'));
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{ broken');
    const r = cli(['mod', 'add', '--address', 'bad.json'], { HOME: home }, { cwd: dir });
    assert.notStrictEqual(r.status, 0, '损坏模块应非 0: ' + r.stdout + r.stderr);
    assert.ok(/Cannot parse module JSON '.*bad\.json'/.test(r.stderr), '报错应带模块路径: ' + r.stderr);
    rmdir(home); rmdir(dir);
  });

  // ---------- A21-S8-15 [P3] ----------
  await t('A21-S8-15 TUI 批处理 stdout 不含提示符 ANSI 转义', async () => {
    const home = freshHome();
    const r = cli(['tui'], { HOME: home }, { input: 'SELECT 1;\n' });
    assert.notStrictEqual(/\x1b\[2K/.test(r.stdout), true, '不应含清行序列: ' + JSON.stringify(r.stdout));
    assert.ok(!/jsql>/.test(r.stdout), '不应含提示符 jsql>: ' + JSON.stringify(r.stdout));
    rmdir(home);
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
