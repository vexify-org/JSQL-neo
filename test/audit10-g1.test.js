/* audit10 G1 回归测试
 * #659 README Browser/WASM 示例导入不存在的默认 init 导出（P1）
 * #660 兼容层文档把命名空间对象当成可调用 compatV1 工厂（P1）
 * #661 hybrid 示例传 autoSaveInterval 不生效，刷盘间隔只认 flushInterval（P2）
 * #663 fileLock 文档标注默认 false，文件模式实现默认开启（P2）
 * #665 jsql version 文档样例输出滞留旧版本号 6.8.25（P3）
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

(async () => {
  // ---------- #659：browser.mjs 仅命名导出 JSQL，无 default init；README 示例须照此形态 ----------
  await t('audit10 #659 WASM 示例命名导入 JSQL，模块无默认 init 导出', async () => {
    const mod = await import(path.join(ROOT, 'wasm', 'browser.mjs'));
    assert.strictEqual(typeof mod.JSQL, 'function', 'browser.mjs 应命名导出 JSQL 类');
    assert.strictEqual(mod.default, undefined, 'browser.mjs 不应提供 default 导出');

    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const snippet = readme.match(/### Browser \/ WASM[\s\S]*?```js([\s\S]*?)```/)[1];
    assert.ok(!/import\s+init\s*,/.test(snippet), 'README 不应再导入默认 init');
    assert.ok(/import\s*\{\s*JSQL\s*\}/.test(snippet), 'README 应命名导入 JSQL');

    const db = new mod.JSQL({ modules: false });
    assert.strictEqual(typeof db, 'object');
  });

  // ---------- #660：compat/v1 导出命名空间对象，正确用法是 new compat.Database(...) ----------
  await t('audit10 #660 compat/v1 暴露 Database 构造器，文档示例 new compat.Database 可用', async () => {
    const compat = require(path.join(ROOT, 'lib', 'compat', 'v1'));
    assert.strictEqual(typeof compat.Database, 'function');
    const { compatV1 } = compat;
    assert.strictEqual(typeof compatV1, 'undefined', '兼容层不存在可调用的 compatV1 函数');

    const db = new compat.Database(':memory:');
    const ret = db.createTable('users', {
      id: 'integer primary key auto_increment',
      name: { type: 'string', required: true },
      age: { type: 'integer' }
    });
    assert.ok(ret && typeof ret.insert === 'function' && typeof ret.then !== 'function',
      'new compat.Database(...) 应返回同步 V1Database');

    const main = require(path.join(ROOT, 'index.js'));
    assert.strictEqual(main.compatV1.Database, compat.Database);

    const doc = fs.readFileSync(path.join(ROOT, 'doc', 'api-reference.md'), 'utf8');
    assert.ok(/new compat\.Database\(/.test(doc), 'api-reference 应使用 new compat.Database(...) 形态');
    assert.ok(!/compatV1\(['"]/.test(doc), 'api-reference 不应把 compatV1 当作函数调用');
  });

  // ---------- #661：hybrid 目录模式刷盘间隔只认 flushInterval；autoSaveInterval 是旧文件模式选项 ----------
  await t('audit10 #661 hybrid 刷盘间隔只认 flushInterval，autoSaveInterval 不改变 _flushInterval', async () => {
    const { Database } = require(path.join(ROOT, 'index.js'));
    const dir1 = path.join(os.tmpdir(), 'a10g1-h1-' + Date.now());
    const db1 = new Database(dir1, { mode: 'hybrid', autoSave: true, autoSaveInterval: 3000 });
    assert.strictEqual(db1._mode, 'hybrid');
    assert.strictEqual(db1._flushInterval, 200, 'autoSaveInterval 不应改变 hybrid 刷盘间隔');
    assert.strictEqual(db1._options.autoSaveInterval, 3000);
    db1.stop();

    const dir2 = path.join(os.tmpdir(), 'a10g1-h2-' + Date.now());
    const db2 = new Database(dir2, { mode: 'hybrid', flushInterval: 3000 });
    assert.strictEqual(db2._flushInterval, 3000);
    db2.stop();
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });

    const api = fs.readFileSync(path.join(ROOT, 'doc', 'api-reference.md'), 'utf8');
    const quick = fs.readFileSync(path.join(ROOT, 'doc', 'quick-start.md'), 'utf8');
    assert.ok(/mode: 'hybrid', flushInterval: 3000/.test(api), 'api-reference hybrid 示例应使用 flushInterval');
    assert.ok(/mode: 'hybrid', flushInterval: 3000/.test(quick), 'quick-start hybrid 示例应使用 flushInterval');
  });

  // ---------- #663：文件/目录模式默认开启文件锁，内存模式默认关闭；文档与实现一致 ----------
  await t('audit10 #663 fileLock 文件模式默认开启、内存模式默认关闭，文档默认值与实现一致', async () => {
    const { Database } = require(path.join(ROOT, 'index.js'));
    const file = path.join(os.tmpdir(), 'a10g1-lock-' + Date.now() + '.json');

    const db = new Database(file);
    assert.strictEqual(db._fileLockEnabled, true, '文件模式缺省应开启文件锁');
    db.close();

    const mem = new Database(':memory:');
    assert.strictEqual(mem._fileLockEnabled, false, '内存模式应关闭文件锁');
    mem.close();

    const off = new Database(file, { fileLock: false });
    assert.strictEqual(off._fileLockEnabled, false);
    off.close();
    fs.rmSync(file, { force: true });
    fs.rmSync(file + '.lock', { force: true });

    const doc = fs.readFileSync(path.join(ROOT, 'doc', 'api-reference.md'), 'utf8');
    assert.ok(/fileLock\?: boolean;[^\n]*default true/.test(doc), 'api-reference 文档默认值应为 true');
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'database.js'), 'utf8');
    assert.ok(/options\.fileLock - 是否启用文件锁（默认 true/.test(src), 'JSDoc 默认值应与实现一致');
  });

  // ---------- #665：jsql version 动态取自 package.json，文档样例版本不得滞留旧版号 ----------
  await t('audit10 #665 jsql version 输出与 package.json 一致，文档样例不滞留旧版本号', async () => {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'jsql'), 'version'], {
      env: { ...process.env, JSQL_NO_STAR_NAG: '1' },
      encoding: 'utf8'
    }).trim();
    assert.strictEqual(out, pkg.version, 'CLI 版本输出应等于 package.json version');

    const doc = fs.readFileSync(path.join(ROOT, 'doc', 'cli.md'), 'utf8');
    const m = doc.match(/jsql version\s*\n#\s*([0-9A-Za-z.\-+]+)/);
    assert.ok(m, 'cli.md 应含 jsql version 样例');
    assert.strictEqual(m[1], pkg.version, '文档样例版本应与 package.json 一致');
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
