/* audit22 S6 回归测试：MongoDB 线协议 / BSON / CRUD / 聚合（A22-S6-01..16）
 *
 * 运行：node test/audit22-s6.test.js
 * 直连内部 createMongoServer / bsonReadDocument，不依赖外部 mongodb 驱动；
 * 端口动态探测，测试末关闭服务端。
 */
const assert = require('assert');
const net = require('net');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { createMongoServer, bsonReadDocument } = require(path.join(ROOT, 'lib', 'mongo_server.js'));
const { ObjectId } = require(path.join(ROOT, 'lib', 'objectid.js'));

let passed = 0, failed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log(`ok - ${name}`); }
  catch (e) { failed++; console.error(`not ok - ${name}\n  ${(e && e.stack) || e}`); }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function listenMongo() {
  const port = await freePort();
  const srv = createMongoServer({ port, host: '127.0.0.1', noAuth: true, dataDir: ':memory:' });
  await new Promise((res) => srv.listen(res));
  return srv;
}

/* ---- BSON 手工报文构造 ---- */
const i32 = (n) => { const b = Buffer.alloc(4); b.writeInt32LE(n, 0); return b; };
const cstr = (s) => Buffer.concat([Buffer.from(s, 'utf8'), Buffer.from([0])]);
const bstr = (s) => Buffer.concat([i32(s.length + 1), Buffer.from(s, 'utf8'), Buffer.from([0])]);
function doc(...els) {
  const body = Buffer.concat([...els, Buffer.from([0])]);
  return Buffer.concat([i32(body.length + 4), body]);
}

(async () => {
  /* ---------- A22-S6-01：BSON 未知/弃用类型不得吞掉尾随字段 ---------- */
  await t('A22-S6-01 0x0D/0x0E/0x0C 弃用类型解码后置 null，后续字段照常解析', () => {
    for (const type of [0x0D, 0x0E, 0x0C]) {
      const pkt = doc(
        Buffer.concat([Buffer.from([type]), cstr('a'), cstr('x'), Buffer.from([5, 0, 0, 0, 0])]),
        Buffer.concat([Buffer.from([0x02]), cstr('b'), bstr('hello')]),
      );
      const d = bsonReadDocument(pkt, 0).value;
      assert.strictEqual(d.b, 'hello', `type 0x${type.toString(16)} 尾随字段被吞`);
    }
    // 0x06 Undefined 零字节载荷，尾随字段同样保留
    const undef = doc(
      Buffer.concat([Buffer.from([0x06]), cstr('a')]),
      Buffer.concat([Buffer.from([0x02]), cstr('b'), bstr('hello')]),
    );
    assert.strictEqual(bsonReadDocument(undef, 0).value.b, 'hello');
  });

  /* ---------- A22-S6-02：Binary 长度越界校验 ---------- */
  await t('A22-S6-02 Binary 声明长度越界抛 malformed；合法 Binary 保留尾随字段', () => {
    // 声明 len=100，实际仅 1 个数据字节
    const bad = doc(
      Buffer.concat([Buffer.from([0x05]), cstr('a'), i32(100), Buffer.from([0]), Buffer.from([0xAA])]),
      Buffer.concat([Buffer.from([0x02]), cstr('b'), bstr('hello')]),
    );
    assert.throws(() => bsonReadDocument(bad, 0), /malformed binary length/i);

    const ok = doc(
      Buffer.concat([Buffer.from([0x05]), cstr('a'), i32(1), Buffer.from([0]), Buffer.from([0xAA])]),
      Buffer.concat([Buffer.from([0x10]), cstr('after'), i32(7)]),
    );
    const d = bsonReadDocument(ok, 0).value;
    assert.deepStrictEqual(Array.from(d.a), [170]);
    assert.strictEqual(d.after, 7);
  });

  /* ---------- 以下用例走内部命令分发 ---------- */
  const srv = await listenMongo();
  try {
    /* ---------- A22-S6-03：dropIndexes '*' 的 nIndexesWas 为删除前计数 ---------- */
    await t('A22-S6-03 dropIndexes "*" nIndexesWas 等于删除前索引数', async () => {
      await srv._dispatch('insert', { insert: 'x', $db: 't', documents: [{ a: 1 }, { b: 2 }] });
      await srv._dispatch('createIndexes', { createIndexes: 'x', $db: 't', indexes: [
        { key: { a: 1 }, name: 'a_1' }, { key: { b: 1 }, name: 'b_1' },
      ] });
      const before = await srv._dispatch('listIndexes', { listIndexes: 'x', $db: 't' });
      assert.strictEqual(before.cursor.firstBatch.length, 3);
      const drop = await srv._dispatch('dropIndexes', { dropIndexes: 'x', $db: 't', index: '*' });
      assert.strictEqual(drop.nIndexesWas, 3);
    });

    /* ---------- A22-S6-04：count/countDocuments limit 非整数报 BadValue ---------- */
    await t('A22-S6-04 count/countDocuments 非整数 limit 回 code 2', async () => {
      await srv._dispatch('insert', { insert: 'c', $db: 't', documents: [{ a: 1 }, { a: 2 }, { a: 3 }, { a: 4 }] });
      const cases = [
        () => srv._dispatch('count', { count: 'c', $db: 't', query: {}, limit: 'two' }),
        () => srv._dispatch('countDocuments', { countDocuments: 'c', $db: 't', filter: {}, limit: 'two' }),
        () => srv._dispatch('count', { count: 'c', $db: 't', query: {}, limit: 2.5 }),
        () => srv._dispatch('count', { count: 'c', $db: 't', query: {}, limit: -1 }),
      ];
      for (const fn of cases) {
        const r = await fn();
        assert.strictEqual(r.ok, 0);
        assert.strictEqual(r.code, 2);
      }
    });

    /* ---------- A22-S6-05：getMore 命名空间不一致拒绝 ---------- */
    await t('A22-S6-05 getMore 携带错集合名回 cursorNotFound(43)', async () => {
      await srv._dispatch('insert', { insert: 'real', $db: 't', documents: [{ v: 1 }, { v: 2 }, { v: 3 }, { v: 4 }] });
      const find = await srv._dispatch('find', { find: 'real', $db: 't', filter: {}, batchSize: 2 });
      const more = await srv._dispatch('getMore', { getMore: find.cursor.id, $db: 't', collection: 'ghost', batchSize: 2 });
      assert.strictEqual(more.ok, 0);
      assert.strictEqual(more.code, 43);
    });

    /* ---------- A22-S6-06：算术算子 null 操作数短路 ---------- */
    await t('A22-S6-06 $add/$subtract/$multiply null 操作数返回 null', async () => {
      await srv._dispatch('insert', { insert: 'ar', $db: 't', documents: [{ a: 5, b: null }, { a: 2, b: 3 }] });
      const exprs = [
        ['$add', { $add: ['$a', '$b'] }],
        ['$subtract', { $subtract: ['$a', '$b'] }],
        ['$multiply', { $multiply: ['$a', '$b'] }],
      ];
      for (const [label, expr] of exprs) {
        const r = await srv._dispatch('aggregate', { aggregate: 'ar', $db: 't', pipeline: [
          { $project: { _id: 0, v: expr } },
        ] });
        const nullRow = r.cursor.firstBatch.find(x => x.v === null || x.v === undefined);
        assert.ok(nullRow, `${label} 未产生 null 结果行`);
        assert.strictEqual(nullRow.v, null);
      }
    });

    /* ---------- A22-S6-07：toUpper/toLower null 短路 ---------- */
    await t('A22-S6-07 $toUpper/$toLower 操作数为 null 返回 null', async () => {
      await srv._dispatch('insert', { insert: 'up', $db: 't', documents: [{ s: 'abc', b: null }] });
      for (const expr of [{ $toUpper: '$b' }, { $toLower: '$b' }]) {
        const r = await srv._dispatch('aggregate', { aggregate: 'up', $db: 't', pipeline: [
          { $project: { _id: 0, v: expr } },
        ] });
        assert.strictEqual(r.cursor.firstBatch[0].v, null);
      }
    });

    /* ---------- A22-S6-08：聚合 stage $limit/$skip 非整数报错 ---------- */
    await t('A22-S6-08 $limit/$skip 字符串/浮点回 40324', async () => {
      await srv._dispatch('insert', { insert: 'ag', $db: 't', documents: [{ v: 1 }, { v: 2 }, { v: 3 }, { v: 4 }] });
      const stages = [
        { $limit: 'two' }, { $limit: 2.5 }, { $skip: 'two' }, { $skip: 2.5 },
      ];
      for (const stage of stages) {
        const r = await srv._dispatch('aggregate', { aggregate: 'ag', $db: 't', pipeline: [stage] });
        assert.strictEqual(r.ok, 0);
        assert.strictEqual(r.code, 40324);
      }
    });

    /* ---------- A22-S6-09：同名索引规格冲突回 86 ---------- */
    await t('A22-S6-09 同名索引冲突回 IndexOptionsConflict(86)，原定义保留', async () => {
      await srv._dispatch('insert', { insert: 'ix', $db: 't', documents: [{ a: 1 }] });
      await srv._dispatch('createIndexes', { createIndexes: 'ix', $db: 't', indexes: [
        { key: { a: 1 }, name: 'a_1', unique: true },
      ] });
      const second = await srv._dispatch('createIndexes', { createIndexes: 'ix', $db: 't', indexes: [
        { key: { a: 1 }, name: 'a_1', unique: false },
      ] });
      assert.strictEqual(second.ok, 0);
      assert.strictEqual(second.code, 86);
      const list = await srv._dispatch('listIndexes', { listIndexes: 'ix', $db: 't' });
      const idx = list.cursor.firstBatch.find(i => i.name === 'a_1');
      assert.strictEqual(idx.unique, true);

      // 同规格幂等重建不报错
      const same = await srv._dispatch('createIndexes', { createIndexes: 'ix', $db: 't', indexes: [
        { key: { a: 1 }, name: 'a_1', unique: true },
      ] });
      assert.strictEqual(same.ok, 1);
    });

    /* ---------- A22-S6-10：多类型排序按 BSON 类型族分组 ---------- */
    await t('A22-S6-10 混合类型排序 null → 数值 → 字符串', async () => {
      await srv._dispatch('insert', { insert: 'so', $db: 't', documents: [
        { x: 20 }, { x: 100 }, { x: 'b' }, { x: 'a' }, { x: 'A' }, { x: null },
      ] });
      const r = await srv._dispatch('find', { find: 'so', $db: 't', filter: {}, sort: { x: 1 } });
      assert.deepStrictEqual(r.cursor.firstBatch.map(d => d.x), [null, 20, 100, 'A', 'a', 'b']);
    });

    /* ---------- A22-S6-11：$addToSet 对 Date/ObjectId 不误判相等 ---------- */
    await t('A22-S6-11 $addToSet 不同 Date / ObjectId 均保留', async () => {
      await srv._dispatch('insert', { insert: 'dt', $db: 't', documents: [
        { tags: [new Date(Date.UTC(2020, 0, 1))] },
      ] });
      await srv._dispatch('update', { update: 'dt', $db: 't', updates: [
        { q: {}, u: { $addToSet: { tags: new Date(Date.UTC(2021, 0, 1)) } } },
      ] });
      let find = await srv._dispatch('find', { find: 'dt', $db: 't', filter: {} });
      assert.strictEqual(find.cursor.firstBatch[0].tags.length, 2);

      const oid1 = ObjectId.generate();
      const oid2 = ObjectId.generate();
      await srv._dispatch('insert', { insert: 'oid', $db: 't', documents: [{ refs: [oid1] }] });
      await srv._dispatch('update', { update: 'oid', $db: 't', updates: [
        { q: {}, u: { $addToSet: { refs: oid2 } } },
      ] });
      find = await srv._dispatch('find', { find: 'oid', $db: 't', filter: {} });
      assert.strictEqual(find.cursor.firstBatch[0].refs.length, 2);
    });

    /* ---------- A22-S6-12：$substr 缺失字段返回 null ---------- */
    await t('A22-S6-12 $substr/$substrCP 缺失字段返回 null', async () => {
      await srv._dispatch('insert', { insert: 'sub', $db: 't', documents: [{ s: 'abcdef' }] });
      for (const expr of [{ $substr: ['$missing', 0, 2] }, { $substrCP: ['$missing', 0, 2] }]) {
        const r = await srv._dispatch('aggregate', { aggregate: 'sub', $db: 't', pipeline: [
          { $project: { _id: 0, v: expr } },
        ] });
        assert.strictEqual(r.cursor.firstBatch[0].v, null);
      }
    });

    /* ---------- A22-S6-13：drop 后陈旧唯一索引约束清除 ---------- */
    await t('A22-S6-13 drop 集合后重建同名集合无残留唯一约束', async () => {
      await srv._dispatch('insert', { insert: 'dr', $db: 't', documents: [{ a: 1 }] });
      await srv._dispatch('createIndexes', { createIndexes: 'dr', $db: 't', indexes: [
        { key: { a: 1 }, name: 'a_1', unique: true },
      ] });
      const dupBefore = await srv._dispatch('insert', { insert: 'dr', $db: 't', documents: [{ a: 1 }] });
      assert.ok(dupBefore.writeErrors && dupBefore.writeErrors[0].code === 11000);

      await srv._dispatch('drop', { drop: 'dr', $db: 't' });
      await srv._dispatch('insert', { insert: 'dr', $db: 't', documents: [{ a: 1 }] });
      const dupAfter = await srv._dispatch('insert', { insert: 'dr', $db: 't', documents: [{ a: 1 }] });
      assert.ok(!dupAfter.writeErrors || dupAfter.writeErrors.length === 0);
      const list = await srv._dispatch('listIndexes', { listIndexes: 'dr', $db: 't' });
      assert.ok(!list.cursor.firstBatch.some(i => i.name === 'a_1'));
    });

    /* ---------- A22-S6-14：buildInfo 握手标准字段 ---------- */
    await t('A22-S6-14 buildInfo 携带容量/能力标准字段', async () => {
      const b = await srv._dispatch('buildInfo', { buildInfo: 1, $db: 't' });
      for (const k of ['maxBsonObjectSize', 'maxMessageSizeBytes', 'maxWriteBatchSize', 'bits', 'javascriptEngine']) {
        assert.ok(k in b, `缺字段 ${k}`);
      }
    });

    /* ---------- A22-S6-15：find limit/skip 字符串/浮点拦截 ---------- */
    await t('A22-S6-15 find 非整数 limit/skip 回 code 2', async () => {
      await srv._dispatch('insert', { insert: 'fq', $db: 't', documents: [{ v: 1 }, { v: 2 }, { v: 3 }, { v: 4 }] });
      const cases = [
        { limit: 'two' }, { skip: 'two' }, { limit: 2.5 },
      ];
      for (const q of cases) {
        const r = await srv._dispatch('find', Object.assign({ find: 'fq', $db: 't', filter: {} }, q));
        assert.strictEqual(r.ok, 0);
        assert.strictEqual(r.code, 2);
      }
    });

    /* ---------- A22-S6-16：renameCollection 目标已存在回 48 ---------- */
    await t('A22-S6-16 renameCollection 目标已存在回 NamespaceExists(48)', async () => {
      await srv._dispatch('insert', { insert: 'src', $db: 't', documents: [{ v: 'src' }] });
      await srv._dispatch('insert', { insert: 'dst', $db: 't', documents: [{ v: 'dst' }] });
      const ren = await srv._dispatch('renameCollection', { renameCollection: 'src', to: 'dst', $db: 't' });
      assert.strictEqual(ren.ok, 0);
      assert.strictEqual(ren.code, 48);
    });
  } finally {
    await new Promise((r) => srv.close(r));
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });
