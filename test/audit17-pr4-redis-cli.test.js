/*
 * audit17 pr4 · Redis 客户端 + CLI 日志/参数回归（端口 3931–3940）
 *
 * 覆盖：
 *   1. U2-01 / U7-02  `jsql redis --log` 不再每条命令回 `-c.join is not a function`，
 *                      命令正常执行并把 `命令 参数...` 打到 stdout。
 *   2. U6-01 / U2-02 / U7-04  HELLO/RESP3 内嵌 AUTH 协商；`new Redis({password})`
 *                      与 `jsql redis --auth <pw>` 直连读写；`AUTH default secret` /
 *                      `AUTH secret` 两种形态均可；未认证连接仍回 NOAUTH。
 *   3. U6-02  认证服务器上未认证连接 `QUIT` 回 `+OK` 并关闭连接（不再 NOAUTH）。
 *   4. U6-08  `ZINCRBY` 浮点尾数规整（-3.2 + 1.7 → -1.5），分值仍按数值排序。
 *   5. U2-04  serve / bench / ui / redis 的 `--data-dir` 短别名 `-d` 生效；长旗标行为不变。
 *
 * 运行：NODE_PATH=<drivers> node test/audit17-pr4-redis-cli.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const { createRedisServer } = require(path.join(ROOT, 'lib', 'redis_server'));

let Redis = null;
try { Redis = require('ioredis'); } catch (_) { Redis = null; }

const env = Object.assign({}, process.env, {
  JSQL_NO_STAR_NAG: '1',
  JSQL_OFFLINE: '1',
});

let passed = 0;
let failed = 0;
function ok(name, cond, extra) {
  if (cond) { passed++; console.log('[OK]   ' + name); }
  else { failed++; console.log('[FAIL] ' + name + ' -> ' + JSON.stringify(extra)); }
}

/* ---------- 最小 RESP2 编解码 ---------- */
function respFrame(args) {
  const parts = [Buffer.from(`*${args.length}\r\n`)];
  for (const a of args) {
    const s = Buffer.from(String(a), 'utf8');
    parts.push(Buffer.from(`$${s.length}\r\n`), s, Buffer.from('\r\n'));
  }
  return Buffer.concat(parts);
}

function parseResp(buf) {
  if (!buf.length) return null;
  const t = buf[0];
  const cr = buf.indexOf('\r\n');
  if (cr < 0) return null;
  const rest = cr + 2;
  if (t === 0x2d) return { value: { __err: buf.slice(1, cr).toString() }, rest };
  if (t === 0x2b) return { value: buf.slice(1, cr).toString(), rest };
  if (t === 0x3a) return { value: Number(buf.slice(1, cr).toString()), rest };
  if (t === 0x24) {
    const len = Number(buf.slice(1, cr).toString());
    if (len === -1) return { value: null, rest };
    const start = cr + 2;
    if (buf.length < start + len + 2) return null;
    return { value: buf.slice(start, start + len).toString(), rest: start + len + 2 };
  }
  if (t === 0x2a) {
    const n = Number(buf.slice(1, cr).toString());
    let off = rest;
    const arr = [];
    for (let i = 0; i < n; i++) {
      const p = parseResp(buf.slice(off));
      if (!p) return null;
      arr.push(p.value);
      off += p.rest;
    }
    return { value: arr, rest: off };
  }
  throw new Error('unknown RESP type ' + t);
}

class Session {
  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.closed = false;
    sock.on('data', (c) => { this.buf = Buffer.concat([this.buf, c]); this.drain(); });
    sock.on('close', () => { this.closed = true; });
  }
  drain() {
    while (this.waiters.length) {
      const r = parseResp(this.buf);
      if (!r) break;
      this.buf = this.buf.slice(r.rest);
      this.waiters.shift()(r.value);
    }
  }
  cmd(...args) {
    return new Promise((resolve) => {
      this.waiters.push(resolve);
      this.sock.write(respFrame(args));
      this.drain();
    });
  }
  close() { this.sock.end(); }
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: '127.0.0.1', port });
    sock.once('connect', () => resolve(new Session(sock)));
    sock.once('error', reject);
  });
}

async function startServer(opts) {
  const srv = createRedisServer(opts);
  await new Promise((r) => srv.listen(r));
  return srv;
}

function waitFor(pred, timeoutMs = 4000, interval = 60) {
  return new Promise((resolve, reject) => {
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
}

function spawnCli(args) {
  const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  return { child, out: () => out };
}

(async () => {
  try {
    // ── 1. U2-01/U7-02：--log 回调签名约定，命令执行 + stdout 落日志 ─────────────
    {
      const seen = [];
      const srv = await startServer({ port: 3931, dataDir: ':memory:', onQuery: (cmd, args) => seen.push([cmd, ...(args || [])]) });
      const sess = await connect(3931);
      const pong = await sess.cmd('PING');
      ok('1. 开 onQuery 时 PING 正常回 PONG', pong === 'PONG', pong);
      ok('1. onQuery 收到 (cmd, args) 约定', JSON.stringify(seen) === JSON.stringify([['PING']]), seen);
      sess.close();
      srv.stop();

      // CLI 子进程 --log：stdout 必须打印命令行，且命令正常执行
      const cli = spawnCli(['redis', '--port', '3932', '--log']);
      await waitFor(() => /3932/.test(cli.out()));
      const cliSess = await connect(3932);
      const r1 = await cliSess.cmd('SET', 'log-k', 'v');
      const r2 = await cliSess.cmd('GET', 'log-k');
      await waitFor(() => /\[redis\] SET log-k v/.test(cli.out()) && /\[redis\] GET log-k/.test(cli.out()));
      ok('1. CLI --log 命令正常执行', r1 === 'OK' && r2 === 'v', [r1, r2]);
      ok('1. CLI --log 命令打到 stdout', /\[redis\] SET log-k v/.test(cli.out()) && /\[redis\] GET log-k/.test(cli.out()), cli.out());
      cliSess.close();
      cli.child.kill('SIGTERM');
    }

    // ── 2. U6-01/U2-02/U7-04：HELLO 协商 + AUTH 两种形态 + 未认证 NOAUTH ────────
    {
      const srv = await startServer({ port: 3933, password: 'secret', dataDir: ':memory:' });

      // 2a. 未认证：普通命令 NOAUTH；HELLO/CLIENT 握手命令放行
      const s0 = await connect(3933);
      const noauth = await s0.cmd('GET', 'k');
      ok('2. 未认证 GET 回 NOAUTH', noauth && noauth.__err && /NOAUTH/.test(noauth.__err), noauth);
      const hello = await s0.cmd('HELLO', '3');
      ok('2. HELLO 3 被拒（NOPROTO，客户端降级 RESP2）', hello && hello.__err && /NOPROTO/.test(hello.__err), hello);
      const clientInfo = await s0.cmd('CLIENT', 'SETINFO', 'LIB-VER', '6.2.0');
      ok('2. 未认证 CLIENT SETINFO 放行不回 NOAUTH', clientInfo === 'OK', clientInfo);

      // 2b. AUTH default secret（HELLO 内嵌 / 两参数形态）
      const s1 = await connect(3933);
      const bad = await s1.cmd('AUTH', 'default', 'wrong');
      ok('2. 错误密码回 invalid password', bad && bad.__err && /invalid password/.test(bad.__err), bad);
      const ok1 = await s1.cmd('AUTH', 'default', 'secret');
      ok('2. AUTH default secret 通过', ok1 === 'OK', ok1);
      const g1 = await s1.cmd('GET', 'k');
      ok('2. 认证后命令可用', g1 === null, g1);
      s1.close();

      // 2c. AUTH secret（单参数形态）
      const s2 = await connect(3933);
      const ok2 = await s2.cmd('AUTH', 'secret');
      ok('2. AUTH secret 通过', ok2 === 'OK', ok2);
      await s2.cmd('SET', 'k2', 'v2');
      ok('2. 单参数 AUTH 后读写正常', (await s2.cmd('GET', 'k2')) === 'v2');
      s2.close();
      s0.close();
      srv.stop();

      // 2d. ioredis 直连（驱动不在 NODE_PATH 时跳过该分支）
      if (Redis) {
        const srv2 = await startServer({ port: 3934, password: 'secret', dataDir: ':memory:' });
        const r = new Redis({ host: '127.0.0.1', port: 3934, password: 'secret', lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
        try {
          await r.connect();
          ok('2. ioredis new Redis({password}) 连通', (await r.ping()) === 'PONG');
          await r.set('k', 'v');
          ok('2. ioredis 认证后 SET/GET 正常', (await r.get('k')) === 'v');
        } catch (e) {
          ok('2. ioredis new Redis({password}) 连通', false, e.message);
        } finally {
          await r.disconnect();
          srv2.stop();
        }
      } else {
        console.log('[skip] ioredis 驱动不在 NODE_PATH，跳过客户端直连用例');
      }

      // 2e. CLI 子进程 `redis --auth secret` + ioredis 直连
      if (Redis) {
        const cli = spawnCli(['redis', '--port', '3935', '--auth', 'secret']);
        await waitFor(() => /3935/.test(cli.out()));
        const rc = new Redis({ host: '127.0.0.1', port: 3935, password: 'secret', lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
        try {
          await rc.connect();
          ok('2. jsql redis --auth 下 ioredis 连通', (await rc.ping()) === 'PONG');
          await rc.set('cli-k', 'cli-v');
          ok('2. jsql redis --auth 下读写正常', (await rc.get('cli-k')) === 'cli-v');
        } catch (e) {
          ok('2. jsql redis --auth 下 ioredis 连通', false, e.message);
        } finally {
          await rc.disconnect();
          cli.child.kill('SIGTERM');
        }
      }
    }

    // ── 3. U6-02：未认证 QUIT 回 OK 并关连接 ──────────────────────────────────
    {
      const srv = await startServer({ port: 3936, password: 'secret', dataDir: ':memory:' });
      const sess = await connect(3936);
      const p1 = await sess.cmd('PING');
      const g = await sess.cmd('GET', 'k');
      ok('3. 未认证 PING/GET 仍回 NOAUTH', p1.__err && /NOAUTH/.test(p1.__err) && g.__err && /NOAUTH/.test(g.__err), [p1, g]);
      const q = await sess.cmd('QUIT');
      ok('3. 未认证 QUIT 回 OK', q === 'OK', q);
      await waitFor(() => sess.closed, 1500);
      ok('3. QUIT 后连接关闭', sess.closed === true);
      srv.stop();
    }

    // ── 4. U6-08：ZINCRBY 浮点尾数规整，排序仍按数值 ─────────────────────────
    {
      const srv = await startServer({ port: 3937, dataDir: ':memory:' });
      const sess = await connect(3937);
      await sess.cmd('ZADD', 'z', '10.5', 'a');
      await sess.cmd('ZADD', 'z', '-3.2', 'b');
      const inc = await sess.cmd('ZINCRBY', 'z', '1.7', 'b');
      ok('4. ZINCRBY 尾数规整为 -1.5', inc === '-1.5', inc);
      const score = await sess.cmd('ZSCORE', 'z', 'b');
      ok('4. ZSCORE 回规整后的 -1.5', score === '-1.5', score);
      const range = await sess.cmd('ZRANGE', 'z', '0', '-1', 'WITHSCORES');
      ok('4. 排序按数值：b(-1.5) 在 a(10.5) 前', JSON.stringify(range) === JSON.stringify(['b', '-1.5', 'a', '10.5']), range);
      sess.close();
      srv.stop();
    }

    // ── 5. U2-04：`-d`/`--data-dir` 别名在 serve/bench/ui/redis 生效 ──────────
    {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'a17-pr4-d-'));

      // bench -d 落盘
      const benchDir = path.join(base, 'bench-short');
      const bench = spawnSync(process.execPath, [BIN, 'bench', '-d', benchDir, '--rows', '3', '--iterations', '1', '--json'], { env, encoding: 'utf8', timeout: 30000 });
      ok('5. bench -d 退出码 0', bench.status === 0, { status: bench.status, stderr: bench.stderr });
      ok('5. bench -d 目录落盘', fs.existsSync(benchDir) && fs.readdirSync(benchDir).length > 0, fs.existsSync(benchDir) ? fs.readdirSync(benchDir) : null);

      // bench --data-dir 长旗标保持原样
      const benchLong = path.join(base, 'bench-long');
      const benchL = spawnSync(process.execPath, [BIN, 'bench', '--data-dir', benchLong, '--rows', '3', '--iterations', '1', '--json'], { env, encoding: 'utf8', timeout: 30000 });
      ok('5. bench --data-dir 长旗标仍生效', benchL.status === 0 && fs.existsSync(benchLong), { status: benchL.status, stderr: benchL.stderr });

      // serve -d 启动行回显数据目录（不再 Unknown option）
      const serveDir = path.join(base, 'serve');
      const serve = spawnCli(['serve', '-d', serveDir, '--port', '3938']);
      await waitFor(() => /data: /.test(serve.out()), 4000);
      ok('5. serve -d 被识别并回显目录', serve.out().includes(serveDir), serve.out());
      serve.child.kill('SIGTERM');

      // ui -d 启动行回显数据目录
      const uiDir = path.join(base, 'ui');
      const ui = spawnCli(['ui', '-d', uiDir, '--port', '3939']);
      await waitFor(() => /data: /.test(ui.out()), 4000);
      ok('5. ui -d 被识别并回显目录', ui.out().includes(uiDir), ui.out());
      ui.child.kill('SIGTERM');

      // redis -d 启动行回显数据目录
      const redisDir = path.join(base, 'redis');
      const rd = spawnCli(['redis', '-d', redisDir, '--port', '3940']);
      await waitFor(() => /data: /.test(rd.out()), 4000);
      ok('5. redis -d 被识别并回显目录', rd.out().includes(redisDir), rd.out());
      rd.child.kill('SIGTERM');

      // 未知短旗标仍被 serve 拒绝（口径不变）
      const bad = spawnSync(process.execPath, [BIN, 'serve', '-x', '--port', '3938'], { env, encoding: 'utf8', timeout: 10000 });
      ok('5. serve 未知短旗标仍退出 1 并报 Unknown option', bad.status === 1 && /Unknown option: -x/.test(bad.stderr), { status: bad.status, stderr: bad.stderr });
    }
  } catch (e) {
    failed++;
    console.error('[FAIL] 套件异常 -> ' + (e && e.stack || e));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
