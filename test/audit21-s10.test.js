/* audit21 切片 S10 回归测试：JS API / 持久化 / WAL / 备份恢复 / 加密 / 存储格式 / 缓存
 *
 * 覆盖 FINDINGS.md 中的 A21-S10-01 .. A21-S10-15；每条用例名带缺陷 ID。
 * 全部为纯本地引擎（内存 / 临时目录），临时库文件落在 os.tmpdir() 并在用例结束后清理。
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Database } = require('../index.js');
const migrate = require('../lib/migrate.js');
const Cache = require('../lib/cache.js');
const JSQLFormat = require('../lib/jsql_format.js');
const dt = require('../lib/date-types.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}
const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a21-s10-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };

(async () => {
  // ── A21-S10-01 [P3] delete() 未挂只读事务守卫，READ ONLY 事务内仍可删除行
  await t('A21-S10-01 READ ONLY 事务内 delete() 抛 1792，行不被删除', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await db.insert('t', { id: 1, v: 'a' });
    await db.insert('t', { id: 2, v: 'b' });
    db.begin('READ_COMMITTED', { accessMode: 'READ ONLY' });
    let code = null;
    try { await db.delete('t', { id: 1 }); } catch (e) { code = e.code; }
    assert.strictEqual(code, 1792, 'delete 应抛 ER_TRANSACTION_READ_ONLY(1792)');
    assert.deepStrictEqual(await db.find('t', {}), [{ id: 1, v: 'a' }, { id: 2, v: 'b' }]);
    await db.rollback();
    await db.close();
  });

  // ── A21-S10-02 [P3] import() 未挂只读事务守卫，READ ONLY 事务内仍可整表灌入
  await t('A21-S10-02 READ ONLY 事务内 import() 抛 1792，行保持 0', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    db.begin('READ_COMMITTED', { accessMode: 'READ ONLY' });
    let code = null;
    try { db.import({ t: [{ id: 9, v: 'x' }] }); } catch (e) { code = e.code; }
    assert.strictEqual(code, 1792);
    assert.deepStrictEqual(await db.find('t', {}), []);
    await db.rollback();
    await db.close();
  });

  // ── A21-S10-03 [P3] restore() 未挂只读事务守卫，READ ONLY 事务内仍可整表恢复
  await t('A21-S10-03 READ ONLY 事务内 restore() 抛 1792，行不被恢复', async () => {
    const dir = mkdir();
    const src = new Database(':memory:');
    await src.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await src.insert('t', { id: 1, v: 'a' });
    const bak = path.join(dir, 'b.json');
    src.backup(bak);
    await src.close();

    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    db.begin('READ_COMMITTED', { accessMode: 'READ ONLY' });
    let code = null;
    try { db.restore(bak); } catch (e) { code = e.code; }
    assert.strictEqual(code, 1792);
    assert.deepStrictEqual(await db.find('t', {}), []);
    await db.rollback();
    await db.close();
    rmdir(dir);
  });

  // ── A21-S10-04 [P3] verifyBackup 漏检幽灵表，仍报 ok:true
  await t('A21-S10-04 verifyBackup 检出 rowCounts/checksums 中登记但 tables 缺失的幽灵表', async () => {
    const dir = mkdir();
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await db.insert('t', { id: 1, v: 'a' });
    const bak = path.join(dir, 'b.json');
    db.backup(bak);
    const j = JSON.parse(fs.readFileSync(bak, 'utf8'));
    const ghost = path.join(dir, 'ghost.json');
    fs.writeFileSync(ghost, JSON.stringify({
      __jsql_backup__: 1,
      rowCounts: { ghost: 3 },
      checksums: { ghost: 'deadbeef' },
      tables: { t: j.tables.t },
    }));
    const res = db.verifyBackup(ghost);
    assert.strictEqual(res.ok, false);
    assert.ok(res.mismatches.some(m => m.table === 'ghost' && /missing from backup/.test(m.reason)),
      '应报告 ghost 表缺失：' + JSON.stringify(res.mismatches));
    await db.close();
    rmdir(dir);
  });

  // ── A21-S10-05 [P3] legacy 单文件加密库错密钥漏出裸 OpenSSL bad-decrypt 错误
  await t('A21-S10-05 错密钥打开 legacy 加密库抛结构化 ER_DECRYPTION_FAILED，不泄漏裸 OpenSSL 错误', async () => {
    const dir = mkdir();
    const file = path.join(dir, 'enc.json');
    const key = '1234567890123456';
    const src = new Database(file, { encryptKey: key, fileLock: false });
    await src.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await src.insert('t', { id: 1, v: 'a' });
    await src.stop();

    let caught = null;
    try { new Database(file, { encryptKey: 'wrongkey12345678', fileLock: false }); }
    catch (e) { caught = e; }
    assert.ok(caught, '错密钥打开必须抛错');
    assert.strictEqual(caught.code, 'ER_DECRYPTION_FAILED');
    assert.strictEqual(caught.errno, 1226);
    assert.ok(caught.cause, '应保留原始 OpenSSL 错误作为 cause');

    const good = new Database(file, { encryptKey: key, fileLock: false });
    await good.stop();
    rmdir(dir);
  });

  // ── A21-S10-06 [P3] import() schema 推断只取首行样本，后续行新字段被裁剪
  await t('A21-S10-06 import() schema 覆盖两行字段并集，后续行新字段 b 保留', async () => {
    const db = new Database(':memory:');
    db.import({ t: [{ a: 1 }, { a: 2, b: 'x' }] });
    const schema = db.getTableSchema('t');
    assert.ok('b' in schema, 'schema 应包含第二行新字段 b');
    const rows = await db.find('t', {});
    assert.deepStrictEqual(rows, [{ a: 1 }, { a: 2, b: 'x' }]);
    await db.close();
  });

  // ── A21-S10-07 [P3] import() 把 BigInt 列推断成 string，BigInt 行被 1292 拒绝
  await t('A21-S10-07 import() BigInt 列推断为 bigint，BigInt 行入库成功', async () => {
    const db = new Database(':memory:');
    db.import({ t: [{ id: 1, bi: BigInt('9007199254740993') }] });
    const schema = db.getTableSchema('t');
    assert.strictEqual(schema.bi.type, 'bigint');
    const rows = await db.find('t', {});
    assert.strictEqual(String(rows[0].bi), '9007199254740993');
    await db.close();
  });

  // ── A21-S10-08 [P3] Cache.set 把 object/array/boolean 静默字符串化
  await t('A21-S10-08 Cache.set 对象/数组按 WRONGTYPE 拒绝；标量走字符串模型', () => {
    const c = new Cache();
    assert.throws(() => c.set('o', { a: 1 }), /WRONGTYPE/);
    assert.throws(() => c.set('arr', [1, 2]), /WRONGTYPE/);
    assert.throws(() => c.set('map', new Map([['x', 1]])), /WRONGTYPE/);
    // 既有 Redis 标量字符串模型：number/boolean/string 经 String() 归一为字符串
    c.set('n', 42);
    c.set('b', true);
    c.set('s', 'hi');
    assert.strictEqual(c.get('n'), '42');
    assert.strictEqual(c.get('b'), 'true');
    assert.strictEqual(c.get('s'), 'hi');
  });

  // ── A21-S10-09 [P3] validateDateTime 吞掉 ISO 时间串尾部非法字符
  await t('A21-S10-09 datetime 非法尾部字符（T 分隔 / 空格分隔）均按 1292 拒绝，合法 ISO 正常往返', () => {
    assert.throws(() => dt.validateDateType('2024-01-15T10:30:00garbage', 'datetime', 'c'),
      (e) => e.code === 1292);
    assert.throws(() => dt.validateDateType('2024-01-15 10:30:00x', 'datetime', 'c'),
      (e) => e.code === 1292);
    // 合法形式仍正常规范化
    assert.strictEqual(dt.validateDateType('2024-01-15T10:30:00Z', 'datetime', 'c'), '2024-01-15 10:30:00');
    assert.strictEqual(dt.validateDateType('2024-01-15T10:30:00+08:00', 'datetime', 'c'), '2024-01-15 02:30:00');
  });

  // ── A21-S10-10 [P3] CSV 导入只对列名 id 做空主键剔除，非 id 主键保留空串主键
  await t('A21-S10-10 migrate.importFromCSV 非自增主键空值行跳过并告警，合法行正常入库', async () => {
    const db = new Database(':memory:');
    await db.createTable('p', { code: { type: 'string', primaryKey: true }, v: { type: 'string' } });
    const r1 = await migrate.importFromCSV(db, 'p', 'code,v\n,x\n,y\n', { header: true });
    assert.strictEqual(r1.inserted, 0);
    const warns = r1.warnings || [];
    assert.ok(warns.some(w => w.kind === 'emptyPrimaryKey' && w.column === 'code'),
      '应记录 emptyPrimaryKey 告警：' + JSON.stringify(warns));
    assert.deepStrictEqual(await db.find('p', {}), []);

    const r2 = await migrate.importFromCSV(db, 'p', 'code,v\nc1,z\n', { header: true });
    assert.strictEqual(r2.inserted, 1);
    assert.deepStrictEqual(await db.find('p', {}), [{ code: 'c1', v: 'z' }]);
    await db.close();
  });

  // ── A21-S10-11 [P3] import() 首行 null 样本字段被推断成 string，后续类型失真无告警
  await t('A21-S10-11 import() 全程 null-only 字段回退 string；非 null 样本按后续数值定型', async () => {
    const db = new Database(':memory:');
    db.import({ t: [{ a: null, b: 'x' }, { a: 5, b: 'y' }] });
    const schema = db.getTableSchema('t');
    assert.strictEqual(schema.a.type, 'integer');
    assert.strictEqual(schema.b.type, 'string');
    await db.close();
  });

  // ── A21-S10-12 [P3] 无主键表落盘 superblock rowCount 恒为 0
  await t('A21-S10-12 无主键表落盘重开后 superblock rowCount 与实际行数一致', () => {
    const dir = mkdir();
    const f = path.join(dir, 'nopk.jsql');
    const fmt = new JSQLFormat(f);
    fmt.saveAll({ t: { schema: { v: { type: 'string' } }, rows: [{ v: 'x' }, { v: 'y' }], pkField: null } });
    fmt._close();

    const fmt2 = new JSQLFormat(f);
    const rows = fmt2.readTableSync('t').rows;
    assert.strictEqual(fmt2.tables.get('t').rowCount, 2);
    assert.strictEqual(rows.length, 2);
    fmt2._close();
    rmdir(dir);
  });

  // ── A21-S10-13 [P3] importCSV() 未挂只读事务守卫
  await t('A21-S10-13 READ ONLY 事务内 importCSV() 抛 1792，行不被灌入', async () => {
    const dir = mkdir();
    const csv = path.join(dir, 'x.csv');
    fs.writeFileSync(csv, 'id,v\n1,a\n');
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    db.begin('READ_COMMITTED', { accessMode: 'READ ONLY' });
    let code = null;
    try { db.importCSV(csv, 't'); } catch (e) { code = e.code; }
    assert.strictEqual(code, 1792);
    assert.deepStrictEqual(await db.find('t', {}), []);
    await db.rollback();
    await db.close();
    rmdir(dir);
  });

  // ── A21-S10-14 [P3] importCSV 表头精确名匹配，未做大小写折叠
  await t('A21-S10-14 importCSV 表头 ID 折叠到 schema 列 id，行 id=1', async () => {
    const dir = mkdir();
    const csv = path.join(dir, 'x.csv');
    fs.writeFileSync(csv, 'ID,v\n1,a\n');
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    db.importCSV(csv, 't');
    assert.deepStrictEqual(await db.find('t', {}), [{ id: 1, v: 'a' }]);
    await db.close();
    rmdir(dir);
  });

  // ── A21-S10-15 [P3] Database#import 覆盖既有表时丢弃目标侧既有列值
  await t('A21-S10-15 import 覆盖既有表时按主键合并，目标侧既有列 extra 保留原值', async () => {
    const db = new Database(':memory:');
    await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' }, extra: { type: 'string' } });
    await db.insert('t', { id: 1, v: 'a', extra: 'keep' });
    db.import({ t: [{ id: 1, v: 'b' }] });
    assert.deepStrictEqual(await db.find('t', {}), [{ id: 1, v: 'b', extra: 'keep' }]);
    await db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  console.error('not ok - audit21 S10 回归测试未完成\n  ' + (e && e.stack || e));
  process.exit(1);
});
