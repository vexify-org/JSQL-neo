/* audit20 S7 Redis 线协议与命令簇回归测试（A20-S7-01..16）
 *
 * S7-01 [P2] WATCH 乐观锁覆盖原地写路径（HDEL/LREM/ZREM/LPOP/RPOP）；
 * S7-02 [P2] MULTI/EXEC 内入队的 SELECT 持久化连接库号；
 * S7-03 [P3] CLIENT SETNAME/GETNAME/ID 状态跟踪；
 * S7-04 [P3] HELLO 回服务信息数组，无参数默认 RESP2；
 * S7-05 [P3] SET EX/PX 过期时间严格十进制整数，拒绝前导 '+'；
 * S7-06 [P3] PubSub 命令簇（SUBSCRIBE/PSUBSCRIBE/UNSUBSCRIBE/PUBLISH/PUBSUB）；
 * S7-07 [P3] Lua 脚本命令簇（EVAL/EVALSHA/SCRIPT LOAD/EXISTS/FLUSH）；
 * S7-08 [P3] Bitmap 命令簇（SETBIT/GETBIT/BITCOUNT/BITOP/BITPOS）；
 * S7-09 [P3] HyperLogLog 命令簇（PFADD/PFCOUNT/PFMERGE）；
 * S7-10 [P3] Geo 命令簇（GEOADD/GEODIST/GEOPOS/GEOSEARCH）；
 * S7-11 [P3] Streams 命令簇（XADD/XRANGE/XREVRANGE/XLEN/XREAD/XDEL/XTRIM）；
 * S7-12 [P3] Set 聚合/随机/批量判定/游标扫描；
 * S7-13 [P3] ZSet 聚合/弹出/随机/字典序/范围删除；
 * S7-14 [P3] String 命令/选项缺口（SETEX/PSETEX/GETEX/EXAT/PXAT/SET GET/SUBSTR/LCS）；
 * S7-15 [P3] Hash/List 命令缺口（HMGET/HINCRBYFLOAT/HSCAN/HRANDFIELD/LSET/LPOS/LTRIM/LMOVE/BLPOP/BRPOP）；
 * S7-16 [P3] 键级持久化/拷贝/移动/排序/随机键/时间命令（DUMP/RESTORE/COPY/MOVE/SORT/RANDOMKEY/TIME/LASTSAVE）。
 */
const assert = require('assert');
const net = require('net');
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

let portSeq = 3840;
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
        const parts = [String(cmd), ...args.map(String)];
        let f = '*' + parts.length + '\r\n';
        for (const p of parts) { const b = Buffer.from(p); f += '$' + b.length + '\r\n' + b.toString() + '\r\n'; }
        waiters.push(w); sock.write(f);
      });
    }
  });
}
async function ioRedis(port) {
  const c = new Redis({ host: '127.0.0.1', port, lazyConnect: true, maxRetriesPerRequest: 1, retryStrategy: () => null });
  await c.connect();
  return c;
}

(async () => {
  /* ---------- S7-01 WATCH 原地写路径版本 bump ---------- */
  if (Redis) {
    await t('A20-S7-01 WATCH：HDEL/LREM/ZREM/LPOP/RPOP 被改写后 EXEC 中止（null）', async () => {
      const { srv, port } = await startRedis();
      const A = await ioRedis(port), B = await ioRedis(port);
      const cases = [
        { key: 'wh', seed: () => B.hset('wh', 'f1', '1', 'f2', '2'), mutate: () => B.hdel('wh', 'f1') },
        { key: 'wl', seed: () => B.rpush('wl', 'a', 'b', 'c'), mutate: () => B.lrem('wl', 1, 'b') },
        { key: 'wz', seed: () => B.zadd('wz', 1, 'a', 2, 'b'), mutate: () => B.zrem('wz', 'a') },
        { key: 'wl2', seed: () => B.rpush('wl2', 'a', 'b', 'c'), mutate: () => B.lpop('wl2') },
        { key: 'wl3', seed: () => B.rpush('wl3', 'a', 'b', 'c'), mutate: () => B.rpop('wl3') },
      ];
      for (const c of cases) {
        await B.flushdb(); await c.seed(); await A.watch(c.key); await c.mutate();
        const rep = await A.multi().set('probe', 'newval').exec();
        assert.strictEqual(rep, null, `键 ${c.key} 事务未中止: ${JSON.stringify(rep)}`);
        await A.unwatch();
      }
      // 对照：SET 写路径本就中止
      await B.flushdb(); await B.set('ws', '1'); await A.watch('ws'); await B.set('ws', '2');
      const rep = await A.multi().set('probe', 'x').exec();
      assert.strictEqual(rep, null, 'SET 对照事务应中止');
      await A.disconnect(); await B.disconnect(); srv.stop();
    });
  } else {
    console.log('[skip] S7-01 ioredis 驱动不在 NODE_PATH');
  }

  /* ---------- S7-02 事务内 SELECT 持久化 ---------- */
  if (Redis) {
    await t('A20-S7-02 MULTI/EXEC 内 SELECT 生效，EXEC 后连接留在 db1', async () => {
      const { srv, port } = await startRedis();
      const r = await ioRedis(port);
      await r.set('d0', 'x');
      const exec = await r.multi().select(1).set('d1', 'y').exec();
      assert.strictEqual(exec.length, 2);
      assert.deepStrictEqual(exec.map(x => x[1]), ['OK', 'OK']);
      assert.strictEqual(await r.get('d1'), 'y');
      assert.strictEqual(await r.get('d0'), null);
      await r.select(0);
      assert.strictEqual(await r.get('d1'), null);
      await r.disconnect(); srv.stop();
    });
  } else {
    console.log('[skip] S7-02 ioredis 驱动不在 NODE_PATH');
  }

  /* ---------- S7-03 CLIENT 名字/ID ---------- */
  await t('A20-S7-03 CLIENT GETNAME 未设置回 nil；SETNAME 后回名字；ID 回整数', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    assert.strictEqual(await send('CLIENT', ['GETNAME']), null);
    assert.strictEqual(await send('CLIENT', ['SETNAME', 'myconn']), 'OK');
    assert.strictEqual(await send('CLIENT', ['GETNAME']), 'myconn');
    const id = await send('CLIENT', ['ID']);
    assert.ok(typeof id === 'number' && Number.isInteger(id) && id > 0, `CLIENT ID=${id}`);
    sock.end(); srv.stop();
  });

  /* ---------- S7-04 HELLO 回复形状 ---------- */
  await t('A20-S7-04 HELLO 2/无参 回服务信息数组；HELLO 3 回 NOPROTO', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const h2 = await send('HELLO', ['2']);
    assert.ok(Array.isArray(h2), `HELLO 2 应回数组: ${JSON.stringify(h2)}`);
    assert.strictEqual(h2[0], 'server');
    assert.strictEqual(h2[2], 'version');
    assert.strictEqual(h2[4], 'proto');
    assert.strictEqual(h2[5], 2);
    assert.ok(h2.includes('master'));
    const h0 = await send('HELLO', []);
    assert.ok(Array.isArray(h0) && h0[5] === 2, `无参 HELLO 应默认 proto2: ${JSON.stringify(h0)}`);
    const h3 = await send('HELLO', ['3']);
    assert.ok(h3 instanceof Error && /NOPROTO/.test(h3.message), `HELLO 3=${h3}`);
    sock.end(); srv.stop();
  });

  /* ---------- S7-05 SET EX/PX 拒绝前导 '+' ---------- */
  await t('A20-S7-05 SET EX/PX 拒绝前导 +（与 EXPIRE 同口径严格整数）', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const ex = await send('SET', ['k', 'v', 'EX', '+10']);
    assert.ok(ex instanceof Error && /integer|expire/i.test(ex.message), `EX +10=${ex}`);
    const px = await send('SET', ['k2', 'v2', 'PX', '+1000']);
    assert.ok(px instanceof Error && /integer|expire/i.test(px.message), `PX +1000=${px}`);
    // 正常正整数仍可用
    assert.strictEqual(await send('SET', ['k3', 'v', 'EX', '10']), 'OK');
    const ttl = await send('TTL', ['k3']);
    assert.ok(ttl > 0 && ttl <= 10, `TTL=${ttl}`);
    sock.end(); srv.stop();
  });

  /* ---------- S7-06 PubSub ---------- */
  await t('A20-S7-06 SUBSCRIBE/PSUBSCRIBE/PUBLISH/PUBSUB 路由与投递', async () => {
    const { srv, port } = await startRedis();
    const A = await rawClient(port), B = await rawClient(port);
    assert.deepStrictEqual(await A.send('SUBSCRIBE', ['ch']), ['subscribe', 'ch', 1]);
    assert.deepStrictEqual(await A.send('PSUBSCRIBE', ['news.*']), ['psubscribe', 'news.*', 2]);
    assert.strictEqual(await B.send('PUBLISH', ['ch', 'hello']), 1);
    assert.strictEqual(await B.send('PUBLISH', ['news.abc', 'hi']), 1);
    await sleep(80);
    const pushed = A.drain();
    assert.deepStrictEqual(pushed[0], ['message', 'ch', 'hello']);
    assert.deepStrictEqual(pushed[1], ['pmessage', 'news.*', 'news.abc', 'hi']);
    assert.deepStrictEqual(await B.send('PUBSUB', ['CHANNELS']), ['ch']);
    assert.deepStrictEqual(await B.send('PUBSUB', ['NUMSUB', 'ch']), ['ch', 1]);
    assert.deepStrictEqual(await A.send('UNSUBSCRIBE', ['ch']), ['unsubscribe', 'ch', 1]);
    assert.deepStrictEqual(await A.send('PUNSUBSCRIBE', ['news.*']), ['punsubscribe', 'news.*', 0]);
    A.sock.end(); B.sock.end(); srv.stop();
  });

  /* ---------- S7-07 Lua 脚本注册表 ---------- */
  await t('A20-S7-07 SCRIPT LOAD/EXISTS/FLUSH；EVALSHA 未知脚本 NOSCRIPT；EVAL 非 unknown command', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const sha = await send('SCRIPT', ['LOAD', 'return 1']);
    assert.ok(/^[0-9a-f]{40}$/.test(sha), `SCRIPT LOAD sha=${sha}`);
    assert.deepStrictEqual(await send('SCRIPT', ['EXISTS', sha, 'deadbeef']), [1, 0]);
    assert.strictEqual(await send('SCRIPT', ['FLUSH']), 'OK');
    assert.deepStrictEqual(await send('SCRIPT', ['EXISTS', sha]), [0]);
    const ns = await send('EVALSHA', ['deadbeef', '0']);
    assert.ok(ns instanceof Error && /NOSCRIPT/.test(ns.message), `EVALSHA 未知=${ns}`);
    const ev = await send('EVAL', ['return 1', '0']);
    assert.ok(ev instanceof Error && !/unknown command/.test(ev.message), `EVAL=${ev}`);
    sock.end(); srv.stop();
  });

  /* ---------- S7-08 Bitmap ---------- */
  await t('A20-S7-08 SETBIT/GETBIT/BITCOUNT/BITOP/BITPOS 位图读写与运算', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    assert.strictEqual(await send('SETBIT', ['b', '0', '1']), 0);
    assert.strictEqual(await send('SETBIT', ['b', '7', '1']), 0);
    assert.strictEqual(await send('GETBIT', ['b', '0']), 1);
    assert.strictEqual(await send('GETBIT', ['b', '3']), 0);
    assert.strictEqual(await send('BITCOUNT', ['b']), 2);
    assert.strictEqual(await send('BITOP', ['AND', 'dst', 'b', 'b']), 1);
    assert.strictEqual(await send('GETBIT', ['dst', '7']), 1);
    assert.strictEqual(await send('BITPOS', ['b', '1']), 0);
    assert.strictEqual(await send('BITPOS', ['b', '0']), 1);
    sock.end(); srv.stop();
  });

  /* ---------- S7-09 HyperLogLog ---------- */
  await t('A20-S7-09 PFADD/PFCOUNT/PFMERGE 基数统计与合并', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    assert.strictEqual(await send('PFADD', ['h', 'a', 'b', 'c']), 1);
    assert.strictEqual(await send('PFADD', ['h', 'a']), 0);
    assert.strictEqual(await send('PFCOUNT', ['h']), 3);
    assert.strictEqual(await send('PFMERGE', ['out', 'h']), 'OK');
    assert.strictEqual(await send('PFCOUNT', ['out']), 3);
    sock.end(); srv.stop();
  });

  /* ---------- S7-10 Geo ---------- */
  await t('A20-S7-10 GEOADD/GEOPOS/GEODIST/GEOSEARCH 坐标写入与半径检索', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    assert.strictEqual(await send('GEOADD', ['g', '116.40', '39.90', 'beijing']), 1);
    assert.strictEqual(await send('GEOADD', ['g', '121.47', '31.23', 'shanghai']), 1);
    const pos = await send('GEOPOS', ['g', 'beijing']);
    assert.deepStrictEqual(pos[0], ['116.4', '39.9']);
    const dist = await send('GEODIST', ['g', 'beijing', 'shanghai', 'km']);
    const d = Number(dist);
    assert.ok(d > 900 && d < 1200, `距离=${dist}`);
    const near = await send('GEOSEARCH', ['g', 'FROMMEMBER', 'beijing', 'BYRADIUS', '1000', 'km']);
    assert.deepStrictEqual(near, ['beijing']);
    sock.end(); srv.stop();
  });

  /* ---------- S7-11 Streams ---------- */
  await t('A20-S7-11 XADD/XRANGE/XREVRANGE/XLEN/XREAD/XDEL/XTRIM 消息流', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const id1 = await send('XADD', ['s', '*', 'v', '1']);
    const id2 = await send('XADD', ['s', '*', 'v', '2']);
    // XADD * 的毫秒部分取当前时钟：同一毫秒内序号递增，跨毫秒则序号重置为 0。
    // 原断言固定要求两条都为同一毫秒（-0 / -1），在毫秒边界上会偶发失败。
    const [ms1, seq1] = String(id1).split('-').map(Number);
    const [ms2, seq2] = String(id2).split('-').map(Number);
    assert.ok(seq1 === 0 && Number.isFinite(ms1) && Number.isFinite(seq2) &&
      (ms2 > ms1 || (ms2 === ms1 && seq2 === 1)), `ids=${id1},${id2}`);
    const xr = await send('XRANGE', ['s', '-', '+']);
    assert.strictEqual(xr.length, 2);
    assert.deepStrictEqual(xr[0][1], ['v', '1']);
    const xrev = await send('XREVRANGE', ['s', '+', '-']);
    assert.strictEqual(xrev.length, 2);
    assert.deepStrictEqual(xrev[0][1], ['v', '2']);
    assert.strictEqual(await send('XLEN', ['s']), 2);
    assert.strictEqual(await send('XREAD', ['COUNT', '1', 'STREAMS', 's', '$']), null);
    assert.strictEqual(await send('XDEL', ['s', id1]), 1);
    assert.strictEqual(await send('XLEN', ['s']), 1);
    assert.strictEqual(await send('XTRIM', ['s', 'MAXLEN', '10']), 0);
    sock.end(); srv.stop();
  });

  /* ---------- S7-12 Set 聚合/随机/批量/扫描 ---------- */
  await t('A20-S7-12 SINTERSTORE/SUNIONSTORE/SDIFFSTORE/SINTERCARD/SPOP/SRANDMEMBER/SMISMEMBER/SSCAN', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('SADD', ['a', '1', '2', '3']);
    await send('SADD', ['b', '2', '3', '4']);
    assert.strictEqual(await send('SINTERSTORE', ['dst', 'a', 'b']), 2);
    assert.deepStrictEqual((await send('SMEMBERS', ['dst'])).sort(), ['2', '3']);
    assert.strictEqual(await send('SUNIONSTORE', ['u', 'a', 'b']), 4);
    assert.strictEqual(await send('SDIFFSTORE', ['d', 'a', 'b']), 1);
    assert.strictEqual(await send('SINTERCARD', ['a', 'b']), 2);
    const pop = await send('SPOP', ['a']);
    assert.ok(['1', '2', '3'].includes(pop));
    const rand = await send('SRANDMEMBER', ['b']);
    assert.ok(['2', '3', '4'].includes(rand));
    assert.deepStrictEqual(await send('SMISMEMBER', ['b', '2', '9']), [1, 0]);
    const scan = await send('SSCAN', ['b', '0']);
    assert.strictEqual(scan[0], '0');
    assert.ok(Array.isArray(scan[1]) && scan[1].length === 3);
    sock.end(); srv.stop();
  });

  /* ---------- S7-13 ZSet 聚合/弹出/随机/字典序/范围删除 ---------- */
  await t('A20-S7-13 ZUNIONSTORE/ZINTERSTORE/ZDIFFSTORE/ZPOPMIN/ZPOPMAX/ZMSCORE/ZRANGEBYLEX 等', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('ZADD', ['z', '1', 'm1', '2', 'm2', '3', 'm3']);
    await send('ZADD', ['z2', '2', 'm2', '4', 'm4']);
    assert.strictEqual(await send('ZUNIONSTORE', ['zu', '2', 'z', 'z2']), 4);
    assert.strictEqual(await send('ZINTERSTORE', ['zi', '2', 'z', 'z2']), 1);
    assert.strictEqual(await send('ZDIFFSTORE', ['zd', '2', 'z', 'z2']), 2);
    const popmin = await send('ZPOPMIN', ['z']);
    assert.deepStrictEqual(popmin, ['m1', '1']);
    const popmax = await send('ZPOPMAX', ['z2']);
    assert.deepStrictEqual(popmax, ['m4', '4']);
    assert.deepStrictEqual(await send('ZMSCORE', ['z', 'm2', 'xx']), ['2', null]);
    const rand = await send('ZRANDMEMBER', ['z']);
    assert.ok(['m2', 'm3'].includes(rand));
    assert.deepStrictEqual(await send('ZRANGEBYLEX', ['z', '-', '+']), ['m2', 'm3']);
    const rev = await send('ZREVRANGEBYSCORE', ['z', '10', '0']);
    assert.deepStrictEqual(rev, ['m3', 'm2']);
    assert.strictEqual(await send('ZREMRANGEBYRANK', ['z', '0', '1']), 2);
    await send('ZADD', ['z3', '1', 'a', '2', 'b', '3', 'c']);
    assert.strictEqual(await send('ZREMRANGEBYSCORE', ['z3', '0', '1']), 1);
    assert.strictEqual(await send('ZREMRANGEBYLEX', ['z3', '-', '+']), 2);
    sock.end(); srv.stop();
  });

  /* ---------- S7-14 String 命令/选项 ---------- */
  await t('A20-S7-14 SETEX/PSETEX/GETEX/EXAT/PXAT/SET GET/SUBSTR/LCS', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    assert.strictEqual(await send('SETEX', ['k', '10', 'x']), 'OK');
    assert.strictEqual(await send('GET', ['k']), 'x');
    assert.strictEqual(await send('PSETEX', ['k2', '1000', 'y']), 'OK');
    assert.strictEqual(await send('GETEX', ['k', 'PERSIST']), 'x');
    assert.strictEqual(await send('TTL', ['k']), -1);
    assert.strictEqual(await send('SET', ['k3', 'v', 'EXAT', '1893456000']), 'OK');
    assert.strictEqual(await send('SET', ['k4', 'v', 'PXAT', '1893456000000']), 'OK');
    await send('SET', ['old', 'before']);
    assert.strictEqual(await send('SET', ['old', 'after', 'GET']), 'before');
    assert.strictEqual(await send('GET', ['old']), 'after');
    assert.strictEqual(await send('SUBSTR', ['old', '0', '2']), 'aft');
    await send('SET', ['a1', 'abcdef']);
    await send('SET', ['b1', 'abcxyz']);
    assert.strictEqual(await send('LCS', ['a1', 'b1']), 'abc');
    assert.strictEqual(await send('LCS', ['a1', 'b1', 'LEN']), 3);
    sock.end(); srv.stop();
  });

  /* ---------- S7-15 Hash/List 命令 ---------- */
  await t('A20-S7-15 HMGET/HINCRBYFLOAT/HSCAN/HRANDFIELD/LSET/LPOS/LTRIM/LMOVE/BLPOP/BRPOP', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('HSET', ['h', 'f1', '1', 'f2', '2']);
    assert.deepStrictEqual(await send('HMGET', ['h', 'f1', 'nope']), ['1', null]);
    assert.strictEqual(await send('HINCRBYFLOAT', ['h', 'f1', '1.5']), '2.5');
    const hscan = await send('HSCAN', ['h', '0']);
    assert.strictEqual(hscan[0], '0');
    assert.ok(hscan[1].includes('f1'));
    const rf = await send('HRANDFIELD', ['h']);
    assert.ok(['f1', 'f2'].includes(rf));
    await send('RPUSH', ['l', 'a', 'b', 'c']);
    assert.strictEqual(await send('LSET', ['l', '0', 'x']), 'OK');
    assert.strictEqual(await send('LPOS', ['l', 'b']), 1);
    assert.strictEqual(await send('LTRIM', ['l', '0', '1']), 'OK');
    assert.deepStrictEqual(await send('LRANGE', ['l', '0', '-1']), ['x', 'b']);
    assert.strictEqual(await send('LMOVE', ['l', 'l2', 'LEFT', 'RIGHT']), 'x');
    assert.deepStrictEqual(await send('LRANGE', ['l2', '0', '-1']), ['x']);
    // 阻塞弹出：非空立即回 [key, element]
    await send('RPUSH', ['l3', 'z']);
    assert.deepStrictEqual(await send('BLPOP', ['l3', '1']), ['l3', 'z']);
    assert.deepStrictEqual(await send('BRPOP', ['l3', '1']), null);
    sock.end(); srv.stop();
  });

  /* ---------- S7-16 键级/时间命令 ---------- */
  await t('A20-S7-16 DUMP/RESTORE/COPY/MOVE/SORT/RANDOMKEY/TIME/LASTSAVE', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('SET', ['k', 'v']);
    const dump = await send('DUMP', ['k']);
    assert.ok(typeof dump === 'string' && dump.includes('"v"'), `DUMP=${dump}`);
    assert.strictEqual(await send('RESTORE', ['k9', '0', dump]), 'OK');
    assert.strictEqual(await send('GET', ['k9']), 'v');
    assert.strictEqual(await send('COPY', ['k', 'k10']), 1);
    assert.strictEqual(await send('GET', ['k10']), 'v');
    assert.strictEqual(await send('MOVE', ['k', '1']), 1);
    assert.strictEqual(await send('GET', ['k']), null);
    await send('SELECT', ['1']);
    assert.strictEqual(await send('GET', ['k']), 'v');
    await send('SELECT', ['0']);
    await send('SADD', ['set', '3', '1', '2']);
    assert.deepStrictEqual(await send('SORT', ['set']), ['1', '2', '3']);
    const rk = await send('RANDOMKEY', []);
    assert.ok(['k9', 'k10', 'set'].includes(rk), `RANDOMKEY=${rk}`);
    const time = await send('TIME', []);
    assert.ok(Array.isArray(time) && time.length === 2 && Number(time[0]) > 0, `TIME=${JSON.stringify(time)}`);
    const ls = await send('LASTSAVE', []);
    assert.ok(typeof ls === 'number' && ls > 0, `LASTSAVE=${ls}`);
    sock.end(); srv.stop();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
