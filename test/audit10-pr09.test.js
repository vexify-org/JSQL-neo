/*
 * audit10 G9（PR09）：WAL 残缺恢复可见性 + 持久化格式版本护栏回归测试
 *
 * 对应 issue：
 *   #695 WAL 尾部半写/截断帧被静默丢弃 → 必须有告警与回放摘要
 *   #696 备份只取快照遗漏 WAL → 打开侧给出 WAL 缺失排查记录
 *   #697 仅 WAL 恢复：bigint/主键等可判定类型约束保留 + 部分恢复告警
 *   #698 损坏 legacy 快照不再静默落成空库 → 显式损坏标记对外可查
 *   #694/#699 文件头写格式版本/生产方标识；高版本明确拒绝；旧文件回退解析；
 *        迁移导出载荷携带生产版本
 *
 * 兼容性红线：6.8.27 / 6.9.1 写出的 disk 目录、legacy `.json`、legacy `.jsql`
 * 旧夹具在新代码下必须仍能打开且逐值一致（见末例）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('../lib/database.js');
const migrate = require('../lib/migrate.js');

let pass = 0, fail = 0;
function ok(name, cond, extra) {
    if (cond) { pass++; console.log('[OK]   ' + name); }
    else { fail++; console.log('[FAIL] ' + name + (extra !== undefined ? ' → ' + JSON.stringify(extra) : '')); }
}

const SCHEMA = {
    id:    { type: 'integer', primaryKey: true, autoIncrement: true },
    code:  { type: 'string', unique: true },
    note:  { type: 'string', nullable: true },
    big:   { type: 'bigint' }
};

function tmpDir(tag) {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-a10g9-' + tag + '-'));
}

function cleanup(dir, dbs) {
    for (const d of dbs) { try { d.close(); } catch (_) {} }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

// 造数：row1 已 save 进快照；row2 提交后只在 WAL（未 save，模拟崩溃前提交）。
async function makeBase(dir) {
    const file = path.join(dir, 'base.json');
    const db = new Database(file, { autoSave: false, walSyncInterval: 0, fileLock: false });
    await db.createTable('wal_t', SCHEMA);
    await db.insert('wal_t', { code: 'WAL-001', note: 'snapshot row', big: 9007199254740993n });
    db.save();
    await db.insert('wal_t', { code: 'WAL-002', note: 'wal-only row', big: 1234567890123456789n });
    db._walCloseFd();
    return { file };
}

(async () => {
    // ---------- #695：WAL 尾部截断/半写帧必须可见，不能静默丢弃 ----------
    console.log('--- #695 truncated WAL tail reports discarded frames ---');
    {
        const base = tmpDir('torn-base');
        const { file } = await makeBase(base);
        const dir = tmpDir('torn');
        fs.copyFileSync(file, path.join(dir, 'base.json'));
        const wal = fs.readFileSync(file + '.wal', 'utf8');
        // 截断到半行：最后一帧不可解析
        fs.writeFileSync(path.join(dir, 'base.json.wal'), wal.slice(0, 150));

        const db = new Database(path.join(dir, 'base.json'), { autoSave: false, walSyncInterval: 0, fileLock: false });
        const rows = await db.find('wal_t', {});
        const summary = db._walReplaySummary;
        const report = db.getRecoveryReport();
        ok('截断后快照行仍可读', rows.length === 1 && rows[0].code === 'WAL-001', rows);
        ok('回放摘要非空（不再为 null）', !!summary, summary);
        ok('摘要记录丢弃帧计数', summary && summary.droppedLines >= 1, summary);
        ok('摘要标注截断尾帧', !!(summary && summary.truncatedTail), summary);
        ok('恢复报告标注 walTruncated', !!(report && report.walTruncated), report);
        ok('恢复报告带截断告警文案', !!(report && report.warnings && report.warnings.join(' ').includes('discarded')), report);
        cleanup(base, []); cleanup(dir, [db]);
    }

    // ---------- #696：只拷快照遗漏 WAL → 打开侧给出缺失排查记录 ----------
    console.log('--- #696 snapshot-only backup flags missing WAL ---');
    {
        const base = tmpDir('miss-base');
        const { file } = await makeBase(base);
        const dir = tmpDir('miss');
        fs.copyFileSync(file, path.join(dir, 'base.json'));   // 刻意不拷 .wal

        const db = new Database(path.join(dir, 'base.json'), { autoSave: false, walSyncInterval: 0, fileLock: false });
        const rows = await db.find('wal_t', {});
        const report = db.getRecoveryReport();
        ok('快照行恢复', rows.length === 1 && rows[0].code === 'WAL-001', rows);
        ok('报告标记 WAL 缺失', !!(report && report.walMissing === true), report);
        ok('报告带有 WAL 缺失提示', !!(report && report.warnings && report.warnings.join(' ').toLowerCase().includes('wal')), report);
        cleanup(base, []); cleanup(dir, [db]);
    }

    // ---------- #697：仅 WAL 重建保留可判定类型/主键，并标注部分恢复 ----------
    console.log('--- #697 WAL-only recovery preserves decidable types/keys + partial warning ---');
    {
        const base = tmpDir('walo-base');
        const { file } = await makeBase(base);
        const dir = tmpDir('walo');
        fs.copyFileSync(file + '.wal', path.join(dir, 'base.json.wal'));   // 刻意不拷快照

        const db = new Database(path.join(dir, 'base.json'), { autoSave: false, walSyncInterval: 0, fileLock: false });
        const rows = await db.find('wal_t', {});
        const report = db.getRecoveryReport();
        const schema = db.getTableSchema('wal_t') || {};
        ok('仅 WAL 帧被回放', rows.length === 1 && rows[0].code === 'WAL-002', rows);
        ok('bigint 值未降级', String(rows[0].big) === '1234567890123456789', rows[0].big);
        ok('报告标注仅 WAL 来源', !!(report && report.source === 'wal-only'), report);
        ok('报告标注部分恢复', !!(report && report.partial === true), report);
        ok('报告带有快照缺失告警', !!(report && report.warnings && report.warnings.length > 0), report);
        ok('推断 schema 保留 bigint 列类型', schema.big && schema.big.type === 'bigint', schema.big);
        ok('推断 schema 标记主键列', schema.id && schema.id.primaryKey === true, schema.id);
        cleanup(base, []); cleanup(dir, [db]);
    }

    // ---------- #698：损坏 legacy 快照显式置损坏标记，不再静默空库 ----------
    console.log('--- #698 corrupt legacy snapshot exposes explicit corrupt marker ---');
    {
        const dir = tmpDir('corrupt');
        fs.writeFileSync(path.join(dir, 'corrupt.json'), require('crypto').randomBytes(200));
        let db;
        let threw = null;
        try {
            db = new Database(path.join(dir, 'corrupt.json'), { autoSave: false, fileLock: false });
        } catch (e) { threw = e; }
        ok('构造阶段不整体崩断（仍走 WAL 兜底路径）', threw === null, threw && threw.message);
        ok('显式损坏标记已置位', !!(db && db.getMetaCorruption()), db && db.getMetaCorruption());
        ok('损坏标记类型为 snapshot-corrupt',
            !!(db && db.getMetaCorruption() && db.getMetaCorruption().kind === 'snapshot-corrupt'),
            db && db.getMetaCorruption());
        ok('报告标注 corrupt-snapshot 来源', !!(db && db.getRecoveryReport() && db.getRecoveryReport().source === 'corrupt-snapshot'),
            db && db.getRecoveryReport());
        ok('报告带损坏告警文案', !!(db && db.getRecoveryReport() && db.getRecoveryReport().warnings.length > 0),
            db && db.getRecoveryReport());
        cleanup(dir, db ? [db] : []);
    }

    // ---------- #694/#699：格式版本护栏 + 导出载荷生产版本 ----------
    console.log('--- #694/#699 format version guard + producer metadata ---');
    {
        // 新写出的快照带 __format__ 信封，重开读取到非 legacy 格式信息
        const dir = tmpDir('fmt');
        const file = path.join(dir, 'fmt.json');
        const db = new Database(file, { autoSave: false, fileLock: false });
        await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
        await db.insert('t', { id: 1, v: 'hello' });
        db.save();
        const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
        ok('快照文件头写入 formatVersion', onDisk.__format__ && onDisk.__format__.formatVersion === 1, onDisk.__format__);
        ok('快照文件头写入生产方标识', onDisk.__format__ && onDisk.__format__.producer === 'jsql-neo', onDisk.__format__);
        const db2 = new Database(file, { fileLock: false });
        const fmt = db2.getFormatInfo();
        ok('重开读取到格式版本信息', !!fmt && fmt.legacy === false, fmt);
        cleanup(dir, [db, db2]);

        // 手写一个更高 formatVersion 的快照 → 明确报不兼容，不按当前结构静默解析
        const dir2 = tmpDir('fmt-newer');
        const file2 = path.join(dir2, 'newer.json');
        fs.writeFileSync(file2, JSON.stringify({
            __format__: { kind: 'jsql-neo-json', formatVersion: 99, producer: 'jsql-neo', producerVersion: '99.0.0' },
            __schema__: { t: { id: { type: 'integer' } } },
            t: [{ id: 1 }]
        }));
        let rejected = null;
        try {
            const d = new Database(file2, { fileLock: false });
            cleanup(dir2, [d]);
        } catch (e) { rejected = e; }
        ok('高版本快照被明确拒绝', !!rejected && /unsupported format version/i.test(rejected.message), rejected && rejected.message);

        // 迁移导出载荷携带生产版本/格式号；导入结果回带来源元信息
        const mdb = new Database(':memory:', { autoSave: false });
        await mdb.createTable('p', { id: { type: 'integer', primaryKey: true }, name: { type: 'string' } });
        await mdb.insert('p', { id: 1, name: 'prod' });
        const dump = await migrate.exportAllToJSON(mdb);
        ok('导出载荷带 __meta__ 生产版本', dump.__meta__ && dump.__meta__.producer === 'jsql-neo'
            && typeof dump.__meta__.producerVersion === 'string' && dump.__meta__.formatVersion === 1, dump.__meta__);
        const mdb2 = new Database(':memory:', { autoSave: false });
        const imp = await migrate.importFromJSON(mdb2, dump);
        ok('导入结果回带来源版本元信息', !!(imp.source && imp.source.producer === 'jsql-neo'), imp.source);
        ok('往返数据一致', (await mdb2.find('p', {})).length === 1);
    }

    // ---------- 兼容性：旧版本（6.8.27 / 6.9.1）写出的夹具必须仍可读、逐值一致 ----------
    console.log('--- compat: legacy 6.8.27 / 6.9.1 fixtures still open with identical values ---');
    {
        const SRC = process.env.JSQL_AUDIT10_FIXTURES || '/home/user/Doubao/chats/38455305058274562/audit10/S6/repo/scratch/t1';
        if (!fs.existsSync(SRC)) {
            console.log('--- skip: legacy 6.8.27 / 6.9.1 fixture dir not available (' + SRC + ') ---');
            console.log(`\n${pass} passed, ${fail} failed`);
            process.exit(fail === 0 ? 0 : 1);
        }
        function copyFixture(src, destDir, name) {
            fs.mkdirSync(destDir, { recursive: true });
            fs.copyFileSync(path.join(SRC, src), path.join(destDir, name));
        }
        // 夹具在审计过程中被跨版本重开追加过行，这里只校验各夹具最初写入的原始行。
        function expectRows(rows, label, codes) {
            const r1 = rows.find(r => r.code === codes[0]);
            const r2 = rows.find(r => r.code === codes[1]);
            ok(label + ' 原始两行齐全', !!r1 && !!r2, rows.map(r => r.code));
            ok(label + ' 大整数往返为 bigint',
                r1 && String(r1.big) === '9007199254740993' && r2 && String(r2.big) === '1234567890123456789',
                [r1 && String(r1.big), r2 && String(r2.big)]);
            ok(label + ' 中文/emoji/嵌套对象保留',
                r1 && r1.label === '中文测试 🚀 笑脸' && r1.payload && r1.payload.arr[2].x === null,
                [r1 && r1.label, r1 && r1.payload]);
        }

        // legacy `.json`（6.9.1 写出）
        {
            const dir = tmpDir('old-json');
            copyFixture('legacy.json', dir, 'legacy.json');
            const db = new Database(path.join(dir, 'legacy.json'), { fileLock: false });
            const rows = await db.find('audit1', {});
            expectRows(rows, 'legacy.json', ['A-001', 'A-002']);
            ok('legacy.json 标注 legacy 格式', db.getFormatInfo() && db.getFormatInfo().legacy === true, db.getFormatInfo());
            let dup;
            try { await db.insert('audit1', { code: 'A-001', label: 'dup', big: 1n }); dup = 'accepted'; }
            catch (e) { dup = 'rejected'; }
            ok('升级后唯一索引仍生效', dup === 'rejected', dup);
            cleanup(dir, [db]);
        }

        // legacy `.jsql`（6.9.1 写出）
        {
            const dir = tmpDir('old-jsql');
            copyFixture('legacy.jsql', dir, 'legacy.jsql');
            const db = new Database(path.join(dir, 'legacy.jsql'), { fileLock: false });
            const rows = await db.find('audit1', {});
            expectRows(rows, 'legacy.jsql', ['A-001', 'A-002']);
            ok('legacy.jsql 标注 legacy 格式', db.getFormatInfo() && db.getFormatInfo().legacy === true, db.getFormatInfo());
            cleanup(dir, [db]);
        }

        // disk 目录库（6.9.1 写出）
        {
            const dir = tmpDir('old-dir');
            fs.mkdirSync(dir, { recursive: true });
            for (const f of fs.readdirSync(path.join(SRC, 'db-dir'))) {
                fs.copyFileSync(path.join(SRC, 'db-dir', f), path.join(dir, f));
            }
            const db = new Database(dir, { mode: 'disk', fileLock: false });
            const rows = await db.find('audit1', {});
            expectRows(rows, 'db-dir', ['A-001', 'A-002']);
            cleanup(dir, [db]);
        }

        // 6.8.27 写出的 `.json` / `.jsql`（原始行 code 为 C-001 / C-002）
        {
            const dir = tmpDir('old68-json');
            copyFixture('d68.json', dir, 'd68.json');
            const db = new Database(path.join(dir, 'd68.json'), { fileLock: false });
            expectRows(await db.find('audit1', {}), 'd68.json', ['C-001', 'C-002']);
            cleanup(dir, [db]);
        }
        {
            const dir = tmpDir('old68-jsql');
            copyFixture('d68.jsql', dir, 'd68.jsql');
            const db = new Database(path.join(dir, 'd68.jsql'), { fileLock: false });
            expectRows(await db.find('audit1', {}), 'd68.jsql', ['C-001', 'C-002']);
            cleanup(dir, [db]);
        }
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
