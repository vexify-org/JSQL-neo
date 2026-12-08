/* audit10 pr07 回归测试（G7：CLI / server A 组）
 *   #676 降级模式子命令 --help 必须被拦截，不得进入 handler
 *   #677 Web UI 提供 GET /health 探活端点（200 + 明确 JSON）
 *   #678 export 指向不存在的库文件时报「库不存在」并带路径，而非 Table does not exist
 *   #679 TUI 批处理模式任一 SQL 失败必须以非 0 退出
 *   #681 bin/jsql-server --help / 缺失配置 / 损坏配置 给出可操作提示
 *
 * 服务类用例一律 child_process 子进程 + 由内核分配的空闲端口，
 * 跑完杀进程、删临时目录；不依赖 @vexify-org/yaggs（降级 shim 路径）。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawnSync, spawn } = require('child_process');
const Database = require('../lib/database.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const SERVER_BIN = path.join(ROOT, 'bin', 'jsql-server');

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'a10-pr07-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };

// 让内核分配一个当前空闲的端口。固定 41xxx/45xxx 段在并行 CI 上会被其它进程占用，
// 曾导致 EADDRINUSE 偶发失败（#677）。
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const cliEnv = () => ({
  ...process.env,
  JSQL_NO_STAR_NAG: '1',
  JSQL_OFFLINE: '1',
  // #676 只验证降级 shim 路径：CI 里 @vexify-org/yaggs 可能已安装，
  // 真实 yaggs 的帮助输出格式不同，会误伤这组断言。
  JSQL_NO_YAGGS: '1',
});

function runCli(args, opts = {}) {
  return spawnSync(process.execPath, [BIN, ...args], {
    encoding: 'utf8',
    cwd: opts.cwd || os.tmpdir(),
    env: cliEnv(),
    input: opts.input,
    timeout: opts.timeout || 6000,
  });
}

function runServer(args, opts = {}) {
  return spawnSync(process.execPath, [SERVER_BIN, ...args], {
    encoding: 'utf8',
    cwd: opts.cwd || os.tmpdir(),
    env: cliEnv(),
    timeout: opts.timeout || 6000,
  });
}

const waitPort = (port, host, timeoutMs = 5000) => new Promise(resolve => {
  const deadline = Date.now() + timeoutMs;
  const tick = () => {
    const sock = net.connect({ port, host });
    sock.once('connect', () => { sock.destroy(); resolve(true); });
    sock.once('error', () => {
      if (Date.now() > deadline) return resolve(false);
      setTimeout(tick, 150);
    });
  };
  tick();
});

function httpGet(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on('error', reject);
    req.setTimeout(1500, () => { req.destroy(new Error('health check timeout')); });
  });
}

(async () => {
  // ---------- #676：降级模式子命令 --help 被拦截，不进 handler ----------
  // 各命令进入 handler 后才会打印的标记；help 拦截后这些都不应出现。
  const HANDLER_MARKERS = {
    serve: ['multi-protocol server on', '— one port, shared data'],
    redis: ['Redis server on'],
    star: ['Opening browser', 'Waiting for authorization'],
    bench: ['Inserted'],
    uninstall: ['Refusing to delete user data'],
  };
  for (const cmd of ['serve', 'redis', 'star', 'bench', 'uninstall']) {
    await t(`#676 \`jsql ${cmd} --help\` 降级模式只打印帮助并以 0 退出`, async () => {
      const r = runCli([cmd, '--help']);
      assert.strictEqual(r.status, 0, `应正常退出（未被超时杀掉），status=${r.status} signal=${r.signal} stderr=${r.stderr}`);
      const out = r.stdout + r.stderr;
      assert.match(out, new RegExp(`jsql ${cmd}`), '帮助应包含命令名');
      for (const marker of HANDLER_MARKERS[cmd]) {
        assert.ok(!out.includes(marker), `帮助输出不应进入 handler，却出现: ${marker}`);
      }
    });
  }
  await t('#676 `jsql serve --help` 帮助列出子命令选项（--port 等）', async () => {
    const r = runCli(['serve', '--help']);
    assert.strictEqual(r.status, 0, `status=${r.status} stderr=${r.stderr}`);
    assert.match(r.stdout, /--port/);
    assert.match(r.stdout, /--data-dir/);
  });

  // ---------- #677：Web UI GET /health 返回 200 + 明确存活 JSON ----------
  await t('#677 Web UI /health 探活 200 且 body 含 ok/status 存活信息', async () => {
    const dir = mkdir();
    const port = await freePort();
    const child = spawn(process.execPath, [BIN, 'ui', '--port', String(port), '--data-dir', dir], {
      env: cliEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    try {
      const ready = await waitPort(port, '127.0.0.1', 5000);
      assert.ok(ready, `Web UI 未在端口上监听: ${out} ${err}`);
      const res = await httpGet(`http://127.0.0.1:${port}/health`);
      assert.strictEqual(res.statusCode, 200, `/health 应返回 200，实际 ${res.statusCode}`);
      let body;
      try { body = JSON.parse(res.body); } catch (e) { body = null; }
      assert.ok(body, `/health body 应为 JSON: ${res.body}`);
      assert.strictEqual(body.ok, true);
      assert.strictEqual(body.status, 'up');
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      rmdir(dir);
    }
  });

  // ---------- #678：export 库文件不存在时报「库不存在」并带路径 ----------
  await t('#678 export --db 指向不存在文件时报 database file not found（带路径）', async () => {
    const dir = mkdir();
    const shop = path.join(dir, 'shop.json');
    const db = new Database(shop, { autoSave: true });
    await db.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    await db.insert('users', { id: 1, name: 'a' });
    await db.close();

    // 正例：库与表都存在，导出成功（保证修复没有误伤正常路径）
    const goodOut = path.join(dir, 'backup.json');
    const good = runCli(['export', 'users', goodOut, '--db', shop]);
    assert.strictEqual(good.status, 0, `正例应导出成功: ${good.stdout} ${good.stderr}`);
    assert.ok(fs.existsSync(goodOut), '导出文件应落盘');

    // 反例：--db 指向不存在的文件
    const missing = path.join(dir, 'no-such-db.json');
    const badOut = path.join(dir, 'x.json');
    const bad = runCli(['export', 'users', badOut, '--db', missing]);
    assert.strictEqual(bad.status, 1, '库缺失时应以非 0 退出');
    const msg = bad.stdout + bad.stderr;
    assert.match(msg, /database file not found/i);
    assert.ok(msg.includes(missing), `错误信息应带 --db 路径: ${missing}\n${msg}`);
    assert.ok(!/Table 'users' does not exist/.test(msg), `不应落到表不存在错误: ${msg}`);
    rmdir(dir);
  });

  // ---------- #679：TUI 批处理 SQL 失败必须非 0 退出 ----------
  await t('#679 TUI 批处理非法 SQL 退出码非 0', async () => {
    const r = runCli(['tui'], { input: 'SELEC 1;\n' });
    assert.notStrictEqual(r.status, 0, `失败语句不应以 0 退出，status=${r.status}`);
    assert.ok(/Expected SQL statement|SELEC/.test(r.stdout + r.stderr), '应打印解析错误');
  });
  await t('#679 TUI 批处理合法 SQL 仍以 0 退出（不误伤成功路径）', async () => {
    const r = runCli(['tui'], { input: 'SELECT 1;\n' });
    assert.strictEqual(r.status, 0, `合法语句应退出 0，status=${r.status} stderr=${r.stderr}`);
  });

  // ---------- #681：bin/jsql-server 帮助与配置错误提示 ----------
  await t('#681 jsql-server --help 打印用法并退出 0（不起服务）', async () => {
    const r = runServer(['--help']);
    assert.strictEqual(r.status, 0, `status=${r.status} stderr=${r.stderr}`);
    assert.match(r.stdout, /Usage:/);
    assert.ok(!/listening on/.test(r.stdout + r.stderr), 'help 不应启动监听');
  });

  await t('#681 jsql-server --config 指向不存在文件时报错并带路径', async () => {
    const dir = mkdir();
    const missing = path.join(dir, 'nope-cfg.json');
    const r = runServer(['--config', missing]);
    assert.strictEqual(r.status, 1, '缺失配置应以非 0 退出');
    const msg = r.stdout + r.stderr;
    assert.match(msg, /config file not found/i);
    assert.ok(msg.includes(missing), `错误信息应带配置路径: ${missing}\n${msg}`);
    rmdir(dir);
  });

  await t('#681 jsql-server 配置 JSON 损坏时报错并附文件路径与提示', async () => {
    const dir = mkdir();
    const bad = path.join(dir, 'bad.json');
    fs.writeFileSync(bad, '{broken');
    const r = runServer(['--config', bad]);
    assert.strictEqual(r.status, 1, '损坏配置应以非 0 退出');
    const msg = r.stdout + r.stderr;
    assert.ok(msg.includes(bad), `错误信息应带配置文件路径: ${bad}\n${msg}`);
    assert.match(msg, /invalid JSON/i);
    rmdir(dir);
  });

  await t('#681 jsql-server 合法配置在随机端口启动（回归配置加载主路径）', async () => {
    const dir = mkdir();
    const port = await freePort();
    const cfg = path.join(dir, 'server.json');
    fs.writeFileSync(cfg, JSON.stringify({ port, host: '127.0.0.1', noAuth: true }));
    const child = spawn(process.execPath, [SERVER_BIN, '--config', cfg], {
      env: cliEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    try {
      const ready = await waitPort(port, '127.0.0.1', 5000);
      assert.ok(ready, `jsql-server 未在端口 ${port} 监听: ${out} ${err}`);
    } finally {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      rmdir(dir);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
  console.error('unexpected exception: ' + (e.stack || e).split('\n').slice(0, 4).join('\n'));
  process.exit(1);
});
