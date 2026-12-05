/*
 * WAL 崩溃恢复回归测试（P1-1）
 *
 * 背景：6.3.3 及以前的 _recoverFromWAL() 只做 fs.unlinkSync 删除 WAL 文件，
 * 从不回放任何操作；且构造函数用 fs.existsSync(dataFile) 短路，
 * 新建库崩溃后连 WAL 都不会被读取。合起来的效果是：
 * 「WAL / 崩溃恢复」是虚假宣传 —— 实测开启 wal:true 后 kill -9 必然丢数据。
 *
 * 6.3.4 修复：
 *   1. WAL 改为 append-only JSONL + fsync
 *   2. insert/update/removeById 现在都写 WAL
 *   3. _recoverFromWAL 真正按 sequence 顺序回放
 *   4. 构造函数在「数据文件不存在但 WAL 存在」时也走恢复流程
 *   5. .jsql 二进制格式分支不再提前 return 跳过恢复
 *
 * 本测试用「不调用 save() 直接丢弃实例」模拟 kill -9。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('../lib/database.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('[OK]   ' + name); }
    else { fail++; console.log('[FAIL] ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); }
}

function tmpFile(tag) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-wal-' + tag + '-'));
    return { dir, file: path.join(dir, 'db.jsql') };
}

// Windows：实例仍握着 db.jsql.lock / WAL 句柄时 rmSync 会 EPERM（POSIX 允许
// unlink 打开中的文件，Windows 不允许）。删目录前先 close 掉本块打开的全部
// 实例（断言均已跑完，close 只做收尾、不影响崩溃模拟语义），再带重试删除。
function cleanup(dir, dbs) {
    for (const d of dbs) { try { d.close(); } catch (_) {} }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
const SCHEMA = { id: { type: 'integer', primaryKey: true }, v: { type: 'string' }, n: { type: 'integer' } };

(async () => {
    console.log('--- 1. 全新库崩溃：WAL 必须恢复出全部数据 ---');
    {
        const { dir, file } = tmpFile('new');
        const db = new Database(file, { wal: true, autoSave: false });
        await db.createTable('t', SCHEMA);
        await db.insert('t', { id: 1, v: 'important' });
        await db.insert('t', { id: 2, v: 'second' });
        await db.updateById('t', 1, { v: 'updated' });
        await db.insert('t', { id: 3, v: 'third' });
        await db.removeById('t', 3);
        // 模拟 kill -9：直接丢弃，不 save 不 stop
        const db2 = new Database(file, { wal: true, fileLock: false });
        const rows = await db2.find('t', {});
        ok('崩溃后表仍存在', Object.keys(db2._tables).includes('t'));
        ok('崩溃后行数正确 (2)', rows.length === 2, rows.length);
        ok('崩溃后 update 已回放', rows.find(r => r.id === 1)?.v === 'updated', rows);
        ok('崩溃后第二行存在', rows.find(r => r.id === 2)?.v === 'second');
        ok('崩溃后 delete 已回放', !rows.find(r => r.id === 3));
        ok('回放后 WAL 已检查点', !fs.existsSync(file + '.wal'));
        cleanup(dir, [db, db2]);
    }

    console.log('--- 2. 快照 + WAL 叠加：save 后的新写入也要恢复 ---');
    {
        const { dir, file } = tmpFile('mix');
        const db = new Database(file, { wal: true, autoSave: false });
        await db.createTable('t', SCHEMA);
        await db.insert('t', { id: 1, v: 'a' });
        await db.insert('t', { id: 2, v: 'b' });
        db.save();                       // 快照：2 行，WAL 应清空
        ok('save 后 WAL 被清空', !fs.existsSync(file + '.wal'));
        await db.insert('t', { id: 3, v: 'c-after-save' });   // 只进 WAL
        const db2 = new Database(file, { wal: true, fileLock: false });
        const rows = await db2.find('t', {});
        ok('快照 2 行 + WAL 1 行 = 3 行', rows.length === 3, rows.length);
        ok('WAL 中的新行已恢复', rows.find(r => r.id === 3)?.v === 'c-after-save');
        cleanup(dir, [db, db2]);
    }

    console.log('--- 3. 幂等：二次重开不得重复回放 ---');
    {
        const { dir, file } = tmpFile('idem');
        const db = new Database(file, { wal: true, autoSave: false });
        await db.createTable('t', SCHEMA);
        await db.insert('t', { id: 1, v: 'x' });
        await db.insert('t', { id: 2, v: 'y' });
        const db2 = new Database(file, { wal: true, fileLock: false });
        const r2 = await db2.find('t', {});
        const db3 = new Database(file, { wal: true, fileLock: false });
        const r3 = await db3.find('t', {});
        ok('首次恢复 2 行', r2.length === 2, r2.length);
        ok('二次重开仍 2 行（不重复回放）', r3.length === 2, r3.length);
        cleanup(dir, [db, db2, db3]);
    }

    console.log('--- 4. WAL 为 append-only JSONL，崩溃写半的尾行可容错 ---');
    {
        const { dir, file } = tmpFile('torn');
        const db = new Database(file, { wal: true, autoSave: false });
        await db.createTable('t', SCHEMA);
        await db.insert('t', { id: 1, v: 'ok' });
        // 模拟崩溃时最后一行只写了一半
        fs.appendFileSync(file + '.wal', '{"op":"insert","table":"t","ro');
        const db2 = new Database(file, { wal: true, fileLock: false });
        const rows = await db2.find('t', {});
        ok('半截尾行被丢弃，完整记录仍恢复', rows.length === 1, rows.length);
        ok('数据内容正确', rows[0] && rows[0].v === 'ok', rows);
        cleanup(dir, [db, db2]);
    }

    console.log('--- 5. deleteById / dropTable 也进 WAL ---');
    {
        const { dir, file } = tmpFile('del');
        const db = new Database(file, { wal: true, autoSave: false });
        await db.createTable('t', SCHEMA);
        await db.createTable('u', SCHEMA);
        await db.insert('t', { id: 1, v: 'a' });
        await db.insert('u', { id: 1, v: 'b' });
        await db.dropTable('u');
        const db2 = new Database(file, { wal: true, fileLock: false });
        ok('被 drop 的表未复活', !db2._tables.u, Object.keys(db2._tables));
        ok('保留的表数据完整', (await db2.find('t', {})).length === 1);
        cleanup(dir, [db, db2]);
    }

    console.log('--- 6. 未开启 wal 时不应产生 .wal 文件 ---');
    {
        const { dir, file } = tmpFile('off');
        const db = new Database(file, { wal: false, autoSave: false });
        await db.createTable('t', SCHEMA);
        await db.insert('t', { id: 1, v: 'a' });
        ok('未开启 wal 时无 .wal 文件', !fs.existsSync(file + '.wal'));
        cleanup(dir, [db]);
    }

    console.log('--- 6b. 兼容 6.3.3 的旧格式 WAL（单行 JSON 数组）---');
    {
        // 升级场景：用户本地残留旧版写出的数组格式 WAL，不得被静默丢弃
        const { dir, file } = tmpFile('oldfmt');
        fs.writeFileSync(file + '.wal', JSON.stringify([
            { op: 'createTable', table: 'legacy', schema: SCHEMA },
        ]));
        const db = new Database(file, { wal: true, fileLock: false });
        ok('旧格式数组 WAL 能被回放', !!db._tables.legacy, Object.keys(db._tables));
        cleanup(dir, [db]);
    }

    console.log('--- 7. 回放后索引仍可用（B-Tree 重建）---');
    {
        const { dir, file } = tmpFile('idx');
        const db = new Database(file, { wal: true, autoSave: false });
        await db.createTable('t', SCHEMA);
        db.createTable && 0;
        for (let i = 1; i <= 30; i++) await db.insert('t', { id: i, v: 'v' + i, n: i });
        db._tables.t.createIndex('n');
        const db2 = new Database(file, { wal: true, fileLock: false });
        const found = await db2.find('t', { n: 17 });
        ok('回放后按索引字段查询正确', found.length === 1 && found[0].id === 17, found);
        const cnt = await db2.find('t', { n: { $gte: 25 } });
        ok('回放后范围查询正确', cnt.length === 6, cnt.length);
        cleanup(dir, [db, db2]);
    }

    console.log('--- 8. 默认即 WAL：不传 wal、也不调用 save() 也必须恢复 ---');
    {
        const { dir, file } = tmpFile('default');
        const db = new Database(file, { autoSave: false });
        ok('文件模式默认启用 WAL', db._walEnabled === true);
        await db.createTable('t', SCHEMA);
        await db.createTable('np', { x: { type: 'string' } });
        await db.insert('t', { id: 1, v: 'a' });
        await db.updateById('t', 1, { v: 'a2' });
        await db.insert('np', { x: 'n1' });
        await db.insert('np', { x: 'n2' });
        await db.delete('np', { x: 'n1' });
        ok('写入后立即产生 .wal', fs.existsSync(file + '.wal'));

        const db2 = new Database(file, { fileLock: false });   // 不传 wal，模拟进程崩溃后重启
        const rows = await db2.find('t', {});
        const npRows = await db2.find('np', {});
        ok('默认 WAL 恢复主键表', rows.length === 1 && rows[0].v === 'a2', rows);
        ok('默认 WAL 恢复无主键表', npRows.length === 1 && npRows[0].x === 'n2', npRows);
        cleanup(dir, [db, db2]);
    }

    console.log('--- 9. audit7 H1-1: 未提交事务的 DDL 帧不参与崩溃回放 ---');
    {
        const { dir, file } = tmpFile('h1-ddl');
        const db = new Database(file, { wal: true, autoSave: false, fileLock: false });
        await db.createTable('a', SCHEMA);
        await db.insert('a', { id: 1, v: 'keep' });
        await db.beginTx();
        await db.createTable('ghost', SCHEMA);
        await db.insert('ghost', { id: 9, v: 'x' });
        // 不 commit / 不 rollback / 不 close，直接重开模拟 kill -9
        const db2 = new Database(file, { wal: true, fileLock: false });
        ok('未提交事务建的表不复活', !db2.hasTable('ghost'), db2.getTables());
        ok('已提交表数据完整', (await db2.find('a', {})).length === 1);
        cleanup(dir, [db, db2]);
    }
    {
        const { dir, file } = tmpFile('h1-drop');
        const db = new Database(file, { wal: true, autoSave: false, fileLock: false });
        await db.createTable('a', SCHEMA);
        await db.insert('a', { id: 1, v: 'keep' });
        await db.beginTx();
        await db.dropTable('a');
        const db2 = new Database(file, { wal: true, fileLock: false });
        ok('未提交事务的 dropTable 不生效', db2.hasTable('a'), db2.getTables());
        ok('被回滚删除的表数据完整', (await db2.find('a', {})).length === 1);
        cleanup(dir, [db, db2]);
    }

    console.log('--- 10. audit7 H1-2: 目录懒加载模式下已提交的 dropTable/renameTable 回放生效 ---');
    {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-wal-h1drop-'));
        const seed = new Database(dir, { mode: 'hybrid', wal: true, fileLock: false });
        await seed.createTable('a', SCHEMA);
        await seed.insert('a', { id: 1, v: 'keep' });
        await seed.close();
        fs.writeFileSync(dir + '.wal', JSON.stringify({ op: 'dropTable', table: 'a' }) + '\n');
        const db = new Database(dir, { mode: 'hybrid', wal: true, fileLock: false });
        ok('懒加载表被已提交 dropTable 删掉', !db.hasTable('a'), db.getTables());
        ok('meta 登记已清除', !db._meta.tables.a);
        cleanup(dir, [db]);
    }
    {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-wal-h1ren-'));
        const seed = new Database(dir, { mode: 'hybrid', wal: true, fileLock: false });
        await seed.createTable('a', SCHEMA);
        await seed.insert('a', { id: 1, v: 'keep' });
        await seed.close();
        fs.writeFileSync(dir + '.wal', JSON.stringify({ op: 'renameTable', from: 'a', to: 'b' }) + '\n');
        const db = new Database(dir, { mode: 'hybrid', wal: true, fileLock: false });
        ok('懒加载表被已提交 renameTable 改名', !db.hasTable('a') && db.hasTable('b'), db.getTables());
        const rows = await db.find('b', {});
        ok('改名后行数据仍在', rows.length === 1 && rows[0].v === 'keep', rows);
        cleanup(dir, [db]);
    }

    console.log('--- 11. audit7 H1-3: renameTable 回放同步落地，新表名后续行不丢失、无旧表幽灵 ---');
    {
        const { dir, file } = tmpFile('h1-renrace');
        const db = new Database(file, { wal: true, autoSave: false, fileLock: false });
        await db.createTable('old', SCHEMA);
        await db.insert('old', { id: 1, v: 'a' });
        await db.close();
        const ops = [
            { op: 'createTable', table: 'old', schema: SCHEMA },
            { op: 'upsertRows', table: 'old', pk: 'id', rows: [{ id: 1, v: 'a' }] },
            { op: 'renameTable', from: 'old', to: 'new' },
            { op: 'upsertRows', table: 'new', pk: 'id', rows: [{ id: 2, v: 'b' }] },
        ];
        fs.writeFileSync(file + '.wal', ops.map(o => JSON.stringify(o)).join('\n') + '\n');
        const db2 = new Database(file, { wal: true, fileLock: false });
        const tables = db2.getTables();
        ok('改名后不残留旧表幽灵', !tables.includes('old'), tables);
        ok('新表存在', tables.includes('new'), tables);
        const rows = await db2.find('new', {});
        ok('新表包含改名前与改名后的两行',
            rows.length === 2 && rows.find(r => r.id === 1)?.v === 'a' && rows.find(r => r.id === 2)?.v === 'b',
            rows);
        cleanup(dir, [db, db2]);
    }

    console.log('--- 12. audit7 H1-4: 复合主键 / 无单列主键表 UPDATE 回放按键去重，不产生重复行 ---');
    {
        const { dir, file } = tmpFile('h1-nopk');
        const db = new Database(file, { wal: true, autoSave: false, fileLock: false });
        await db.createTable('c', { a: { type: 'integer' }, b: { type: 'integer' }, v: { type: 'string' } });
        await db.insert('c', { a: 1, b: 10, v: 'x' });
        await db.update('c', { a: 1, b: 10 }, { v: 'y' });
        const db2 = new Database(file, { wal: true, fileLock: false });
        const rows = await db2.find('c', {});
        ok('无主键表更新后回放无重复行', rows.length === 1 && rows[0].v === 'y', rows);
        cleanup(dir, [db, db2]);
    }
    {
        const { dir, file } = tmpFile('h1-cpk');
        const db = new Database(file, { wal: true, autoSave: false, fileLock: false });
        await db.createTable('c', {
            a: { type: 'integer', primaryKey: true },
            b: { type: 'integer', primaryKey: true },
            v: { type: 'string' }
        });
        await db.insert('c', { a: 1, b: 10, v: 'x' });
        await db.update('c', { a: 1, b: 10 }, { v: 'y' });
        await db.insert('c', { a: 2, b: 20, v: 'z' });
        const db2 = new Database(file, { wal: true, fileLock: false });
        const rows = await db2.find('c', {});
        ok('复合主键表更新后回放按元组去重',
            rows.length === 2 && rows.find(r => r.a === 1 && r.b === 10)?.v === 'y',
            rows);
        cleanup(dir, [db, db2]);
    }

    console.log('--- 13. audit7 H1-5: ROLLBACK TO SAVEPOINT 撤销的新建表，提交后崩溃回放不复活 ---');
    {
        const { dir, file } = tmpFile('h1-sp');
        const db = new Database(file, { wal: true, autoSave: false, fileLock: false });
        await db.createTable('a', SCHEMA);
        await db.insert('a', { id: 1, v: 'base' });
        await db.beginTx();
        db.savepoint('s1');
        await db.createTable('ghost', SCHEMA);
        await db.insert('ghost', { id: 9, v: 'g' });
        db.rollbackTo('s1');
        const compensated = db._walOps.some(o => o.op === 'dropTable' && o.table === 'ghost');
        ok('保存点回滚为新建表补了 dropTable 补偿帧', compensated);
        await db.commitTx();
        const db2 = new Database(file, { wal: true, fileLock: false });
        ok('提交后回放被撤销的表不复活', !db2.hasTable('ghost'), db2.getTables());
        ok('保留表数据完整', (await db2.find('a', {})).length === 1);
        cleanup(dir, [db, db2]);
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
