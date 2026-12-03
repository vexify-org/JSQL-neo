/*
 * 2026-12-03 审计清单 B 类回归测试：
 *   B1: 关键空 catch 不再静默吞异常（DB 持久化经 error 事件上报；mysql 安全处理器经 onError 上报）
 *   B2/B4: SECURITY.md 对危险开关有明确警示
 *   node test/issue-audit-b.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { Database } = require(path.join(ROOT, 'index.js'));
const { MysqlServer } = require(path.join(ROOT, 'lib/mysql_server.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.stack || e}`); }
}

(async () => {
  await t('B1 stop() 时 save() 失败经 error 事件上报（不再静默）', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit-b1-'));
    const db = new Database(path.join(dir, 'app.json'), { autoSave: false });
    const errors = [];
    db.on('error', e => errors.push(e));
    db.save = () => { throw new Error('disk full (simulated)'); };
    await db.stop();
    assert.ok(errors.some(e => e && e.kind === 'shutdownSave' && /disk full/.test(String(e.error && e.error.message))),
      `应收到 shutdownSave 错误事件，实际: ${JSON.stringify(errors)}`);
  });

  await t('B1 commit 时 _flushDirty() 失败经 error 事件上报', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit-b1c-'));
    const db = new Database(path.join(dir, 'app.json'), { autoSave: false, mode: 'disk' });
    const errors = [];
    db.on('error', e => errors.push(e));
    db._flushDirty = () => { throw new Error('flush failed (simulated)'); };
    db._walWrite = () => {};
    db.commitTx();
    assert.ok(errors.some(e => e && e.kind === 'commitFlush'),
      `应收到 commitFlush 错误事件，实际: ${JSON.stringify(errors)}`);
    await db.stop();
  });

  await t('B1 mysql 安全事件处理器异常经 onError 上报（不再静默）', () => {
    const reported = [];
    const srv = new MysqlServer({ onError: e => reported.push(e) });
    srv._securityHandler = () => { throw new Error('handler boom'); };
    srv._onSecurityEvent({ type: 'auth-fail' }); // 不得抛出
    assert.strictEqual(reported.length, 1);
    assert.match(String(reported[0].message), /handler boom/);
  });

  await t('B1 mysql 无 onError 时处理器异常仍不阻断协议流程', () => {
    const srv = new MysqlServer({});
    srv._securityHandler = () => { throw new Error('handler boom'); };
    assert.doesNotThrow(() => srv._onSecurityEvent({ type: 'auth-fail' }));
  });

  await t('B2 SECURITY.md 警示 UDF 沙箱关闭风险', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'SECURITY.md'), 'utf8');
    assert.match(doc, /JSQL_ALLOW_UNSAFE_UDF=1/);
    assert.match(doc, /arbitrary commands|Danger/i);
    assert.match(doc, /Never set it in production/i);
  });

  await t('B4 SECURITY.md 警示原生模块校验跳过风险', () => {
    const doc = fs.readFileSync(path.join(ROOT, 'SECURITY.md'), 'utf8');
    assert.match(doc, /JSQL_ALLOW_UNVERIFIED_NATIVE=1/);
    assert.match(doc, /supply-chain risk/i);
    assert.match(doc, /JSQL_NATIVE_SHA256/);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
