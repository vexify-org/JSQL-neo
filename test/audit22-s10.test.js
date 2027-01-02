/* audit22 切片 S10 回归测试：JS API / 持久化 / WAL / 备份 / 索引
 *
 * 覆盖已接受缺陷：A22-S10-01、02、03、04、05、06、08、09、10、11、12、13、14、15
 * （07 已由 Organizer 去重剔除，不在本文件）。
 * 纯本地引擎（内存 / os.tmpdir 临时目录），仅 Node 内置模块 + 仓库源码；
 * 用例名带缺陷 ID，临时目录用例末清理。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}
const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a22-s10-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {} };

(async () => {
  // ── A22-S10-01 [P2] disk/hybrid 删后同主键重插，脏删除标记残留，重开撞 1062 ──
  await t('A22-S10-01 disk 删后同主键重插，刷盘重开仅保留最新一行', async () => {
    const dir = mkdir();
    const ddir = path.join(dir, 'dir');
    let db = new Database(ddir, { mode: 'disk', fileLock: false });
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await db.insert('t', { id: 1, v: 'one' });
    await db.flush();
    await db.remove('t', { id: 1 });
    await db.insert('t', { id: 1, v: 'two' });
    await db.flush();
    const memRows = await db.find('t', {});
    assert.strictEqual(memRows.length, 1);
    db.close();

    let reopenError = null;
    let reopened = null;
    try {
      reopened = new Database(ddir, { mode: 'disk', fileLock: false });
      const rows = await reopened.find('t', {});
      assert.strictEqual(rows.length, 1);
      assert.deepStrictEqual(rows[0], { id: 1, v: 'two' });
    } catch (e) {
      reopenError = e;
    } finally {
      if (reopened) reopened.close();
    }
    assert.ifError(reopenError);
    rmdir(dir);
  });

  // ── A22-S10-02 [P3] export() 漏掉懒加载未触达的整表 ──
  await t('A22-S10-02 export() 覆盖目录内全部已持久化表（与 backup 同口径预加载）', async () => {
    const dir = mkdir();
    const ddir = path.join(dir, 'dir');
    let db = new Database(ddir, { mode: 'disk', fileLock: false });
    await db.createTable('a', { id: { type: 'integer', primaryKey: true } });
    await db.createTable('b', { id: { type: 'integer', primaryKey: true } });
    await db.insert('a', { id: 1 });
    await db.insert('b', { id: 1 });
    db.close();

    db = new Database(ddir, { mode: 'disk', fileLock: false });
    await db.find('a', {}); // 只触达 a，不访问 b
    const exported = db.export();
    assert.ok(Object.keys(exported).includes('a'));
    assert.ok(Object.keys(exported).includes('b'), '懒加载表 b 不应被 export 漏掉');
    db.close();
    rmdir(dir);
  });

  // ── A22-S10-03 [P3] attach 名称可覆盖内置方法/属性 ──
  await t('A22-S10-03 attach 拒绝遮蔽内置方法名，close 仍可调用', () => {
    const a = new Database(':memory:');
    const b = new Database(':memory:');
    let threw = null;
    try { a.attach('close', b); } catch (e) { threw = e; }
    assert.ok(threw, 'attach 内置方法名 close 应被拒绝');
    assert.ok(threw && (threw.code === 1058 || threw.code === 'ER_BAD_TABLE_NAME'));
    assert.strictEqual(typeof a.close, 'function');
    // 合法附属库名仍可挂接并摘除
    a.attach('aux', b);
    assert.deepStrictEqual(a.getAttached(), ['aux']);
    a.detach('aux');
    assert.deepStrictEqual(a.getAttached(), []);
    a.close();
    b.close();
  });

  // ── A22-S10-04 [P3] 非字符串 encryptKey 构造期被结构化拒绝 ──
  await t('A22-S10-04 非字符串 encryptKey 抛 ER_INVALID_KEY（不再落盘才裸 TypeError）', () => {
    const dir = mkdir();
    const cases = [1234567890123456, Buffer.alloc(16), true];
    for (const key of cases) {
      assert.throws(
        () => new Database(path.join(dir, 'k.json'), { encryptKey: key, fileLock: false }),
        (e) => e.code === 'ER_INVALID_KEY'
      );
    }
    // 合法字符串密钥仍可用
    const db = new Database(path.join(dir, 'ok.json'), { encryptKey: '0123456789abcdef', fileLock: false });
    db.close();
    rmdir(dir);
  });

  // ── A22-S10-05 [P3] 非字符串 filePath 抛结构化错误 ──
  await t('A22-S10-05 非字符串 filePath 抛 ER_INVALID_PATH（不再裸 endsWith TypeError）', () => {
    for (const fp of [123, {}, [], true]) {
      assert.throws(
        () => new Database(fp),
        (e) => e.code === 'ER_INVALID_PATH' || e.code === 1102
      );
    }
    // null / ':memory:' 仍走内存模式
    const m1 = new Database(null);
    const m2 = new Database(':memory:');
    m1.close(); m2.close();
  });

  // ── A22-S10-06 [P3] 构造选项 isolationLevel 白名单校验 ──
  await t('A22-S10-06 构造期非法 isolationLevel 抛 ER_NOT_SUPPORTED，与 setter 同口径', () => {
    assert.throws(
      () => new Database(':memory:', { isolationLevel: 'SERIALIZABLE' }),
      (e) => e.code === 'ER_NOT_SUPPORTED' || e.code === 1235
    );
    const db = new Database(':memory:', { isolationLevel: 'REPEATABLE_READ' });
    assert.strictEqual(db.getIsolationLevel(), 'REPEATABLE_READ');
    db.close();
  });

  // ── A22-S10-08 [P3] createTable schema 形状/列类型/列名校验 ──
  await t('A22-S10-08 非对象 schema / 未知列类型在建表期被结构化拒绝；空对象 schemaless 保留', async () => {
    const db = new Database(':memory:');
    const rejected = [
      ['null schema', 'n1', null],
      ['array schema', 'n2', []],
      ['unknown type', 'n4', { id: { type: 'zzz_not_a_type' } }],
    ];
    for (const [label, name, schema] of rejected) {
      await assert.rejects(
        () => db.createTable(name, schema),
        (e) => typeof e.code === 'number' || typeof e.code === 'string',
        label
      );
    }
    // 空对象是引擎既有的 schemaless 建表口径，保留兼容
    await db.createTable('schemaless', {});
    // 合法 schema 正常建表
    await db.createTable('ok', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    db.close();
  });

  // ── A22-S10-09 [P3] createTrigger timing/回调/options 校验 ──
  await t('A22-S10-09 createTrigger 校验 timing 枚举、回调函数类型、options 非空', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true } });
    // 非法 timing
    assert.throws(
      () => db.createTrigger('tg1', { event: 'insert', table: 't', timing: 'later' }, () => {}),
      (e) => typeof e.code === 'number' || typeof e.code === 'string'
    );
    // 非函数回调
    assert.throws(
      () => db.createTrigger('tg2', { event: 'insert', table: 't', timing: 'after' }, 'not-a-function'),
      (e) => typeof e.code === 'number' || typeof e.code === 'string'
    );
    // 缺 options
    assert.throws(
      () => db.createTrigger('tg3', undefined, () => {}),
      (e) => typeof e.code === 'number' || typeof e.code === 'string'
    );
    // 合法触发器登记成功
    const onInsert = () => {};
    db.createTrigger('tg4', { event: 'insert', table: 't', timing: 'before' }, onInsert);
    assert.deepStrictEqual(db.getTriggers().map(x => x.name), ['tg4']);
    db.close();
  });

  // ── A22-S10-10 [P3] CSV 往返：数值列 NULL 不再被整行丢弃 ──
  await t('A22-S10-10 CSV 往返 NULL 数值列保留为 null，不产生 1292 丢行', async () => {
    const dir = mkdir();
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, n: { type: 'float' }, active: { type: 'boolean' } });
    await db.insert('t', { id: 1, n: 3.5, active: true });
    await db.insert('t', { id: 2, n: null, active: false });
    const f = path.join(dir, 't.csv');
    db.exportCSV(f, 't');
    const csv = fs.readFileSync(f, 'utf8');
    assert.ok(/^2,\\N,false$/m.test(csv), 'NULL 数值列应导出为 \\N: ' + csv);

    const db2 = new Database(':memory:');
    await db2.createTable('t', { id: { type: 'integer', primaryKey: true }, n: { type: 'float' }, active: { type: 'boolean' } });
    const res = db2.importCSV(f, 't');
    assert.strictEqual(res.count, 2);
    assert.strictEqual(res.warnings.length, 0);
    const rows = await db2.find('t', {});
    assert.strictEqual(rows.length, 2);
    const row2 = rows.find(r => r.id === 2);
    assert.strictEqual(row2.n, null);
    assert.strictEqual(row2.active, false);
    db.close(); db2.close();
    rmdir(dir);
  });

  // ── A22-S10-11 [P3] maxVersions：0 生效，负数归一默认 ──
  await t('A22-S10-11 maxVersions 显式 0 不被折叠成 50；负数归一默认 50', () => {
    const d0 = new Database(':memory:', { maxVersions: 0, versioning: true });
    assert.strictEqual(d0._maxVersions, 0);
    const dNeg = new Database(':memory:', { maxVersions: -3, versioning: true });
    assert.strictEqual(dNeg._maxVersions, 50);
    const dDef = new Database(':memory:', { versioning: true });
    assert.strictEqual(dDef._maxVersions, 50);
    d0.close(); dNeg.close(); dDef.close();
  });

  // ── A22-S10-12 [P3] getVersions 返回内部可变引用 ──
  await t('A22-S10-12 getVersions 返回快照拷贝，外部增删不污染内部历史', () => {
    const db = new Database(':memory:', { versioning: true });
    db._versions['t'] = [{ rows: [] }];
    const g = db.getVersions('t');
    g.push(99);
    g.splice(0, 1);
    const internal = db._versions['t'];
    assert.strictEqual(internal.length, 1);
    assert.deepStrictEqual(internal[0], { rows: [] });
    assert.deepStrictEqual(db.getVersions('missing'), []);
    db.close();
  });

  // ── A22-S10-13 [P3] createView 非函数 queryFn 建视图期拒绝 ──
  await t('A22-S10-13 createView 拒绝非函数 queryFn 与保留名，合法函数可查询', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, age: { type: 'integer' } });
    await db.insertMany('t', [{ id: 1, age: 30 }, { id: 2, age: 17 }]);
    assert.throws(
      () => db.createView('v1', 12345),
      (e) => typeof e.code === 'number' || typeof e.code === 'string'
    );
    assert.deepStrictEqual(db.getViews(), []);
    // 保留名（内置方法）拒绝
    assert.throws(() => db.createView('close', () => {}));
    // 合法视图
    db.createView('adults', (d) => d.t.where({ age: { $gte: 18 } }));
    assert.deepStrictEqual(db.getViews(), ['adults']);
    assert.deepStrictEqual(db.adults.get(), [{ id: 1, age: 30 }]);
    db.close();
  });

  // ── A22-S10-14 [P3] 内存模式 getWALInfo 不透出伪 WAL 路径 ──
  await t('A22-S10-14 内存模式 WAL 关闭时 path 为 null；文件模式保留真实路径', () => {
    const mem = new Database(':memory:');
    const memInfo = mem.getWALInfo();
    assert.strictEqual(memInfo.enabled, false);
    assert.strictEqual(memInfo.path, null);
    mem.close();

    const dir = mkdir();
    const file = path.join(dir, 'db.json');
    const disk = new Database(file, { fileLock: false });
    const diskInfo = disk.getWALInfo();
    assert.strictEqual(diskInfo.enabled, true);
    assert.strictEqual(diskInfo.path, file + '.wal');
    disk.close();
    rmdir(dir);
  });

  // ── A22-S10-15 [P3] 数值构造选项类型/范围校验归一 ──
  await t('A22-S10-15 字符串/脏值数值选项归一默认，负数定时器间隔归一默认', () => {
    const db = new Database(':memory:', {
      memReserveMB: 'abc',
      flushInterval: 'xyz',
      evictInterval: -2,
      slowQueryThreshold: 'slow',
    });
    assert.strictEqual(db._memReserve, 512 * 1024 * 1024);
    assert.strictEqual(db._flushInterval, 200); // memory 模式默认 200
    assert.strictEqual(db._evictInterval, 1000);
    assert.strictEqual(db._slowQueryThreshold, 100);
    db.close();

    // 合法数值原样保留
    const db2 = new Database(':memory:', { memReserveMB: 256, flushInterval: 50, evictInterval: 500, slowQueryThreshold: 200 });
    assert.strictEqual(db2._memReserve, 256 * 1024 * 1024);
    assert.strictEqual(db2._flushInterval, 50);
    assert.strictEqual(db2._evictInterval, 500);
    assert.strictEqual(db2._slowQueryThreshold, 200);
    db2.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
