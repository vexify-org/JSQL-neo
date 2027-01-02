/* audit23 S10 切片回归测试（14 条已接受条目）。
 *
 * 用例名含缺陷 ID（A23-S10-xx）；只用 Node 内置模块 + 仓库自身代码，
 * 不依赖 NODE_PATH / 外部驱动；可独立 `node test/audit23-s10.test.js` 退出 0。
 * 临时目录走 os.tmpdir()/mkdtemp 并在结束时清理。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database, Cache, migrate, executeSQL } = require('../index.js');

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a23-s10-'));
const rmdir = (dir) => fs.rmSync(dir, { recursive: true, force: true });

// 结构化参数错误：ER_PARSE_ERROR（code 1064），且不能是裸 TypeError。
const isParseError = (e) => !!e
  && (e.code === 1064 || e.code === 'ER_PARSE_ERROR')
  && e.name !== 'TypeError';

(async () => {
  // ── A23-S10-01 stats()/totalRows/逐表 rowCount 与 count()/find() 可见行口径一致 ──
  await t('A23-S10-01 软删除行不计入 stats.totalRows / rowCount', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', {
      _softDelete: true,
      id: { type: 'INTEGER', primaryKey: true },
      v: { type: 'TEXT' },
    });
    await db.insertMany('t', [{ v: 'a' }, { v: 'b' }, { v: 'c' }]);
    await db.softDelete('t', { v: 'b' });

    assert.strictEqual(await db.count('t'), 2);
    assert.strictEqual((await db.find('t', {})).length, 2);
    const s = db.stats();
    assert.strictEqual(s.totalRows, 2);
    assert.strictEqual(s.tableStats.t.rowCount, 2);
    db.close();
  });

  // ── A23-S10-02 复合主键表 findById/findByIds/updateById/removeById 元组点查写回命中 ──
  await t('A23-S10-02 复合主键元组点查/更新/删除命中', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE t (a INT, b INT, v TEXT, PRIMARY KEY(a,b))', { safety: false });
    await db.insertMany('t', [{ a: 1, b: 1, v: 'x' }, { a: 1, b: 2, v: 'y' }]);

    const r1 = await db.findById('t', [1, 1]);
    assert.deepStrictEqual(r1 && [r1.a, r1.b, r1.v], [1, 1, 'x']);

    const r2 = await db.findById('t', [1, 2]);
    assert.deepStrictEqual(r2 && [r2.a, r2.b, r2.v], [1, 2, 'y']);

    const upd = await db.updateById('t', [1, 1], { v: 'xx' });
    assert.strictEqual(upd.ok, true);
    assert.strictEqual((await db.findById('t', [1, 1])).v, 'xx');

    const del = await db.removeById('t', [1, 2]);
    assert.strictEqual(del.ok, true);
    assert.strictEqual(await db.findById('t', [1, 2]), null);

    // 批量元组点查同样命中
    const many = await db.findByIds('t', [[1, 1], [1, 2]]);
    assert.strictEqual(many.length, 1);
    assert.strictEqual(many[0].v, 'xx');
    db.close();
  });

  // ── A23-S10-03 Cache 类型不符键抛 WRONGTYPE，不再静默回空 ──
  await t('A23-S10-03 hdel/hgetall/srem/sismember/lpop/rpop/llen 对错误类型键抛 WRONGTYPE', () => {
    const c = new Cache();
    c.set('str', 'hello');
    const wrong = (label, fn) => assert.throws(fn, (e) => e instanceof Error && /WRONGTYPE/.test(e.message), label);

    wrong('hdel(str)', () => c.hdel('str', 'f'));
    wrong('hgetall(str)', () => c.hgetall('str'));
    wrong('srem(str)', () => c.srem('str', 'x'));
    wrong('sismember(str)', () => c.sismember('str', 'x'));
    wrong('lpop(str)', () => c.lpop('str'));
    wrong('rpop(str)', () => c.rpop('str'));
    wrong('llen(str)', () => c.llen('str'));

    // 同类型键正常工作不被误伤
    c.hset('h', 'f', '1');
    assert.strictEqual(c.hgetall('h').f, '1');
    assert.strictEqual(c.hdel('h', 'f'), 1);
    c.sadd('s', 'x');
    assert.strictEqual(c.sismember('s', 'x'), 1);
    c.lpush('l', 'a');
    assert.strictEqual(c.llen('l'), 1);
    assert.strictEqual(c.lpop('l'), 'a');
  });

  // ── A23-S10-04 批量按 id API 入参非数组结构化拒绝，不抛裸 TypeError ──
  await t('A23-S10-04 findByIds/updateByIds/removeByIds 非数组入参抛结构化错误', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'INTEGER', primaryKey: true }, v: { type: 'TEXT' } });
    await db.insert('t', { id: 1, v: 'a' });

    await assert.rejects(async () => db.findByIds('t', undefined), isParseError);
    await assert.rejects(async () => db.findByIds('t', 1), isParseError);
    await assert.rejects(async () => db.updateByIds('t', undefined), isParseError);
    await assert.rejects(async () => db.updateByIds('t', 1), isParseError);
    await assert.rejects(async () => db.removeByIds('t', undefined), isParseError);
    await assert.rejects(async () => db.removeByIds('t', 1), isParseError);

    // 合法数组路径仍正常
    assert.strictEqual((await db.findByIds('t', [1]))[0].v, 'a');
    db.close();
  });

  // ── A23-S10-05 undo(table, steps) 负/NaN/0/非整数步数结构化拒绝 ──
  await t('A23-S10-05 undo 非法步数抛 ER_PARSE_ERROR，不静默 no-op', async () => {
    const db = new Database(':memory:', { versioning: true });
    await db.createTable('t', { id: { type: 'INTEGER', primaryKey: true }, v: { type: 'TEXT' } });
    await db.insert('t', { id: 1, v: 'a' });
    await db.insert('t', { id: 2, v: 'b' });

    for (const bad of [-1, NaN, 0, 1.5, 'x']) {
      await assert.rejects(async () => db.undo('t', bad), isParseError, `steps=${String(bad)}`);
    }
    // 合法步数仍可回退
    const n = db.undo('t', 1);
    assert.ok(typeof n === 'number');
    db.close();
  });

  // ── A23-S10-07 update/exists/delete 的 null/undefined 过滤条件归一到 {} ──
  await t('A23-S10-07 update/exists/delete 接受 null/undefined 过滤条件且不抛裸 TypeError', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'INTEGER', primaryKey: true }, v: { type: 'TEXT' } });
    await db.insert('t', { id: 1, v: 'a' });

    const upd = await db.update('t', null, { v: 'z' });
    assert.strictEqual(upd, 1);
    assert.strictEqual(await db.exists('t', null), true);
    assert.strictEqual(await db.exists('t', undefined), true);
    const del = await db.delete('t', null);
    assert.strictEqual(del, 1);
    assert.strictEqual(await db.exists('t', {}), false);
    db.close();
  });

  // ── A23-S10-08 更新载荷非对象在建写前结构化拒绝，三条写路径口径一致 ──
  await t('A23-S10-08 undefined/null 更新载荷结构化拒绝，不再空更新计成功', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'INTEGER', primaryKey: true }, v: { type: 'TEXT' } });
    await db.insert('t', { id: 1, v: 'a' });

    await assert.rejects(async () => db.update('t', { id: 1 }, undefined), isParseError);
    await assert.rejects(async () => db.updateById('t', 1, undefined), isParseError);
    await assert.rejects(async () => db.updateById('t', 1, null), isParseError);
    await assert.rejects(async () => db.updateByIds('t', [[1, undefined]]), isParseError);
    await assert.rejects(async () => db.updateByIds('t', [[1, null]]), isParseError);

    // 普通对象载荷仍正常
    const ok = await db.updateById('t', 1, { v: 'b' });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual((await db.findById('t', 1)).v, 'b');
    db.close();
  });

  // ── A23-S10-09 migrate.toCSV rows/columns 形状校验 ──
  await t('A23-S10-09 toCSV 非数组 rows/columns 抛结构化错误，缺省列按首行推断', () => {
    for (const bad of [null, 5, undefined, 'x']) {
      assert.throws(() => migrate.toCSV(bad), isParseError, `rows=${String(bad)}`);
    }
    assert.throws(() => migrate.toCSV([], 5), isParseError);
    assert.throws(() => migrate.toCSV([{ a: 1 }], 'cols'), isParseError);

    const csv = migrate.toCSV([{ a: 1, b: 'x,y' }]);
    assert.ok(csv.startsWith('a,b'));
    assert.ok(csv.includes('"x,y"'));
    // 空行集合 + 缺省列不抛错
    assert.strictEqual(migrate.toCSV([]).endsWith('\n'), true);
  });

  // ── A23-S10-10 addMigration 迁移形状注册时校验 ──
  await t('A23-S10-10 addMigration 拒绝 null/非对象/非整数 version/非函数 up', async () => {
    const db = new Database(':memory:');
    await assert.rejects(async () => db.addMigration(null), isParseError);
    await assert.rejects(async () => db.addMigration(undefined), isParseError);
    await assert.rejects(async () => db.addMigration('str'), isParseError);
    await assert.rejects(async () => db.addMigration({ version: 'x', up: () => {} }), isParseError);
    await assert.rejects(async () => db.addMigration({ version: 1 }), isParseError);
    await assert.rejects(async () => db.addMigration({ version: 1, up: 'not-fn' }), isParseError);
    await assert.rejects(async () => db.addMigration({ version: 1, up: () => {}, down: 'not-fn' }), isParseError);

    db.addMigration({ version: 1, up: () => {} });
    assert.strictEqual(db._migrations.length, 1);
    await assert.rejects(async () => db.addMigration({ version: 1, up: () => {} }), /duplicate migration version/);
    db.close();
  });

  // ── A23-S10-11 onChange/onEvent 非函数回调注册时拒绝 ──
  await t('A23-S10-11 onChange/onEvent 非函数回调抛结构化错误，函数回调被调用', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'INTEGER', primaryKey: true }, v: { type: 'TEXT' } });

    assert.throws(() => db.onEvent(123), isParseError);
    assert.throws(() => db.onChange('not-a-function'), isParseError);
    assert.strictEqual(db._eventListeners.filter((x) => typeof x !== 'function').length, 0);
    assert.strictEqual(db._observers.filter((x) => typeof x !== 'function').length, 0);

    let observed = 0;
    db.onChange(() => { observed++; });
    let evt = 0;
    db.onEvent(() => { evt++; });
    await db.insert('t', { id: 1, v: 'a' });
    assert.ok(observed >= 1);
    assert.ok(evt >= 1);
    db.close();
  });

  // ── A23-S10-12 insert/insertMany/export 显式 null 选项归一为空对象 ──
  await t('A23-S10-12 显式 null 选项不再抛裸 TypeError', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'INTEGER', primaryKey: true }, v: { type: 'TEXT' } });
    const ins = await db.insert('t', { id: 1, v: 'a' }, null);
    assert.ok(Array.isArray(ins));
    const many = await db.insertMany('t', [{ id: 2, v: 'b' }], null);
    assert.ok(Array.isArray(many));
    const data = db.export(null);
    assert.deepStrictEqual(Object.keys(data).sort(), ['t']);
    db.close();
  });

  // ── A23-S10-13 restore 先懒加载既有表，不再撞 1050 already exists ──
  await t('A23-S10-13 重开 hybrid 目录后 restore 既有表复用装载备份行', async () => {
    const dir = mkdir();
    try {
      const bk = path.join(dir, 'backup.json');
      let db = new Database(dir, { mode: 'hybrid', fileLock: false });
      await db.createTable('t', { id: { type: 'INTEGER', primaryKey: true }, v: { type: 'TEXT' } });
      await db.insertMany('t', [{ id: 1, v: 'a' }, { id: 2, v: 'b' }]);
      db.backup(bk);
      db.close();

      // 重新打开：t 仅 meta 登记、尚未懒加载进内存
      const db2 = new Database(dir, { mode: 'hybrid', fileLock: false });
      await db2.restore(bk);
      const rows = await db2.find('t', {});
      assert.strictEqual(rows.length, 2);
      assert.deepStrictEqual(rows.map((r) => r.v).sort(), ['a', 'b']);
      db2.close();
    } finally {
      rmdir(dir);
    }
  });

  // ── A23-S10-14 getSlowQueries limit 负数/NaN 回退默认 50，不扭曲条数 ──
  await t('A23-S10-14 getSlowQueries 非法 limit 回退默认，正常条数不变', () => {
    const db = new Database(':memory:');
    for (let i = 0; i < 5; i++) db._logSlowQuery('q' + i, 100, 1);
    assert.strictEqual(db.getSlowQueries(2).length, 2);
    assert.strictEqual(db.getSlowQueries(5).length, 5);
    assert.strictEqual(db.getSlowQueries(-1).length, 5);
    assert.strictEqual(db.getSlowQueries(NaN).length, 5);
    assert.strictEqual(db.getSlowQueries(undefined).length, 5);
    db.close();
  });

  // ── A23-S10-15 链式 where(null) 归一空条件；标量/数组结构化拒绝 ──
  await t('A23-S10-15 where(null) 不过滤，标量/数组条件抛结构化错误', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'INTEGER', primaryKey: true }, v: { type: 'TEXT' } });
    await db.insertMany('t', [{ id: 1, v: 'a' }, { id: 2, v: 'b' }]);

    const all = await db._tables.t.where(null).get();
    assert.strictEqual(all.length, 2);
    const undef = await db._tables.t.where(undefined).get();
    assert.strictEqual(undef.length, 2);

    assert.throws(() => db._tables.t.where(5).get(), isParseError);
    assert.throws(() => db._tables.t.where('x').get(), isParseError);
    assert.throws(() => db._tables.t.where([{ v: 'a' }]).get(), isParseError);

    const hit = await db._tables.t.where({ v: 'a' }).get();
    assert.strictEqual(hit.length, 1);
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
