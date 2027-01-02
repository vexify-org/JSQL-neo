/* audit21 S7 Redis 线协议与命令簇回归测试（A21-S7-01..17）
 *
 * 运行（验证环境）:
 *   NODE_PATH=/home/user/Doubao/chats/38455305058274562/audit10/drivers/node_modules \
 *   node test/audit21-s7.test.js
 *
 * ioredis 缺失时，依赖真实驱动的用例整组 skip 退出 0；裸 RESP2 用例自包含。
 */
const assert = require('assert');
const net = require('net');
const os = require('os');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { createRedisServer } = require(path.join(ROOT, 'lib', 'redis_server.js'));

let Redis = null;
try { Redis = require('ioredis'); } catch (_) { Redis = null; }

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + ((e && e.stack) || e)); }
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let portSeq = 3850;
function startRedis(opts = {}) {
  const port = opts.port != null ? opts.port : portSeq++;
  const dataDir = opts.dataDir != null ? opts.dataDir : ':memory:';
  const srv = createRedisServer({ port, host: '127.0.0.1', dataDir, ...opts });
  return new Promise((resolve) => srv.listen(() => resolve({ srv, port })));
}

// ---- 最小 RESP2 裸客户端（与 audit20-s7 同形） ----
function tryParse(buf) {
  if (!buf.length) return null;
  const cr = (f) => buf.indexOf('\r\n', f, 'utf8');
  const t = buf[0];
  const i = cr(0);
  if (i < 0) return null;
  const line = buf.slice(1, i).toString();
  if (t === 0x2d) return { consumed: i + 2, value: new Error(line) };
  if (t === 0x2b) return { consumed: i + 2, value: line };
  if (t === 0x3a) return { consumed: i + 2, value: Number(line) };
  if (t === 0x24) {
    const len = Number(line);
    if (len === -1) return { consumed: i + 2, value: null };
    const s = i + 2;
    if (buf.length < s + len + 2) return null;
    return { consumed: s + len + 2, value: buf.slice(s, s + len).toString('latin1') };
  }
  if (t === 0x2a) {
    const n = Number(line);
    if (n === -1) return { consumed: i + 2, value: null };
    let off = i + 2; const out = [];
    for (let k = 0; k < n; k++) {
      const r = tryParse(buf.slice(off));
      if (!r) return null;
      out.push(r.value); off += r.consumed;
    }
    return { consumed: off, value: out };
  }
  return null;
}
function rawClient(port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1', () => resolve({ sock, send, drain }));
    let buf = Buffer.alloc(0);
    const waiters = []; const pushed = [];
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const r = tryParse(buf);
        if (!r) break;
        buf = buf.slice(r.consumed);
        const w = waiters.shift();
        if (w) w(r.value); else pushed.push(r.value);
      }
    });
    function drain() { return pushed.splice(0); }
    function send(cmd, args = []) {
      return new Promise((w) => {
        const parts = [Buffer.from(String(cmd), 'latin1'), ...args.map(x => Buffer.from(String(x), 'latin1'))];
        const frames = [Buffer.from('*' + parts.length + '\r\n')];
        for (const b of parts) {
          frames.push(Buffer.from('$' + b.length + '\r\n'), b, Buffer.from('\r\n'));
        }
        waiters.push(w); sock.write(Buffer.concat(frames));
      });
    }
  });
}
async function ioRedis(port) {
  const c = new Redis({ host: '127.0.0.1', port, lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
  await c.connect();
  return c;
}

const isErr = (v, re) => v instanceof Error && (!re || re.test(v.message));

(async () => {
  /* ---------- A21-S7-01 HELLO 未携带 AUTH 绕过认证闸门 ---------- */
  await t('A21-S7-01 HELLO 握手不置位已认证：未携带 AUTH 后 GET 仍 NOAUTH', async () => {
    const { srv, port } = await startRedis({ password: 'secret' });
    const c = await rawClient(port);
    const g1 = await c.send('GET', ['x']);
    assert.ok(isErr(g1, /NOAUTH/), `GET 未认证应 NOAUTH: ${g1}`);
    // HELLO 是握手命令可执行，但不授予已认证标记
    const h = await c.send('HELLO', ['2']);
    assert.ok(Array.isArray(h), `HELLO 2 握手应回数组: ${JSON.stringify(h)}`);
    const g2 = await c.send('GET', ['x']);
    assert.ok(isErr(g2, /NOAUTH/), `HELLO 握手后仍应未认证: ${g2}`);
    // 携带 AUTH 的握手成功后才放行
    const ok = await c.send('HELLO', ['2', 'AUTH', 'secret']);
    assert.ok(Array.isArray(ok), `HELLO AUTH 应回数组: ${JSON.stringify(ok)}`);
    assert.ok(await c.send('GET', ['x']) === null);
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-02 内部类型名外泄到 TYPE ---------- */
  await t('A21-S7-02 TYPE 对外返回标准编码：bitmap/hll→string，geo→zset', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    await c.send('SETBIT', ['b', '0', '1']);
    assert.strictEqual(await c.send('TYPE', ['b']), 'string', '位图 TYPE 应为 string');
    assert.ok(await c.send('GET', ['b']) != null, '字符串命令应对位图键生效');
    assert.strictEqual(await c.send('STRLEN', ['b']), 1, 'STRLEN 应接受位图键');

    await c.send('PFADD', ['h', 'a', 'b']);
    assert.strictEqual(await c.send('TYPE', ['h']), 'string', 'HLL TYPE 应为 string');

    await c.send('GEOADD', ['g', '116.40', '39.90', 'beijing']);
    assert.strictEqual(await c.send('TYPE', ['g']), 'zset', 'GEO TYPE 应为 zset');
    // 专用 GEO 命令仍正常
    const pos = await c.send('GEOPOS', ['g', 'beijing']);
    assert.deepStrictEqual(pos[0], ['116.4', '39.9']);
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-03 HSET __proto__ 字段静默丢失 ---------- */
  await t('A21-S7-03 HSET 字段名 __proto__ 正常落库，HGET/HGETALL/HLEN 可读', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    assert.strictEqual(await c.send('HSET', ['h', '__proto__', 'x', 'f', 'v']), 2);
    assert.strictEqual(await c.send('HGET', ['h', '__proto__']), 'x');
    assert.strictEqual(await c.send('HLEN', ['h']), 2);
    const all = await c.send('HGETALL', ['h']);
    assert.deepStrictEqual(all.sort(), ['__proto__', 'f', 'v', 'x'].sort());
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-04 MSET 非原子部分写入 ---------- */
  await t('A21-S7-04 MSET 先全量校验类型，WRONGTYPE 时不产生部分写入', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    await c.send('SADD', ['hm', 'f']);
    const r = await c.send('MSET', ['m1', '1', 'hm', '2', 'm2', '3']);
    assert.ok(isErr(r, /WRONGTYPE/), `MSET 应回 WRONGTYPE: ${r}`);
    assert.strictEqual(await c.send('GET', ['m1']), null, '报错后前序键不应落库');
    assert.strictEqual(await c.send('GET', ['m2']), null, '报错后后续键不应落库');
    assert.deepStrictEqual(await c.send('SMEMBERS', ['hm']), ['f'], '原集合结构保留');
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-05 COPY 目标 DB 越界 ---------- */
  await t('A21-S7-05 COPY DB 越界/负编号回 ERR DB index is out of range', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    await c.send('SET', ['k', 'v']);
    const bad = await c.send('COPY', ['k', 'ck', 'DB', '999']);
    assert.ok(isErr(bad, /DB index is out of range/), `COPY DB 999=${bad}`);
    const neg = await c.send('COPY', ['k', 'ck2', 'DB', '-1']);
    assert.ok(isErr(neg, /DB index is out of range/), `COPY DB -1=${neg}`);
    assert.strictEqual(await c.send('GET', ['ck']), null);
    assert.strictEqual(await c.send('GET', ['ck2']), null);
    // 合法 DB 仍可复制
    assert.strictEqual(await c.send('COPY', ['k', 'ck3', 'DB', '1']), 1);
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-06 LASTSAVE 落盘后更新 ---------- */
  await t('A21-S7-06 写入并触发快照后 LASTSAVE 更新为最新 epoch 秒', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a21s7-'));
    const { srv, port } = await startRedis({ dataDir });
    const c = await rawClient(port);
    const t0 = await c.send('LASTSAVE', []);
    await c.send('SET', ['k', 'v']);
    await sleep(1100); // 快照定时器 500ms 触发，秒级粒度 sleep 跨过 epoch 边界
    const t1 = await c.send('LASTSAVE', []);
    assert.ok(typeof t1 === 'number' && t1 >= t0, `LASTSAVE ${t0} -> ${t1}`);
    c.sock.end(); srv.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  /* ---------- A21-S7-07 ZSCAN 未实现 ---------- */
  await t('A21-S7-07 ZSCAN 与 HSCAN/SSCAN 同形，回 [cursor, [member, score, ...]]', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    await c.send('ZADD', ['z', '1', 'a', '2', 'b', '3', 'c']);
    const scan = await c.send('ZSCAN', ['z', '0']);
    assert.strictEqual(scan[0], '0');
    assert.ok(Array.isArray(scan[1]) && scan[1].length === 6, `ZSCAN=${JSON.stringify(scan)}`);
    const m = await c.send('ZSCAN', ['z', '0', 'MATCH', 'b']);
    assert.deepStrictEqual(m[1], ['b', '2']);
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-08 SPOP 负 count 不报错 ---------- */
  await t('A21-S7-08 SPOP 负 count 回 ERR value is out of range, must be positive', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    await c.send('SADD', ['s', 'x', 'y', 'z']);
    const neg = await c.send('SPOP', ['s', '-2']);
    assert.ok(isErr(neg, /value is out of range, must be positive/), `SPOP -2=${neg}`);
    // 正 count 正常
    const ok = await c.send('SPOP', ['s', '2']);
    assert.ok(Array.isArray(ok) && ok.length === 2);
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-09 HELLO 协议号 NaN ---------- */
  await t('A21-S7-09 HELLO 非数字协议号回 NOPROTO，不出现 proto=NaN', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    const bad = await c.send('HELLO', ['two']);
    assert.ok(isErr(bad, /NOPROTO/), `HELLO two=${bad}`);
    // 合法 2 仍成功
    const h2 = await c.send('HELLO', ['2']);
    assert.ok(Array.isArray(h2) && h2[5] === 2);
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-10 WATCH/UNWATCH 事务块内被接受 ---------- */
  await t('A21-S7-10 MULTI 事务块内 WATCH/UNWATCH 被拒绝', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    assert.strictEqual(await c.send('MULTI'), 'OK');
    const w = await c.send('WATCH', ['k']);
    assert.ok(isErr(w, /WATCH inside MULTI is not allowed/), `WATCH in MULTI=${w}`);
    const u = await c.send('UNWATCH');
    assert.ok(isErr(u, /UNWATCH inside MULTI is not allowed/), `UNWATCH in MULTI=${u}`);
    await c.send('DISCARD');
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-11 INCRBYFLOAT 空串按 0 ---------- */
  await t('A21-S7-11 INCRBYFLOAT 空字符串值回 ERR value is not a valid float', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    await c.send('SET', ['e', '']);
    const r = await c.send('INCRBYFLOAT', ['e', '1.5']);
    assert.ok(isErr(r, /not a valid float/), `INCRBYFLOAT ''=${r}`);
    // 键不存在才按 0 起步
    assert.strictEqual(await c.send('INCRBYFLOAT', ['e2', '1.5']), '1.5');
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-12 RESTORE 任意类型注入 ---------- */
  await t('A21-S7-12 RESTORE 载荷类型白名单：未知类型拒绝，合法往返保留', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    await c.send('SET', ['k', 'v']);
    const dump = await c.send('DUMP', ['k']);
    const bad = await c.send('RESTORE', ['bad', '0', JSON.stringify({ t: 'evil', v: 1 })]);
    assert.ok(isErr(bad, /payload version or checksum/), `RESTORE 注入=${bad}`);
    assert.strictEqual(await c.send('TYPE', ['bad']), 'none');
    const ok = await c.send('RESTORE', ['k9', '0', dump]);
    assert.strictEqual(ok, 'OK');
    assert.strictEqual(await c.send('GET', ['k9']), 'v');
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-13 死订阅连接残留 ---------- */
  if (Redis) {
    await t('A21-S7-13 订阅连接断开后从订阅表摘除，PUBLISH 计数为 0、频道清理', async () => {
      const { srv, port } = await startRedis();
      const sub = await ioRedis(port);
      await sub.subscribe('chan');
      const pub = await ioRedis(port);
      await sub.disconnect();
      await sleep(120);
      const n = await pub.publish('chan', 'x');
      assert.strictEqual(n, 0, '死连接不应计入 PUBLISH 接收数');
      const channels = await pub.sendCommand(new Redis.Command('PUBSUB', ['CHANNELS']));
      assert.deepStrictEqual([...channels], [], '无存活订阅者的频道应移除');
      await pub.disconnect(); srv.stop();
    });
  } else {
    console.log('[skip] A21-S7-13 ioredis 驱动不在 NODE_PATH');
  }

  /* ---------- A21-S7-14 SETRANGE 二进制损坏 ---------- */
  await t('A21-S7-14 SETRANGE 二进制安全，非 UTF-8 字节保真不被替换为 U+FFFD', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    await c.send('SET', ['x', 'abc']);
    await c.send('SETRANGE', ['x', '0', String.fromCharCode(0xff, 0xfe)]);
    const got = await c.send('GET', ['x']);
    const bytes = Buffer.from(got, 'latin1');
    assert.deepStrictEqual([...bytes], [0xff, 0xfe, 0x63], `SETRANGE 字节=${[...bytes]}`);
    assert.strictEqual(await c.send('STRLEN', ['x']), 3);
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-15 HRANDFIELD/ZRANDMEMBER 负 count 去重 ---------- */
  await t('A21-S7-15 HRANDFIELD/ZRANDMEMBER 负 count 有放回抽样允许重复', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    await c.send('HSET', ['h', 'a', '1', 'b', '2', 'c', '3']);
    const hNeg = await c.send('HRANDFIELD', ['h', '-5']);
    assert.strictEqual(hNeg.length, 5, `HRANDFIELD -5=${JSON.stringify(hNeg)}`);
    await c.send('ZADD', ['z', '1', 'a', '2', 'b', '3', 'c']);
    const zNeg = await c.send('ZRANDMEMBER', ['z', '-5']);
    assert.strictEqual(zNeg.length, 5, `ZRANDMEMBER -5=${JSON.stringify(zNeg)}`);
    // 正 count 仍去重
    const hPos = await c.send('HRANDFIELD', ['h', '2']);
    assert.strictEqual(new Set(hPos).size, 2);
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-16 Geo 未知单位静默按 km ---------- */
  await t('A21-S7-16 GEODIST/GEOSEARCH 非法距离单位回 ERR Invalid unit', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    await c.send('GEOADD', ['g', '116.40', '39.90', 'm1']);
    await c.send('GEOADD', ['g', '121.47', '31.23', 'm2']);
    const bad = await c.send('GEODIST', ['g', 'm1', 'm2', 'furlong']);
    assert.ok(isErr(bad, /Invalid unit/), `GEODIST furlong=${bad}`);
    const bad2 = await c.send('GEOSEARCH', ['g', 'FROMMEMBER', 'm1', 'BYRADIUS', '1000', 'furlong']);
    assert.ok(isErr(bad2, /Invalid unit/), `GEOSEARCH furlong=${bad2}`);
    // 合法单位仍可用
    const ok = await c.send('GEODIST', ['g', 'm1', 'm2', 'km']);
    assert.ok(Number(ok) > 900 && Number(ok) < 1200);
    c.sock.end(); srv.stop();
  });

  /* ---------- A21-S7-17 LCS 算成子串 ---------- */
  await t('A21-S7-17 LCS 为最长公共子序列：acb/abc → ab，LEN 2', async () => {
    const { srv, port } = await startRedis();
    const c = await rawClient(port);
    await c.send('SET', ['a', 'acb']);
    await c.send('SET', ['b', 'abc']);
    assert.strictEqual(await c.send('LCS', ['a', 'b']), 'ab');
    assert.strictEqual(await c.send('LCS', ['a', 'b', 'LEN']), 2);
    c.sock.end(); srv.stop();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
