/*
 * 2026-12-03 静态审计清单回归测试：
 *   A1: npm test 脚本不得重复执行同一测试文件
 *   A2: WebUI authToken 支持 JSQL_AUTH_TOKEN 环境变量（构造参数优先）
 *   B3: WebUI Bearer token 使用时序安全比较（错误 token 必须 401）
 *   node test/issue-audit-2026.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const ROOT = path.join(__dirname, '..');
const { WebUI } = require(path.join(ROOT, 'index.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.stack || e}`); }
}

function apiRequest(port, { token, path = '/api/databases' } = {}) {
  return new Promise((resolve) => {
    const headers = {};
    if (token !== undefined) headers['Authorization'] = `Bearer ${token}`;
    const req = http.request({ host: '127.0.0.1', port, method: 'GET', path, headers, agent: false }, (res) => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', () => resolve({ status: 0, body: '' }));
    req.setTimeout(1500, () => { req.destroy(); resolve({ status: 0, body: 'timeout' }); });
    req.end();
  });
}

(async () => {
  await t('A1 npm test 脚本无重复测试文件', () => {
    const p = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const files = [...p.scripts.test.matchAll(/node test\/([\w\-.]+)/g)].map(m => m[1]);
    const dup = files.filter((f, i) => files.indexOf(f) !== i);
    assert.deepStrictEqual(dup, [], `重复测试文件: ${dup.join(', ')}`);
    assert.strictEqual(files.length, new Set(files).size);
  });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit-'));
  const prevEnv = process.env.JSQL_AUTH_TOKEN;

  await t('A2 环境变量 JSQL_AUTH_TOKEN 生效（无构造参数时）', async () => {
    process.env.JSQL_AUTH_TOKEN = 'env-secret-token';
    try {
      const ui = new WebUI({ port: 0, dataDir: dir, host: '127.0.0.1' });
      assert.strictEqual(ui.authToken, 'env-secret-token');
      const port = await ui.start();
      try {
        const ok = await apiRequest(port, { token: 'env-secret-token' });
        assert.strictEqual(ok.status, 200, `正确 token 应放行，实际 ${ok.status}: ${ok.body}`);
        const bad = await apiRequest(port, { token: 'wrong-secret-token' });
        assert.strictEqual(bad.status, 401, `错误 token 应 401，实际 ${bad.status}`);
      } finally { await ui.stop(); }
    } finally {
      if (prevEnv === undefined) delete process.env.JSQL_AUTH_TOKEN;
      else process.env.JSQL_AUTH_TOKEN = prevEnv;
    }
  });

  await t('A2 构造参数 authToken 优先于环境变量', () => {
    process.env.JSQL_AUTH_TOKEN = 'env-token';
    try {
      const ui = new WebUI({ port: 0, dataDir: dir, authToken: 'explicit-token' });
      assert.strictEqual(ui.authToken, 'explicit-token');
    } finally {
      if (prevEnv === undefined) delete process.env.JSQL_AUTH_TOKEN;
      else process.env.JSQL_AUTH_TOKEN = prevEnv;
    }
  });

  await t('B3 无 Authorization 头时 API 拒绝（401）', async () => {
    const ui = new WebUI({ port: 0, dataDir: dir, host: '127.0.0.1', authToken: 'timing-token' });
    const port = await ui.start();
    try {
      const r = await apiRequest(port, { token: undefined });
      assert.strictEqual(r.status, 401, `无 token 应 401，实际 ${r.status}`);
    } finally { await ui.stop(); }
  });

  await t('B3 长度不同/前缀相同的错误 token 均被拒绝', async () => {
    const ui = new WebUI({ port: 0, dataDir: dir, host: '127.0.0.1', authToken: 'secret-abcdef' });
    const port = await ui.start();
    try {
      for (const bad of ['secret-abcde', 'secret-abcdefg', 'secret-abcdXf', '']) {
        const r = await apiRequest(port, { token: bad });
        assert.strictEqual(r.status, 401, `错误 token ${JSON.stringify(bad)} 应 401，实际 ${r.status}`);
      }
      const good = await apiRequest(port, { token: 'secret-abcdef' });
      assert.strictEqual(good.status, 200, `正确 token 应放行，实际 ${good.status}`);
    } finally { await ui.stop(); }
  });

  await t('C 类评估：演示资产仍被 README 引用、无调试性 console.log 残留', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    assert.match(readme, /doc\/demo\.gif/);
    assert.match(readme, /doc\/demo\.mp4/);
    assert.ok(fs.existsSync(path.join(ROOT, 'doc/demo.gif')));
    assert.ok(fs.existsSync(path.join(ROOT, 'doc/demo.mp4')));
    const debugRe = /console\.(log|debug)\s*\([^)]*(debug|todo|test|临时|调试|xxx|fixme)/i;
    const scanDir = (d) => {
      let hits = [];
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) hits = hits.concat(scanDir(p));
        else if (/\.js$/.test(e.name) && debugRe.test(fs.readFileSync(p, 'utf8'))) hits.push(p);
      }
      return hits;
    };
    const hits = [].concat(scanDir(path.join(ROOT, 'lib')), scanDir(path.join(ROOT, 'bin')));
    assert.deepStrictEqual(hits, [], `存在调试性日志残留: ${hits.join(', ')}`);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
