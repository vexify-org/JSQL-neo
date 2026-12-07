/* audit12 PR05 回归测试：B/01 软删唯一键复用与 purge；B/05 JSON 列 SQL 写入结构化落库；
   B/06 event:'delete' 触发器别名挂钩；B/07 AFTER 触发器抛错回滚；C/05 JSON 布尔提取保真 */
const assert = require('assert');
const Database = require('../lib/database.js');
const { executeSQL } = require('../lib/sql.js');

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

(async () => {
  // ---------- B/01 [P2]：软删行释放唯一键，且存在 purge 硬删路径 ----------
  await t('audit12 B/01 软删行释放唯一键可复用，purge 彻底清除软删行', async () => {
    const db = new Database(':memory:');
    await db.createTable('users', {
      _softDelete: true,
      id: { type: 'integer', primaryKey: true },
      email: { type: 'string', unique: true },
      name: { type: 'string' },
    });
    await db.insertMany('users', [
      { id: 1, email: 'a@x.com', name: 'Alice' },
      { id: 2, email: 'b@x.com', name: 'Bob' },
    ]);
    const table = db._tables.users;
    assert.strictEqual(table.removeSoft({ id: 1 }), 1);
    // 唯一键已释放：同邮箱新行可插入
    await db.insert('users', { id: 3, email: 'a@x.com', name: 'Dup' });
    assert.strictEqual(await db.count('users'), 2);

    // Table.purge 硬删已软删行
    assert.strictEqual(typeof table.purge, 'function');
    assert.strictEqual(table.purge({ id: 1 }), 1);
    assert.deepStrictEqual(table._rows.map(r => r.id).sort(), [2, 3]);

    // DB 层 purgeWhere 同样只清软删行
    await db.insert('users', { id: 4, email: 'c@x.com', name: 'C' });
    table.removeSoft({ id: 4 });
    const r = await db.purgeWhere('users', { id: 4 });
    assert.deepStrictEqual(r, { ok: true, count: 1 });
    assert.strictEqual(await db.count('users'), 2);
    await db.close();
  });

  // ---------- B/05 [P2]：JSON 列经 SQL 字面量写入解析为对象/数组 ----------
  await t('audit12 B/05 JSON 列 SQL 写入解析为对象/数组，不再与对象形状混存', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE j (id INT PRIMARY KEY, data JSON)');
    await executeSQL(db, "INSERT INTO j VALUES (1, '{\"city\":\"LA\",\"meta\":{\"n\":3}}')");
    await executeSQL(db, "INSERT INTO j VALUES (2, '[1,2,3]')");
    const rows = await db.find('j', {});
    const r1 = rows.find(r => r.id === 1);
    const r2 = rows.find(r => r.id === 2);
    assert.strictEqual(typeof r1.data, 'object');
    assert.deepStrictEqual(r1.data, { city: 'LA', meta: { n: 3 } });
    assert.strictEqual(Array.isArray(r2.data), true);
    assert.deepStrictEqual(r2.data, [1, 2, 3]);
    await db.close();
  });

  // ---------- B/06 [P3]：event:'delete' 归一到 remove 钩子并真正触发 ----------
  await t('audit12 B/06 event:delete 触发器挂上 beforeRemove 钩子并在删除时触发', async () => {
    const db = new Database(':memory:');
    await db.createTable('log', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    const fired = [];
    db.createTrigger('t_del', { timing: 'before', event: 'delete', table: 'log' }, (row) => {
      fired.push('fired ' + JSON.stringify(row));
    });
    await db.insert('log', { id: 1, v: 'x' });
    await db.removeById('log', 1);
    assert.deepStrictEqual(fired, ['fired {"id":1}']);
    const triggers = db.getTriggers();
    assert.ok(triggers.some(x => x.name === 't_del' && x.event === 'delete'));
    await db.close();
  });

  // ---------- B/07 [P3]：AFTER 触发器抛错回滚已提交行/已合并字段 ----------
  await t('audit12 B/07 AFTER 触发器抛错回滚 INSERT 行与 UPDATE 字段，BEFORE 仍中止', async () => {
    // AFTER INSERT 抛错：行不得留存
    const db3 = new Database(':memory:');
    await db3.createTable('t3', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    db3.createTrigger('t_throw', { timing: 'after', event: 'insert', table: 't3' }, () => {
      throw new Error('boom after trigger');
    });
    await assert.rejects(() => db3.insert('t3', { id: 1, v: 'a' }), /boom after trigger/);
    assert.deepStrictEqual(await db3.find('t3', {}), []);

    // AFTER UPDATE 抛错：字段回滚到旧值
    const db5 = new Database(':memory:');
    await db5.createTable('t5', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    await db5.insert('t5', { id: 1, v: 'old' });
    db5.createTrigger('t_uthrow', { timing: 'after', event: 'update', table: 't5' }, () => {
      throw new Error('boom after update');
    });
    await assert.rejects(() => db5.update('t5', { id: 1 }, { v: 'new' }), /boom after update/);
    assert.deepStrictEqual(await db5.find('t5', {}), [{ id: 1, v: 'old' }]);

    // BEFORE INSERT 抛错：行本来就不入库（对照口径）
    const db4 = new Database(':memory:');
    await db4.createTable('t4', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
    db4.createTrigger('t_bthrow', { timing: 'before', event: 'insert', table: 't4' }, () => {
      throw new Error('boom before trigger');
    });
    await assert.rejects(() => db4.insert('t4', { id: 1, v: 'a' }), /boom before trigger/);
    assert.deepStrictEqual(await db4.find('t4', {}), []);
    await db3.close(); await db5.close(); await db4.close();
  });

  // ---------- C/05 [P3]：JSON 路径提取布尔保留原生 true/false，谓词布尔仍为 1/0 ----------
  await t('audit12 C/05 ->/JSON_EXTRACT 提取布尔保真，LIKE 谓词仍返回 1/0', async () => {
    const db = new Database(':memory:');
    await executeSQL(db, 'CREATE TABLE app_config (id INT PRIMARY KEY, cfg JSON)');
    const cfg = { theme: { dark: true, colors: ['#fff', '#000'] }, port: 8080, name: 'demo', ratio: 0.5 };
    await executeSQL(db, 'INSERT INTO app_config (id, cfg) VALUES (1, ?)', [JSON.stringify(cfg)]);

    const ext = await executeSQL(db,
      "SELECT cfg->'$.theme.dark' AS dark, cfg->>'$.name' AS name, cfg->'$.ratio' AS ratio, cfg->'$.theme.colors' AS colors FROM app_config WHERE id=1");
    const row = ext.rows[0];
    assert.strictEqual(row[0], true);
    assert.strictEqual(typeof row[0], 'boolean');
    assert.strictEqual(row[1], 'demo');
    assert.strictEqual(typeof row[2], 'number');
    assert.strictEqual(Array.isArray(row[3]), true);

    const ex = await executeSQL(db, "SELECT JSON_EXTRACT(cfg, '$.theme.dark') FROM app_config WHERE id=1");
    assert.strictEqual(ex.rows[0][0], true);
    assert.strictEqual(typeof ex.rows[0][0], 'boolean');

    // SQL 谓词布尔口径不变：LIKE 结果仍为 1/0
    const like = await executeSQL(db, "SELECT 'abc' LIKE 'abc'");
    assert.strictEqual(like.rows[0][0], 1);
    await db.close();
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
