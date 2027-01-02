/* audit21 S12 回归测试 —— 多引擎一致性 / WASM / native / fallback / 列存 / 浏览器端
 *
 * A21-S12-01 (P1) updateByIds 绕过唯一/主键冲突校验，重复唯一值静默落库。
 * A21-S12-02 (P2) 数组算子 $contains / $size / $all 在绑定层永不命中。
 * A21-S12-03 (P2) 字符串算子 $startsWith / $endsWith 在绑定层永不命中。
 * A21-S12-04 (P2) 嵌套对象 / 点路径过滤在绑定层永不命中。
 * A21-S12-05 (P2) 绑定层 find() 忽略 sort / orderBy / order 排序选项。
 * A21-S12-06 (P2) NATIVE 二进制插批跳过布尔/字符串标量归一。
 * A21-S12-07 (P2) 非自增主键 falsy 值读回时被还原层覆写成内部行 id。
 * A21-S12-08 (P3) $type / $isNull 算子在绑定层永不命中。
 * A21-S12-09 (P3) 纯 JS _matchRow 缺 $nor 分支，$nor 恒匹配空集。
 * A21-S12-10 (P3) browser.mjs find() 默认 limit=100 静默截断。
 * A21-S12-11 (P3) 浏览器构建缺 SQL/prepare 与对象 API 表面。
 * A21-S12-12 (P3) WASM/NATIVE 绑定层未实现 d.ts 声明的 remove / softDelete / restore。
 * A21-S12-13 (P3) 整数列归一口径跨引擎不一致（小数四舍五入 / 布尔→0/1）。
 * A21-S12-14 (P3) JSON 列写非 JSON 纯字符串，绑定层原样落库。
 * A21-S12-15 (P3) Database 未实现 addColumn；回退类委托到不存在的方法。
 * A21-S12-16 (P3) getTableSchema 返回形状不一致：WASM 为 async。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const { Database } = require(path.join(ROOT, 'index.js'));
const WASM = require(path.join(ROOT, 'lib', 'wasm_client'));
const NATIVE = require(path.join(ROOT, 'lib', 'native_client'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-audit21-s12-'));

function makeEngine(label) {
  if (label === 'JS') return new Database(':memory:');
  if (label === 'WASM') return new WASM.JSQL({ modules: false });
  return new NATIVE.JSQL({ modules: false });
}

// 顺序开/关单个引擎，避免 WASM 多实例共享全局核心导致的串数据。
async function runEngine(label, schema, fn) {
  const db = makeEngine(label);
  await db.start();
  await db.createTable('t', schema);
  try { await fn(db); } finally { await db.stop(); }
}

const LABELS = ['JS', 'WASM', 'NATIVE'];

// 错误码兼容：部分错误挂在 err.errno，部分挂在 err.code（数字）。
function errNum(err) { return Number(err.errno != null ? err.errno : err.code); }

(async () => {
  /* ---------- A21-S12-01 ---------- */
  await t('A21-S12-01 updateByIds 唯一键冲突抛 1062，不产生重复唯一值', async () => {
    const schema = {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      name: { type: 'string', unique: true },
      v: { type: 'integer' },
    };
    for (const label of LABELS) {
      await runEngine(label, schema, async (db) => {
        await db.insert('t', { name: 'a', v: 1 });
        await db.insert('t', { name: 'b', v: 2 });
        let err = null;
        try { await db.updateByIds('t', [[1, { name: 'b' }]]); } catch (e) { err = e; }
        assert.ok(err, `${label} 应抛唯一键冲突错误`);
        assert.strictEqual(errNum(err), 1062, `${label} errno=${errNum(err)}`);
        assert.ok(/Duplicate entry/.test(err.message), `${label} message: ${err.message}`);
        const rows = await db.find('t', {}, {});
        assert.strictEqual(rows.filter(r => r.name === 'b').length, 1, `${label} 不应出现两行 name=b`);
      });
    }
  });

  /* ---------- A21-S12-02 ---------- */
  await t('A21-S12-02 $contains/$size/$all 三引擎一致命中', async () => {
    const schema = {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      name: { type: 'string' },
      tags: { type: 'array' },
    };
    const rows = [
      { name: 'Apple', tags: ['x', 'y'] },
      { name: 'Banana', tags: ['y', 'z'] },
      { name: 'Cherry', tags: ['x', 'z'] },
    ];
    const probes = [
      ['$contains', { tags: { $contains: 'x' } }, ['Apple', 'Cherry']],
      ['$size', { tags: { $size: 2 } }, ['Apple', 'Banana', 'Cherry']],
      ['$all', { tags: { $all: ['x', 'z'] } }, ['Cherry']],
    ];
    for (const label of LABELS) {
      await runEngine(label, schema, async (db) => {
        for (const r of rows) await db.insert('t', JSON.parse(JSON.stringify(r)));
        for (const [op, filter, expected] of probes) {
          const got = (await db.find('t', filter, {})).map(r => r.name);
          assert.deepStrictEqual(got, expected, `${label} ${op}`);
        }
      });
    }
  });

  /* ---------- A21-S12-03 ---------- */
  await t('A21-S12-03 $startsWith/$endsWith 三引擎一致命中', async () => {
    const schema = {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      name: { type: 'string' },
    };
    const probes = [
      ['$startsWith', { name: { $startsWith: 'A' } }, ['Apple']],
      ['$endsWith', { name: { $endsWith: 'e' } }, ['Apple']],
    ];
    for (const label of LABELS) {
      await runEngine(label, schema, async (db) => {
        await db.insert('t', { name: 'Apple' });
        for (const [op, filter, expected] of probes) {
          const got = (await db.find('t', filter, {})).map(r => r.name);
          assert.deepStrictEqual(got, expected, `${label} ${op}`);
        }
      });
    }
  });

  /* ---------- A21-S12-04 ---------- */
  await t('A21-S12-04 嵌套对象 / 点路径过滤三引擎一致命中', async () => {
    const schema = {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      meta: { type: 'json' },
    };
    for (const label of LABELS) {
      await runEngine(label, schema, async (db) => {
        await db.insert('t', { meta: { a: { b: 5 } } });
        await db.insert('t', { meta: { a: { b: 7 } } });
        const dotted = (await db.find('t', { 'meta.a.b': 5 }, {})).map(r => String(r.id));
        assert.deepStrictEqual(dotted, ['1'], `${label} dotted`);
        const nested = (await db.find('t', { meta: { a: { b: 7 } } }, {})).map(r => String(r.id));
        assert.deepStrictEqual(nested, ['2'], `${label} nested`);
      });
    }
  });

  /* ---------- A21-S12-05 ---------- */
  await t('A21-S12-05 find() 应用 sort / orderBy 排序选项', async () => {
    const schema = {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      v: { type: 'integer' },
    };
    const rows = [{ v: 30 }, { v: 10 }, { v: 20 }, { v: 50 }, { v: 40 }];
    for (const label of LABELS) {
      await runEngine(label, schema, async (db) => {
        for (const r of rows) await db.insert('t', JSON.parse(JSON.stringify(r)));
        const desc = (await db.find('t', {}, { sort: { v: -1 } })).map(r => r.v);
        assert.deepStrictEqual(desc, [50, 40, 30, 20, 10], `${label} sort desc`);
        const asc = (await db.find('t', {}, { orderBy: 'v', order: 'asc' })).map(r => r.v);
        assert.deepStrictEqual(asc, [10, 20, 30, 40, 50], `${label} orderBy asc`);
      });
    }
  });

  /* ---------- A21-S12-06 ---------- */
  await t('A21-S12-06 无约束表插批不旁路布尔/字符串标量归一', async () => {
    const schema = {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      s: { type: 'string' },
      b: { type: 'boolean' },
    };
    for (const label of LABELS) {
      await runEngine(label, schema, async (db) => {
        let err = null;
        try { await db.insert('t', { s: 'x', b: 'yes' }); } catch (e) { err = e; }
        assert.ok(err, `${label} 布尔列非法值应拒绝`);
        assert.strictEqual(errNum(err), 1292, `${label} errno=${errNum(err)}`);

        await db.insert('t', { s: 42, b: true });
        const rows = await db.find('t', {}, {});
        assert.strictEqual(typeof rows[0].s, 'string', `${label} s 归一为字符串`);
        assert.strictEqual(rows[0].s, '42', `${label} s="42"`);
        await db.insert('t', { s: true, b: false });
        const rows2 = await db.find('t', {}, {});
        assert.strictEqual(rows2[1].s, 'true', `${label} s="true"`);
      });
    }
  });

  /* ---------- A21-S12-07 ---------- */
  await t('A21-S12-07 非自增主键 falsy 值原样保留', async () => {
    const cases = [
      ['int 0', { k: { type: 'integer', primaryKey: true }, v: { type: 'string' } }, [{ k: 0, v: 'zero' }, { k: 1, v: 'one' }]],
      ['string ""', { k: { type: 'string', primaryKey: true }, v: { type: 'string' } }, [{ k: '', v: 'empty' }, { k: 'a', v: 'one' }]],
      ['bool false', { k: { type: 'boolean', primaryKey: true }, v: { type: 'string' } }, [{ k: false, v: 'f' }, { k: true, v: 't' }]],
    ];
    for (const label of LABELS) {
      for (const [caseName, schema, rows] of cases) {
        await runEngine(label, schema, async (db) => {
          for (const r of rows) await db.insert('t', JSON.parse(JSON.stringify(r)));
          const got = (await db.find('t', {}, {})).map(r => r.k);
          assert.deepStrictEqual(got, rows.map(r => r.k), `${label} ${caseName}`);
        });
      }
    }
  });

  /* ---------- A21-S12-08 ---------- */
  await t('A21-S12-08 $type/$isNull 三引擎一致命中', async () => {
    const schema = {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      name: { type: 'string' },
      age: { type: 'integer' },
      tags: { type: 'array' },
    };
    const rows = [
      { name: 'Apple', age: 30, tags: ['x', 'y'] },
      { name: 'Banana', age: 20, tags: ['y', 'z'] },
      { name: 'Cherry', age: null, tags: ['x', 'z'] },
    ];
    const probes = [
      ['$type', { tags: { $type: 'array' } }, ['Apple', 'Banana', 'Cherry']],
      ['$isNull', { age: { $isNull: true } }, ['Cherry']],
    ];
    for (const label of LABELS) {
      await runEngine(label, schema, async (db) => {
        for (const r of rows) await db.insert('t', JSON.parse(JSON.stringify(r)));
        for (const [op, filter, expected] of probes) {
          const got = (await db.find('t', filter, {})).map(r => r.name);
          assert.deepStrictEqual(got, expected, `${label} ${op}`);
        }
      });
    }
  });

  /* ---------- A21-S12-09 ---------- */
  await t('A21-S12-09 纯 JS $nor 命中 A,C（与绑定层一致）', async () => {
    const db = new Database(':memory:');
    await db.start();
    await db.createTable('t', {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      name: { type: 'string' },
      active: { type: 'boolean' },
    });
    try {
      await db.insert('t', { name: 'A', active: true });
      await db.insert('t', { name: 'B', active: false });
      await db.insert('t', { name: 'C', active: null });
      await db.insert('t', { name: 'D', active: true });
      const rows = await db.find('t', { $nor: [{ active: false }, { name: 'D' }] });
      assert.deepStrictEqual(rows.map(r => r.name), ['A', 'C']);
    } finally { await db.stop(); }
  });

  /* ---------- A21-S12-10 ---------- */
  await t('A21-S12-10 browser.mjs find() 默认不隐式截断', async () => {
    const { JSQL } = await import('../wasm/browser.mjs');
    const db = new JSQL();
    await db.start();
    try {
      await db.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, v: { type: 'integer' } });
      for (let i = 0; i < 105; i++) await db.insert('t', { v: i });
      const rows = await db.find('t', {}, {});
      assert.strictEqual(rows.length, 105, `rows=${rows.length}`);
    } finally { await db.stop(); }
  });

  /* ---------- A21-S12-11 ---------- */
  await t('A21-S12-11 浏览器构建暴露对象 API / SQL 入口', async () => {
    const { JSQL } = await import('../wasm/browser.mjs');
    const db = new JSQL();
    await db.start();
    try {
      const present = ['query', 'prepare', 'insertColumns', 'update', 'removeWhere', 'remove',
        'softDelete', 'truncate', 'renameTable', 'stats', 'vectorSearch', 'createIndex', 'dropIndex'];
      for (const m of present) assert.strictEqual(typeof db[m], 'function', `${m} 应为函数`);
      await db.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, v: { type: 'string' } });
      await db.insert('t', { v: 'a' });
      await db.update('t', { v: 'a' }, { v: 'b' });
      assert.strictEqual((await db.find('t', {}, {}))[0].v, 'b');
      await db.removeWhere('t', { v: 'b' });
      assert.strictEqual(await db.exists('t', {}, {}), false);
      await db.insert('t', { v: 'x' });
      const stat = await db.stats();
      assert.strictEqual(stat.totalRows, 1);
      await db.truncate('t');
      assert.strictEqual(await db.count('t'), 0);
    } finally { await db.stop(); }
  });

  /* ---------- A21-S12-12 ---------- */
  await t('A21-S12-12 绑定层暴露 remove / softDelete / restore', async () => {
    const schema = {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      v: { type: 'integer' },
    };
    for (const label of LABELS) {
      await runEngine(label, schema, async (db) => {
        assert.strictEqual(typeof db.remove, 'function', `${label} remove`);
        assert.strictEqual(typeof db.softDelete, 'function', `${label} softDelete`);
        assert.strictEqual(typeof db.restore, 'function', `${label} restore`);
        await db.insert('t', { v: 1 });
        await db.insert('t', { v: 2 });
        const r = await db.remove('t', {}, { multi: true });
        assert.strictEqual(r.ok, true, `${label} remove ok`);
        assert.strictEqual(r.count, 2, `${label} remove count`);
        assert.strictEqual(await db.count('t'), 0, `${label} 已清空`);
      });
    }
    // 核心引擎不支持软删除：绑定层显式抛 ER_NOT_SUPPORTED，不静默假成功。
    for (const label of ['WASM', 'NATIVE']) {
      await runEngine(label, schema, async (db) => {
        assert.throws(() => db.softDelete('t', {}), /ER_NOT_SUPPORTED|not supported/i);
        assert.throws(() => db.restore('t', {}), /ER_NOT_SUPPORTED|not supported/i);
      });
    }
  });

  /* ---------- A21-S12-13 ---------- */
  await t('A21-S12-13 整数列小数四舍五入 / 布尔→0/1 三引擎一致', async () => {
    const schema = {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      i: { type: 'integer' },
      v: { type: 'string' },
    };
    for (const label of LABELS) {
      await runEngine(label, schema, async (db) => {
        await db.insert('t', { v: 'x', i: 1.9 });
        assert.strictEqual((await db.find('t', {}, {}))[0].i, 2, `${label} 1.9 → 2`);
      });
      await runEngine(label, schema, async (db) => {
        await db.insert('t', { v: 'x', i: true });
        assert.strictEqual((await db.find('t', {}, {}))[0].i, 1, `${label} true → 1`);
      });
    }
  });

  /* ---------- A21-S12-14 ---------- */
  await t('A21-S12-14 JSON 列非合法 JSON 字符串被拒绝 1292', async () => {
    const schema = {
      id: { type: 'integer', primaryKey: true, autoIncrement: true },
      j: { type: 'json' },
    };
    for (const label of LABELS) {
      await runEngine(label, schema, async (db) => {
        let err = null;
        try { await db.insert('t', { j: 'hello' }); } catch (e) { err = e; }
        assert.ok(err, `${label} 应抛错`);
        assert.strictEqual(errNum(err), 1292, `${label} errno=${errNum(err)}`);
      });
    }
  });

  /* ---------- A21-S12-15 ---------- */
  await t('A21-S12-15 Database / 回退类暴露 addColumn', async () => {
    const js = new Database(':memory:');
    await js.start();
    try {
      assert.strictEqual(typeof js.addColumn, 'function', 'Database.addColumn');
      await js.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, v: { type: 'string' } });
      await js.addColumn('t', 'n', { type: 'integer' });
      const schema = js.getTableSchema('t');
      assert.ok(schema.n, '新列已登记');
    } finally { await js.stop(); }

    const { _DiskFallbackJSQL } = NATIVE;
    if (_DiskFallbackJSQL) {
      const fb = new _DiskFallbackJSQL({ path: path.join(tmpDir, 'fb-addcol.db') });
      await fb.start();
      try {
        assert.strictEqual(typeof fb.addColumn, 'function', 'fallback addColumn');
        await fb.createTable('t', { id: { type: 'integer', primaryKey: true, autoIncrement: true }, v: { type: 'string' } });
        await fb.addColumn('t', 'n', { type: 'integer' });
        const schema = fb.getTableSchema('t');
        assert.ok(schema.n, '回退类新列已登记');
      } finally { await fb.stop(); }
    }
  });

  /* ---------- A21-S12-16 ---------- */
  await t('A21-S12-16 getTableSchema 三引擎同为同步对象（非 Promise）', async () => {
    for (const label of LABELS) {
      await runEngine(label, { id: { type: 'integer', primaryKey: true } }, async (db) => {
        const schema = db.getTableSchema('t');
        assert.notStrictEqual(typeof schema.then, 'function', `${label} 不应是 Promise`);
        assert.ok(schema && typeof schema === 'object', `${label} schema 为对象`);
      });
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
