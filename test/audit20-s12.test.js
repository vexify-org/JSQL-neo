/* audit20 S12 回归测试 —— 类型系统 / 列存 / 缓存 / 打包与多引擎一致性
 *
 * S12-01 (P2) bigint_json 的 date/buffer 标记未转义，同名字段被静默还原成 Date/Buffer。
 * S12-02 (P2) date/datetime 列接受 Invalid Date 对象，落库为字面 NaN 串。
 * S12-03 (P3) timestamp 列放行 NaN / ±Infinity 数值。
 * S12-04 (P3) 三引擎入列布尔/字符串标量归一不一致。
 * S12-05 (P3) time 列类型被 WASM/NATIVE Rust schema 拒绝。
 * S12-06 (P3) NATIVE updateByIds/removeByIds 返回 undefined。
 * S12-07 (P3) index.d.ts 漏声明一批顶层具名导出。
 * S12-08 (P3) index.d.ts Cache 类方法名/返回值与运行时不符。
 * S12-09 (P3) index.d.ts JSQLFormat 类方法/构造签名与运行时不符。
 * S12-10 (P3) Cache 过期 list 仍可被 lpop/rpop 弹出。
 * S12-11 (P3) engines 下限与实际使用的内置 API 不符（Array.prototype.at 兼容缺口）。
 * S12-12 (P3) JSQL_NO_STAR_NAG=1 环境变量被忽略。
 * S12-13 (P3) BTree 唯一模式重复键被静默丢弃。
 * S12-14 (P3) jsql_format 写 Invalid Date 抛裸 RangeError。
 * S12-15 (P3) updater 非全局分支 command 仍拼全局 -g 命令。
 * S12-16 (P3) ModuleManager/Datastore/Plugin d.ts 漏标运行时方法。
 * S12-17 (P3) JSQL 接口漏标 insertColumns。
 * S12-18 (P3) bigint_json.stringify 环形引用栈溢出而非受控错误。
 * S12-19 (P3) bin/jsql-server 无可执行位，直 spawn 抛 EACCES。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { Database, executeSQL } = require(path.join(ROOT, 'index.js'));
const WASM = require(path.join(ROOT, 'lib', 'wasm_client'));
const NATIVE = require(path.join(ROOT, 'lib', 'native_client'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s12-'));

(async () => {
  /* ---------- S12-01 ---------- */
  await t('S12-01 同名字段不被还原成 Date/Buffer/BigInt', async () => {
    const bj = require(path.join(ROOT, 'lib', 'bigint_json'));
    const row = {
      dateField: { __jsql_date__: '2024-01-01' },
      bufField: { __jsql_buffer__: [1, 2, 3] },
      bigField: { __jsql_bigint__: '12345' },
    };
    const back = bj.parse(bj.stringify(row));
    assert.ok(!(back.dateField instanceof Date), 'dateField must stay plain object');
    assert.ok(!Buffer.isBuffer(back.bufField), 'bufField must stay plain object');
    assert.ok(typeof back.bigField === 'object' && back.bigField !== null, 'bigField must stay plain object');
    assert.deepStrictEqual(back.dateField, { __jsql_date__: '2024-01-01' });
    assert.deepStrictEqual(back.bufField, { __jsql_buffer__: [1, 2, 3] });
    assert.deepStrictEqual(back.bigField, { __jsql_bigint__: '12345' });
  });

  /* ---------- S12-02 ---------- */
  await t('S12-02 Invalid Date 对象被 date/datetime 拒绝(1292)', async () => {
    const dt = require(path.join(ROOT, 'lib', 'date-types'));
    for (const type of ['date', 'datetime']) {
      let err = null;
      try { dt.validateDateType(new Date(NaN), type, 'col'); } catch (e) { err = e; }
      assert.ok(err, `${type} accepted Invalid Date`);
      assert.strictEqual(err.code, 1292, `${type} error code=${err.code}`);
    }
  });

  /* ---------- S12-03 ---------- */
  await t('S12-03 timestamp 拒绝 NaN/±Infinity/Invalid Date', async () => {
    const dt = require(path.join(ROOT, 'lib', 'date-types'));
    for (const v of [NaN, Infinity, -Infinity]) {
      let err = null;
      try { dt.validateDateType(v, 'timestamp', 'col'); } catch (e) { err = e; }
      assert.ok(err, `timestamp accepted ${v}`);
      assert.strictEqual(err.code, 1292);
    }
    let err = null;
    try { dt.validateDateType(new Date(NaN), 'timestamp', 'col'); } catch (e) { err = e; }
    assert.ok(err && err.code === 1292, 'timestamp Invalid Date rejected');
  });

  /* ---------- S12-04 ---------- */
  await t('S12-04 三引擎布尔/字符串标量归一一致', async () => {
    async function run(engine) {
      await engine.start();
      await engine.createTable('t', {
        id: { type: 'integer', primaryKey: true },
        b: { type: 'boolean' },
        s: { type: 'string' },
      });
      await engine.insert('t', { id: 1, b: 1, s: 7 });
      const rows = await engine.find('t');
      await engine.stop();
      return rows[0];
    }
    const js = await run(new Database(':memory:'));
    const w = await run(new WASM.JSQL());
    const n = await run(new NATIVE.JSQL());
    for (const [name, r] of [['JS', js], ['WASM', w], ['NATIVE', n]]) {
      assert.strictEqual(typeof r.b, 'boolean', `${name} b=${r.b}`);
      assert.strictEqual(r.b, true, `${name} b true`);
      assert.strictEqual(typeof r.s, 'string', `${name} s=${r.s}`);
      assert.strictEqual(r.s, '7', `${name} s "7"`);
    }
  });

  /* ---------- S12-05 ---------- */
  await t('S12-05 WASM/NATIVE 接受 time 列类型', async () => {
    for (const [name, Client] of [['WASM', WASM], ['NATIVE', NATIVE]]) {
      const engine = new Client.JSQL();
      await engine.start();
      try {
        await engine.createTable('t_time', { id: { type: 'integer', primaryKey: true }, c: { type: 'time' } });
        await engine.dropTable('t_time');
      } finally { await engine.stop(); }
    }
  });

  /* ---------- S12-06 ---------- */
  await t('S12-06 NATIVE 批量写返回 { ok, count }', async () => {
    const engine = new NATIVE.JSQL();
    await engine.start();
    try {
      await engine.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      await engine.insert('t', { id: 1, v: 'a' });
      await engine.insert('t', { id: 2, v: 'b' });
      const upd = await engine.updateByIds('t', [[1, { v: 'A' }]]);
      const rm = await engine.removeByIds('t', [2]);
      assert.ok(upd && typeof upd === 'object' && typeof upd.ok === 'boolean' && typeof upd.count === 'number',
        `updateByIds => ${JSON.stringify(upd)}`);
      assert.ok(rm && typeof rm === 'object' && typeof rm.ok === 'boolean' && typeof rm.count === 'number',
        `removeByIds => ${JSON.stringify(rm)}`);
    } finally { await engine.stop(); }
  });

  /* ---------- d.ts 通用解析 ---------- */
  const dts = fs.readFileSync(path.join(ROOT, 'index.d.ts'), 'utf8');
  const declared = new Set();
  for (const m of dts.matchAll(/export (?:const|function|class|namespace) ([A-Za-z_$][A-Za-z0-9_$]*)/g)) declared.add(m[1]);
  for (const m of dts.matchAll(/export \{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const mm = part.trim().match(/(?:as\s+)?([A-Za-z_$][A-Za-z0-9_$]*)$/);
      if (mm) declared.add(mm[1]);
    }
  }
  const re = m => new RegExp('\\b' + m + '\\s*\\(');

  /* ---------- S12-07 ---------- */
  await t('S12-07 顶层运行时导出均在 d.ts 声明', async () => {
    const rt = require(path.join(ROOT, 'index.js'));
    const missing = Object.keys(rt).filter(k => k !== 'default' && !declared.has(k));
    assert.deepStrictEqual(missing, [], `missing: ${missing.join(', ')}`);
  });

  /* ---------- S12-08 ---------- */
  await t('S12-08 Cache d.ts 方法名/返回值与运行时一致', async () => {
    const { Cache } = require(path.join(ROOT, 'index.js'));
    const block = dts.slice(dts.indexOf('class Cache'), dts.indexOf('class Plugin'));
    assert.ok(!/\bflush\s*\(/.test(block), 'd.ts 不应声明不存在的 flush()');
    const runtime = Object.getOwnPropertyNames(Cache.prototype).filter(x => !x.startsWith('_') && x !== 'constructor');
    const undeclared = runtime.filter(m => !re(m).test(block));
    assert.deepStrictEqual(undeclared, [], `Cache undeclared: ${undeclared.join(', ')}`);
    // 返回值口径：set -> 'OK'，del -> 删除条数
    const c = new Cache();
    assert.strictEqual(c.set('k', 'v'), 'OK');
    assert.strictEqual(c.del('k'), 1);
  });

  /* ---------- S12-09 ---------- */
  await t('S12-09 JSQLFormat d.ts 方法/构造签名与运行时一致', async () => {
    const { JSQLFormat } = require(path.join(ROOT, 'index.js'));
    const start = dts.indexOf('class JSQLFormat');
    const block = dts.slice(start, dts.indexOf('\n  }', start));
    assert.ok(!/\bdump\s*\(/.test(block), 'd.ts 不应声明不存在的 dump()');
    assert.ok(!/\bload\s*\(/.test(block), 'd.ts 不应声明不存在的 load()');
    assert.ok(/constructor\(path: string, encryptKey\?: unknown\)/.test(block), '构造签名应为 (path, encryptKey)');
    const inst = new JSQLFormat(path.join(tmpDir, 'unused.jsql'));
    assert.strictEqual(typeof inst.dump, 'undefined');
    assert.strictEqual(typeof inst.load, 'undefined');
    const runtime = Object.getOwnPropertyNames(JSQLFormat.prototype).filter(x => !x.startsWith('_') && x !== 'constructor');
    const undeclared = runtime.filter(m => !re(m).test(block));
    assert.deepStrictEqual(undeclared, [], `JSQLFormat undeclared: ${undeclared.join(', ')}`);
  });

  /* ---------- S12-10 ---------- */
  await t('S12-10 过期 list 的 lpop/rpop 返回 null', async () => {
    const { Cache } = require(path.join(ROOT, 'index.js'));
    const c = new Cache();
    c.lpush('k', 'a', 'b');
    c._getExpires().set('k', Date.now() - 60);
    assert.strictEqual(c.lpop('k'), null);
    assert.strictEqual(c.rpop('k'), null);
    assert.strictEqual(c.exists('k'), 0);
  });

  /* ---------- S12-11 ---------- */
  await t('S12-11 源码无 Array.prototype.at() 调用点，engines 下限兼容', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    assert.ok(/^>=14/.test(pkg.engines.node), `engines.node=${pkg.engines.node}`);
    const sqlSrc = fs.readFileSync(path.join(ROOT, 'lib', 'sql.js'), 'utf8');
    // 描述符上的自定义取值方法已更名为 atRow，不得再出现 .at( 内置数组访问调用点。
    const hits = sqlSrc.split('\n').filter(line => /\.\s*at\s*\(/.test(line));
    assert.deepStrictEqual(hits, [], `unexpected .at( usage: ${hits.join(' | ')}`);
  });

  /* ---------- S12-12 ---------- */
  await t('S12-12 JSQL_NO_STAR_NAG=1 静音 star 提示', async () => {
    const nag = require(path.join(ROOT, 'lib', 'star-nag'));
    const src = fs.readFileSync(path.join(ROOT, 'lib', 'star-nag.js'), 'utf8');
    assert.ok(/process\.env\.JSQL_NO_STAR_NAG/.test(src), '源码必须读取该环境变量');
    process.env.JSQL_NO_STAR_NAG = '1';
    let out = '';
    nag.nag({ out: { write: x => { out += x; } }, force: true });
    assert.strictEqual(out.length, 0, 'env=1 时不应输出提示');
    delete process.env.JSQL_NO_STAR_NAG;
    out = '';
    nag.nag({ out: { write: x => { out += x; } }, force: true });
    assert.ok(out.length > 0, '未设环境变量时照常输出提示');
  });

  /* ---------- S12-13 ---------- */
  await t('S12-13 BTree 唯一模式重复键抛唯一约束冲突(1062)', async () => {
    const { BTree } = require(path.join(ROOT, 'index.js'));
    const unique = new BTree(4, true);
    unique.insert(1, 0);
    let threw = false;
    try { unique.insert(1, 1); } catch (e) { threw = e.code === 1062; }
    assert.ok(threw, '重复键应抛 ER_DUP_ENTRY(1062)');
    assert.deepStrictEqual(unique.search(1), [0]);
    const plain = new BTree(4, false);
    plain.insert(1, 0); plain.insert(1, 1);
    assert.deepStrictEqual(plain.search(1), [0, 1]);
  });

  /* ---------- S12-14 ---------- */
  await t('S12-14 jsql_format 写 Invalid Date 抛带码业务错误(非裸 RangeError)', async () => {
    const Fmt = require(path.join(ROOT, 'lib', 'jsql_format'));
    const f = new Fmt(path.join(tmpDir, 's12-14.jsql'));
    let err = null;
    try { f.writeTable('t', { d: { type: 'datetime' } }, [{ d: new Date(NaN) }], 'id'); }
    catch (e) { err = e; }
    assert.ok(err, '应当拒绝 Invalid Date');
    assert.ok(!(err instanceof RangeError), `不应裸抛 RangeError: ${err.message}`);
    assert.ok(err.code === 1292, `error code=${err.code}`);
  });

  /* ---------- S12-15 ---------- */
  await t('S12-15 updater 非全局分支 command 不带 -g', async () => {
    const updater = require(path.join(ROOT, 'lib', 'updater'));
    const fakeFetch = async () => JSON.stringify({ version: '9.9.9' });
    const res = await updater.runUpdate({
      fetchImpl: fakeFetch, global: false, localDependency: true, checkOnly: false, dryRun: false,
    });
    assert.ok(res.command && !/install -g/.test(res.command), `command=${res.command}`);
    assert.ok(res.localHint && !/install -g/.test(res.localHint), `localHint=${res.localHint}`);
    assert.strictEqual(res.command, res.localHint);
    const checked = await updater.runUpdate({
      fetchImpl: fakeFetch, global: false, localDependency: true, checkOnly: true, dryRun: false,
    });
    assert.ok(checked.command && !/install -g/.test(checked.command), `checkOnly command=${checked.command}`);
  });

  /* ---------- S12-16 ---------- */
  await t('S12-16 ModuleManager/Datastore/Plugin 运行时方法均在 d.ts 声明', async () => {
    const rt = require(path.join(ROOT, 'index.js'));
    for (const name of ['ModuleManager', 'Datastore', 'Plugin']) {
      const methods = Object.getOwnPropertyNames(rt[name].prototype).filter(x => !x.startsWith('_') && x !== 'constructor');
      const block = dts.slice(dts.indexOf('class ' + name), dts.indexOf('class ', dts.indexOf('class ' + name) + 1));
      const undeclared = methods.filter(m => !re(m).test(block));
      assert.deepStrictEqual(undeclared, [], `${name} undeclared: ${undeclared.join(', ')}`);
    }
  });

  /* ---------- S12-17 ---------- */
  await t('S12-17 JSQL 接口声明 insertColumns', async () => {
    const block = dts.slice(dts.indexOf('class JSQL'), dts.indexOf('class ', dts.indexOf('class JSQL') + 1));
    assert.ok(re('insertColumns').test(block), 'd.ts 应声明 insertColumns');
    const inst = new WASM.JSQL();
    assert.strictEqual(typeof inst.insertColumns, 'function');
    await inst.stop();
  });

  /* ---------- S12-18 ---------- */
  await t('S12-18 环形引用抛受控 TypeError 而非栈溢出 RangeError', async () => {
    const bj = require(path.join(ROOT, 'lib', 'bigint_json'));
    const self = { name: 'x' }; self.ref = self;
    const arr = { list: [1, 2] }; arr.list.push(arr);
    for (const [label, obj] of [['self', self], ['cycle-in-array', arr]]) {
      let err = null;
      try { bj.stringify(obj); } catch (e) { err = e; }
      assert.ok(err, `${label} should throw`);
      assert.ok(!(err instanceof RangeError), `${label} should not stack overflow: ${err.message}`);
      assert.ok(/circular|Circular|cyclic/i.test(err.message), `${label} controlled message: ${err.message}`);
    }
  });

  /* ---------- S12-19 ---------- */
  await t('S12-19 bin/jsql-server 带可执行位', async () => {
    const bp = path.join(ROOT, 'bin', 'jsql-server');
    const st = fs.statSync(bp);
    assert.ok(st.mode & 0o111, `mode=${st.mode.toString(8)}`);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
