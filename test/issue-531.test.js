'use strict';
const assert = require('assert');
const jsql = require('../index.js');
const xqlPlugin = require('../lib/plugins/xql.js');

// #531: xql 缓存必须监听 truncate / renameTable，清空/改名后不能返回旧快照。
(async () => {
  const db = new jsql.Database(':memory:');
  db.use(xqlPlugin.xql());
  await db.createTable('t', { id: { type: 'integer', primaryKey: true }, v: { type: 'string' } });
  await db.insert('t', { id: 1, v: 'a' });
  await db.insert('t', { id: 2, v: 'b' });
  await db.xqlLoad('t');

  // truncate 后 xql 应重建为空
  await db.truncate('t');
  const afterTrunc = await db.xql('FROM t');
  assert.strictEqual(afterTrunc.length, 0, `truncate 后 xql 应为空，实际 ${JSON.stringify(afterTrunc)}`);

  // rename 后集合清单应移到新名，旧名集合消失
  await db.insert('t', { id: 9, v: 'z' });
  await db.xqlRefresh('t');
  await db.renameTable('t', 'u');
  const tables = db.xqlTables();
  assert(tables.includes('u'), `xqlTables 应含新名 u，实际 ${JSON.stringify(tables)}`);
  assert(!tables.includes('t'), `xqlTables 不应残留旧名 t，实际 ${JSON.stringify(tables)}`);
  const renamed = await db.xql('FROM u');
  assert.strictEqual(renamed.length, 1, `新名集合应有 1 行，实际 ${JSON.stringify(renamed)}`);

  await db.close();
  console.log('issue-531: PASS');
})().catch(e => {
  console.error('issue-531: FAIL', e.message);
  process.exit(1);
});
