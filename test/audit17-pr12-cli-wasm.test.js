/* audit17 PR12 回归测试：CLI / WASM / 文档 5 条 P3 缺陷
   U1-08 legacy 单文件主路径 WAL 帧被同步快照即时检查点清空（文档与行为一致）；
   U1-10 wasm/browser.mjs 在 Node 下 start() 不再因 fetch(file://) 报 fetch failed；
   U2-05/U7-05 jsql server start|stop|status 有文档、帮助与用法输出；
   U2-06 jsql version 裸版本号与 quick-start 文档一致；
   U2-07 未知旗标给出最接近的已声明旗标建议（--data -> --data-dir）。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const Database = require('../lib/database.js');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'jsql');
const env = Object.assign({}, process.env, { JSQL_NO_STAR_NAG: '1', JSQL_OFFLINE: '1', JSQL_NO_YAGGS: '1' });

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } };
const cliSync = (args, opts = {}) => spawnSync(process.execPath, [BIN, ...args], {
  encoding: 'utf8', env, input: opts.input, timeout: 30000,
});

(async () => {
  // ---------- U1-08：legacy 单文件主路径 WAL 行为与文档一致 ----------
  await t('audit17 U1-08 legacy 单文件模式写入后立即快照并清空 .wal，文档明确说明该路径', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-pr12-wal-'));
    const file = path.join(dir, 'main.jsql');
    try {
      const db = new Database(file);
      try {
        await db.createTable('t', { id: 'INTEGER PRIMARY KEY', name: 'TEXT' });
        await db.insert('t', { id: 1, name: 'a' });
        // 默认 autoSaveInterval=0：每次写同步 save() -> _checkpoint()，.wal 不残留
        assert.strictEqual(fs.existsSync(file + '.wal'), false, 'legacy 主路径写后不应残留 .wal 帧');
        assert.strictEqual(fs.existsSync(file), true, '应已写出全量快照');
      } finally { try { await db.close(); } catch (_) { /* ignore */ } }
      const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
      const api = fs.readFileSync(path.join(ROOT, 'doc', 'api-reference.md'), 'utf8');
      assert.ok(/Legacy single-file path note/.test(readme), 'README 应说明 legacy 单文件路径 WAL 行为');
      assert.ok(/legacy single-file/.test(api) && /walCheckpointOps/.test(api) && /syncWAL/.test(api), 'api-reference 应说明主路径检查点与 walCheckpointOps/syncWAL 不生效');
    } finally { rmdir(dir); }
  });

  // ---------- U1-10：wasm/browser.mjs 在 Node 下可初始化 ----------
  await t('audit17 U1-10 wasm/browser.mjs 在 Node 下 start() 走 fs 读 wasm 成功建表', async () => {
    const wasm = await import('../wasm/browser.mjs');
    const JSQL = wasm.JSQL || wasm.default || (wasm.default && wasm.default.JSQL);
    assert.ok(JSQL, '应导出 JSQL 类');
    const db = new JSQL();
    await db.start();
    await db.createTable('t', { id: 'INTEGER PRIMARY KEY', name: 'TEXT' });
    await db.insert('t', { id: 1, name: 'a' });
    const rows = await db.find('t', {});
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].name, 'a');
  });

  // ---------- U2-05/U7-05：server 子命令帮助与用法 ----------
  await t('audit17 U2-05/U7-05 jsql server 帮助列出 start|stop|status，doc/cli.md 有 server 章节', async () => {
    const help = cliSync(['server', '--help']);
    const out = help.stdout + help.stderr;
    assert.ok(/jsql server <start\|stop\|status>/.test(out), '--help 应显示 start|stop|status 用法: ' + out);
    const r = cliSync(['server'], {});
    assert.strictEqual(r.status, 1, '缺少 action 应退出 1');
    assert.ok(/Usage: jsql server <start\|stop\|status>/.test(r.stdout + r.stderr), '缺少 action 应打印用法');
    const doc = fs.readFileSync(path.join(ROOT, 'doc', 'cli.md'), 'utf8');
    assert.ok(/## server/.test(doc) && /jsql server start/.test(doc) && /server\.pid/.test(doc) && /exit code/.test(doc), 'doc/cli.md 应包含 server 章节/状态文件/exit code');
  });

  // ---------- U2-06：version 裸版本号与文档一致 ----------
  await t('audit17 U2-06 jsql version 输出裸版本号且 quick-start 不再写过期版本', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const r = cliSync(['version']);
    assert.strictEqual(r.status, 0);
    assert.strictEqual(r.stdout.trim(), pkg.version, 'CLI 应输出裸 package.version');
    const qs = fs.readFileSync(path.join(ROOT, 'doc', 'quick-start.md'), 'utf8');
    assert.ok(!/6\.10\.5/.test(qs), 'quick-start 不应残留 6.10.5');
    assert.ok(qs.includes(pkg.version), 'quick-start 应写当前版本 ' + pkg.version);
  });

  // ---------- U2-07：未知旗标近似建议 ----------
  await t('audit17 U2-07 未知旗标 --data 报 Unknown option 并建议 --data-dir', async () => {
    const r = cliSync(['serve', '--port', '0', '--data', './tmp-x']);
    assert.strictEqual(r.status, 1, '未知旗标应退出 1');
    const err = r.stderr || r.stdout;
    assert.ok(/Unknown option: --data/.test(err), '保留 Unknown option 前缀: ' + err);
    assert.ok(/--data-dir/.test(err), '应建议最接近的 --data-dir: ' + err);
    const r2 = cliSync(['serve', '--port', '0', '--zzzzzzzz']);
    assert.strictEqual(r2.status, 1);
    assert.ok(/Unknown option: --zzzzzzzz/.test(r2.stdout + r2.stderr));
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
