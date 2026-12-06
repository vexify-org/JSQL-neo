/*
 * audit11 PR11 回归测试：流 E / 06–E / 08。
 *   node test/audit11-pr11.test.js
 *
 * 覆盖：
 *   E/06 Mongo 命令分发大小写不敏感：真实驱动经线协议发小写 `buildinfo` 与规范驼峰
 *        `buildInfo` 必须同结果（ok:1），不再回 code 59 unknown command。
 *   E/07 `jsql import --overwrite` 旗标已在 CLI 实现并被消费，doc/cli.md 的 import
 *        选项表必须列出 `--overwrite` 并说明覆盖既有表的语义。
 *   E/08 Database 实例上 `remove` / `softDelete` 为真实公开方法（nedb 语义）：
 *        `remove` 支持 `multi:false` 单删与 `multi:true` 多删；`softDelete` 标记后
 *        `find` / `count` 默认不可见，表级 `restore` 可恢复。
 *
 * Mongo 用例走真实 mongodb 驱动 + 随机 45xxx 端口；驱动不在 NODE_PATH / 本地驱动
 * 目录时该用例整组 skip（不计失败），其余两条照常断言。
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const Database = require(path.join(ROOT, 'lib', 'database.js'));
const { createMongoServer } = require(path.join(ROOT, 'lib', 'mongo_server.js'));

// --- 真实驱动解析：先走 NODE_PATH / 安装目录，再回退到审计工作区共享驱动目录 ---
let mongodb = null;
try {
  mongodb = require('mongodb');
} catch (e) {
  const candidates = [
    path.resolve(ROOT, '..', 'audit10', 'drivers', 'node_modules'),
    path.resolve(ROOT, '..', '..', 'audit10', 'drivers', 'node_modules')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) module.paths.push(dir);
  }
  try {
    mongodb = require('mongodb');
  } catch (e2) {
    mongodb = null;
  }
}

let passed = 0;
let failed = 0;

async function t(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok - ${name}`);
  } catch (e) {
    failed++;
    console.error(`not ok - ${name}\n  ${(e && e.message) || e}`);
  }
}

// 随机 45xxx 端口；EADDRINUSE 时换一个端口重试
function pickMongoPort() {
  return 45000 + Math.floor(Math.random() * 1000);
}

(async () => {
  // ---------- E/06 [P3]：Mongo 命令名大小写不敏感分发 ----------
  await t('audit11 E/06 真实驱动发 buildinfo 与 buildInfo 同回 ok:1，不再 code 59', async () => {
    if (!mongodb) {
      console.log('  skipped: mongodb 驱动不在 NODE_PATH / 共享驱动目录');
      return;
    }
    let srv = null;
    let lastErr = null;
    for (let i = 0; i < 5; i++) {
      const port = pickMongoPort();
      srv = createMongoServer({ port, host: '127.0.0.1', noAuth: true, dataDir: ':memory:' });
      try {
        await new Promise((resolve, reject) => {
          srv.listen(() => resolve());
          srv._server.on('error', reject);
        });
        break;
      } catch (e) {
        lastErr = e;
        srv = null;
      }
    }
    assert(srv, `Mongo 服务未能在 45xxx 端口监听：${(lastErr && lastErr.message) || 'EADDRINUSE'}`);
    const port = srv.address.port;

    let client;
    try {
      client = new mongodb.MongoClient(`mongodb://127.0.0.1:${port}/audit11e11`, { serverSelectionTimeoutMS: 3000 });
      await client.connect();
      const db = client.db('audit11e11');
      const lower = await db.command({ buildinfo: 1 });
      const camel = await db.command({ buildInfo: 1 });
      assert.strictEqual(lower.ok, 1, `小写 buildinfo 必须 ok:1，实际 ${JSON.stringify(lower)}`);
      assert.strictEqual(camel.ok, 1, `驼峰 buildInfo 必须 ok:1，实际 ${JSON.stringify(camel)}`);
      assert.ok(lower.version && lower.version.indexOf('jsql-neo') !== -1, 'buildinfo 回传版本标识');
      assert.strictEqual(lower.version, camel.version, '两种大小写形态返回同一 buildInfo 结果');
    } finally {
      if (client) await client.close().catch(() => {});
      srv.close(() => {});
    }
  });

  // ---------- E/07 [P3]：cli.md import 选项表补列 --overwrite ----------
  await t('audit11 E/07 cli.md import 选项表列出 --overwrite 并说明覆盖既有表语义', async () => {
    const cliDoc = fs.readFileSync(path.join(ROOT, 'doc', 'cli.md'), 'utf8');
    // 只核对 import 小节（export/import 段落），避免命中其它说明
    const importSection = cliDoc.slice(cliDoc.indexOf('## export / import'));
    assert.ok(importSection.includes('`--overwrite`'), 'import 选项表必须列出 `--overwrite` 旗标');
    assert.ok(/Table already exists|已存在的同名表|替换/.test(importSection),
      '需说明 --overwrite 用于覆盖已存在表、避免 Table already exists');
  });

  // ---------- E/08 [P3]：Database.remove / softDelete 真实可用且语义自洽 ----------
  await t('audit11 E/08 db.remove 单删/多删，db.softDelete 标记后默认不可见且可恢复', async () => {
    const db = new Database(':memory:');
    try {
      assert.strictEqual(typeof db.remove, 'function', 'Database 实例必须暴露 remove 方法');
      assert.strictEqual(typeof db.softDelete, 'function', 'Database 实例必须暴露 softDelete 方法');

      await db.createTable('soft', {
        id: { type: 'integer', primaryKey: true },
        v: { type: 'string' },
        _softDelete: true
      });
      await db.insert('soft', { id: 1, v: 'a' });
      await db.insert('soft', { id: 2, v: 'b' });
      await db.insert('soft', { id: 3, v: 'c' });

      // remove：multi:false 缺省只删首条匹配
      const one = await db.remove('soft', { v: 'b' }, { multi: false });
      assert.strictEqual(one.count, 1, 'multi:false 只删除一条匹配行');
      assert.deepStrictEqual((await db.find('soft', {})).map(r => r.id).sort((a, b) => a - b), [1, 3]);

      // remove：multi:true 删除全部匹配（空 query 多删）
      const many = await db.remove('soft', {}, { multi: true });
      assert.strictEqual(many.count, 2, 'multi:true 删除其余全部可见行');
      assert.strictEqual((await db.find('soft', {})).length, 0);

      // 重新灌入两行做软删除断言
      await db.insert('soft', { id: 1, v: 'a' });
      await db.insert('soft', { id: 2, v: 'b' });
      const sd = await db.softDelete('soft', { id: 2 });
      assert.strictEqual(sd.count, 1, 'softDelete 标记一条匹配行');
      assert.strictEqual(await db.count('soft', {}), 1, '软删除行默认不计入 count');
      assert.deepStrictEqual((await db.find('soft', {})).map(r => r.id), [1], '软删除行默认不在 find 视图');

      // 表级 restore 可恢复软删除行，与 #713 includeSoftDeleted 既有口径自洽
      db._ensureTable('soft').restore({ id: 2 });
      assert.strictEqual(await db.count('soft', {}), 2, 'restore 后软删除行重新可见');
      assert.deepStrictEqual((await db.find('soft', {})).map(r => r.id).sort((a, b) => a - b), [1, 2]);
    } finally {
      await db.stop();
    }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(e => {
  console.error('FATAL', e);
  process.exit(1);
});
