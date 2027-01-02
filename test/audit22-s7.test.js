/* audit22 S7 Redis 线协议 / 命令语义回归测试（A22-S7-01..18，剔除 05 去重条目）
 *
 * A22-S7-01 ZRANGEBYLEX/ZREMRANGEBYLEX 无前缀纯串边界整串参与比较；
 * A22-S7-02 XADD 重复/更旧条目 ID 报错，不重复/乱序落库；
 * A22-S7-03 PFCOUNT 多键返回并集基数；
 * A22-S7-04 SET GET 与 NX/XX/KEEPTTL/过期选项互斥；
 * A22-S7-06 GEOADD 经纬度范围校验，越界拒绝落库；
 * A22-S7-07 SORT BY/GET 外部键权重排序与外部键取值；
 * A22-S7-08 XREAD BLOCK 选项被识别，超时/新条目后异步回包；
 * A22-S7-09 GEOADD 参数三三成对，返回新增成员数；
 * A22-S7-10 GETEX 过期选项与 PERSIST 互斥；
 * A22-S7-11 ZPOPMIN/ZPOPMAX 负 count 报错；
 * A22-S7-12 CONFIG GET 重叠通配模式按配置名去重；
 * A22-S7-13 HEXISTS/HGET 仅自有属性判定，原型链继承名不泄漏；
 * A22-S7-14 GEOSEARCH 必须指定 BYRADIUS/BYBOX，WITHDIST/ASC/DESC/COUNT 生效；
 * A22-S7-15 BLPOP/BRPOP timeout 0 无限阻塞、正数超时按原值等待，不截断 5s；
 * A22-S7-16 ACL 命令族（WHOAMI/LIST/GETUSER/SETUSER/DELUSER/CAT）；
 * A22-S7-17 订阅模式连接状态锁，模式内仅允许订阅/退订/PING/QUIT；
 * A22-S7-18 XREAD STREAMS 键名与 ID 数量不成对时报参数错误。
 *
 * 仅使用 Node 内置模块 + 本仓库源码；裸 RESP2 客户端，端口动态分配，用后即停。
 */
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
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let portSeq = 3940;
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
  let buf = Buffer.alloc(0);
  const waiters = []; const pushed = [];
  const sock = net.connect(port, '127.0.0.1');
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
  function send(cmd, args = []) {
    return new Promise((w) => {
      const parts = [String(cmd), ...args.map(String)];
      let f = '*' + parts.length + '\r\n';
      for (const p of parts) { const b = Buffer.from(p); f += '$' + b.length + '\r\n' + b.toString() + '\r\n'; }
      if (pushed.length) return w(pushed.shift());
      waiters.push(w); sock.write(f);
    });
  }
  function pendingCount() { return pushed.length; }
  return new Promise((resolve) => sock.on('connect', () => resolve({ sock, send, pendingCount })));
}

(async () => {
  /* ---------- S7-01 字典序纯串边界 ---------- */
  await t('A22-S7-01 ZRANGEBYLEX 纯串按闭区间整串比较；[ / ( 前缀不受影响', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('ZADD', ['z', '1', 'a', '2', 'b', '3', 'c']);
    assert.deepStrictEqual(await send('ZRANGEBYLEX', ['z', 'a', 'c']), ['a', 'b', 'c']);
    assert.deepStrictEqual(await send('ZRANGEBYLEX', ['z', '[a', '[c']), ['a', 'b', 'c']);
    assert.deepStrictEqual(await send('ZRANGEBYLEX', ['z', '(a', 'c']), ['b', 'c']);
    assert.deepStrictEqual(await send('ZRANGEBYLEX', ['z', 'a', '(b']), ['a']);
    // ZREMRANGEBYLEX 共用解析器：纯串边界不应被剥首字符
    await send('ZADD', ['z2', '1', 'x', '2', 'y']);
    assert.strictEqual(await send('ZREMRANGEBYLEX', ['z2', 'x', 'y']), 2);
    assert.deepStrictEqual(await send('ZRANGEBYLEX', ['z2', '-', '+']), []);
    sock.end(); srv.stop();
  });

  /* ---------- S7-02 XADD ID 校验 ---------- */
  await t('A22-S7-02 XADD 重复/更旧 ID 报错，流内不出现重复/乱序条目', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    assert.strictEqual(await send('XADD', ['s', '100-1', 'f', 'v1']), '100-1');
    const dup = await send('XADD', ['s', '100-1', 'f', 'v2']);
    assert.ok(dup instanceof Error && /equal or smaller/.test(dup.message), `dup=${dup}`);
    const older = await send('XADD', ['s', '99-0', 'f', 'v3']);
    assert.ok(older instanceof Error && /equal or smaller/.test(older.message), `older=${older}`);
    const range = await send('XRANGE', ['s', '-', '+']);
    assert.strictEqual(range.length, 1);
    assert.deepStrictEqual(range[0], ['100-1', ['f', 'v1']]);
    // 更大 ID 正常落库
    assert.strictEqual(await send('XADD', ['s', '101-0', 'f', 'v4']), '101-0');
    sock.end(); srv.stop();
  });

  /* ---------- S7-03 PFCOUNT 多键并集 ---------- */
  await t('A22-S7-03 PFCOUNT 多键返回并集基数（h1∪h2 = 3）', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('PFADD', ['h1', 'a', 'b']);
    await send('PFADD', ['h2', 'b', 'c']);
    assert.strictEqual(await send('PFCOUNT', ['h1']), 2);
    assert.strictEqual(await send('PFCOUNT', ['h1', 'h2']), 3);
    assert.strictEqual(await send('PFCOUNT', ['h2']), 2);
    sock.end(); srv.stop();
  });

  /* ---------- S7-04 SET GET 互斥选项 ---------- */
  await t('A22-S7-04 SET GET 与 NX/XX/KEEPTTL/EX/PX/EXAT/PXAT 共存报错', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('SET', ['k', 'v']);
    for (const combo of [['GET', 'EX', '10'], ['XX', 'GET'], ['NX', 'GET'], ['GET', 'PX', '1000'], ['GET', 'KEEPTTL']]) {
      const r = await send('SET', ['k', 'v2', ...combo]);
      assert.ok(r instanceof Error && /syntax error/.test(r.message), `${combo.join(' ')} => ${r}`);
    }
    // 合法 SET ... GET 仍回旧值（回归保护）
    assert.strictEqual(await send('SET', ['k', 'v3', 'GET']), 'v');
    assert.strictEqual(await send('GET', ['k']), 'v3');
    sock.end(); srv.stop();
  });

  /* ---------- S7-06 GEOADD 坐标范围 ---------- */
  await t('A22-S7-06 GEOADD 经度 [-180,180]、纬度 [-90,90]，越界拒绝落库', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const badLon = await send('GEOADD', ['g', '200', '90', 'x']);
    assert.ok(badLon instanceof Error && /longitude,latitude pair/.test(badLon.message), `badLon=${badLon}`);
    const badLat = await send('GEOADD', ['g', '10', '95', 'y']);
    assert.ok(badLat instanceof Error && /longitude,latitude pair/.test(badLat.message), `badLat=${badLat}`);
    assert.deepStrictEqual(await send('GEOPOS', ['g', 'x']), [null]);
    // 合法边界坐标可落库
    assert.strictEqual(await send('GEOADD', ['g', '-180', '-90', 'p1']), 1);
    assert.strictEqual(await send('GEOADD', ['g', '180', '90', 'p2']), 1);
    sock.end(); srv.stop();
  });

  /* ---------- S7-07 SORT BY/GET 外部键 ---------- */
  await t('A22-S7-07 SORT BY 外部键权重排序；GET 回外部键值/GET # 回元素', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('RPUSH', ['l', 'a', 'b']);
    await send('SET', ['weight_a', '2']);
    await send('SET', ['weight_b', '1']);
    assert.deepStrictEqual(await send('SORT', ['l', 'BY', 'weight_*']), ['b', 'a']);
    assert.deepStrictEqual(await send('SORT', ['l', 'GET', 'weight_*']), ['2', '1']);
    assert.deepStrictEqual(await send('SORT', ['l', 'GET', '#']), ['a', 'b']);
    // BY + GET 组合：按权重排序后回外部键值
    assert.deepStrictEqual(await send('SORT', ['l', 'BY', 'weight_*', 'GET', 'weight_*']), ['1', '2']);
    sock.end(); srv.stop();
  });

  /* ---------- S7-08 XREAD BLOCK ---------- */
  await t('A22-S7-08 XREAD BLOCK 被识别：超时回 nil；新条目到达后唤醒回包', async () => {
    const { srv, port } = await startRedis();
    const A = await rawClient(port);
    // 空流 + BLOCK 100ms：超时后回 nil，不报 syntax error
    const nil = await A.send('XREAD', ['BLOCK', '100', 'STREAMS', 's', '$']);
    assert.strictEqual(nil, null);
    // 阻塞读等待新条目：另一连接 XADD 后被唤醒
    await A.send('XADD', ['s', '*', 'f', 'v']);
    const B = await rawClient(port);
    const pending = A.send('XREAD', ['BLOCK', '5000', 'STREAMS', 's', '$']);
    await sleep(30);
    await B.send('XADD', ['s', '*', 'f', 'v2']);
    const woke = await pending;
    assert.ok(Array.isArray(woke) && woke.length === 1, `woke=${JSON.stringify(woke)}`);
    assert.strictEqual(woke[0][0], 's');
    assert.strictEqual(woke[0][1][0][1][1], 'v2');
    A.sock.end(); B.sock.end(); srv.stop();
  });

  /* ---------- S7-09 GEOADD 孤参数/新增计数 ---------- */
  await t('A22-S7-09 GEOADD 尾部孤参报错；返回新增成员数（更新不计入）', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const trailing = await send('GEOADD', ['g1', '10', '20', 'm1', '30']);
    assert.ok(trailing instanceof Error && /wrong number of arguments/.test(trailing.message), `trailing=${trailing}`);
    await send('GEOADD', ['g2', '13.361', '38.115', 'p', '15.08', '37.5', 'c']);
    assert.strictEqual(await send('GEOADD', ['g2', '13.5', '38.2', 'p']), 0);
    assert.strictEqual(await send('GEOADD', ['g2', '13.5', '38.2', 'p2']), 1);
    sock.end(); srv.stop();
  });

  /* ---------- S7-10 GETEX 互斥选项 ---------- */
  await t('A22-S7-10 GETEX 过期选项与 PERSIST 共存报 syntax error', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('SET', ['k', 'x']);
    const combo = await send('GETEX', ['k', 'EX', '100', 'PERSIST']);
    assert.ok(combo instanceof Error && /syntax error/.test(combo.message), `combo=${combo}`);
    // 合法 GETEX PERSIST / EX 仍可用（回归保护）
    assert.strictEqual(await send('GETEX', ['k', 'PERSIST']), 'x');
    assert.strictEqual(await send('GETEX', ['k', 'EX', '100']), 'x');
    assert.ok((await send('TTL', ['k'])) > 0);
    sock.end(); srv.stop();
  });

  /* ---------- S7-11 ZPOP 负 count ---------- */
  await t('A22-S7-11 ZPOPMIN/ZPOPMAX 负 count 报 out of range', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('ZADD', ['z', '1', 'a', '2', 'b', '3', 'c']);
    const min = await send('ZPOPMIN', ['z', '-2']);
    assert.ok(min instanceof Error && /out of range/.test(min.message), `min=${min}`);
    await send('ZADD', ['z', '1', 'a', '2', 'b', '3', 'c']);
    const max = await send('ZPOPMAX', ['z', '-2']);
    assert.ok(max instanceof Error && /out of range/.test(max.message), `max=${max}`);
    // 合法 count 仍可用
    assert.deepStrictEqual(await send('ZPOPMIN', ['z', '2']), ['a', '1', 'b', '2']);
    sock.end(); srv.stop();
  });

  /* ---------- S7-12 CONFIG GET 去重 ---------- */
  await t('A22-S7-12 CONFIG GET 重叠通配模式按配置名去重', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    const r = await send('CONFIG', ['GET', 'maxmemory*', '*']);
    const names = r.filter((_, i) => i % 2 === 0);
    assert.strictEqual(new Set(names).size, names.length, `重复配置: ${JSON.stringify(names)}`);
    assert.ok(names.includes('maxmemory') && names.includes('maxmemory-policy'));
    sock.end(); srv.stop();
  });

  /* ---------- S7-13 哈希原型链泄漏 ---------- */
  await t('A22-S7-13 HEXISTS/HGET 仅自有属性，继承名 toString/constructor 不泄漏', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('HSET', ['h', 'a', '1']);
    assert.strictEqual(await send('HEXISTS', ['h', 'toString']), 0);
    assert.strictEqual(await send('HEXISTS', ['h', 'constructor']), 0);
    assert.strictEqual(await send('HGET', ['h', 'toString']), null);
    assert.strictEqual(await send('HGET', ['h', 'constructor']), null);
    assert.strictEqual(await send('HGET', ['h', 'a']), '1');
    sock.end(); srv.stop();
  });

  /* ---------- S7-14 GEOSEARCH 选项 ---------- */
  await t('A22-S7-14 GEOSEARCH 缺过滤器报错；WITHDIST/ASC/COUNT 生效', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('GEOADD', ['g', '13.361', '38.115', 'Palermo', '15.08', '37.5', 'Catania']);
    const noFilter = await send('GEOSEARCH', ['g', 'FROMLONLAT', '13', '38']);
    assert.ok(noFilter instanceof Error && /syntax error/.test(noFilter.message), `noFilter=${noFilter}`);
    const both = await send('GEOSEARCH', ['g', 'FROMLONLAT', '13', '38', 'BYRADIUS', '200', 'km', 'BYBOX', '100', 'km']);
    assert.ok(both instanceof Error && /syntax error/.test(both.message), `both=${both}`);
    const opts = await send('GEOSEARCH', ['g', 'FROMLONLAT', '13', '38', 'BYRADIUS', '200', 'km', 'WITHDIST', 'ASC', 'COUNT', '1']);
    assert.deepStrictEqual(opts.length, 2);
    assert.strictEqual(opts[0], 'Palermo');
    assert.ok(typeof opts[1] === 'string' && Number(opts[1]) > 0, `dist=${opts[1]}`);
    // DESC + 不带 WITHDIST 回成员数组
    const desc = await send('GEOSEARCH', ['g', 'FROMLONLAT', '13', '38', 'BYRADIUS', '200', 'km', 'DESC']);
    assert.deepStrictEqual(desc, ['Catania', 'Palermo']);
    sock.end(); srv.stop();
  });

  /* ---------- S7-15 BLPOP/BRPOP 超时口径 ---------- */
  await t('A22-S7-15 BLPOP timeout 0 无限阻塞；正数超时到期回 nil；新条目唤醒阻塞者', async () => {
    const { srv, port } = await startRedis();
    // 1) timeout 0：不立即回 nil，进入阻塞队列；独立连接观察后销毁
    const C = await rawClient(port);
    C.send('BLPOP', ['nope', '0']);
    await sleep(150);
    assert.strictEqual(C.pendingCount(), 0, 'BLPOP 0 不应立即回包');
    C.sock.destroy();
    // 2) 新条目唤醒：另一连接 RPUSH，阻塞者收到 [key, element]
    const A = await rawClient(port);
    const B = await rawClient(port);
    const block = A.send('BRPOP', ['wl', '0']);
    await sleep(30);
    await B.send('RPUSH', ['wl', 'elem']);
    const woke = await block;
    assert.deepStrictEqual(woke, ['wl', 'elem']);
    // 3) 正数超时：到期回 nil（不截断到 5s；这里用 1s 路径校验）
    const t0 = Date.now();
    const one = await B.send('BRPOP', ['empty', '1']);
    assert.strictEqual(one, null);
    assert.ok(Date.now() - t0 >= 900, '正数超时应按原值等待');
    A.sock.destroy(); B.sock.destroy(); srv.stop();
  });

  /* ---------- S7-16 ACL 命令族 ---------- */
  await t('A22-S7-16 ACL WHOAMI/LIST/GETUSER/SETUSER/DELUSER/CAT 兼容回复', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    assert.strictEqual(await send('ACL', ['WHOAMI']), 'default');
    const list = await send('ACL', ['LIST']);
    assert.ok(Array.isArray(list) && list[0].includes('user default'), `LIST=${JSON.stringify(list)}`);
    const gu = await send('ACL', ['GETUSER', 'default']);
    assert.ok(Array.isArray(gu) && gu[0] === 'user' && gu[1] === 'default', `GETUSER=${JSON.stringify(gu)}`);
    assert.strictEqual(await send('ACL', ['SETUSER', 'u1']), 'OK');
    assert.strictEqual(await send('ACL', ['DELUSER', 'u1']), 0);
    assert.ok(Array.isArray(await send('ACL', ['CAT'])));
    sock.end(); srv.stop();
  });

  /* ---------- S7-17 订阅模式状态锁 ---------- */
  await t('A22-S7-17 SUBSCRIBE 后普通命令被拒；UNSUBSCRIBE 全部后恢复', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('SET', ['k', 'v']);
    await send('SUBSCRIBE', ['ch1']);
    const g = await send('GET', ['k']);
    assert.ok(g instanceof Error && /allowed in this context/.test(g.message), `GET=${g}`);
    const h = await send('HSET', ['h', 'f', '1']);
    assert.ok(h instanceof Error && /allowed in this context/.test(h.message), `HSET=${h}`);
    // 订阅模式内 PING/退订放行
    assert.strictEqual(await send('PING', []), 'PONG');
    await send('UNSUBSCRIBE', ['ch1']);
    assert.strictEqual(await send('GET', ['k']), 'v');
    sock.end(); srv.stop();
  });

  /* ---------- S7-18 XREAD 键/ID 不成对 ---------- */
  await t('A22-S7-18 XREAD STREAMS 键名与 ID 数量不成对时报参数错误', async () => {
    const { srv, port } = await startRedis();
    const { sock, send } = await rawClient(port);
    await send('XADD', ['s', '*', 'f', 'v']);
    const bad = await send('XREAD', ['STREAMS', 's', '$', 't2', '0', 't3']);
    assert.ok(bad instanceof Error && /wrong number of arguments/.test(bad.message), `bad=${bad}`);
    // 成对的合法 XREAD 不受影响（回归保护）
    assert.strictEqual(await send('XREAD', ['STREAMS', 's', '$']), null);
    sock.end(); srv.stop();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
