/* audit20 切片 S10 回归测试：JS 引擎 API / 持久化 / 恢复
 *
 * 覆盖 S10-01、02、03、04、05a、05b、06、07、08、09、10、11、12、13。
 * 每条用例名带缺陷 ID；全部为纯本地引擎（内存 / 临时目录），不依赖外部驱动。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database, Table, Query, migrate } = require('../index.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}
const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-s10-'));

(async () => {
  // ── S10-01 [P2] 目录/混合模式 stats() 预加载懒表，新实例未触达表时不再返回 0 tables / 0 rows
  await t('S10-01 disk 模式重开后 stats() 统计全部已持久化表与行数', async () => {
    const dir = mkdir();
    let db = new Database(dir, { mode: 'disk', fileLock: false });
    await db.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    await db.createTable('logs', { id: { type: 'integer', primaryKey: true }, msg: { type: 'string' } });
    await db.insert('users', { id: 1, name: 'A' });
    await db.insert('logs', { id: 1, msg: 'x' });
    await db.stop();
    db = new Database(dir, { mode: 'disk', fileLock: false });
    // 不主动访问任何表，直接取 stats
    const s = db.stats();
    assert.strictEqual(s.tables, 2, 'stats 应登记两张表');
    assert.strictEqual(s.totalRows, 2, 'stats 行数应为 2');
    assert.deepStrictEqual(Object.keys(s.tableStats).sort(), ['logs', 'users']);
    db.close();
  });

  // ── S10-02 [P3] encryptKey:'' 不再被 || null 静默置空，空串按非法长度拒绝
  await t('S10-02 空串 encryptKey 抛 ER_INVALID_KEY，非法长度同口径拒绝', () => {
    const dir = mkdir();
    assert.throws(
      () => new Database(path.join(dir, 'e.json'), { encryptKey: '' }),
      (e) => e.code === 'ER_INVALID_KEY'
    );
    assert.throws(
      () => new Database(path.join(dir, 'e2.json'), { encryptKey: 'abc' }),
      (e) => e.code === 'ER_INVALID_KEY'
    );
  });

  // ── S10-03 [P3] legacy 单文件加密库无密钥打开：识别加密信封并抛结构化错误
  await t('S10-03 无密钥打开加密 legacy 单文件抛 ER_ENCRYPTION_KEY_MISSING', async () => {
    const dir = mkdir();
    const f = path.join(dir, 'db.json');
    let db = new Database(f, { encryptKey: '0123456789abcdef', fileLock: false });
    await db.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    await db.insert('users', { id: 1, name: 'Alice' });
    db.close();
    assert.throws(
      () => new Database(f, { fileLock: false }),
      (e) => e.code === 'ER_ENCRYPTION_KEY_MISSING'
    );
  });

  // ── S10-04 [P3] WAL 回放摘要 / 写盘错误对外可查（getWALInfo）
  await t('S10-04 getWALInfo() 透出 WAL 启用态 / 回放摘要 / 最近写盘错误', () => {
    const db = new Database(':memory:');
    const info = db.getWALInfo();
    assert.ok(info && typeof info === 'object');
    assert.strictEqual(typeof info.enabled, 'boolean');
    assert.ok('pendingOps' in info && 'flushedCount' in info);
    assert.ok('replaySummary' in info && 'lastError' in info);
    assert.strictEqual(info.replaySummary, null);
    assert.strictEqual(info.lastError, null);
    db.close();
  });

  // ── S10-05a [P2] .jsql 二进制单文件持久化 SQL 视图定义，重开后视图可用
  await t('S10-05a .jsql 重开后 SQL 视图定义保留且可查询', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'db.jsql');
    let db = new Database(file, { fileLock: false });
    await db.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' }, age: { type: 'integer' } });
    await db.insertMany('users', [{ id: 1, name: 'A', age: 30 }, { id: 2, name: 'B', age: 17 }]);
    await db.query("CREATE VIEW v_adult AS SELECT id, name FROM users WHERE age >= 18");
    db.close();
    db = new Database(file, { fileLock: false });
    assert.deepStrictEqual(db.getViews(), ['v_adult']);
    const r = await db.query("SELECT * FROM v_adult");
    assert.deepStrictEqual(r.rows, [[1, 'A']]);
    db.close();
  });

  // ── S10-05b [P2] .jsql 持久化命名索引登记，重开后 DROP INDEX 按名定位
  await t('S10-05b .jsql 重开后命名索引登记表保留，DROP INDEX 按名成功', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'db.jsql');
    let db = new Database(file, { fileLock: false });
    await db.createTable('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' }, age: { type: 'integer' } });
    await db.insertMany('users', [{ id: 1, name: 'A', age: 30 }, { id: 2, name: 'B', age: 17 }]);
    await db.query("CREATE UNIQUE INDEX idx_name ON users(name)");
    db.close();
    db = new Database(file, { fileLock: false });
    await db.query("DROP INDEX idx_name ON users", { allowWrites: true });
    db.close();
  });

  // ── S10-06 [P3] db.on('insert'|'update'|'delete') 数据事件回投钩子
  await t('S10-06 on() 注册的 insert/update/delete 回调在写入后触发', async () => {
    const db = new Database(':memory:');
    const hits = { insert: 0, update: 0, delete: 0 };
    db.on('insert', () => hits.insert++);
    db.on('update', () => hits.update++);
    db.on('delete', () => hits.delete++);
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await db.insert('t', { id: 1, v: 'a' });
    await db.updateById('t', 1, { v: 'b' });
    await db.removeById('t', 1);
    assert.deepStrictEqual(hits, { insert: 1, update: 1, delete: 1 });
    db.close();
  });

  // ── S10-07 [P3] verifyBackup() 对加密备份抛结构化错误，而非裸 JSON.parse SyntaxError
  await t('S10-07 verifyBackup 加密备份抛 ER_ENCRYPTION_KEY_MISSING（非 SyntaxError）', async () => {
    const dir = mkdir();
    const src = new Database(path.join(dir, 'src.json'), { encryptKey: '0123456789abcdef', fileLock: false });
    await src.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await src.insert('t', { id: 1, v: 'x' });
    src.backup(path.join(dir, 'enc.bak'));
    src.close();
    const chk = new Database(':memory:');
    assert.throws(
      () => chk.verifyBackup(path.join(dir, 'enc.bak')),
      (e) => e.code === 'ER_ENCRYPTION_KEY_MISSING' && e.name !== 'SyntaxError'
    );
    chk.close();
  });

  // ── S10-08 [P3] restore() 加密备份识别信封，抛结构化错误而非裸 JSON.parse
  await t('S10-08 restore 加密备份抛 ER_ENCRYPTION_KEY_MISSING（非 SyntaxError）', async () => {
    const dir = mkdir();
    const src = new Database(path.join(dir, 'src.json'), { encryptKey: '0123456789abcdef', fileLock: false });
    await src.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await src.insert('t', { id: 1, v: 'x' });
    src.backup(path.join(dir, 'enc.bak'));
    src.close();
    const plain = new Database(':memory:');
    assert.throws(
      () => plain.restore(path.join(dir, 'enc.bak')),
      (e) => e.code === 'ER_ENCRYPTION_KEY_MISSING' && e.name !== 'SyntaxError'
    );
    plain.close();
  });

  // ── S10-09 [P3] index.d.ts 覆盖实现已导出的公共方法
  await t('S10-09 index.d.ts 与 Database/Table/Query 公共方法集对齐', () => {
    const dts = fs.readFileSync(path.join(__dirname, '..', 'index.d.ts'), 'utf8');
    const dbMethods = ['verifyBackup', 'getViews', 'getTriggers', 'addMigration', 'migrate',
      'onChange', 'createChangeStream', 'createView', 'dropView', 'detach', 'getAttached',
      'exportCSV', 'importCSV', 'getCommittedRows', 'getCorruptTables', 'getFormatInfo',
      'getIsolationLevel', 'getMetaCorruption', 'getPersistedTableSchema', 'getRecoveryReport',
      'getSlowQueries', 'getTransactionState', 'getVersions', 'inTransaction', 'markTxFailed',
      'runHook', 'scheduleFlush', 'setIsolationLevel', 'setSlowQueryThreshold', 'snapshot',
      'undo', 'unuse', 'clearSlowQueries', 'convertToColumnar', 'convertToRow', 'findByIdsRaw',
      'createTrigger', 'dropTrigger', 'attach', 'getWALInfo'];
    const queryMethods = ['as', 'avg', 'cache', 'case', 'explain', 'groupStats', 'invalidateCache',
      'join', 'leftJoin', 'rightJoin', 'sum', 'union', 'useHashJoin', 'useNestedLoop', 'window'];
    const tableMethods = ['createBTreeIndex', 'dropColumn', 'isColumnar', 'modifyColumn', 'off',
      'purge', 'removeSoft', 'renameColumn', 'selectInto', 'textSearch', 'toColumnar', 'toRow'];
    for (const m of [...dbMethods, ...queryMethods, ...tableMethods]) {
      assert.ok(dts.includes(m), `index.d.ts 缺少方法声明: ${m}`);
    }
  });

  // ── S10-10 [P3] flush()/stop() 实际 resolve 为实例 this，类型不再标注 Promise<void>
  await t('S10-10 flush()/stop() resolve 值为 Database 实例本身', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true } });
    assert.strictEqual(await db.flush(), db);
    assert.strictEqual(await db.stop(), db);
    db.close();
  });

  // ── S10-11 [P3] 两条导出路径软删行默认口径一致；backup 作为整库快照默认保留
  await t('S10-11 export() 与 migrate 导出默认排除软删行；backup 默认保留可显式排除', async () => {
    const dir = mkdir();
    const db = new Database(':memory:');
    await db.createTable('sd', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' }, _softDelete: true });
    await db.insertMany('sd', [{ id: 1, name: 'a' }, { id: 2, name: 'b' }]);
    await db.softDelete('sd', { id: 1 });
    // db.export() 默认排除软删行，与 migrate 口径一致
    assert.deepStrictEqual(db.export().sd.map(r => r.id), [2]);
    const j = await migrate.exportTableToJSON(db, 'sd');
    assert.deepStrictEqual(j.rows.map(r => r.id), [2]);
    // backup 是整库快照，默认保留软删行；显式 includeSoftDeleted:false 可剔除
    const keep = path.join(dir, 'keep.json');
    db.backup(keep);
    const keepP = JSON.parse(fs.readFileSync(keep, 'utf8'));
    assert.strictEqual(keepP.tables.sd.length, 2);
    const drop = path.join(dir, 'drop.json');
    db.backup(drop, { includeSoftDeleted: false });
    const dropP = JSON.parse(fs.readFileSync(drop, 'utf8'));
    assert.deepStrictEqual(dropP.tables.sd.map(r => r.id), [2]);
    db.close();
  });

  // ── S10-12 [P3] 不传 db 独立构造的 Table 可做纯内存 CRUD，不抛内部 TypeError
  await t('S10-12 独立构造 Table 的内存 CRUD 不抛 _db undefined TypeError', () => {
    const t = new Table('users', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
    t.insert({ id: 1, name: 'A' });
    t.insert({ id: 2, name: 'B' });
    assert.strictEqual(t.count({}), 2);
    t.updateById(2, { name: 'C' });
    assert.deepStrictEqual(t.toJSON(), [{ id: 1, name: 'A' }, { id: 2, name: 'C' }]);
    t.removeById(1);
    assert.deepStrictEqual(t.toJSON(), [{ id: 2, name: 'C' }]);
  });

  // ── S10-13 [P3] Query.distinct 按列去重，类型签名暴露字段形参
  await t('S10-13 Query.distinct(field) 按列去重；d.ts 签名带字段形参', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, g: { type: 'string' }, v: { type: 'integer' } });
    await db.insertMany('t', [{ id: 1, g: 'a', v: 1 }, { id: 2, g: 'a', v: 2 }, { id: 3, g: 'b', v: 3 }]);
    const q = new Query(db._tables.t).select('g').distinct('g');
    assert.deepStrictEqual(q.get(), [{ g: 'a' }, { g: 'b' }]);
    const dts = fs.readFileSync(path.join(__dirname, '..', 'index.d.ts'), 'utf8');
    assert.ok(/distinct\s*\(\s*field\s*:/.test(dts), 'd.ts distinct() 应带字段形参');
    db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})();
