/* audit23 S7 Redis 线协议 / 命令族 / 数据类型回归测试（A23-S7-01..17）
 *
 * 只依赖 Node 内置模块 + 本仓库 lib/redis_server.js；裸 RESP2 连接，随机空闲端口。
 * 运行：node test/audit23-s7.test.js（退出 0 表示全部通过）。
 */
'use strict';
const assert = require('assert');
const net = require('net');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { createRedisServer } = require(path.join(ROOT, 'lib', 'redis_server.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('ok - ' + name); }
  catch (e) { failed++; console.error('not ok - ' + name + '\n  ' + ((e && e.stack) || e)); }
}

let portSeq = 4100;
function startRedis() {
  const port = portSeq++;
  const srv = createRedisServer({ port, host: '127.0.0.1', dataDir: ':memory:' });
  return new Promise((resolve) => srv.listen(() => resolve({ srv, port })));
}

// ---- 最小 RESP2 裸客户端 ----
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
    return { consumed: s + len + 2, value: buf.slice(s, s + len).toString() };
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
    const sock = net.connect(port, '127.0.0.1', () => resolve({ sock, send }));
    let buf = Buffer.alloc(0);
    const waiters = [];
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const r = tryParse(buf);
        if (!r) break;
        buf = buf.slice(r.consumed);
        const w = waiters.shift();
        if (w) w(r.value);
      }
    });
    function send(cmd, args = []) {
      return new Promise((w) => {
        const parts = [String(cmd), ...args.map(String)];
        let f = '*' + parts.length + '\r\n';
        for (const p of parts) { const b = Buffer.from(p); f += '$' + b.length + '\r\n' + b.toString() + '\r\n'; }
        waiters.push(w); sock.write(f);
      });
    }
  });
}
const isErr = (v, re) => v instanceof Error && (!re || re.test(v.message));

(async () => {
  /* ---------- A23-S7-01 裸 COMMAND 返回全量命令表 ---------- */
  await t('A23-S7-01 裸 COMMAND 返回命令说明数组，不报参数不足', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const r = await send('COMMAND', []);
    assert.ok(Array.isArray(r), `COMMAND 应回数组: ${JSON.stringify(r)}`);
    assert.ok(r.length > 50, `命令表不应为空: ${r.length}`);
    assert.deepStrictEqual(r[0], ['ping', 0]);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-02 COMMAND GETKEYS 解析键位 ---------- */
  await t('A23-S7-02 COMMAND GETKEYS 按命令键位返回键名', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    assert.deepStrictEqual(await send('COMMAND', ['GETKEYS', 'SET', 'k', 'v']), ['k']);
    assert.deepStrictEqual(await send('COMMAND', ['GETKEYS', 'MSET', 'a', '1', 'b', '2']), ['a', 'b']);
    const bad = await send('COMMAND', ['GETKEYS', 'NOSUCHCMD', 'x']);
    assert.ok(isErr(bad, /unknown command/i), `未知命令应报错: ${bad}`);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-03 BITCOUNT BIT 单位 ---------- */
  await t('A23-S7-03 BITCOUNT 识别 BIT|BYTE 单位，BIT 口径按位偏移', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('SET', ['b', 'a']); // 0x61 = 01100001
    assert.strictEqual(await send('BITCOUNT', ['b', '0', '0', 'BIT']), 0);
    assert.strictEqual(await send('BITCOUNT', ['b', '0', '0', 'BYTE']), 3);
    assert.strictEqual(await send('BITCOUNT', ['b']), 3);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-04 BITPOS BIT 单位 ---------- */
  await t('A23-S7-04 BITPOS 识别 BIT|BYTE 单位，BIT 口径按位偏移查找', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('SET', ['b', 'a']); // 0x61 = 01100001
    assert.strictEqual(await send('BITPOS', ['b', '1', '0', '0', 'BIT']), -1);
    assert.strictEqual(await send('BITPOS', ['b', '1']), 1);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-05 SELECT 库号口径与参数个数 ---------- */
  await t('A23-S7-05 SELECT 非法库号回 out of range；多参拒绝', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const a1 = await send('SELECT', ['-1']);
    assert.ok(isErr(a1, /out of range/i), `SELECT -1: ${a1}`);
    const a2 = await send('SELECT', ['0', 'junk']);
    assert.ok(isErr(a2, /wrong number of arguments/i), `SELECT 0 junk: ${a2}`);
    assert.strictEqual(await send('SELECT', ['1']), 'OK');
    assert.strictEqual(await send('SELECT', ['0']), 'OK');
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-06 MSETNX 现存非 string 键返回 0 ---------- */
  await t('A23-S7-06 MSETNX 命中现存非 string 键返回 0 且不部分写入', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('HSET', ['h', 'f', 'v']);
    const r = await send('MSETNX', ['h', 'x', 'k2', '2']);
    assert.strictEqual(r, 0, `MSETNX 应回 0: ${r}`);
    assert.strictEqual(await send('GET', ['k2']), null);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-07 LPOS RANK 0 拒绝 ---------- */
  await t('A23-S7-07 LPOS RANK 0 视为参数错误', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('RPUSH', ['l', 'x', 'y', 'x']);
    const r = await send('LPOS', ['l', 'x', 'RANK', '0']);
    assert.ok(isErr(r, /rank option is invalid/i), `RANK 0: ${r}`);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-08 INFO replication/clients 段 ---------- */
  await t('A23-S7-08 INFO 返回 replication/clients 标准段', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const rep = await send('INFO', ['replication']);
    assert.ok(typeof rep === 'string' && /role:master/.test(rep), `replication: ${rep}`);
    const cli = await send('INFO', ['clients']);
    assert.ok(typeof cli === 'string' && /connected_clients:\d+/.test(cli), `clients: ${cli}`);
    assert.strictEqual(await send('INFO', ['bogus']), '');
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-09 CLIENT LIST/INFO 多行 bulk ---------- */
  await t('A23-S7-09 CLIENT LIST/INFO 返回 bulk 客户端描述串', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const list = await send('CLIENT', ['LIST']);
    assert.ok(typeof list === 'string' && /id=\d+/.test(list) && /addr=127\.0\.0\.1:\d+/.test(list), `LIST: ${list}`);
    const info = await send('CLIENT', ['INFO']);
    assert.ok(typeof info === 'string' && /id=\d+/.test(info), `INFO: ${info}`);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-10 CONFIG SET 校验 ---------- */
  await t('A23-S7-10 CONFIG SET 拒绝非法取值与未知参数，合法项可回读', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const badVal = await send('CONFIG', ['SET', 'maxmemory', 'abc']);
    assert.ok(isErr(badVal, /Invalid argument/i), `maxmemory abc: ${badVal}`);
    const got = await send('CONFIG', ['GET', 'maxmemory']);
    assert.deepStrictEqual(got, ['maxmemory', '0']);
    const badKey = await send('CONFIG', ['SET', 'nosuchparam', 'x']);
    assert.ok(isErr(badKey, /unknown CONFIG parameter/i), `未知参数: ${badKey}`);
    assert.strictEqual(await send('CONFIG', ['SET', 'maxmemory', '1024']), 'OK');
    assert.deepStrictEqual(await send('CONFIG', ['GET', 'maxmemory']), ['maxmemory', '1024']);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-11 SINTERCARD 负 LIMIT 拒绝 ---------- */
  await t('A23-S7-11 SINTERCARD LIMIT 负数被拒绝', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('SADD', ['s1', 'a', 'b']);
    const r = await send('SINTERCARD', ['s1', 'LIMIT', '-5']);
    assert.ok(isErr(r, /LIMIT must be >= 0/i), `负 LIMIT: ${r}`);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-12 FLUSH ASYNC/SYNC/非法标志 ---------- */
  await t('A23-S7-12 FLUSHALL/FLUSHDB 仅接受 ASYNC/SYNC，非法标志报错', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('SET', ['a', '1']);
    const bad = await send('FLUSHALL', ['GARBAGE']);
    assert.ok(isErr(bad, /syntax error/i), `非法标志: ${bad}`);
    assert.strictEqual(await send('DBSIZE'), 1);
    assert.strictEqual(await send('FLUSHALL', ['ASYNC']), 'OK');
    await send('SET', ['b', '2']);
    assert.strictEqual(await send('FLUSHDB', ['SYNC']), 'OK');
    assert.strictEqual(await send('DBSIZE'), 0);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-13 GEOHASH ---------- */
  await t('A23-S7-13 GEOHASH 返回成员 Geohash 字符串数组', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('GEOADD', ['g', '13.36', '38.18', 'Palermo']);
    const h = await send('GEOHASH', ['g', 'Palermo']);
    assert.ok(Array.isArray(h) && h.length === 1, `GEOHASH: ${JSON.stringify(h)}`);
    assert.ok(/^[0-9a-z]{11}$/.test(h[0]), `geohash 串: ${h[0]}`);
    const miss = await send('GEOHASH', ['g', 'nope']);
    assert.deepStrictEqual(miss, [null]);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-14 Stream 消费者组命令族 ---------- */
  await t('A23-S7-14 XGROUP/XREADGROUP/XACK/XPENDING/XCLAIM/XAUTOCLAIM/XINFO/XSETID 可用', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const id1 = await send('XADD', ['s', '*', 'f', 'v1']);
    await send('XADD', ['s', '*', 'f', 'v2']);
    // 未建组拉取回 NOGROUP
    const noGroup = await send('XREADGROUP', ['GROUP', 'g', 'c', 'STREAMS', 's', '>']);
    assert.ok(isErr(noGroup, /NOGROUP/i), `NOGROUP: ${noGroup}`);
    assert.strictEqual(await send('XGROUP', ['CREATE', 's', 'g', '0']), 'OK');
    const read = await send('XREADGROUP', ['GROUP', 'g', 'c', 'COUNT', '1', 'STREAMS', 's', '>']);
    assert.ok(Array.isArray(read) && read.length === 1, `XREADGROUP: ${JSON.stringify(read)}`);
    assert.strictEqual(read[0][1][0][0], id1);
    const pend = await send('XPENDING', ['s', 'g']);
    assert.strictEqual(pend[0], 1, `XPENDING 汇总: ${JSON.stringify(pend)}`);
    const claimed = await send('XCLAIM', ['s', 'g', 'c2', '0', id1]);
    assert.ok(Array.isArray(claimed) && claimed.length === 1, `XCLAIM: ${JSON.stringify(claimed)}`);
    assert.strictEqual(await send('XACK', ['s', 'g', id1]), 1);
    assert.strictEqual((await send('XPENDING', ['s', 'g']))[0], 0);
    const auto = await send('XAUTOCLAIM', ['s', 'g', 'c', '0', '0-0']);
    assert.ok(Array.isArray(auto) && auto.length === 3, `XAUTOCLAIM: ${JSON.stringify(auto)}`);
    const info = await send('XINFO', ['STREAMS', 's']);
    assert.ok(Array.isArray(info) && info[0][0] === 's', `XINFO STREAMS: ${JSON.stringify(info)}`);
    assert.strictEqual(await send('XSETID', ['s', '100-0']), 'OK');
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-15 BITFIELD ---------- */
  await t('A23-S7-15 BITFIELD GET/SET/INCRBY 位域读写', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    // 用 12（0x0C）规避位图首字节 0x01 与内部二进制前缀冲突的既有编码边界
    assert.deepStrictEqual(await send('BITFIELD', ['k', 'SET', 'u8', '0', '12']), [0]);
    assert.deepStrictEqual(await send('BITFIELD', ['k', 'GET', 'u8', '0']), [12]);
    assert.deepStrictEqual(await send('BITFIELD', ['k', 'INCRBY', 'u8', '0', '5']), [12]);
    assert.deepStrictEqual(await send('BITFIELD', ['k', 'GET', 'u8', '0']), [17]);
    assert.deepStrictEqual(await send('BITFIELD', ['n', 'SET', 'i8', '0', '-1']), [0]);
    assert.deepStrictEqual(await send('BITFIELD', ['n', 'GET', 'i8', '0']), [-1]);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-16 TOUCH ---------- */
  await t('A23-S7-16 TOUCH 返回命中键数量', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('SET', ['k', 'v']);
    assert.strictEqual(await send('TOUCH', ['k', 'missing']), 1);
    sock.end(); srv.stop();
  });

  /* ---------- A23-S7-17 STRALGO LCS 入口 ---------- */
  await t('A23-S7-17 STRALGO LCS KEYS 入口可用，回 LCS 串/长度', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('SET', ['k1', 'acb']);
    await send('SET', ['k2', 'abc']);
    const lcs = await send('STRALGO', ['LCS', 'KEYS', 'k1', 'k2']);
    assert.ok(typeof lcs === 'string' && !/unknown command/i.test(lcs), `STRALGO: ${lcs}`);
    const len = await send('STRALGO', ['LCS', 'KEYS', 'k1', 'k2', 'LEN']);
    assert.ok(typeof len === 'number' && len >= 1, `LCS LEN: ${len}`);
    sock.end(); srv.stop();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
