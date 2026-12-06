/*
 * audit10 G3 回归测试：core-api（#653 #654 #655 #656 #657）
 *   node test/audit10-pr03.test.js
 *
 * 653: 目录模式重开不再泄漏 __indexes__ / __uniqueGroups__，export 不带内部键，
 *      唯一/复合唯一索引重开后仍拒绝重复键，export→import 往返值一致；
 * 654: NativeJSQL 提供 insertMany 批量入口；
 * 655: wasm JSQL / NativeJSQL 提供 begin() 事务别名；
 * 656: wasm/native 补齐 update / removeWhere / truncate / renameTable / stats /
 *      保存点族方法面（保存点在 wasm/native 上显式抛 ER_NOT_SUPPORTED）；
 * 657: Database.find 支持 orderBy / order / sort 排序，未传排序时保持插入序。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  Database, JSQL, NativeJSQL, exportTableToJSON, importFromJSON,
} = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${e && e.message}`); }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const tmpDir = tag => fs.mkdtempSync(path.join(os.tmpdir(), `jsql-a10g3-${tag}-`));
const INTERNAL_KEYS = ['__indexes__', '__uniqueGroups__'];

(async () => {
  // ---------- #653 目录模式重开泄漏内部索引元数据键 ----------
  await t('audit10 #653 重开不泄漏内部键、export 不带键、索引重开后仍拒重复、往返一致', async () => {
    const dir = tmpDir('653');
    let db = new Database(dir, { mode: 'disk', flushInterval: 1 });
    await db.createTable('students', {
      student: { type: 'integer', primaryKey: true },
      course: { type: 'string' },
      grade: { type: 'integer' },
      email: { type: 'string' },
    });
    await db.insertMany('students', [
      { student: 1, course: 'math', grade: 90, email: 'a@x.com' },
      { student: 2, course: 'bio', grade: 80, email: 'b@x.com' },
    ]);
    await db.query('CREATE UNIQUE INDEX idx_email ON students(email)');
    await db.query('CREATE UNIQUE INDEX idx_composite ON students(student, course)');
    await db.close();

    // 重开：行对象不得携带内部元数据键
    db = new Database(dir, { mode: 'disk' });
    const rows = await db.find('students', {});
    for (const r of rows) {
      for (const k of INTERNAL_KEYS) assert.ok(!(k in r), `重开行不得带 ${k}`);
    }

    // exportTableToJSON 导出的行同样不得带内部键
    const exp = await exportTableToJSON(db, 'students');
    for (const r of exp.rows) {
      for (const k of INTERNAL_KEYS) assert.ok(!(k in r), `导出行不得带 ${k}`);
    }

    // 唯一索引 / 复合唯一组重开后仍拒绝重复键（索引元数据没有被丢弃）
    await assert.rejects(
      () => db.insert('students', { student: 3, course: 'math', grade: 70, email: 'a@x.com' }),
      /dup|unique|Duplicate/i, '重复 email 必须被唯一索引拒绝');
    await assert.rejects(
      () => db.insert('students', { student: 1, course: 'math', grade: 70, email: 'c@x.com' }),
      /dup|unique|Duplicate/i, '重复 (student, course) 必须被复合唯一组拒绝');

    // export→import 往返值一致
    const dir2 = tmpDir('653imp');
    const db2 = new Database(dir2, { mode: 'disk', flushInterval: 1 });
    await importFromJSON(db2, { students: exp });
    const imp = await db2.find('students', {});
    assert.strictEqual(JSON.stringify(imp), JSON.stringify(exp.rows), '往返值不一致');

    await db.close();
    await db2.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  });

  // ---------- #654 NativeJSQL 缺 insertMany ----------
  await t('audit10 #654 NativeJSQL insertMany 批量写入可用', async () => {
    const db = new NativeJSQL();
    await db.start();
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    const ids = await db.insertMany('t', [{ id: 1, name: 'A' }, { id: 2, name: 'B' }]);
    assert.ok(Array.isArray(ids) && ids.length === 2, 'insertMany 应返回两条 id');
    await sleep(150); // native 写操作走 opBuffer 定时批量 flush
    assert.strictEqual(await db.count('t'), 2);
    const row = await db.findById('t', 1);
    assert.strictEqual(row.name, 'A');
    await db.stop();
  });

  // ---------- #655 wasm / native 缺 begin() ----------
  await t('audit10 #655 wasm/native begin() 事务别名可用', async () => {
    for (const [n, C] of [['wasm', JSQL], ['native', NativeJSQL]]) {
      const db = new C();
      await db.start();
      assert.strictEqual(typeof db.begin, 'function', `${n} 应提供 begin()`);
      const txId = await db.begin();
      assert.notStrictEqual(txId, undefined, `${n} begin 应返回事务 id`);
      await db.commit();
      await db.stop();
    }
    // 纯 JS Database 对照：begin/commit 既有契约不变
    const js = new Database(':memory:');
    assert.strictEqual(typeof js.begin, 'function');
    js.begin();
    js.commit();
    js.close();
  });

  // ---------- #656 跨引擎对象 API 面不齐 ----------
  await t('audit10 #656 wasm/native 对象 API 面对齐且行为正确', async () => {
    for (const [n, C] of [['wasm', JSQL], ['native', NativeJSQL]]) {
      const db = new C();
      await db.start();

      const want = ['renameTable', 'truncate', 'update', 'removeWhere',
        'savepoint', 'rollbackTo', 'releaseSavepoint', 'listSavepoints', 'stats'];
      for (const m of want) {
        assert.strictEqual(typeof db[m], 'function', `${n} 缺方法 ${m}`);
      }

      await db.createTable('t', {
        id: { type: 'integer', primaryKey: true },
        name: { type: 'string' },
        age: { type: 'integer' },
      });
      await db.insertMany('t', [
        { id: 1, name: 'A', age: 31 },
        { id: 2, name: 'B', age: 17 },
        { id: 3, name: 'C', age: 40 },
      ]);
      await sleep(n === 'native' ? 150 : 10);

      // update(filter, updates) → 更新行数 + 命中行被改
      const upd = await db.update('t', { age: 17 }, { age: 18 });
      assert.strictEqual(upd, 1, 'update 应命中 1 行');
      await sleep(n === 'native' ? 150 : 10);
      assert.strictEqual((await db.find('t', { id: 2 }))[0].age, 18);

      // removeWhere(filter) → { ok, count }
      const rm = await db.removeWhere('t', { name: 'A' });
      assert.deepStrictEqual(rm, { ok: true, count: 1 });
      await sleep(n === 'native' ? 150 : 10);
      assert.strictEqual(await db.count('t'), 2);

      // renameTable(old, new) → 新表可查、旧表注销
      await db.renameTable('t', 't2');
      assert.deepStrictEqual(db.getTables(), ['t2']);
      assert.strictEqual((await db.find('t2', { id: 3 }))[0].name, 'C');

      // stats() → 表数 / 总行数 / 表级概览
      const st = await db.stats();
      assert.strictEqual(st.tables, 1);
      assert.strictEqual(st.totalRows, 2);
      assert.ok(st.tableStats.t2, 'stats 应包含 t2 概览');

      // truncate → 删除行数，整表清空
      const tr = await db.truncate('t2');
      assert.strictEqual(tr, 2);
      await sleep(n === 'native' ? 150 : 10);
      assert.strictEqual(await db.count('t2'), 0);

      // 保存点族：wasm/native 无行级快照，显式抛不支持错误，listSavepoints 为空
      assert.deepStrictEqual(db.listSavepoints(), []);
      assert.throws(() => db.savepoint('sp1'), /no savepoint support|ER_NOT_SUPPORTED/);
      assert.throws(() => db.rollbackTo('sp1'), /no savepoint support|ER_NOT_SUPPORTED/);
      assert.throws(() => db.releaseSavepoint('sp1'), /no savepoint support|ER_NOT_SUPPORTED/);

      await db.stop();
    }
  });

  // ---------- #657 find 忽略 orderBy / order / sort ----------
  await t('audit10 #657 find orderBy/order/sort 生效，默认插入序不变', async () => {
    const db = new Database(':memory:');
    await db.createTable('users', {
      id: { type: 'integer', primaryKey: true },
      name: { type: 'string' },
      age: { type: 'integer' },
    });
    await db.insertMany('users', [
      { id: 1, name: 'Alice', age: 31 },
      { id: 2, name: 'Bob', age: 17 },
      { id: 3, name: 'Carol', age: 40 },
    ]);

    // 未传排序：保持默认插入序
    assert.deepStrictEqual((await db.find('users', {})).map(r => r.id), [1, 2, 3]);

    // orderBy + order desc，limit 1 → 最大 age（Carol, 40）
    const desc = await db.find('users', {}, { orderBy: 'age', order: 'desc', limit: 1 });
    assert.strictEqual(desc[0].id, 3);

    // nedb 风格 sort { age: -1 }，limit 1 → Carol
    const sortDesc = await db.find('users', {}, { sort: { age: -1 }, limit: 1 });
    assert.strictEqual(sortDesc[0].id, 3);

    // orderBy asc，limit 1 → 最小 age（Bob, 17）
    const asc = await db.find('users', {}, { orderBy: 'age', order: 'asc', limit: 1 });
    assert.strictEqual(asc[0].id, 2);

    // sort { age: 1 } 全量升序
    const sortAsc = await db.find('users', {}, { sort: { age: 1 } });
    assert.deepStrictEqual(sortAsc.map(r => r.id), [2, 1, 3]);

    await db.close();
  });

  console.log(`${passed} passed, ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
})();
