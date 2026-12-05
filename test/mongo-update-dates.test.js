/*
 * updateOne / findAndModify / updateById 路径上的 Date 摧毁（外部报告）：
 *
 *  1. cloneDoc（mongo_server.js）按自有枚举键深拷贝 —— Date 键为空，每次
 *     $set 更新把行里既有的 Date（顶层 / 嵌套 / 数组内）静默克隆成 {}；
 *     ObjectId 有特判、Date/Buffer 没有。Buffer 会被克隆成 {0:1,1:2,…}。
 *  2. buildEncoders（jsql_format.js）在有 schema 时只编码 schema 字段 ——
 *     Mongo 集合的 schema 由首份文档推断（_inferSchema），后续更新新增的
 *     字段不在 schema 里，写盘时被静默丢弃：内存可见、重载即消失。
 *
 * 覆盖：报告原始复现形状、同次 $set 新增的 Date、replacement 更新、
 * findAndModify、$push Date、hybrid 磁盘重载、更新后新增字段、Buffer。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Database, createMongoServer } = require(path.join(__dirname, '..', 'index.js'));
const { ObjectId } = require(path.join(__dirname, '..', 'lib', 'objectid.js'));

let pass = 0, fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('[OK]  ', name); }
  else { fail++; console.log('[FAIL]', name, extra !== undefined ? '-> ' + JSON.stringify(extra).slice(0, 200) : ''); }
}
const isDate = (v) => v instanceof Date;
const ts = (v) => (v instanceof Date ? v.getTime() : String(v));

async function insert(srv, docs) {
  const r = await srv._dispatch('insert', { insert: 'c', $db: 'test', documents: docs });
  if (r.ok !== 1 || r.n !== docs.length) throw new Error('insert failed: ' + JSON.stringify(r));
}
async function find(srv, filter = {}) {
  const r = await srv._dispatch('find', { find: 'c', $db: 'test', filter });
  return r.cursor ? r.cursor.firstBatch : [];
}
async function updateOne(srv, q, u) {
  const r = await srv._dispatch('update', { update: 'c', $db: 'test', updates: [{ q, u }] });
  if (r.ok !== 1 || r.n !== 1) throw new Error('update failed: ' + JSON.stringify(r));
}

(async () => {
  try {
    /* ---------- 1. 报告原始复现：$set 更新不摧毁既有 Date ---------- */
    {
      const srv = createMongoServer({ port: 0, noAuth: true, dataDir: ':memory:' });
      const D = '2024-05-05T12:29:49.835Z';
      await insert(srv, [{
        _id: new ObjectId('aaaaaaaaaaaaaaaaaaaaaaaa'),
        status: 'active',
        createdAt: new Date(D),
        lp: { optimizedStartDate: new Date(D) },
        records: [{ n: 1, when: new Date(D) }],
        bin: Buffer.from([1, 2, 3]),
      }]);
      await updateOne(srv, { status: 'active' }, { $set: { status: 'done', fresh: new Date('2026-04-01T00:00:00Z') } });
      const doc = (await find(srv))[0];

      ok('$set 后顶层 Date 保持', isDate(doc.createdAt) && ts(doc.createdAt) === new Date(D).getTime(), doc.createdAt);
      ok('$set 后嵌套 Date 保持', isDate(doc.lp.optimizedStartDate) && ts(doc.lp.optimizedStartDate) === new Date(D).getTime(), doc.lp);
      ok('$set 后数组内对象 Date 保持', isDate(doc.records[0].when) && ts(doc.records[0].when) === new Date(D).getTime(), doc.records);
      ok('$set 后 Buffer 保持', Buffer.isBuffer(doc.bin) && doc.bin.equals(Buffer.from([1, 2, 3])), doc.bin);
      ok('同次 $set 新增的 Date 存活', isDate(doc.fresh), doc.fresh);
      ok('同次 $set 普通字段生效', doc.status === 'done', doc.status);

      // $push 一个 Date 进数组
      await updateOne(srv, { _id: new ObjectId('aaaaaaaaaaaaaaaaaaaaaaaa') }, { $push: { records: { n: 2, when: new Date('2026-05-01T00:00:00Z') } } });
      const doc2 = (await find(srv))[0];
      ok('$push 的 Date 存活', doc2.records.length === 2 && isDate(doc2.records[1].when), doc2.records);
      ok('$push 不破坏既有元素', isDate(doc2.records[0].when), doc2.records);

      // replacement 更新（整体替换文档）里的 Date
      await srv._dispatch('update', { update: 'c', $db: 'test', updates: [
        { q: { status: 'done' }, u: { _id: new ObjectId('aaaaaaaaaaaaaaaaaaaaaaaa'), status: 'replaced', at: new Date('2026-06-01T00:00:00Z') } },
      ]});
      const doc3 = (await find(srv))[0];
      ok('replacement 更新中的 Date 保持', isDate(doc3.at) && doc3.status === 'replaced', doc3);

      // findAndModify $set
      const fam = await srv._dispatch('findAndModify', {
        findAndModify: 'c', $db: 'test', query: {}, update: { $set: { touched: new Date('2026-07-01T00:00:00Z') } }, new: true,
      });
      ok('findAndModify $set 的 Date 存活且旧字段不损', isDate(fam.value.at) && isDate(fam.value.touched), { at: fam.value.at, touched: fam.value.touched });
    }

    /* ---------- 2. 磁盘重载：Date + 更新新增字段都不得丢 ---------- */
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-upd-date-'));
      const srv = createMongoServer({ port: 0, noAuth: true, dataDir: dir });
      await insert(srv, [{ _id: 1, createdAt: new Date('2026-01-01T00:00:00Z'), nested: { at: new Date('2026-02-01T00:00:00Z') } }]);
      await updateOne(srv, { _id: 1 }, { $set: { status: 'done', fresh: new Date('2026-04-01T00:00:00Z'), extra: 42 } });
      await new Promise((r) => srv.close(r));

      const srv2 = createMongoServer({ port: 0, noAuth: true, dataDir: dir });
      const doc = (await find(srv2))[0];
      ok('重载后既有顶层 Date 保持', isDate(doc.createdAt) && ts(doc.createdAt) === new Date('2026-01-01T00:00:00Z').getTime(), doc.createdAt);
      ok('重载后嵌套 Date 保持', isDate(doc.nested && doc.nested.at), doc.nested);
      ok('重载后同次 $set 的 Date 保持（buildEncoders 裁字段）', isDate(doc.fresh), doc.fresh);
      ok('重载后更新新增的非 Date 字段保持（schema 推断锁死）', doc.extra === 42, doc.extra);
      ok('重载后普通 $set 字段保持', doc.status === 'done', doc.status);
      await new Promise((r) => srv2.close(r));
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }

    /* ---------- 3. 文档 API updateById（schemaless + 磁盘重载） ---------- */
    {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsql-upd-date2-'));
      const db = new Database(path.join(dir, 'test'), { mode: 'hybrid' });
      await db.createTable('d', {});
      await db.insert('d', { _id: 1, when: new Date('2026-01-01T00:00:00Z') });
      await db.updateById('d', 1, { status: 'done', fresh: new Date('2026-04-01T00:00:00Z') });
      await db.stop();

      const db2 = new Database(path.join(dir, 'test'), { mode: 'hybrid' });
      const rows = await db2.find('d', {});
      const r = rows[0];
      ok('updateById 重载后既有 Date 保持', isDate(r.when), r.when);
      ok('updateById 重载后新增 Date / 字段保持', isDate(r.fresh) && r.status === 'done', r);
      await db2.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }

    /* ---------- 4. audit7 H4-30：$type 区分 int / long / double ---------- */
    {
      const srv = createMongoServer({ port: 0, noAuth: true, dataDir: ':memory:' });
      await insert(srv, [{
        _id: 1, it: 5, flt: 1.5, big: { $numberLong: '9007199254740993' },
      }]);
      const typeMatch = async (field, ty) => (await find(srv, { [field]: { $type: ty } })).length;
      ok('$type:int 匹配 int32 字段', await typeMatch('it', 'int') === 1);
      ok('$type:int 不匹配 double 字段', await typeMatch('flt', 'int') === 0);
      ok('$type:double 匹配 double 字段', await typeMatch('flt', 'double') === 1);
      ok('$type:double 不匹配 int32 字段', await typeMatch('it', 'double') === 0);
      ok('$type:long 匹配 Int64 标记字段', await typeMatch('big', 'long') === 1);
      ok('$type:long 不匹配 int32 字段', await typeMatch('it', 'long') === 0);
      ok('$type:number 泛化匹配 int', await typeMatch('it', 'number') === 1);
      ok('$type:number 泛化匹配 double', await typeMatch('flt', 'number') === 1);
      ok('$type:number 泛化匹配 long', await typeMatch('big', 'number') === 1);
      await new Promise((r) => srv.close(r));
    }

    /* ---------- 5. audit7 H4-31：$currentDate 落 BSON Date ---------- */
    {
      const srv = createMongoServer({ port: 0, noAuth: true, dataDir: ':memory:' });
      await insert(srv, [{ _id: 1 }]);
      await srv._dispatch('update', { update: 'c', $db: 'test', updates: [
        { q: { _id: 1 }, u: { $currentDate: { ts: true } } },
      ]});
      const doc = (await find(srv, { _id: 1 }))[0];
      ok('$currentDate 写入回读为 Date 实例', isDate(doc.ts), doc.ts);
      await new Promise((r) => srv.close(r));
    }

    /* ---------- 6. audit7 H4-32：findAndModify 删除命中时 updatedExisting=true ---------- */
    {
      const srv = createMongoServer({ port: 0, noAuth: true, dataDir: ':memory:' });
      await srv._dispatch('insert', { insert: 'fam', $db: 'test', documents: [{ _id: 1, rm: true }] });
      const fam = await srv._dispatch('findAndModify', {
        findAndModify: 'fam', $db: 'test', query: { _id: 1 }, remove: true,
      });
      ok('删除命中时 lastErrorObject.n=1', fam.lastErrorObject && fam.lastErrorObject.n === 1, fam.lastErrorObject);
      ok('删除命中时 updatedExisting=true', fam.lastErrorObject && fam.lastErrorObject.updatedExisting === true, fam.lastErrorObject);
      await new Promise((r) => srv.close(r));
    }

    /* ---------- 7. audit7 H4-33：cloneDoc 保留 RegExp（顶层/嵌套/数组内） ---------- */
    {
      const srv = createMongoServer({ port: 0, noAuth: true, dataDir: ':memory:' });
      await insert(srv, [{
        _id: 1,
        re: /^ab+c$/i,
        nested: { re2: /x/g },
        arr: [{ z: /q/m }],
        keep: 'x',
      }]);
      await updateOne(srv, { _id: 1 }, { $set: { keep: 'y' } });
      const doc = (await find(srv))[0];
      ok('$set 后顶层 RegExp 保持类型', doc.re instanceof RegExp, doc.re);
      ok('$set 后顶层 RegExp 模式与 flags 保持', doc.re instanceof RegExp && doc.re.source === '^ab+c$' && doc.re.flags === 'i', doc.re);
      ok('$set 后嵌套 RegExp 保持', doc.nested.re2 instanceof RegExp && doc.nested.re2.source === 'x' && doc.nested.re2.flags === 'g', doc.nested);
      ok('$set 后数组内 RegExp 保持', doc.arr[0].z instanceof RegExp && doc.arr[0].z.source === 'q' && doc.arr[0].z.flags === 'm', doc.arr);
      await new Promise((r) => srv.close(r));
    }
  } catch (e) {
    fail++;
    console.log('[FAIL] unexpected exception:', e && e.stack || e);
  }

  console.log(`\n${fail === 0 ? 'ALL PASS' : 'FAILURES'} — ${pass} passed, ${fail} failed\n`);
  if (fail > 0) process.exit(1);
})();
