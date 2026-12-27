/*
 * audit18 PR19 回归测试：R18-C4 / R18-C5 / R18-C7 / R18-B1 / R18-B2 / R18-B3
 *   node test/audit18-pr19-cli-storage-p3.test.js
 *
 * 覆盖：
 *   R18-C4 `jsql server` 后台服务与 serve 同为多协议嗅探（500 端口可直连 Redis RESP）。
 *   R18-C5 `jsql import <不存在文件>` 返回友好 file not found + 路径，退出码 1，不抛裸 ENOENT。
 *   R18-C7 真实 yaggs 会吞掉与顶层命令同名的位置参数（mod remove 的 remove）；仍正确执行 remove 分支。
 *   R18-B1 NativeJSQL 传字符串路径（README 注释 persist by passing a path）可持久化并重启恢复。
 *   R18-B2 ALTER TABLE DROP COLUMN 后清理索引登记，SHOW INDEX 不残留旧列索引。
 *   R18-B3 加密库错误密钥打开失败后释放 .lock，同进程立即正确密钥可打开。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const assert = require('assert');
const { spawnSync, spawn } = require('child_process');
const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const { Database, NativeJSQL } = require(path.join(ROOT, 'index.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}
const cliEnv = (extra = {}) => Object.assign({}, process.env, {
  JSQL_NO_STAR_NAG: '1', JSQL_OFFLINE: '1', JSQL_NO_YAGGS: '1', ...extra,
});
function tmpDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

(async () => {
  // R18-C4：后台 server 支持四协议嗅探（裸 RESP 直连）
  await t('R18-C4 jsql server 后台服务监听同一端口并可按 RESP 协议响应 Redis ECHO', async () => {
    const home = tmpDir('r18-c4-home-');
    const data = tmpDir('r18-c4-data-');
    const port = await freePort();
    const env = cliEnv({ HOME: home });
    const start = spawnSync(process.execPath, [BIN, 'server', 'start', '--port', String(port), '--host', '127.0.0.1', '--data-dir', data, '--no-auth'], { env, encoding: 'utf8', timeout: 15000 });
    try {
      assert.strictEqual(start.status, 0, `server start 失败: ${start.stderr || start.stdout}`);
      const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { sock.destroy(); reject(new Error('Redis RESP 在 1500ms 内无响应（后台服务可能仍只起 MySQL 协议）')); }, 1500);
        const sock = net.connect(port, '127.0.0.1');
        let buf = '';
        sock.on('data', (d) => { buf += d.toString(); if (buf.includes('hello')) { clearTimeout(timer); sock.end(); resolve(buf); } });
        sock.on('error', (e) => { clearTimeout(timer); reject(e); });
        sock.on('connect', () => sock.write('*2\r\n$4\r\nECHO\r\n$5\r\nhello\r\n'));
      });
      assert.strictEqual(reply, '$5\r\nhello\r\n');
      const log = fs.readFileSync(path.join(home, '.jsql', 'server.log'), 'utf8');
      assert.ok(/multi-protocol/i.test(log), 'server.log 应记录 multi-protocol 模式');
    } finally {
      spawnSync(process.execPath, [BIN, 'server', 'stop'], { env, encoding: 'utf8', timeout: 15000 });
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(data, { recursive: true, force: true });
    }
  });

  // R18-C5：import 缺失文件友好报错
  await t('R18-C5 jsql import 缺失文件返回 Import file not found + 路径（非裸 ENOENT）', async () => {
    const dir = tmpDir('r18-c5-');
    const missing = path.join(dir, 'no-such-file.sql');
    const dbFile = path.join(dir, 'db.json');
    try {
      const r = spawnSync(process.execPath, [BIN, 'import', missing, '--db', dbFile], { env: cliEnv(), encoding: 'utf8', timeout: 15000 });
      assert.strictEqual(r.status, 1, '缺失导入文件应退出码 1');
      const out = (r.stderr || '') + (r.stdout || '');
      assert.ok(out.includes('Import file not found'), `应提示 Import file not found，实际: ${out.trim()}`);
      assert.ok(out.includes(missing), '报错应包含用户传入的路径');
      assert.ok(!/ENOENT/.test(out), '不应把裸 ENOENT 暴露给用户');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // R18-C7：模拟真实 yaggs 的「跳过顶层命令同名位置参数」行为
  await t('R18-C7 yaggs 吞掉 mod remove 的 remove 位置参数时仍执行 remove 分支', async () => {
    const dir = tmpDir('r18-c7-');
    const modDir = path.join(dir, 'node_modules', '@vexify-org', 'yaggs');
    fs.mkdirSync(modDir, { recursive: true });
    // 最小 yaggs 模拟：解析时跳过后续与顶层命令同名的 token（与 @vexify-org/yaggs 8.1.2 一致）。
    fs.writeFileSync(path.join(modDir, 'index.js'), `
module.exports = function () {
  const commands = {};
  const sub = { option() { return sub; }, positional() { return sub; } };
  const api = {
    parser: { commands },
    usage() { return api; },
    option() { return api; },
    command(name, desc, builder, handler) {
      if (typeof builder === 'function') builder(sub);
      commands[name] = { builder, handler };
      return api;
    },
    async run(argv) {
      const cmd = argv[0];
      const entry = commands[cmd];
      if (!entry || !entry.handler) return;
      const result = { _: [] };
      for (let i = 1; i < argv.length; i++) {
        const a = argv[i];
        if (a.startsWith('-')) continue;
        if (commands[a]) continue; // 真实 yaggs：与顶层命令同名则跳过
        result._.push(a);
      }
      await entry.handler(result);
    },
  };
  return api;
};
`);
    try {
      const r = spawnSync(process.execPath, [BIN, 'mod', 'remove', 'ghost_mod'], {
        env: Object.assign({}, process.env, { JSQL_NO_STAR_NAG: '1', JSQL_NO_YAGGS: '', NODE_PATH: dir }),
        encoding: 'utf8', timeout: 15000,
      });
      const out = (r.stderr || '') + (r.stdout || '');
      assert.strictEqual(r.status, 1);
      assert.ok(/Module not found: ghost_mod/.test(out), `应报模块未找到，实际: ${out.trim()}`);
      assert.ok(!/Unknown mod action/.test(out), '不应把模块名误报为 action');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // R18-B1：NativeJSQL 字符串路径持久化
  await t('R18-B1 NativeJSQL("path") 字符串路径可持久化并在重启后读回', async () => {
    const dir = tmpDir('r18-b1-');
    try {
      let db = new NativeJSQL(dir);
      await db.start();
      await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      await db.insert('t', { id: 1, v: 'persisted' });
      await db.stop();
      db = new NativeJSQL(dir);
      await db.start();
      const rows = await db.find('t', {});
      await db.stop();
      assert.deepStrictEqual(rows, [{ id: 1, v: 'persisted' }]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  // R18-B2：DROP COLUMN 清理索引登记
  await t('R18-B2 ALTER TABLE DROP COLUMN 后 SHOW INDEX 不再残留该列索引且 DROP INDEX 报不存在', async () => {
    const db = new Database(':memory:');
    try {
      await db.query('CREATE TABLE t (id INT PRIMARY KEY, a TEXT, b TEXT)');
      await db.query('CREATE INDEX ix_a ON t(a)');
      await db.query('ALTER TABLE t DROP COLUMN a');
      const rows = (await db.query('SHOW INDEX FROM t')).rows;
      const names = rows.map((r) => [r[2], r[4]]);
      assert.ok(!names.some(([n, col]) => n === 'ix_a' || col === 'a'), `SHOW INDEX 仍残留旧列索引: ${JSON.stringify(names)}`);
      await assert.rejects(() => db.query('DROP INDEX ix_a ON t', { allowWrites: true }), /does not exist/i);
    } finally { await db.close(); }
  });

  // R18-B3：错误密钥打开失败后释放锁
  await t('R18-B3 加密库错误密钥打开失败后不留 db.lock，同进程正确密钥立即可开', async () => {
    const dir = tmpDir('r18-b3-');
    const file = path.join(dir, 'enc.json');
    const goodKey = '0123456789abcdef';
    const badKey = 'fedcba9876543210';
    try {
      let db = new Database(file, { encryptKey: goodKey });
      await db.query('CREATE TABLE t (id INT PRIMARY KEY)');
      await db.query('INSERT INTO t VALUES (1)');
      await db.close();
      assert.throws(() => new Database(file, { encryptKey: badKey }), /bad decrypt|Failed to load/i);
      assert.ok(!fs.existsSync(file + '.lock'), '错误密钥失败后不应残留 .lock');
      const t0 = Date.now();
      db = new Database(file, { encryptKey: goodKey });
      const rows = (await db.query('SELECT * FROM t')).rows;
      const elapsed = Date.now() - t0;
      await db.close();
      assert.strictEqual(rows[0][0], 1);
      assert.ok(elapsed < 3000, `正确密钥应立即打开（实际 ${elapsed}ms，疑似残留锁等待）`);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})().catch((e) => { console.error(e); process.exit(1); });
