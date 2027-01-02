/* audit18 PR17 PostgreSQL / server CLI / WebUI 回归测试
 *
 * R18-06 (P2)：PG BYTEA 非 UTF-8 二进制参数回读被替换为 U+FFFD（未按原始字节往返）。
 * R18-07 (P2)：PG 括号表达式/字面量/聚合结果后的 `::type` 解析失败（42601）。
 * R18-08 (P2)：`jsql server start` 端口被占用时误报 started 成功并残留陈旧 PID。
 * R18-09 (P2)：WebUI 把 Redis 快照 data.rdb.json 枚举成幻影库 data.rdb（并建 .lock）。
 * R18-10 (P2)：`/api/query` 未知库返回 500，与 `/api/tables` 的 404 不一致。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const H = require('./issue-pg5-helper.js');
const { WebUI } = require('../lib/web_ui.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-r18-pr17-'));

async function pgQuery(port, sql) {
  const c = await H.pgConnect(port, { user: 'root', database: 'app' });
  try {
    c.sock.write(H.queryMsg(sql));
    const frames = await H.pgDrain(c.rd, 180);
    const err = frames.find(f => f.type === 0x45);
    assert.ok(!err, `PG ErrorResponse: ${err ? JSON.stringify(H.errorFields(err)) : ''}`);
    return frames.filter(f => f.type === 0x44).map(H.textValues);
  } finally { c.sock.destroy(); }
}

function httpReq(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ host: '127.0.0.1', port, path: urlPath, method,
      headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {} }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  await t('R18-06 PG BYTEA 非 UTF-8 字节经二进制参数无损往返', async () => {
    const srv = await H.startServer({ dataDir: ':memory:' });
    try {
      const c = await H.pgConnect(srv.port, { user: 'root', database: 'app' });
      c.sock.write(H.queryMsg('CREATE TABLE ba (payload BYTEA)'));
      await H.pgDrain(c.rd, 150);
      const original = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x7f, 0x41, 0x42]);
      // 模拟 pg 驱动：Parse 不声明参数 OID，Bind 以 binary format(1) 传原始字节。
      c.sock.write(Buffer.concat([
        H.parseMsg('s_ba', 'INSERT INTO ba (payload) VALUES ($1)', []),
        H.bindMsg('p_ba', 's_ba', [original], { inFormats: [1] }),
        H.executeMsg('p_ba'), H.syncMsg()
      ]));
      const ins = await H.pgDrain(c.rd, 200);
      assert.ok(!ins.some(f => f.type === 0x45), `INSERT failed: ${JSON.stringify(ins.filter(f=>f.type===0x45).map(H.errorFields))}`);
      c.sock.write(H.queryMsg('SELECT payload FROM ba'));
      const out = await H.pgDrain(c.rd, 200);
      const d = out.find(f => f.type === 0x44);
      assert.ok(d, '缺 DataRow');
      const val = H.textValues(d)[0];
      assert.strictEqual(val, '\\x' + original.toString('hex'), `bytea 回读=${val}`);
      c.sock.destroy();
    } finally { srv.close(); }
  });

  await t('R18-07 PG 括号/聚合结果后的 ::type 可解析', async () => {
    const srv = await H.startServer({ dataDir: ':memory:' });
    try {
      await pgQuery(srv.port, 'CREATE TABLE t(id INT PRIMARY KEY, a TEXT)');
      await pgQuery(srv.port, "INSERT INTO t VALUES (1,'x'),(2,'y'),(3,'x')");
      assert.deepStrictEqual(await pgQuery(srv.port, 'SELECT (1)::INT AS x'), [['1']]);
      assert.deepStrictEqual(await pgQuery(srv.port, "SELECT ('x')::TEXT AS x"), [['x']]);
      assert.deepStrictEqual(await pgQuery(srv.port, 'SELECT COUNT(*)::text AS c FROM t'), [['3']]);
      assert.deepStrictEqual(await pgQuery(srv.port, 'SELECT MAX(id)::text AS m FROM t'), [['3']]);
      assert.deepStrictEqual(await pgQuery(srv.port, 'SELECT (2+3)::text AS x'), [['5']]);
    } finally { srv.close(); }
  });

  await t('R18-08 server start 端口被占用失败且不残留 PID；正常启停可用', async () => {
    const home = path.join(tmp, 'home');
    const data = path.join(tmp, 'server-data');
    fs.mkdirSync(home, { recursive: true });
    const ctlPath = path.resolve(__dirname, '..', 'bin', 'jsql-server-control.js');
    const script = `
      const net = require('net'); const fs = require('fs');
      const ctl = require(${JSON.stringify(ctlPath)});
      const listen = (srv) => new Promise((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', res); });
      const close = (srv) => new Promise(res => srv.close(res));
      (async () => {
        const blocker = net.createServer(); await listen(blocker); const busyPort = blocker.address().port;
        let conflictErr = null;
        try { await ctl.serverControl.start({ port: busyPort, host: '127.0.0.1', dataDir: ${JSON.stringify(data)}, noAuth: true }); }
        catch (e) { conflictErr = String(e.message || e); }
        const pidExistsAfterConflict = fs.existsSync(ctl.PID_FILE);
        const statusAfterConflict = await ctl.serverControl.status({});
        await close(blocker);
        const probe = net.createServer(); await listen(probe); const freePort = probe.address().port; await close(probe);
        let normalStarted = false, normalStopped = false, normalErr = null;
        try {
          const msg = await ctl.serverControl.start({ port: freePort, host: '127.0.0.1', dataDir: ${JSON.stringify(data)}, noAuth: true });
          normalStarted = /server started/.test(msg);
          const stopMsg = await ctl.serverControl.stop({});
          normalStopped = /server stopped/.test(stopMsg);
        } catch (e) { normalErr = String(e.message || e); }
        const pidExistsAfterStop = fs.existsSync(ctl.PID_FILE);
        console.log('RESULT ' + JSON.stringify({ conflictErr, pidExistsAfterConflict, statusAfterConflict, normalStarted, normalStopped, normalErr, pidExistsAfterStop }));
        process.exit(0);
      })().catch(e => { console.log('RESULT ' + JSON.stringify({ fatal: String(e.stack || e) })); process.exit(1); });
    `;
    const r = spawnSync(process.execPath, ['-e', script], {
      env: { ...process.env, HOME: home, JSQL_NO_STAR_NAG: '1' },
      encoding: 'utf8', timeout: 25000,
    });
    const line = String(r.stdout || '').split('\n').find(l => l.startsWith('RESULT '));
    assert.ok(line, `child output missing RESULT: ${r.stdout} ${r.stderr}`);
    const res = JSON.parse(line.slice(7));
    assert.ok(!res.fatal, res.fatal);
    assert.ok(res.conflictErr && /failed to start/.test(res.conflictErr), `port conflict should fail: ${res.conflictErr}`);
    assert.strictEqual(res.pidExistsAfterConflict, false, '端口冲突后不应残留 PID 文件');
    assert.ok(/not running/.test(res.statusAfterConflict), `status=${res.statusAfterConflict}`);
    assert.strictEqual(res.normalStarted, true, `normal start failed: ${res.normalErr}`);
    assert.strictEqual(res.normalStopped, true, `normal stop failed: ${res.normalErr}`);
    assert.strictEqual(res.pidExistsAfterStop, false);
  });

  await t('R18-09 WebUI 不枚举 Redis 快照 data.rdb.json，也不允许打开幻影库', async () => {
    const dir = path.join(tmp, 'webui');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'data.rdb.json'), JSON.stringify({ keys: { a: '1' } }));
    const ui = new WebUI({ port: 0, dataDir: dir, noAuth: true });
    const port = await ui.start();
    try {
      const dbs = await httpReq(port, 'GET', '/api/databases');
      assert.strictEqual(dbs.status, 200);
      assert.ok(!dbs.json.databases.some(x => x.name === 'data.rdb'), `found phantom: ${dbs.text}`);
      const t = await httpReq(port, 'GET', '/api/tables?db=data.rdb');
      assert.strictEqual(t.status, 404, `tables=${t.status} ${t.text}`);
      assert.strictEqual(fs.existsSync(path.join(dir, 'data.rdb.json.lock')), false, '不应给快照建 .lock');
      const raw = fs.readFileSync(path.join(dir, 'data.rdb.json'), 'utf8');
      assert.ok(raw.includes('"keys"'), '快照内容不应被改写');
    } finally { await ui.stop(); }
  });

  await t('R18-10 /api/query 未知库返回 404（与 /api/tables 一致）', async () => {
    const dir = path.join(tmp, 'webui2');
    fs.mkdirSync(dir, { recursive: true });
    const ui = new WebUI({ port: 0, dataDir: dir, noAuth: true });
    const port = await ui.start();
    try {
      const q = await httpReq(port, 'POST', '/api/query', { db: 'nope_db', sql: 'SELECT 1' });
      assert.strictEqual(q.status, 404, `query=${q.status} ${q.text}`);
      assert.strictEqual(q.json.ok, false);
      assert.ok(/database not found/.test(q.json.error));
      const tables = await httpReq(port, 'GET', '/api/tables?db=nope_db');
      assert.strictEqual(tables.status, 404);
    } finally { await ui.stop(); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
