/* audit23 S14 回归测试（A23-S14-01 .. A23-S14-15，去重剔除 04/05）
 *
 * 每条用例名带对应缺陷 ID；以本 worktree 源码为准（require('../index.js') /
 * '../lib/...'），仅使用 Node 内置模块 + 仓库自身代码。
 * 运行：node test/audit23-s14.test.js  （退出码 0）
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

// 按花括号配对抽取 `header ... { ... }` 块体（块内可能嵌套对象）
function extractBlock(src, header) {
  const start = src.indexOf(header);
  assert.ok(start >= 0, `未找到声明块: ${header}`);
  const braceStart = src.indexOf('{', start);
  let depth = 0, i = braceStart;
  for (; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) break; }
  }
  return src.slice(braceStart + 1, i);
}

function walkJs(dir) {
  const out = [];
  for (const f of fs.readdirSync(dir)) {
    const p = path.join(dir, f);
    const st = fs.statSync(p);
    if (st.isDirectory()) out.push(...walkJs(p));
    else if (/\.(js|mjs)$/.test(f)) out.push(p);
  }
  return out;
}

(async () => {
  // ---------- A23-S14-01：SQLOptions 补齐运行时消费的选项；移除 context/timeout 死选项 ----------
  await t('A23-S14-01 SQLOptions 声明 functions/aggregates/maxSqlLength/dialect/infoSchemaProvider', () => {
    const dts = read('index.d.ts');
    const block = extractBlock(dts, 'export interface SQLOptions');
    for (const field of ['functions', 'aggregates', 'maxSqlLength', 'dialect', 'infoSchemaProvider']) {
      assert.ok(new RegExp(`\\b${field}\\??\\s*:`).test(block), `SQLOptions 缺少 ${field}`);
    }
    const sqlJs = read('lib/sql.js');
    const optsKeys = sqlJs.match(/const OPTS_KEYS = \[([\s\S]*?)\]/);
    assert.ok(optsKeys, 'OPTS_KEYS 未找到');
    const listed = [...optsKeys[1].matchAll(/'(\w+)'/g)].map(x => x[1]);
    // context/timeout 运行时从未读取，不应再被识别为 opts 键（避免被误判为命名参数对象）
    assert.ok(!listed.includes('context'), 'context 是死选项，不应留在 OPTS_KEYS');
    assert.ok(!listed.includes('timeout'), 'timeout 是死选项，不应留在 OPTS_KEYS');
    // OPTS_KEYS 中保留的键都必须在运行时被读取
    for (const k of listed) {
      assert.ok(new RegExp(`opts\\.${k}\\b`).test(sqlJs), `OPTS_KEYS 键 ${k} 运行时未消费`);
    }
  });

  // ---------- A23-S14-02：JSQL_Error 类型与运行时自有属性对齐 ----------
  await t('A23-S14-02 JSQL_Error 声明 details/timestamp/toJSON，移除幻影 codeKey/args', () => {
    const { JSQL_Error } = require('../index.js');
    const err = new JSQL_Error(1146, 'no such table', { args: ['users'] });
    const ownKeys = Object.keys(err);
    assert.ok(ownKeys.includes('details'), '运行时应有 details');
    assert.ok(ownKeys.includes('timestamp'), '运行时应有 timestamp');
    assert.strictEqual(typeof err.toJSON, 'function');
    assert.ok(!ownKeys.includes('codeKey'), 'codeKey 不应作为顶层自有属性');
    assert.ok(!ownKeys.includes('args'), 'args 不应作为顶层自有属性');
    const json = err.toJSON();
    assert.ok(json && json.details && json.timestamp != null, 'toJSON 输出 details/timestamp');

    const dts = read('index.d.ts');
    const block = extractBlock(dts, 'export class JSQL_Error extends Error');
    assert.ok(!/codeKey\??\s*:\s*string/.test(block), 'd.ts 不应再声明顶层 codeKey');
    assert.ok(!/args\??\s*:\s*unknown\[\]/.test(block), 'd.ts 不应再声明顶层 args');
    assert.ok(/details\??\s*:/.test(block), 'd.ts 应声明 details');
    assert.ok(/timestamp\??\s*:/.test(block), 'd.ts 应声明 timestamp');
    assert.ok(/toJSON\s*\(/.test(block), 'd.ts 应声明 toJSON()');
  });

  // ---------- A23-S14-03：WebUI 补标 db/dbPath/tableList/handle ----------
  await t('A23-S14-03 WebUI 类型声明覆盖 db/dbPath/tableList/handle', () => {
    const { WebUI } = require('../index.js');
    const ui = new WebUI({});
    for (const m of ['db', 'dbPath', 'tableList', 'handle']) {
      assert.strictEqual(typeof ui[m], 'function', `WebUI 运行时应有方法 ${m}`);
    }
    const dts = read('index.d.ts');
    const block = extractBlock(dts, 'export class WebUI {');
    for (const m of ['db', 'dbPath', 'tableList', 'handle']) {
      assert.ok(new RegExp(`\\b${m}\\s*\\(`).test(block), `d.ts WebUI 缺少方法 ${m}`);
    }
  });

  // ---------- A23-S14-06：files 移除死 glob "native/" ----------
  await t('A23-S14-06 package.files 不再包含不存在的 native/ 目录', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.ok(!pkg.files.includes('native/'), 'files 不应再列 native/');
    assert.ok(!fs.existsSync(path.join(ROOT, 'native')), '源码树确实不存在 native/');
  });

  // ---------- A23-S14-07：idleProtocol 白名单校验 ----------
  await t('A23-S14-07 MultiServer 接受合法 idleProtocol，拒绝非法枚举', () => {
    const { MultiServer } = require('../lib/multiserver.js');
    for (const p of ['mysql', 'pg', 'mongo', 'redis']) {
      const srv = new MultiServer({ idleProtocol: p, port: 0, noAuth: true });
      assert.strictEqual(srv.idleProtocol, p, `应接受 ${p}`);
    }
    assert.throws(
      () => new MultiServer({ idleProtocol: 'bogus-protocol', port: 0 }),
      /Invalid idleProtocol/
    );
    const src = read('lib/multiserver.js');
    assert.ok(/IDLE_PROTOCOLS\s*=\s*\[/.test(src), '应有协议白名单常量');
    assert.ok(/IDLE_PROTOCOLS\.includes\(/.test(src), '构造期应有 includes 校验');
  });

  // ---------- A23-S14-08：maxConnections 非负整数校验，负值回退默认 ----------
  await t('A23-S14-08 负/非整数 maxConnections 回退 256，合法值保留', () => {
    const { MultiServer } = require('../lib/multiserver.js');
    const neg = new MultiServer({ maxConnections: -5, port: 0 });
    assert.strictEqual(neg.maxConnections, 256, '负值应回退 256');
    const frac = new MultiServer({ maxConnections: 3.5, port: 0 });
    assert.strictEqual(frac.maxConnections, 256, '非整数应回退 256');
    const ok = new MultiServer({ maxConnections: 10, port: 0 });
    assert.strictEqual(ok.maxConnections, 10, '合法值应保留');
    const def = new MultiServer({ port: 0 });
    assert.strictEqual(def.maxConnections, 256, '缺省应为 256');
  });

  // ---------- A23-S14-09：port/sniffTimeout 范围校验 ----------
  await t('A23-S14-09 越界 port / 负 sniffTimeout 构造期报错，合法值保留', () => {
    const { MultiServer } = require('../lib/multiserver.js');
    assert.throws(() => new MultiServer({ port: 70000 }), /Invalid port/);
    assert.throws(() => new MultiServer({ port: -1 }), /Invalid port/);
    assert.throws(() => new MultiServer({ sniffTimeout: -100 }), /Invalid sniffTimeout/);
    const ok = new MultiServer({ port: 0, sniffTimeout: 0 });
    assert.strictEqual(ok.port, 0);
    assert.strictEqual(ok.sniffTimeout, 0);
    const ok2 = new MultiServer({ port: 3306, sniffTimeout: 200 });
    assert.strictEqual(ok2.sniffTimeout, 200);
  });

  // ---------- A23-S14-10：TUI \use 切换关闭旧引擎，Map 不累积 ----------
  await t('A23-S14-10 TUI \\use 切换后旧引擎关闭并从注册表移除，锁文件释放', () => {
    const { TUIShell } = require('../lib/tui.js');
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 's14-tui-'));
    try {
      const t = new TUIShell({ dataDir, db: 'default' });
      const before = t._engines.size;
      const prevDefault = t._engines.get('default');
      t._meta('\\use orders', true);
      t._meta('\\use invoices', true);
      assert.strictEqual(t._engines.size, 1, '切换后注册表只保留当前引擎');
      assert.ok(!t._engines.has('default'), '旧 default 引擎应从 Map 摘除');
      assert.ok(!t._engines.has('orders'), '旧 orders 引擎应从 Map 摘除');
      assert.ok(prevDefault._closed === true, '旧 default 引擎应被关闭');
      const locks = fs.readdirSync(dataDir).filter(f => f.endsWith('.lock'));
      assert.deepStrictEqual(locks, ['invoices.lock'], `只残留当前库锁，实际: ${locks.join(', ')}`);
      assert.strictEqual(before, 1);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  // ---------- A23-S14-11：updater 兜底正则兼容两段 semver ----------
  await t('A23-S14-11 updater npm-view 正则识别两段/三段及预发布版本', () => {
    const src = read('lib/updater.js');
    const m = src.match(/out\.match\(\s*\/([^\/]+)\//);
    assert.ok(m, '未找到 npm-view 版本正则');
    const re = new RegExp(m[1]);
    for (const v of ['2.0.0', '2.0', '1.10', 'v3.2.1', '2.0.0-beta.1']) {
      assert.ok(re.test(v), `正则应匹配 ${v}`);
    }
  });

  // ---------- A23-S14-12：exports 移除未提供类型的 ./lib/* 通配，保留具名公开子路径 ----------
  await t('A23-S14-12 未类型化的 ./lib/* 通配不再导出，公开子路径仍可解析到 JS', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.ok(!pkg.exports['./lib/*'], '不应再暴露无类型的 ./lib/* 通配');
    for (const sub of ['./lib/xql', './lib/plugins', './compat/v1']) {
      const target = pkg.exports[sub];
      assert.ok(target, `exports 应保留具名子路径 ${sub}`);
      const jsFile = typeof target === 'string' ? target : target.default;
      assert.ok(fs.existsSync(path.join(ROOT, jsFile)), `${sub} 映射到真实文件 ${jsFile}`);
    }
    // 仓库内不存在 lib/*.d.ts，因此不应对外宣称 lib 子路径带类型声明
    const libDts = fs.readdirSync(path.join(ROOT, 'lib')).filter(f => f.endsWith('.d.ts'));
    assert.deepStrictEqual(libDts, []);
  });

  // ---------- A23-S14-13：postinstall 元数据按 0600 落盘 ----------
  await t('A23-S14-13 writeInstalledMeta 以 mode 0600 落盘并收敛权限', () => {
    const src = read('postinstall.js');
    const fn = src.match(/function writeInstalledMeta\([\s\S]*?\n}/);
    assert.ok(fn, 'writeInstalledMeta 未找到');
    assert.ok(/writeFileSync\(META_PATH,[\s\S]*mode\s*:\s*0o600\s*\}/.test(fn[0]), '写盘应传 mode 0o600');
    assert.ok(/chmodSync\(META_PATH, 0o600\)/.test(fn[0]), '应在已存在时 chmod 收敛到 0600');
  });

  // ---------- A23-S14-14：调试日志统一使用 JSQL_DEBUG ----------
  await t('A23-S14-14 全包不再引用 JSQL_DBG，sql.js 门控改用 JSQL_DEBUG', () => {
    const files = walkJs(path.join(ROOT, 'lib')).concat([path.join(ROOT, 'index.js')]);
    let dbgHits = [], debugHits = 0;
    for (const f of files) {
      const s = fs.readFileSync(f, 'utf8');
      if (/process\.env\.JSQL_DBG\b/.test(s)) dbgHits.push(path.relative(ROOT, f));
      if (/process\.env\.JSQL_DEBUG\b/.test(s)) debugHits++;
    }
    assert.deepStrictEqual(dbgHits, [], '不应再存在 JSQL_DBG 引用');
    assert.ok(debugHits > 0, '应有模块使用 JSQL_DEBUG');
    const sqlJs = read('lib/sql.js');
    assert.ok(/process\.env\.JSQL_DEBUG/.test(sqlJs), 'sql.js 调试门应使用 JSQL_DEBUG');
    assert.ok(!/process\.env\.JSQL_DBG/.test(sqlJs), 'sql.js 不应再用 JSQL_DBG');
  });

  // ---------- A23-S14-15：移除运行时不加载的可选依赖 vmemex ----------
  await t('A23-S14-15 optionalDependencies 不再列 vmemex，运行时代码无 require', () => {
    const pkg = JSON.parse(read('package.json'));
    assert.ok(!(pkg.optionalDependencies && pkg.optionalDependencies.vmemex), 'vmemex 不应在 optionalDependencies');
    const shipped = walkJs(path.join(ROOT, 'lib')).concat([path.join(ROOT, 'index.js')]);
    const required = shipped.filter(f => /require\(\s*['"]vmemex['"]\s*\)/.test(fs.readFileSync(f, 'utf8')));
    assert.deepStrictEqual(required, [], '运行时代码不应 require vmemex');
  });

  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
