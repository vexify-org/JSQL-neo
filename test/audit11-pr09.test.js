/* audit11 PR09 回归测试：
   D/06 [P3] 触发器定义随备份保存，恢复后重新登记并真实触发；
   D/07 [P3] 迁移版本号随备份往返保持一致；
   D/08 [P3] 备份带每表行数/校验和清单，restore 返回导入计数，verifyBackup 可自查；
   D/09 [P2] 目录/混合模式 restore 标脏落盘，新进程打开行数与值一致。 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const Database = require('../lib/database.js');

// 子进程重开探针：argv[2] === 'reopen' 时打开 JSQL_TEST_DIR 目录库并回并行值。
if (process.argv[2] === 'reopen') {
  (async () => {
    const db = new Database(process.env.JSQL_TEST_DIR, { mode: 'disk', wal: true, fileLock: false });
    const rows = await db.find('t', {});
    console.log('ROWS ' + JSON.stringify(rows.map(r => ({ id: r.id, v: r.v }))));
    await db.close();
    process.exit(0);
  })().catch(e => { console.error('reopen FATAL', e); process.exit(1); });
  return;
}

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.message) || e}`); }
}

const mkdir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'a11-pr09-'));
const rmdir = (d) => { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } };

function reopenRows(dir) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [__filename, 'reopen'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, JSQL_TEST_DIR: dir }
    });
    let out = '', err = '';
    c.stdout.on('data', d => { out += d; });
    c.stderr.on('data', d => { err += d; });
    c.on('exit', code => {
      if (code !== 0) return reject(new Error('reopen 进程失败: ' + err));
      const line = out.split('\n').find(l => l.startsWith('ROWS '));
      if (!line) return reject(new Error('reopen 未输出 ROWS: ' + out + err));
      resolve(JSON.parse(line.slice(5)));
    });
  });
}

(async () => {
  // ---------- D/06 [P3]：触发器定义备份往返，恢复后重新登记并真实触发 ----------
  await t('audit11 D/06 触发器定义随备份保存，恢复后重新注册并真实触发', async () => {
    const dir = mkdir();
    const src = new Database(':memory:');
    try {
      await src.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      await src.insert('t', { id: 1, v: 'x' });

      let fired = 0;
      src.createTrigger('tr_log', { timing: 'before', event: 'insert', table: 't' }, () => { fired++; });

      const backupPath = path.join(dir, 'backup.json');
      src.backup(backupPath);
      const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));

      assert.ok(Array.isArray(parsed.triggers) && parsed.triggers.length === 1, '备份信封含 triggers 段');
      const def = parsed.triggers[0];
      assert.strictEqual(def.name, 'tr_log');
      assert.strictEqual(def.event, 'insert');
      assert.strictEqual(def.table, 't');
      assert.strictEqual(def.timing, 'before');
      assert.ok(!('callback' in def), '回调闭包不得写入备份');

      const dst = new Database(':memory:');
      const ret = dst.restore(backupPath);

      const triggers = dst.getTriggers();
      assert.strictEqual(triggers.length, 1, '恢复后触发器已重新登记');
      assert.strictEqual(triggers[0].name, 'tr_log');
      assert.strictEqual(triggers[0].event, 'insert');
      assert.strictEqual(triggers[0].table, 't');
      assert.strictEqual(ret.triggersRestored.length, 1);
      assert.strictEqual(ret.triggersRestored[0].name, 'tr_log');

      // 同进程内回调复用：再插一行，触发器必须真实触发（计数 > 0）。
      await dst.insert('t', { id: 2, v: 'y' });
      assert.ok(fired > 0, `恢复后触发器真实触发，fired=${fired}`);
      await dst.close();
    } finally {
      try { await src.close(); } catch { /* 已关闭 */ }
      rmdir(dir);
    }
  });

  // ---------- D/07 [P3]：迁移版本号备份往返 ----------
  await t('audit11 D/07 迁移版本号随备份往返保持一致', async () => {
    const dir = mkdir();
    const src = new Database(':memory:');
    try {
      await src.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      await src.insert('t', { id: 1, v: 'x' });
      await src._setCurrentVersion(3);
      assert.strictEqual(src._getCurrentVersion(), 3);

      const backupPath = path.join(dir, 'backup.json');
      src.backup(backupPath);
      const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      assert.strictEqual(parsed.version, 3, '备份信封携带版本号');

      const dst = new Database(':memory:');
      const ret = dst.restore(backupPath);
      assert.strictEqual(dst._getCurrentVersion(), 3, '恢复后版本号回填为 3，不归零');
      assert.strictEqual(ret.version, 3);
      await dst.close();
    } finally {
      try { await src.close(); } catch { /* 已关闭 */ }
      rmdir(dir);
    }
  });

  // ---------- D/08 [P3]：行数/校验和清单 + 恢复计数 + 完整性自查 ----------
  await t('audit11 D/08 备份带行数/校验和清单，restore 返回导入计数，verifyBackup 可自查', async () => {
    const dir = mkdir();
    const src = new Database(':memory:');
    try {
      await src.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      for (let i = 1; i <= 5; i++) await src.insert('t', { id: i, v: 'r' + i });

      const backupPath = path.join(dir, 'backup.json');
      src.backup(backupPath);
      const parsed = JSON.parse(fs.readFileSync(backupPath, 'utf8'));

      assert.deepStrictEqual(parsed.rowCounts, { t: 5 }, '备份含每表行数清单');
      assert.ok(typeof parsed.checksums.t === 'string' && parsed.checksums.t.length === 64, '备份含内容校验和');

      const dst = new Database(':memory:');
      const ret = dst.restore(backupPath);
      assert.strictEqual(ret.tables, 1, '恢复汇总表数');
      assert.strictEqual(ret.inserted, 5, '恢复导入行数');
      assert.deepStrictEqual(ret.rowCounts, { t: 5 });
      assert.ok(typeof ret.checksums.t === 'string' && ret.checksums.t.length === 64);

      const vb = dst.verifyBackup(backupPath);
      assert.strictEqual(vb.ok, true, '未篡改备份自查通过');
      assert.strictEqual(vb.tables, 1);
      assert.deepStrictEqual(vb.rowCounts, { t: 5 });
      assert.strictEqual(vb.mismatches.length, 0);

      // 篡改一行后，行数与校验和都应对不上。
      const tamperPath = path.join(dir, 'tampered.json');
      const tampered = JSON.parse(fs.readFileSync(backupPath, 'utf8'));
      tampered.tables.t.push({ id: 99, v: 'ghost' });
      fs.writeFileSync(tamperPath, JSON.stringify(tampered));
      const vb2 = dst.verifyBackup(tamperPath);
      assert.strictEqual(vb2.ok, false, '篡改备份自查必须判为不通过');
      assert.ok(vb2.mismatches.length >= 1, '至少报出一处不一致');

      await dst.close();
    } finally {
      try { await src.close(); } catch { /* 已关闭 */ }
      rmdir(dir);
    }
  });

  // ---------- D/09 [P2]：目录模式 restore 落盘，新进程打开行数/值一致 ----------
  await t('audit11 D/09 目录模式 restore 标脏落盘，新进程打开行数与值一致', async () => {
    const dir = mkdir();
    const src = new Database(':memory:');
    try {
      await src.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
      for (let i = 1; i <= 30; i++) await src.insert('t', { id: i, v: 'r' + i });
      const backupPath = path.join(dir, 'backup.json');
      src.backup(backupPath);
      await src.close();

      const dbDir = path.join(dir, 'datadir');
      const dst = new Database(dbDir, { mode: 'disk', wal: true, fileLock: false });
      const ret = dst.restore(backupPath);
      assert.strictEqual(ret.inserted, 30, '恢复导入 30 行');
      assert.strictEqual(await dst.count('t'), 30, 'restore 后内存行数 30');
      dst.save();
      await dst.close();

      // 数据文件必须真正落盘（不能只留 meta.json）。
      assert.ok(fs.existsSync(path.join(dbDir, 't.jsql')), 't.jsql 数据文件已落盘');

      // 新进程打开：行数与逐行值都必须一致，不得再报表文件缺失。
      const rows = await reopenRows(dbDir);
      assert.strictEqual(rows.length, 30, '新进程打开行数为 30');
      const expected = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, v: 'r' + (i + 1) }));
      assert.deepStrictEqual(rows.sort((a, b) => a.id - b.id), expected, '新进程逐行值一致');
    } finally {
      rmdir(dir);
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
